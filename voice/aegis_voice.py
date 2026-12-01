#!/usr/bin/env python
"""
AegisAI voice console — free, offline speech in and speech out.

No API key and no cloud: faster-whisper transcribes the microphone, Piper speaks
the reply, and the command reaches the CEO Agent through the hive's own message
router (we write into `agents/voice/outbox/`, exactly like any agent would).

Aegis is told to put its spoken answer in `company/voice_replies/<id>.txt`, which
this script waits for and reads aloud. That file is the whole contract, so the
loop works no matter which provider the CEO Agent runs on.

Usage:
    voice/run.sh                      # push to talk, stops on silence
    voice/run.sh --text "how did sales perform this week?"   # no microphone
"""
from __future__ import annotations

import argparse
import json
import re
import os
import shutil
import subprocess
import sys
import time
import uuid
import wave
from datetime import datetime, timezone
from pathlib import Path

SAMPLE_RATE = 16000
FRAME = 320                      # 20 ms at 16 kHz
SILENCE_HANG_S = 1.2             # stop this long after you stop speaking
MAX_UTTERANCE_S = 30
CALIBRATE_S = 0.4
MIN_SPEECH_S = 0.45              # shorter than this is a noise, not a sentence
# Loud enough to be a person beside the microphone rather than the reply leaking
# back into it. Deliberately high: a missed "stop" costs a few seconds, a false
# one cuts the answer off mid-sentence.
BARGE_IN_LEVEL = 1400
REPLY_TIMEOUT_S = 420

HERE = Path(__file__).resolve().parent
DEFAULT_PIPER = HERE / 'models' / 'en_US-lessac-medium.onnx'

# Per-language voices. A language with no voice installed falls back to the
# default: the words stay right and only the accent is wrong, which beats silence.
VOICES = {
    'en': HERE / 'models' / 'en_US-lessac-medium.onnx',
    'hi': HERE / 'models' / 'hi_IN-pratham-medium.onnx',
}

DEVANAGARI = re.compile(r'[\u0900-\u097F]')
# The Hindi glue words a spoken Hinglish command is built from. Whisper writes
# Hinglish in Latin script, so Devanagari alone would miss most of it.
HINGLISH_HINTS = (
    'kitna', 'kitne', 'kaise', 'kaisa', 'batao', 'bata', 'karo', 'kya', 'kaun',
    'kahan', 'abhi', 'chahiye', 'dikha', 'dikhao', 'bhejo', 'nahi', 'hai', 'hain',
    'mujhe', 'mera', 'meri', 'wala', 'wali', 'theek', 'kitni', 'raha', 'rahi'
)


def detect_language(text: str) -> str:
    """'hi' for Hindi or Hinglish, else 'en'.

    Any Devanagari settles it. Latin-script Hinglish needs TWO hint words: one
    is too easy to hit by accident ("hai" inside an English sentence), and the
    cost of being wrong is an accent, never a changed meaning.
    """
    if not text:
        return 'en'
    if DEVANAGARI.search(text):
        return 'hi'
    words = set(normalise(text).split())
    return 'hi' if sum(1 for hint in HINGLISH_HINTS if hint in words) >= 2 else 'en'


def voice_for(language: str, fallback: Path) -> Path:
    """The voice file for a language, or the fallback when it is not installed."""
    path = VOICES.get(language)
    return path if path and path.exists() else fallback


DEFAULT_WAKE = 'hey aegis'

# What speech recognition ACTUALLY writes when someone says "Aegis".
#
# No recogniser has the word, so it substitutes the nearest thing it does know,
# and the edit-distance gate below is not enough: "ages" and "eagles" are
# ordinary English words a long way from the target, and every one of these came
# out of a real recording. Missing them is the worst possible failure here,
# because the daemon then does nothing at all and reports nothing either — the
# user hears silence and has no way to tell listening from broken.
HEARD_AS = {
    'aegis': frozenset({
        'agis', 'ages', 'age', 'aegis', 'aegus', 'aigis', 'ajis', 'asia',
        'eagles', 'eagle', 'egypt', 'egis', 'regis', 'hagis', 'haggis',
        'edges', 'ageis', 'idris', 'aces', 'oasis', 'agents', 'agent',
    }),
    'jarvis': frozenset({'jarvis', 'javis', 'travis', 'service', 'jervis'}),
}
"""Phrases that end playback when spoken over it."""
STOP_WORDS = ('stop', 'ruko', 'ruk ja', 'wait', 'cancel', 'shut up', 'chup', 'enough')
"""Filler Whisper invents from silence, a cough or a keyboard."""
NOISE_PHRASES = {'you', 'thank you', 'thanks', 'bye', 'okay', 'ok', 'hmm', 'uh', 'um', 'yeah', 'so'}


