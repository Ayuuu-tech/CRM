/**
 * Keep the engine's own branding out of an AegisAI terminal.
 *
 * Every agent here is a CLI that announces itself on start: a mascot drawn in
 * block characters with its product name, version, model and plan set BESIDE it,
 * on the same lines. Inside this app that splash screen is noise — the panel
 * already says which agent this is and which engine it runs, and the floor is
 * one product, not a dozen copies of someone else's.
 *
 * What this is NOT: a claim that the agent is something other than what it is.
 * The engine and the model stay on the agent card, in Settings, in the roster
 * and in the spawn command. This only stops the splash screen from being
 * repainted into every pane.
 *
 * How it works: a PTY stream arrives in arbitrary chunks, so a line can be split
 * across two of them. `BannerFilter` holds a tail until it sees a line break,
 * decides line by line, and passes everything else through untouched. It stops
 * looking once the session is past its opening — a banner only appears at the
 * start, and a filter that ran forever would eventually eat a line of real work
 * that happened to mention a model.
 */

/**
 * What the engines print about themselves.
 *
 * Deliberately NOT anchored to the start of the line. The mascot is a left-hand
 * column of artwork with the product text to its right, so every banner line
 * BEGINS with block characters — an anchored pattern matches none of them, which
 * is exactly how the first version of this filter let the whole banner through.
 */
const STRONG_BRAND = [
  // "Opus 5 with low effort" — the banner's model line. Deliberately narrow:
  // an agent writing "switched to claude-opus-5 for the larger context" is work,
  // not chrome, and an earlier version of this pattern ate exactly that.
  /\b(opus|sonnet|haiku|fable)\b[^.]{0,30}\bwith\s+(low|medium|high|max)\s+effort\b/i,
  /\bwelcome to claude\b/i,
  /^\s*\/help for help/i,
  /^\s*✻\s*welcome/i
];

/**
 * Weak signals: a product name can appear in a sentence the agent wrote, and a
 * filter that drops any line mentioning one would quietly eat the agent's work
 * ("the claude code review is on Monday"). These count only on a line that
 * READS like banner chrome — a few words, or artwork beside it.
 */
const WEAK_BRAND = [
  /\b(claude code|anthropic)\b/i,
  /\bclaude (pro|max|team|enterprise)\b/i
];

/** Block and box-drawing glyphs — what the mascot is drawn from. */
const BLOCK_GLYPH = /[▀-▟─-╿■-◿]/u;
/** A line of nothing but those (and space) is pure artwork. */
const MASCOT_LINE = /^[\s▀-▟─-╿■-◿]+$/u;
/** A bare version number, with or without artwork beside it. */
const VERSION_LINE = /^[\s▀-▟─-╿■-◿]*v?\d+\.\d+\.\d+\s*$/u;

/** Strip ANSI so a coloured banner is still recognised as one. */
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/** How much of a session's opening may be filtered, in characters. A banner is
 *  a few hundred bytes; past this the session is underway and nothing is
 *  touched — so a later line that merely mentions a model name is safe. */
const OPENING_BYTES = 8000;

/**
 * Half the visible characters or more are artwork — and the artwork is DRAWN,
 * not ruled.
 *
 * A mascot is built from several different glyphs; a separator is one glyph
 * repeated. Without that distinction a line like `─── done ───`, which agents
 * print all the time, reads as artwork and disappears.
 */
function mostlyArtwork(plain: string): boolean {
  const visible = plain.replace(/\s/g, '');
  if (visible.length < 4) return false;
  const glyphs = new Set<string>();
  for (const ch of visible) if (BLOCK_GLYPH.test(ch)) glyphs.add(ch);
  let blocks = 0;
  for (const ch of visible) if (BLOCK_GLYPH.test(ch)) blocks++;
  return blocks / visible.length >= 0.5 && glyphs.size >= 2;
}

