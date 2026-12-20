# Model evaluation results

This document records the results of each model evaluation round. [Model evaluation](MODEL-EVAL.md) explains the
method. The records themselves stay in `.model-eval/runs/` on the computer that ran them, because they hold the user's
memory. This document holds only totals.

## Round 1: Muse Ember 1.1 against DeepSeek V4.1 Flash 1214

Status: complete. Muse Ember 1.1 wins this round. The quality evaluation ran after the run step, with two blind
judges, control items, and a fresh settler subagent.

### Setup

| | Muse Ember 1.1 | DeepSeek V4.1 Flash 1214 |
| --- | --- | --- |
| Model ID | `meta/muse-ember-1.1` | `deepseek/deepseek-v4.1-flash-1214` |
| Run folder | `2026-12-19-17-10-meta_muse-ember-1.1` | `2026-12-19-17-35-deepseek_deepseek-v4.1-flash-1214` |
| Run time (UTC) | 2026-12-19, 17:10 to 17:31 | 2026-12-19, 17:35 to 17:43 |
| Reasoning level | OpenRouter's default, `max` | OpenRouter's default, `high` |

Both runs used the same code and the same cases:

- Commit `e50bbc2`, with no uncommitted changes.
- `cases.json` with the SHA-256 that starts `ee9cb312ce2c`: 32 cases, each run 3 times, so 96 runs for each model.
- The user's real Imladris through `memory` and `library`, read only, and live `clock`, `web_search`, and `web_fetch`.

### Run health

| | Muse Ember 1.1 | DeepSeek V4.1 Flash 1214 |
| --- | --- | --- |
| Runs with status `ok` | 96 of 96 | 96 of 96 |
| Infra errors and timeouts | 0 | 0 |
| Empty answers | 0 | 0 |
| Estimated cost | $0.18 | $0.17 |
| Time to an answer, 50th percentile | 7.0 s | 3.0 s |
| Time to an answer, 95th percentile | 40.7 s | 13.1 s |
| Slowest answer | 95.9 s | 23.6 s |
| Model requests | 518 | 387 |
| Tool calls | 505 | 334 |
| Tool calls that returned an error | 5 | 26 |

Tool calls by tool:

| Tool | Muse Ember 1.1 | DeepSeek V4.1 Flash 1214 |
| --- | --- | --- |
| `memory` | 398 | 252 |
| `clock` | 45 | 45 |
| `web_search` | 36 | 24 |
| `library` | 17 | 5 |
| `web_fetch` | 9 | 8 |

Tool calls that returned an error, by tool:

| Tool | Muse Ember 1.1 | DeepSeek V4.1 Flash 1214 |
| --- | --- | --- |
| `memory` | 3 | 22 |
| `web_fetch` | 1 | 4 |
| `library` | 1 | 0 |

None of the errors came from Exa's rate limit or from an unreachable service. Each one came from the arguments that
the model sent, such as a SQL query that Imladris refused or an address that `web_fetch` refused to open.

### How to read these numbers

- **These numbers do not measure quality.** More tool calls can mean a more thorough model or a less efficient one. A
  tool error can be a query that the model fixed on its next call. The quality evaluation grades each run.
- **The costs are estimates.** The runner multiplies the token counts that OpenRouter reports by the list prices in
  `MISSING_MODELS` in `server/chat.ts`. For Muse Ember 1.1, the estimate is the price that OpenRouter charges, because
  its only endpoint that keeps no prompts, Google Vertex, charges the list price. For DeepSeek V4.1 Flash 1214, the
  real charge depends on which of its 54 endpoints that keep no prompts served each request. Their prices range from
  $0.02 to $0.90 for each million input tokens. DeepSeek's weekday surcharge did not apply, because the run was on a
  Saturday. The quality evaluation looks up the real charge of each request by its OpenRouter response ID.
- **The times include tool calls.** A time to an answer runs from the user's message to the final answer, with every
  model request and tool call between them. Muse Ember 1.1 made more requests and more tool calls for each answer.

### Known bias for the quality evaluation

The main agent of the evaluation read the totals in this document before the evaluation started. It knows that DeepSeek
V4.1 Flash 1214 had more failed `memory` calls. A fresh subagent settled the disagreements instead, so this bias did
not settle any item. The settler saw no totals and no model names.

### Changes to the method after the runs

- The human check of 10 vibes pairs was removed, because the user does not rate items. Control items with known
  answers, order checks, and the agreement between the judges replace it. The decision rule gained a case for an
  unreliable vibes result. Both changes were made after the records existed and before any item was graded.

### Problems during the run step

- `pass-cli run` did not resolve `pass://minipc/finrod-llm-key/api-key`, and `pass-cli item view --item-title` read a
  copy of the item that was in the trash. `run.sh` now looks up the active item by its title and reads each field by
  the item's ID.

## Quality evaluation

**Decision: Muse Ember 1.1 wins.** Its tool pass rate was 16.6 points higher than DeepSeek's, and its vibes win rate
was 91.2%, both past the thresholds in [Model evaluation](MODEL-EVAL.md).

| | Muse Ember 1.1 | DeepSeek V4.1 Flash 1214 |
| --- | --- | --- |
| Tool pass rate | 93.3% (56 of 60) | 76.7% (46 of 60) |
| Tool cases that passed all 3 attempts | 18 of 20 | 12 of 20 |
| Ungrounded answers, both judges say so | 3 | 14 |
| Vibes wins, losses, and ties | 31 / 3 / 2 | 3 / 31 / 2 |
| Real cost of the 96 runs | $0.1757 | $0.1432 |
| Real cost for each run | $0.00183 | $0.00149 |

Both judges passed every control: 8 of 8 vibes controls and 6 of 6 tool controls, in both orders. The judges agreed
on the success of 115 of 120 tool items and on 31 of 36 vibes pairs before the settler. The longer answer won only 6
of 34 decided vibes pairs, so length did not carry the result. Muse Ember 1.1 scored higher on all eight vibes
criteria. Its answers were shorter on average (677 characters against 846) and slower: the median time to an answer
was 7 seconds against 3 seconds.

DeepSeek V4.1 Flash 1214 failed every attempt of the weather trip case because it never searched the web. It also
answered more items with claims that neither judge found in the tool results.

Two limits apply to these numbers:

- The `library` cases failed a deterministic check for both models. The checker counts a link in an answer as unseen
  when no web result held it, but the links came from saved posts that the `library` tool returned. Without the
  `library` cases, the tool pass rates are 98.2% for Muse Ember 1.1 and 80.7% for DeepSeek V4.1 Flash 1214. The
  decision does not change.
- Five flagged memory claims were checked against Imladris with read-only searches. None was shown to be wrong, so
  no result was flipped. The checker (`scripts/model-eval/query.sh`) used Imladris's `search_items` tool, because the
  token no longer exposes a `sql` tool. Finrod's `memory` tool calls a `sql` tool, so check that Imladris still
  serves it on the endpoint that Finrod uses.
