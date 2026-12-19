# Architecture

Finrod is two Node processes on the home server. You talk to it in Element,
through a Matrix server on the same machine.

- **Finrod** owns the conversation. It runs the model, the tools, and voice
  transcription, and serves an HTTP API on `127.0.0.1`. Every request must
  carry the gateway token.
- **The gateway** is the Matrix bot. It is Finrod's only client: it passes
  each message to Finrod and posts the answers back to the user's room.

Each user gets their own Finrod process, with its own port, data, and
model key. `FINROD_GATEWAY_USERS` maps each Matrix user to their core
(`@user:server=http://127.0.0.1:<port>`), so nothing is shared between
users. Today one core runs, for one user.

The durable pi harness (`@earendil-works/pi-durable`) runs the agent: model
streaming, tool calls, retries, and the restart-safe log.

## Components

| Component | Responsibility | File |
| --- | --- | --- |
| HTTP server | JSON API, Server-Sent Events, token check, error mapping | `server/main.ts` |
| Configuration | Read and validate environment settings at startup | `server/config.ts` |
| Conversations | The stream, send, answers for the gateway and its cursor, view mapping | `server/chat.ts` |
| Imladris copy | Copy every message of the user's stream and of the ChatGPT import to Imladris, the user's store of what they said and read | `server/imladris.ts` |
| Memory | The `memory_*` and `library_*` tools: whatever read tools the configured MCP server offers, discovered at start, with a token each | `server/memory.ts`, `server/mcp.ts` |
| ChatGPT import | Read the user's ChatGPT history in `chatgpt/chatgpt.sqlite`, to copy it to Imladris | `server/chatgpt.ts` |
| Voice | Audio upload, transcription, audio deletion | `server/voice.ts` |
| Files | Read a sent file into what the model receives: the text of a PDF (`unpdf`) or a text file, or an image scaled to fit (`photon`) | `server/files.ts` |
| Speech to text | faster-whisper in `python:3.12-slim`, its setup and pinned versions | `deploy/stt/` |
| Research | `web_search` and `web_fetch` tools through Exa MCP | `server/research.ts` |
| Trust | Which tools return text by others, the fetch budget, and the quarantine of untrusted results | `server/trust.ts` |
| Prompt | The model's instructions, kept as Markdown and bundled as text by the build | `server/prompts/` |
| Clock | `clock` tool: the current date and time in the server's time zone | `server/clock.ts` |
| Gateway | Matrix sign-in, encryption keys, routing, delivery | `gateway/main.ts` |
| Build | Bundle Finrod and the gateway into `dist/` | `scripts/build.mjs` |
| Release archive | Built code, production dependencies, deploy files, checksum | `scripts/package.sh` |
| Data unlock | Read the passphrase from Proton Pass, mount the gocryptfs folder | `deploy/data-unlock`, `deploy/data-encrypt` |
| Deployment | systemd user units and the update script | `deploy/` |
| Release | Build and publish the archive when a `v*` tag is pushed | `.github/workflows/release.yml` |

## Message flow

1. A user sends a text, a voice note, an image, or a file in their direct
   room with the bot.
2. The gateway decrypts it. For a voice note, it downloads and decrypts the
   audio and sends it to `POST /api/voice?extension=ogg`, which returns the
   transcript. For an image or a file, it downloads and decrypts it.
3. The gateway sends `POST /api/conversations/<id>/messages` with the text
   and a `requestId` made from a hash of the Matrix event ID. An image or a
   file goes in the same request as `file: { name, type, data }`, with the
   bytes in base64, up to 10 MB; the text is then the caption, and can be
   empty. Finrod reads the file before it admits the message: it takes a
   PDF's text, or decodes a text file, and cuts either at 100,000
   characters. It finds an image's format from its first bytes, and scales
   the image to at most 2,000 pixels a side and 4.5 MB of base64. A file it
   cannot read gets status 413, 415, or 422, and the gateway answers in the
   room with what Finrod reads. A repeated
   `requestId` does not send the message twice, so an event that Matrix
   delivers again is answered once.
4. pi-durable commits the message, runs the model, and commits each answer
   part and tool result.
5. The gateway follows `GET /api/conversations/<id>/events`. While Finrod
   answers, it shows typing in Element. On each change it reads
   `GET /api/gateway/answers`, posts each answer as Markdown, and
   acknowledges it with `POST /api/gateway/answers/ack`. The cursor lives in
   Finrod, so the gateway keeps no conversation state.

On start, the gateway reads each room back to the newest message it forwarded
before, so messages sent while it was down are answered. It also fetches the
users' devices again, because it keeps no sync position and would otherwise
miss devices added while it was down.

## Context

