# Roadmap

Finrod is a personal AI assistant on the home server. The user talks to it
in Element over the tailnet. This file lists what comes next, in order.
[CHANGELOG.md](../CHANGELOG.md) records what has shipped.

## Near term

### Finrod's voice

Make Finrod sound more human and warm: a trusted, fatherly presence
in the spirit of Alfred in Nolan's Batman films, protective of the
person without lecturing or controlling them. Remove AI quirks from
its replies, such as em dashes and awkward, translated-sounding
Brazilian Portuguese.

Done: an English persona with example replies in
`finrod/prompts/finrod.md`, tuned toward that fatherly manner (a
concern raised once, plainly owned as Finrod's own view, then the
person's decision respected), grounded in Alfred's extracted lines
from the Nolan screenplays (`docs/batman-scripts/alfred-lines.csv`),
and dashes removed in code. Next: tune it on DeepSeek, the chat model,
then write the Brazilian Portuguese examples.
Open: the dash-to-comma swap makes comma splices in English; Humanizer's
pattern list (github.com/blader/humanizer) is the checklist for grading
replies.

### Memory from past conversations

Research how Finrod can use its memory and past conversation logs in a
useful way without poisoning its context. The hard problem is not stale
or wrong memory but irrelevant memory: a fact that is true but has
nothing to do with the topic still leaks into the reply. For example, a
question about machine learning should not get an analogy with lasagna
just because the user once talked about cooking. Memory should enter a
reply only when it is relevant to the current topic. One idea to
evaluate: a proxy or MCP server that searches past conversations on
request, instead of loading them into the prompt.

Done: Imladris, the user's store of what they said and read, is that
server. Finrod copies its messages there and reads them back with the
`memory` tool, reminded beside each message to look (`finrod/memory_mcp.py`, `finrod/core.py`).
Its own search index and wiki are gone. Next: run the memory evaluation
through Imladris and compare its recall with the wiki's.

### Long voice notes

Test a voice note of several minutes against the 5-minute transcription
timeout (`FINROD_TRANSCRIBE_TIMEOUT_MS` in `finrod/config.py`, default 300 seconds). Only short notes
have been tested.

## Medium term

### Scanned PDFs

Finrod sends a PDF natively to a model that reads PDFs, and the current
model does not, so PDFs are refused at admission today. With a PDF-capable
model a scan is readable as-is; the alternative, sending its pages as
images, costs more tokens.

### Image generation

Generate images on request with an image model from the configured provider, and send them
back as Element images. Choose the model by measured quality and cost.

### Second user

Add a second user with their own Finrod core. The gateway sends each user's direct room to that user's core. Nothing is
shared between the cores: not chats, memories, or credentials.

## Far future: private mode

Private mode is for sensitive matters. In private mode:

- The local model on the home server answers. Nothing leaves the server.
- Finrod reads no memories and writes none.
- Finrod keeps no conversation log.

Default mode stays on remote models until local quality and speed on
the home server match them.

### Local model decision

The local model is `LiquidAI/LFM2.5-1.2B-Instruct-GGUF`, file
`LFM2.5-1.2B-Instruct-QAD-Q4_0.gguf` (quantization-aware distillation,
Q4_0 format). Rerun files live in `~/finrod-eval` on the home server.

Evidence (measured 2026-10-19 on the home server, Intel i5-7500T with
4 threads, llama.cpp 8681 in rootless Podman): pt-BR chat is fluent at
about 36 tokens/s generation; forced tool calls emit valid JSON; a full
Exa web-search loop returned a correct pt-BR answer with sources.

The 2.6B QAD sibling volunteers tool calls and answers in more depth,
but it needs a 512+ token budget (long thinking prefix) and runs at
about 16 tokens/s. It stays an option, not the default.

Harness rules from the test: force the tool call
(`tool_choice: required`) on the 1.2B; give the 2.6B 512 or more
max tokens, or it returns silence.

## Ongoing: rules in code, not in the prompt

Models do not follow prompt rules reliably. Each rule in
`finrod/prompts/finrod.md` should move to code when code can enforce
it. In the Python core these are ordinary code points: admission in
`finrod/files.py`, delivery transforms in `finrod/delivery.py`, and the
run loop in `finrod/core.py` where a post-answer check could nudge a rewrite.

| Prompt rule | Enforcement in code | State |
| --- | --- | --- |
| Cite sources as links | The server attaches sources from the search results; delete the rule | Next |
| Avoid wide tables on a phone | The server turns tables into lists before it sends to Element | Next |
| Search for current facts instead of answering from memory | after the run: if the answer used no tool and a cheap classifier says it needs fresh data, nudge the model to search | Only if seen in real use; one extra call per answer |
| No filler and no closing offers | after the run: a cheap classifier flags them and a nudge asks for a rewrite | Only if seen in real use; one extra call when triggered |
| No em or en dashes | The server turns them into commas and hyphens outside code; the prompt rule stays so the model writes sentences that need neither | Done |
| Read words in their everyday sense ("tempo" means weather) | None found; stays in the prompt | Prompt only |
