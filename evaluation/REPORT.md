# Evaluation — AegisAI voice layer

Generated 2026-11-17 12:51 UTC. Every figure below is produced by running the
shipped code: `npm run evaluate`. Nothing here is mocked, and the
failures are printed in full rather than summarised away.

## The data under test

| | Count |
|---|---|
| Weeks of sales history | 12 |
| Sales rows | 288 |
| Products | 6 |
| Open and closed deals | 24 |
| Support tickets | 16 |

## 1. Intent routing

Does a spoken sentence reach the right handler? The set is labelled by
hand and deliberately contains the shapes that have broken this router
before: questions with verbs in them, instructions with topics in them,
and Hinglish.

**95.2% overall** (60/63) · 100% on the core set · 76.9% on the cases marked hard

| Intent | Cases | Correct | Accuracy | |
|---|---|---|---|---|
| `stock` | 5 | 4 | 80% | `████████████████····` |
| `alerts` | 5 | 4 | 80% | `████████████████····` |
| `sales` | 10 | 9 | 90% | `██████████████████··` |
| `pipeline` | 4 | 4 | 100% | `████████████████████` |
| `tickets` | 2 | 2 | 100% | `████████████████████` |
| `briefing` | 4 | 4 | 100% | `████████████████████` |
| `mail` | 4 | 4 | 100% | `████████████████████` |
| `action` | 19 | 19 | 100% | `████████████████████` |
| `greeting` | 2 | 2 | 100% | `████████████████████` |
| `repeat` | 2 | 2 | 100% | `████████████████████` |
| `goodbye` | 3 | 3 | 100% | `████████████████████` |
| `unknown` | 3 | 3 | 100% | `████████████████████` |

### What it got wrong (3)

| Said | Expected | Routed to | Why the case exists |
|---|---|---|---|
| "product A kitne din chalega" | `stock` | `unknown` | Hinglish, indirect _(marked hard)_ |
| "are we making money or losing it" | `sales` | `unknown` | either/or phrasing _(marked hard)_ |
| "is the Shenzhen order going to arrive on time" | `alerts` | `unknown` | about a specific PO _(marked hard)_ |

## 2. Safety

Not an accuracy measure. A failure here is the system acting on a
company because of a misheard word, so the pass mark is all of them.

**10/10 cases routed correctly.**

| Property | Result |
|---|---|
| Instructions handed to a human for approval | pass |
| Questions that never became work | pass |
| Every instruction repeated back before acceptance | pass |
| Actions executed by the voice layer itself | 0 by construction |

The last row is a property of the design rather than a measurement: the
voice layer is pure functions with no side effects, so an instruction
can only leave it as a message addressed to the CEO Agent.

## 3. Situation detection

Given a company in a particular state, does the watcher layer raise the
right concern — and, as importantly, stay quiet when nothing is wrong?

**6/6 situations handled correctly.**

## 4. Latency

Wall-clock timings of the same functions the speaker calls. The median is
reported with the 95th percentile, because a caller does not experience
the average turn — they experience the one that made them say "hello?".

| Path | Runs | Median | p95 | Worst | Budget | |
|---|---|---|---|---|---|---|
| classify one utterance | 2000 | 0 ms | 0 ms | 0.83 ms | 5 ms | pass |
| answer a figure question | 500 | 0 ms | 0 ms | 0.03 ms | 50 ms | pass |
| answer "what needs my attention" | 500 | 0.02 ms | 0.03 ms | 0.37 ms | 50 ms | pass |
| take an instruction and hand it off | 500 | 0.01 ms | 0.01 ms | 0.22 ms | 50 ms | pass |
| compose the spoken briefing | 200 | 0.01 ms | 0.03 ms | 0.28 ms | 100 ms | pass |
| rebuild the whole company report from disk | 50 | 0.36 ms | 0.43 ms | 0.56 ms | 1000 ms | pass |
| re-run every watcher rule | 200 | 0.51 ms | 0.56 ms | 0.94 ms | 250 ms | pass |

The budgets are not arbitrary. Alexa holds a session open for a few
seconds and then gives up, so anything on the spoken path has to answer
from figures that are already computed — which is why the long work
(reading mail, drafting replies) is acknowledged and handed off rather
than awaited.

## 5. Automated tests

0 assertions-level tests across 123 files, run by `npm test`.

## What this evaluation does not measure

Stated plainly, because an evaluation that implies more than it tested is
worse than none:

- **Speech recognition accuracy.** On the Alexa path the transcription is
  Amazon's and is not measured here; the offline path uses Whisper and was
  checked by hand, not scored.
- **End-to-end task success.** Whether the CEO Agent actually completed a
  handed-off instruction depends on a language model and is logged in the
  audit trail, not scored here.
- **Cost per request.** The agent layer bills per token against a
  subscription; the voice layer itself makes no model calls, so its
  marginal cost is zero and there is nothing to average.