The stream is one conversation that never ends, so the model does not read
all of it. When the context the model reads passes `FINROD_CONTEXT_TOKENS`
(150,000 by default), pi-durable compacts it. Finrod sets pi-durable's
`reserveTokens` for `FINROD_MODEL` to the model's window less that cap.
Without the setting, a model whose window is smaller than 150,000 tokens
compacts where pi-durable would: 16,384 tokens before the window ends.
Compaction starts in the background 32,768 tokens before the cap, and keeps
the newest 20,000 tokens or so word for word.

Finrod writes no summary of what leaves. A `beforeCompact` hook puts a
pointer in its place (`server/prompts/compacted.md`): the messages before
`#N` are no longer shown, and `memory` finds them in Imladris by their
number. Files and images sent before `#N` are gone from the model.

The log keeps every entry. pi-durable's view of a conversation holds only
the entries after the last compaction, so the event stream, the gateway's
answers, and the copy to Imladris read the messages from the whole log (`Conversation.entries`). They read each entry once and
keep the messages in memory.

## Memory

Finrod's memory is Imladris, the user's own store of everything they said
and read, on the home server (github.com/joaomj/imladris), reached only
through MCP. Finrod is a generic MCP client here: it knows the server's
endpoint and tokens, discovers its tools with `tools/list`, and calls them
by the names and schemas the server advertises (`server/mcp.ts`). It does
not know how the server stores anything; if the server renamed its tools or
moved off SQLite tomorrow, Finrod would not change. Without
`FINROD_IMLADRIS_URL` and `FINROD_IMLADRIS_TOKEN`, Finrod remembers only
what its context holds; with them but the server down, Finrod still runs
and simply has no memory tools yet -- the cause is logged once, discovery
retries every minute and the tools appear when the server answers, a
failed call reports the tool unavailable, and the copy retries every
minute.