def normalise(text: str) -> str:
    """Lowercase, strip punctuation — what both matchers compare against."""
    return re.sub(r'[^a-z0-9 ]+', ' ', text.lower()).strip()


def matches_wake(text: str, wake: str = DEFAULT_WAKE) -> str | None:
    """Return the COMMAND that followed the wake phrase, or None.

    Whisper hears a name it has never been told: "Hey Aegis" comes back as
    "Hey, Agis", "Hagis", "Hey Eagles". So the match is on the last word of the
    wake phrase, fuzzily, anywhere in the first few words — not on an exact
    string. An empty string means the wake phrase was heard with nothing after
    it, which is a real case ("Hey Aegis" … pause … "what are sales?") and
    different from no match at all.
    """
    norm = normalise(text)
    if not norm:
        return None
    target = normalise(wake).split()[-1]            # 'aegis'
    words = norm.split()
    heard = HEARD_AS.get(target, frozenset())
    for i, word in enumerate(words[:4]):
        if word == target or word in heard or _close_enough(word, target):
            return ' '.join(words[i + 1:]).strip()
    # "Hey <anything>" — Whisper keeps inventing new spellings of the name
    # ("Hey, just give me…"), so a greeting followed by one word counts as the
    # wake phrase. If that word is already the start of the command ("hey give
    # me…"), keep it.
    # Never for a custom wake phrase, and never when the word is ANOTHER
    # assistant's name — "hey jarvis" belongs to the laptop's JARVIS.
    others = set().union(*(v | {k} for k, v in HEARD_AS.items() if k != target))
    if (normalise(wake).split()[0] == 'hey' and len(words) >= 2
            and words[0] in ('hey', 'hi', 'hay', 'he', 'a', 'ok', 'okay', 'hello')
            and words[1] not in others and not any(_close_enough(words[1], o) for o in HEARD_AS if o != target)):
        if words[1] in COMMAND_STARTS:
            return ' '.join(words[1:]).strip()
        return ' '.join(words[2:]).strip()
    return None


COMMAND_STARTS = frozenset({
    'give', 'what', 'whats', 'how', 'tell', 'show', 'which', 'who', 'when', 'where',
    'place', 'send', 'check', 'is', 'are', 'can', 'do', 'please', 'yes', 'no', 'approve',
    'brief', 'briefing', 'sales', 'stock', 'list', 'read', 'open', 'start', 'stop',
})


def _close_enough(word: str, target: str) -> bool:
    """A cheap edit-distance gate — one wrong letter in a short name is still it."""
    if abs(len(word) - len(target)) > 2:
        return False
    if word.startswith(target[:3]) or target.startswith(word[:3]):
        return True
    # Count matching letters in order; 'agis' vs 'aegis' survives this.
    i = j = hits = 0
    while i < len(word) and j < len(target):
        if word[i] == target[j]:
            hits += 1
            i += 1
            j += 1
        elif len(word) > len(target):
            i += 1
        else:
            j += 1
    return hits >= max(3, len(target) - 1)


def is_stop_request(text: str) -> bool:
    """Did the human talk over the reply to stop it?"""
    norm = normalise(text)
    return any(norm == w or norm.startswith(w + ' ') or f' {w} ' in f' {norm} ' for w in STOP_WORDS)


def is_noise(text: str) -> bool:
    """Too short, or one of the phrases a model hallucinates out of silence."""
    norm = normalise(text)
    return len(norm) < 4 or norm in NOISE_PHRASES


def log(msg: str) -> None:
    print(msg, flush=True)