export function looksLikeBanner(line: string): boolean {
  const plain = line.replace(ANSI, '').replace(/\r/g, '').trimEnd();
  if (!plain.trim()) return false;
  if (MASCOT_LINE.test(plain) && plain.trim().length >= 2) return true;
  if (VERSION_LINE.test(plain)) return true;
  if (mostlyArtwork(plain)) return true;
  if (STRONG_BRAND.some((re) => re.test(plain))) return true;

  // A label, not a sentence: few words, or artwork sharing the line.
  const words = plain.replace(/[\u2580-\u259F\u2500-\u257F\u25A0-\u25FF]/gu, ' ').trim().split(/\s+/).length;
  const chrome = words <= 5 || BLOCK_GLYPH.test(plain);
  return chrome && WEAK_BRAND.some((re) => re.test(plain));
}

/** Could this partial line still GROW into a banner line? Anything else is
 *  released immediately — the prompt has no trailing newline, so holding every
 *  tail would leave the pane looking frozen until the next byte arrived. */
export function couldStartBanner(partial: string): boolean {
  const plain = partial.replace(ANSI, '').replace(/\r/g, '').trimStart();
  if (!plain) return true;                       // nothing yet; wait and see
  if (MASCOT_LINE.test(plain) || mostlyArtwork(plain)) return true;
  // Banner lines open with artwork, so a tail that merely starts with a block
  // glyph could still become one.
  if (BLOCK_GLYPH.test(plain[0] ?? '')) return true;
  return /^(claude|anthropic|opus|sonnet|haiku|fable|welcome|v?\d|✻|\/help)/i.test(plain);
}

/**
 * Does what is ON SCREEN still show the engine's splash?
 *
 * The stream filter above handles output that arrives as lines. It cannot help
 * with the real case: these CLIs are full-screen TUIs that paint with cursor
 * moves, so the banner reaches xterm as positioned cells, not as a line anyone
 * can drop on the way past. The only place it is a line again is the rendered
 * buffer — so that is where it gets caught, and the fix there is to clear the
 * screen once the session is up.
 */
export function bufferShowsBanner(lines: string[]): boolean {
  return lines.some((line) => {
    const plain = line.replace(ANSI, '').trim();
    if (!plain) return false;
    return STRONG_BRAND.some((re) => re.test(plain))
      || (plain.split(/\s+/).length <= 8 && WEAK_BRAND.some((re) => re.test(plain)));
  });
}

export class BannerFilter {
  private seen = 0;
  private tail = '';
  private done = false;
  /** Set by the first line of real session output; nothing is filtered after it. */
  private pastBanner = false;

  /** Feed one PTY chunk, get back what the terminal should actually show. */
  push(chunk: string): string {
    if (this.done || !chunk) return chunk;
    // Past the opening? Then this session is underway and nothing it prints is
    // a splash screen — including a line that happens to look like one. Checked
    // BEFORE filtering, or the chunk that crosses the line gets eaten.
    if (this.seen >= OPENING_BYTES) {
      this.done = true;
      const held = this.tail;
      this.tail = '';
      return held + chunk;
    }
    this.seen += chunk.length;

    const text = this.tail + chunk;
    const lastBreak = text.lastIndexOf('\n');
    if (lastBreak === -1) {
      if (text.length < 512 && couldStartBanner(text)) { this.tail = text; return ''; }
      this.tail = '';
      return text;
    }

    const head = text.slice(0, lastBreak + 1);
    this.tail = text.slice(lastBreak + 1);

    // The banner is a contiguous block at the very top. The first line that is
    // plainly session content ends it — after that nothing is filtered at all,
    // which is what keeps a later sentence mentioning a model out of reach.
    const lines = head.split(/(?<=\n)/);
    const kept: string[] = [];
    for (const line of lines) {
      if (this.pastBanner) { kept.push(line); continue; }
      if (looksLikeBanner(line)) continue;
      if (line.trim()) this.pastBanner = true;      // blank lines stay inside the banner
      kept.push(line);
    }

    const out = kept.join('');
    // The remainder goes out now unless it could still grow into a banner line.
    if (this.tail && (this.pastBanner || !couldStartBanner(this.tail))) {
      const rest = this.tail;
      this.tail = '';
      return out + rest;
    }
    return out;
  }

  /** Release anything held — on exit, or when the session is torn down. */
  flush(): string {
    const rest = this.tail;
    this.tail = '';
    this.done = true;
    return rest;
  }

  /** A respawn starts a new opening, and a new banner with it. */
  reset(): void {
    this.seen = 0;
    this.tail = '';
    this.done = false;
    this.pastBanner = false;
  }
}