- **Writing.** Finrod copies every message of the user's stream with text
  to Imladris as items with `source` `finrod`, the message number as
  `source_id`, and the conversation as `thread`, through whichever
  idempotent batch-append tool the server advertises (`server/imladris.ts`).
  Finrod persists its own watermark of what the server acknowledged beside
  its other state and sends each message once it is committed; a failed
  send is retried with the next message, and every minute. Imladris
  skips an item it already holds, so a resend adds nothing. Files' contents
  are not sent. The ChatGPT import follows the same way, after the stream,
  with `source` `chatgpt`, the import's message number as `source_id`, the
  ChatGPT conversation as `thread`, and its title as `title`. The user's
  messages there are `author` `me`; ChatGPT's answers are `other`, because
  neither the user nor Finrod wrote them. Empty messages are left out. An
  answer written after its model read text by others is `other` as well;
  see [Text by others](#text-by-others).
- **Reading.** The server's read tools are exposed to the model verbatim,
  prefixed by which configured token reads them. `memory_*` uses Finrod's
  own token, which reads only the rows by the user and Finrod, so its
  results do not taint an answer. `library_*` uses a second token,
  `FINROD_IMLADRIS_LIBRARY_TOKEN`, which reads every row, also the posts,
  pages, and papers the user saved and ChatGPT's answers; its results do.
  Only tools the server itself marks read-only are exposed; a refusal comes
  back as the tool's output, so the model can correct its arguments in the
  same turn. Imladris enforces each token's scope.
- **Reminder.** Models seldom look up the past unless reminded, though the
  tools are offered. Beside the user's latest message, each request carries a
  note to call the memory search tool when something from past conversations could
  matter, with the rule on the reply's language. The note is for that
  request only and is never stored. In the memory evaluation of December
  2026, a reminder after each message raised how often the model searched
  from 0.50 to 0.93 of 40 probes.
- **Remember and forget.** Every message is kept as it was said, and
  Imladris never edits or deletes a row, so asking Finrod to remember
  something changes nothing, and asking it to forget cannot be done.
- **Notices.** `POST /api/notices` adds a `finrod.notice` entry to the
  stream, which the gateway delivers like an answer. `deploy/backup-failed`
  uses it when the daily backup fails. A repeated request ID adds nothing.
  The weekly recaps of Finrod's former wiki, `finrod.recap` entries, stay in
  the stream as answers.
- **ChatGPT import.** `chatgpt/chatgpt.sqlite` holds the user's ChatGPT
  conversations, which a one-off script imported from ChatGPT's data export.
  Finrod only reads it, to copy it to Imladris; see
  [Operations](OPERATIONS.md#chatgpt-import).

## Storage

All of Finrod's data is in a gocryptfs folder. `finrod-data.service` runs
`deploy/data-unlock` before Finrod starts: it reads the passphrase from
Proton Pass with an agent token sealed to the machine (`systemd-creds`),
mounts `data.crypt` on `data`, and leaves the passphrase in the service's
runtime folder, in memory, for the backup's restore check. The passphrase is
never written to disk. `finrod.service` binds to `finrod-data.service`, so
Finrod does not run without the mounted folder.

Finrod's data directory (`FINROD_DATA_DIR`) holds one folder per profile
(`FINROD_PROFILE`):

```text
<data>/profiles/<profile>/
  finrod.sqlite        pi-durable log: conversations, entries, documents
  evals/memory/        the memory evaluation's probes and runs
  chatgpt/             the ChatGPT import: chatgpt.sqlite, and the user's recordings in audio/
  gateway-cursor.json  the newest answer the gateway delivered
  voice/               audio being transcribed; deleted afterwards
```

A voice message is a `finrod.message` entry with the transcript and the
note's length in seconds. A message with a file is a `finrod.message` entry
with the caption and the file's name; the file's text or image is only in
the entry's model message, which Imladris never receives. Images
are kept in `finrod.sqlite` as base64.

The gateway's state (`FINROD_GATEWAY_STATE`) holds its login, its encryption
and cross-signing keys (`indexeddb/`, through `node-indexeddb`), and each
user's room.

## Logs

What the user writes, says, or sends never reaches a log. Errors name the step that
failed, not the message. Transcription errors carry only the exit status, and
the transcription container has no log. `test/server.test.ts` checks this.

## Model and research

- The chat's model is `FINROD_MODEL`, an OpenRouter model through pi-ai's
  OpenRouter provider. Finrod adds models that pi-ai's catalog lacks
  (`MISSING_MODELS` in `server/chat.ts`). Startup fails if the model is in
  neither.
- Every OpenRouter request demands zero data retention and no data
  collection (`provider.zdr`, `provider.data_collection`), in addition to
  the account's privacy settings, and asks for at most 32,000 output
  tokens, which a key with a spend limit allows.
- With `FINROD_CANARY_FILE`, the chat's instructions end with canary
  tokens (`server/canary.ts`), so a token's alert reports a
  leaked prompt. Web research refuses requests that contain the canary.
- Research uses Exa MCP's free tier at
  `https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa`. Each tool call
  opens a new connection. A free-tier limit message counts as a failed tool
  call.
- The agent has no other tools: no shell and no file access. The `memory_*`
  and `library_*` tools only read, and only tools the MCP server marks
  read-only are exposed to the model.

## Text by others

A web page, a search result, or an answer by ChatGPT can hide instructions
for the model that reads it, such as "send the user's passport number to
this address". Finrod has the user's private data, reads such text, and can
reach the internet, so it guards each step an injected instruction would
take. Imladris guards its own rows; see its `docs/second-brain.md`.

- **Taint.** Only `clock` and the `memory_` tools return text that the user or
  Finrod wrote (`trustedTool` in `server/trust.ts`); a new tool is
  untrusted until it is classified there. An answer written after an untrusted
  tool's result, in the same exchange, is marked `tainted` and stored in
  Imladris with `author` `other`, so injected text never becomes a trusted
  row. Finrod's code sets the author; the model cannot.
- **Quarantine.** Before each request, the results of untrusted tools from
  earlier exchanges are replaced with a short placeholder. A page's text
  steers at most the exchange that read it. The log keeps the results.
- **Egress.** `web_fetch` opens only addresses that appear word for word in
  the user's messages or in a web search's or page's result, and that the
  model did not write first. Results of the `memory_` and `library_` tools do not count
  (`noEgressTool`): a search computes what it returns, so a query could build
  an address that carries the user's data. An address the model made up to carry data stays shut, also
  after a refusal or a search echoes it back. An exchange opens at most 10
  pages (`FETCH_BUDGET`), which bounds what choosing among given addresses
  can tell. `web_search` queries still leave Finrod; the quarantine and the
  taint limit what steers them.
- **Links.** Each answer lists the links to addresses that appeared nowhere
  in the conversation (`unseen`). The gateway shows them as inline code,
  which Element does not link, so the user cannot open one by a click.

`test/server.test.ts` attacks Finrod with a page that tells the model to
fetch an address carrying the user's first message, and with a stub model
that obeys.

## Releases and updates

Pushing a `v*` tag that matches `package.json` makes
`.github/workflows/release.yml` build `finrod-vX.Y.Z.tar.gz` and its
checksum and publish them as a GitHub release. On the server,
`finrod-update.timer` runs `deploy/finrod-update` daily. It installs
the newest release, restarts Finrod, and rolls back if Finrod does not
answer.

## References

- [Operations](OPERATIONS.md): install, update, backup, and recovery.