def hive_root(explicit: str | None) -> Path:
    """The running app's hive, from its own config unless overridden."""
    if explicit:
        return Path(explicit).expanduser()
    cfg = Path.home() / '.config' / 'aegis-ai' / 'config.json'
    try:
        home = json.loads(cfg.read_text()).get('harnessHome')
    except Exception:
        home = None
    if not home:
        sys.exit('Could not find the hive. Open AegisAI once, or pass --hive <path>.')
    return Path(home).expanduser() / 'hive'


# ── microphone ───────────────────────────────────────────────────────────────

def record_until_silence(out_wav: Path) -> bool:
    """Record from the default input, stopping automatically on silence."""
    recorder = shutil.which('pw-record') or shutil.which('parec')
    if not recorder:
        sys.exit('No recorder found. Install pipewire-audio (pw-record) or pulseaudio-utils.')
    if recorder.endswith('pw-record'):
        cmd = [recorder, '--rate', str(SAMPLE_RATE), '--channels', '1', '--format', 's16', '-']
    else:
        cmd = [recorder, '--rate', str(SAMPLE_RATE), '--channels', '1', '--format', 's16le']

    import numpy as np

    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    frames: list[bytes] = []
    speaking = False
    silent_for = 0.0
    calibration: list[float] = []
    speech_s = 0.0
    floor = 0.0
    threshold = 0.0
    calibrated = 0.0
    started = time.time()
    try:
        while True:
            chunk = proc.stdout.read(FRAME * 2)
            if not chunk or len(chunk) < FRAME * 2:
                break
            level = float(np.abs(np.frombuffer(chunk, dtype=np.int16)).mean())

            if calibrated < CALIBRATE_S:
                calibration.append(level)
                calibrated += FRAME / SAMPLE_RATE
                continue

            if not threshold:
                # The MEDIAN of the calibration window, not its maximum.
                #
                # Taking the loudest frame meant one transient — a keystroke, a
                # fan, or the user starting to speak before calibration finished
                # — set the noise floor for the whole utterance. The threshold is
                # 2.5x that, so the real speech that followed never crossed it:
                # the microphone listened, heard everything as silence, and the
                # user got no reaction and no error. The median cannot be moved
                # by a few loud frames.
                calibration.sort()
                floor = calibration[len(calibration) // 2] if calibration else 0.0
                # And a hard ceiling, so even a sustained noisy calibration
                # cannot put the threshold out of reach of a human voice.
                threshold = min(max(floor * 2.5, 180.0), 1200.0)
                record_until_silence.floor = floor          # type: ignore[attr-defined]
                record_until_silence.threshold = threshold  # type: ignore[attr-defined]

            if level > threshold:
                if not speaking:
                    # Not log(): in daemon mode stdout is a JSON event stream
                    # and a bare line makes the app log a parse error.
                    emit('listening')
                speaking = True
                silent_for = 0.0
                speech_s += FRAME / SAMPLE_RATE
                frames.append(chunk)
            elif speaking:
                silent_for += FRAME / SAMPLE_RATE
                frames.append(chunk)
                if silent_for >= SILENCE_HANG_S:
                    break
            if time.time() - started > MAX_UTTERANCE_S:
                break
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proc.kill()

    record_until_silence.opened = calibrated > 0            # type: ignore[attr-defined]
    if not frames:
        # Distinguish "nobody spoke" from "the microphone never opened". The
        # second is a hard failure and the caller must not retry it in a tight
        # loop; the first is ordinary silence.
        return False

    # A keystroke, a cough or a fan is not a sentence. Transcription is by far
    # the most expensive thing this process does — seconds of several CPU cores
    # for the multilingual model — so a short burst is discarded HERE, before
    # that cost is paid. Without this the daemon transcribed every click in the
    # room, sat at 155% CPU, and dragged the whole machine down with it.
    if speech_s < MIN_SPEECH_S:
        record_until_silence.too_short = True               # type: ignore[attr-defined]
        return False
    record_until_silence.too_short = False                  # type: ignore[attr-defined]
    with wave.open(str(out_wav), 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(b''.join(frames))
    return True


def listen_for_barge_in(tmp_wav: Path, stt) -> 'str | None':
    """Catch a few words spoken OVER the reply, or return None.

    The speakers feed back into the microphone, so this is deliberately dull: it
    waits for something much louder than the room, grabs a short window, and
    leaves the decision to the caller. An echo of the reply will not say "stop",
    which is the only thing the caller acts on.
    """
    import numpy as np
    recorder = shutil.which('pw-record') or shutil.which('parec')
    if not recorder:
        return None
    cmd = ([recorder, '--rate', str(SAMPLE_RATE), '--channels', '1', '--format', 's16', '-']
           if recorder.endswith('pw-record')
           else [recorder, '--rate', str(SAMPLE_RATE), '--channels', '1', '--format', 's16le'])
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    frames: list[bytes] = []
    loud = 0
    try:
        for _ in range(int(0.9 / (FRAME / SAMPLE_RATE))):          # ~0.9 s window
            chunk = proc.stdout.read(FRAME * 2)
            if not chunk or len(chunk) < FRAME * 2:
                return None
            frames.append(chunk)
            if float(np.abs(np.frombuffer(chunk, dtype=np.int16)).mean()) > BARGE_IN_LEVEL:
                loud += 1
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=1)
        except subprocess.TimeoutExpired:
            proc.kill()
    if loud < 8:                                                   # ~160 ms of speech
        return None
    with wave.open(str(tmp_wav), 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(b''.join(frames))
    try:
        segments, _ = stt.transcribe(str(tmp_wav), language='en', vad_filter=True)
        return ' '.join(s.text for s in segments).strip()
    except Exception:
        return None
    finally:
        tmp_wav.unlink(missing_ok=True)


# ── talking to the CEO Agent ─────────────────────────────────────────────────

def send_to_aegis(hive: Path, text: str, history: 'list[tuple[str, str]] | None' = None) -> tuple[str, Path]:
    """Post the command through the hive router and return the reply file to watch."""
    msg_id = f"{datetime.now(timezone.utc).strftime('%Y-%m-%dT%H-%M-%S-%f')[:-3]}Z-{uuid.uuid4().hex[:4]}"
    replies = hive / 'company' / 'voice_replies'
    replies.mkdir(parents=True, exist_ok=True)
    reply_file = replies / f'{msg_id}.txt'

    # What was said just before, so "follow it up" has something to point at.
    context = ''
    if history:
        lines = [f'  - CEO: "{c}" -> you answered: {r}' for c, r in history[-3:]]
        context = 'Earlier in this voice conversation:\n' + '\n'.join(lines) + '\n\n'
    body = (
        context
        + f'The CEO said this out loud: "{text}"\n\n'
        'Handle it now, then ANSWER BY VOICE: write your spoken answer as plain text to\n'
        f'{reply_file}\n\n'
        'Rules for that file: two to five sentences, no markdown, no bullet characters, no file paths, '
        'no code. Write numbers the way they are spoken ("eighteen point two percent", '
        '"two hundred thirty thousand dollars"). Lead with the answer, then the most important risk, '
        'and end with a short question if you need a decision. Write that file LAST, once the work is '
        'actually done, and write it exactly once.'
    )
    outbox = hive / 'agents' / 'voice' / 'outbox'
    (outbox / '.sent').mkdir(parents=True, exist_ok=True)
    msg = {
        'id': msg_id,
        'from': 'voice',
        'to': 'god',
        'act': 'request',
        'subject': f'Voice command: {text[:60]}',
        'body': body,
        'requires_reply': False,
        'created_at': datetime.now(timezone.utc).isoformat(),
    }
    tmp = outbox / f'.{msg_id}.tmp'
    tmp.write_text(json.dumps(msg, indent=2), encoding='utf-8')
    tmp.rename(outbox / f'{msg_id}.json')     # atomic: the router never sees a half file
    return msg_id, reply_file


def wait_for_reply(reply_file: Path, timeout_s: int = REPLY_TIMEOUT_S) -> str | None:
    deadline = time.time() + timeout_s
    dots = 0
    while time.time() < deadline:
        if reply_file.exists():
            time.sleep(0.4)                   # let the writer finish
            text = reply_file.read_text(encoding='utf-8', errors='replace').strip()
            if text:
                return text
        time.sleep(0.5)
        dots += 1
        if dots % 20 == 0:
            log(f'   … Aegis is working ({int(time.time() - deadline + timeout_s)}s)')
    return None


# ── speech out ───────────────────────────────────────────────────────────────

PLAYBACK_LOCK = '/tmp/aegis-voice-playback.lock'


class Speaker:
    """Text in, speech out — in the language the text is written in."""

    def __init__(self, model_path: Path):
        from piper import PiperVoice
        self._load = PiperVoice.load
        self.model_path = model_path
        self.voice = PiperVoice.load(str(model_path))
        self._cache = {str(model_path): self.voice}
        self.player = shutil.which('paplay') or shutil.which('pw-play') or shutil.which('aplay')

    def voice_for_text(self, text: str):
        """Hindi gets the Hindi voice; everything else keeps the default.

        English read by a Hindi voice (or the reverse) is understandable but
        wrong enough to be distracting, and the model for each is small enough
        to keep both loaded once they are used.
        """
        path = voice_for(detect_language(text), self.model_path)
        key = str(path)
        if key not in self._cache:
            self._cache[key] = self._load(key)
        return self._cache[key]

    def say(self, text: str, interrupt: 'callable | None' = None) -> bool:
        """Speak it. Returns False if the listener talked over it to stop it.

        The lock matters because two things speak here — this loop and the app's
        one-shot briefings — and two voices at once is worse than either.
        """
        wav = Path('/tmp') / f'aegis-voice-{os.getpid()}.wav'
        with wave.open(str(wav), 'wb') as w:
            self.voice_for_text(text).synthesize_wav(text, w)
        if not self.player:
            wav.unlink(missing_ok=True)
            return True

        import fcntl
        finished = True
        with open(PLAYBACK_LOCK, 'w') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                player = subprocess.Popen([self.player, str(wav)],
                                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                if interrupt is None:
                    player.wait()
                else:
                    while player.poll() is None:
                        if interrupt():
                            player.terminate()
                            try:
                                player.wait(timeout=1)
                            except subprocess.TimeoutExpired:
                                player.kill()
                            finished = False
                            break
                        time.sleep(0.15)
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)
        wav.unlink(missing_ok=True)
        return finished


def clean_for_speech(text: str) -> str:
    """Strip anything that would be read aloud as punctuation noise."""
    out = []
    for line in text.splitlines():
        line = line.strip().lstrip('-*#> ').replace('**', '').replace('`', '')
        if line:
            out.append(line)
    return ' '.join(out)


# ── daemon mode (the app's talk button drives this) ──────────────────────────

def emit(event: str, **fields) -> None:
    """One JSON object per line on stdout — the app's only channel into here."""
    print(json.dumps({'event': event, **fields}), flush=True)


def run_daemon(hive: Path, args, speaker: 'Speaker | None') -> None:
    """Hands-free loop: listen, transcribe, send, wait, speak, repeat.

    Deliberately sequential — the microphone is closed while Aegis is thinking,
    so the speakers can never be transcribed as a new command (the feedback loop
    that makes naive always-on voice unusable). The one exception is the reply
    itself, where the mic stays open just enough to hear "stop".

    With --wake, every utterance is still transcribed but only one that opens
    with the wake phrase is acted on. There is no wake-word model here: a model
    would have to be trained on a name nobody has ever recorded, while the
    transcript is already in hand and matches whatever phrase the user picks.
    """
    from faster_whisper import WhisperModel
    stt = WhisperModel(args.whisper, device='cpu', compute_type='int8')
    emit('ready')

    mic = Path('/tmp') / f'aegis-mic-daemon-{os.getpid()}.wav'
    wake = (args.wake or '').strip().lower()
    history: list[tuple[str, str]] = []            # (command, the gist of the reply)

    def listen_once() -> 'str | None':
        if not record_until_silence(mic):
            return None
        emit('transcribing')
        # The language the user asked for, not always English. 'auto' means let
        # Whisper decide, which is the only way a Hinglish command transcribes
        # as the words that were actually said. This was hardcoded to 'en', so
        # --language did nothing at all.
        lang = None if (args.language or 'auto') == 'auto' else args.language
        segments, _ = stt.transcribe(str(mic), language=lang, vad_filter=True,
                                      initial_prompt='Hey Aegis, give me a quick briefing on the business.')
        text = ' '.join(s.text for s in segments).strip()
        mic.unlink(missing_ok=True)
        return text

    def wants_stop() -> bool:
        """Runs while the reply plays: did someone talk over it to stop it?"""
        heard = listen_for_barge_in(mic, stt)
        if heard and is_stop_request(heard):
            emit('interrupted', text=heard)
            return True
        return False

    # A microphone that cannot be opened used to produce an unbounded loop:
    # record returns nothing instantly, the loop continues, and the daemon
    # spawns a recorder and emits an event every few milliseconds. That floods
    # the app with IPC and freezes its window — the recording never worked, and
    # the symptom was the whole app locking up.
    deaf_rounds = 0
    quiet_rounds = 0

    while True:
        try:
            emit('listening')
            command = listen_once()

            if not getattr(record_until_silence, 'opened', True):
                deaf_rounds += 1
                if deaf_rounds in (1, 10):
                    emit('error', message='The microphone could not be opened. '
                         'Another program may be holding it.')
                # Back off instead of spinning: one second, then five.
                time.sleep(1.0 if deaf_rounds < 10 else 5.0)
                continue
            deaf_rounds = 0

            if command is None or is_noise(command):
                # Ordinary silence. Still a short pause, so a microphone that
                # returns instantly for any other reason cannot spin either.
                quiet_rounds += 1
                # A microphone that hears nothing at all, round after round, is
                # usually set too quiet or pointed at the wrong device — and the
                # old behaviour was to say nothing about it forever, which is
                # indistinguishable from the feature being broken. Say it once,
                # with the numbers, so it can be acted on.
                if quiet_rounds == 3:
                    floor = getattr(record_until_silence, 'floor', 0.0)
                    thr = getattr(record_until_silence, 'threshold', 0.0)
                    emit('error', message=(
                        'Nothing has been heard yet. Background level '
                        f'{floor:.0f}, speech has to pass {thr:.0f}. '
                        'If you are speaking, the input volume is probably too low.'))
                time.sleep(0.15)
                continue
            quiet_rounds = 0

            if wake:
                after = matches_wake(command, wake)
                if after is None:
                    emit('ignored', text=command)       # not addressed to us
                    time.sleep(0.15)
                    continue
                if not after:
                    # Woken with nothing after it — answer, then take the command.
                    if speaker:
                        speaker.say('Yes?')
                    emit('listening')
                    follow = listen_once()
                    if follow is None or is_noise(follow):
                        time.sleep(0.15)
                        continue
                    after = matches_wake(follow, wake) or follow
                command = after

            emit('heard', text=command)
            _id, reply_file = send_to_aegis(hive, command, history)
            emit('working')
            reply = wait_for_reply(reply_file)
            if not reply:
                emit('error', message='Aegis did not answer in time.')
                time.sleep(0.5)
                continue
            emit('reply', text=reply)
            history.append((command, reply.split('.')[0][:160]))
            del history[:-3]                            # keep the last three turns
            if speaker:
                emit('speaking')
                speaker.say(clean_for_speech(reply), interrupt=wants_stop)
        except KeyboardInterrupt:
            return
        except Exception as e:                      # keep the loop alive for a demo
            emit('error', message=str(e))
            time.sleep(1)


# ── main loop ────────────────────────────────────────────────────────────────

def main() -> None:
    ap = argparse.ArgumentParser(description='Offline voice console for AegisAI')
    ap.add_argument('--hive', help='Path to the hive folder (default: read the app config)')
    ap.add_argument('--text', help='Send one typed command instead of using the microphone')
    ap.add_argument('--whisper', default='small.en', help='Whisper model (base.en, small.en, …)')
    ap.add_argument('--voice', default=str(DEFAULT_PIPER), help='Piper voice .onnx')
    ap.add_argument('--no-speak', action='store_true', help='Print the reply instead of speaking it')
    ap.add_argument('--say', help='Speak this text once and exit (used by briefings and alerts)')
    ap.add_argument('--language', default='', metavar='CODE',
                    help="Language to listen in: en, hi, or auto. Empty means English.")
    ap.add_argument('--transcribe', metavar='PATH',
                    help='Transcribe this audio file, print the text and exit')
    ap.add_argument('--to-file', metavar='PATH',
                    help='With --say: write the audio to this wav file instead of playing it')
    ap.add_argument('--wake', default='', metavar='PHRASE',
                    help='Only act on speech that opens with this phrase, e.g. "hey aegis"')
    ap.add_argument('--daemon', action='store_true',
                    help='Machine mode: hands-free loop that reports JSON events on stdout (used by the app)')
    args = ap.parse_args()

    # The English-only Whisper model is faster and more accurate ON ENGLISH, and
    # cannot transcribe Hindi at all — it romanises it into nonsense. Anything
    # but plain English therefore needs the multilingual model, and 'small' is
    # the smallest one that writes Hindi in Devanagari rather than in Urdu
    # script. Chosen here, once, so every path (daemon, one-shot, call page)
    # gets the same decision.
    if args.language in ('hi', 'auto', 'multi') and args.whisper == 'base.en':
        args.whisper = 'small'

    hive = hive_root(args.hive) if not (args.say or args.transcribe) else Path('/')
    if not (args.say or args.transcribe) and not (hive / 'agents').is_dir():
        sys.exit(f'{hive} does not look like a hive. Start AegisAI first, or pass --hive.')

    speaker = None if args.no_speak else Speaker(Path(args.voice))

    def handle(command: str) -> None:
        log(f'\n  You: {command}')
        _id, reply_file = send_to_aegis(hive, command)
        log('  Sent to Aegis. Waiting for the answer…')
        reply = wait_for_reply(reply_file)
        if not reply:
            msg = 'Aegis did not answer in time. Check the app.'
            log(f'  ! {msg}')
            if speaker:
                speaker.say(msg)
            return
        log(f'\n  Aegis: {reply}\n')
        if speaker:
            speaker.say(clean_for_speech(reply))

    if args.text:
        handle(args.text.strip())
        return

    if args.transcribe:
        # One-shot speech-to-text for a file someone else recorded — the browser
        # call page uploads audio and the app asks for the words.
        from faster_whisper import WhisperModel
        model = WhisperModel(args.whisper, device='cpu', compute_type='int8')
        # No forced language: Whisper picks it, which is what makes a Hindi or
        # Hinglish command transcribe as the words that were actually said.
        segments, _ = model.transcribe(args.transcribe, language=args.language or None, vad_filter=True)
        print(' '.join(s.text for s in segments).strip())
        return

    if args.say:
        # One-shot. Either speak it (briefings, alerts) or render it to a file
        # for something else to play — the phone line, which needs the audio
        # rather than the speakers.
        text = clean_for_speech(args.say)
        if args.to_file:
            voice = Speaker(Path(args.voice)).voice_for_text(text)
            with wave.open(args.to_file, 'wb') as w:
                voice.synthesize_wav(text, w)
        elif speaker:
            speaker.say(text)
        else:
            log(text)
        return

    if args.daemon:
        run_daemon(hive, args, speaker)
        return

    log('  Loading the speech model…')
    from faster_whisper import WhisperModel
    stt = WhisperModel(args.whisper, device='cpu', compute_type='int8')

    log('\n  AegisAI voice console. Offline, no API key.')
    log('  Press Enter, speak, and stop — it sends automatically. Ctrl+C to quit.\n')
    while True:
        try:
            input('  [Enter] to speak > ')
        except (EOFError, KeyboardInterrupt):
            log('\n  Bye.')
            return
        wav = Path('/tmp') / f'aegis-mic-{os.getpid()}.wav'
        log('  Speak now…')
        if not record_until_silence(wav):
            log('  ! Heard nothing. Check the microphone and try again.')
            continue
        segments, _ = stt.transcribe(str(wav), language='en', vad_filter=True)
        command = ' '.join(s.text for s in segments).strip()
        wav.unlink(missing_ok=True)
        if not command:
            log('  ! Could not make that out. Try again.')
            continue
        try:
            handle(command)
        except KeyboardInterrupt:
            log('\n  Cancelled.')


if __name__ == '__main__':
    main()
