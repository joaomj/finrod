# Architecture

Finrod is two Node processes on the home server. You talk to it in Element,
through a Matrix server on the same machine.

- **Finrod** owns the conversation. It runs the model, the tools, and voice
  transcription, and serves an HTTP API on `127.0.0.1`. Every request must
  carry the gateway token.
- **The gateway** is the Matrix bot. It is Finrod's only client: it passes
  each message to Finrod and posts the answers back to the user's room.

Each user gets their own Finrod process, with its own port, data, wiki,
and model key. `FINROD_GATEWAY_USERS` maps each Matrix user to their core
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
| Wiki | The user's notes as Markdown pages, the index, change records and undo; the `read_page`, `write_page`, and `delete_page` tools | `server/wiki.ts` |
| Search | BM25 search over past messages and wiki pages in SQLite FTS5; the `search` and `read_messages` tools | `server/search.ts` |
| Imladris copy | Copy every message of the user's stream and of the ChatGPT import to Imladris, the user's store of what they said and read | `server/imladris.ts` |
| Wiki update | After a quiet period, a separate conversation updates the wiki from the chat and reports the change | `server/dream.ts` |
| Old memories | Read the approved memories of `memories.enc` once, for the first wiki update | `server/memories.ts` |
| ChatGPT import | Read the user's ChatGPT history in `chatgpt/chatgpt.sqlite`, for search and the wiki | `server/chatgpt.ts` |
| Wiki evaluation | Ask the wiki model which of the facts the user labelled after a recap it keeps, and compare | `server/wiki-eval.ts`, `scripts/recap-sources.py` |
| Voice | Audio upload, transcription, audio deletion | `server/voice.ts` |
| Files | Read a sent file into what the model receives: the text of a PDF (`unpdf`) or a text file, or an image scaled to fit (`photon`) | `server/files.ts` |
| Speech to text | faster-whisper in `python:3.12-slim`, its setup and pinned versions | `deploy/stt/` |
| Research | `web_search` and `web_fetch` tools through Exa MCP | `server/research.ts` |
| Trust | Which tools return text by others, the fetch budget, and the quarantine of untrusted results | `server/trust.ts` |
| Prompt | The model's instructions, kept as Markdown and bundled as text by the build | `server/prompts/` |
| Clock | `clock` tool: the current date and time in the server's time zone | `server/clock.ts` |
| Gateway | Matrix sign-in, encryption keys, routing, delivery | `gateway/main.ts` |
| Build | Bundle Finrod, the gateway, and the wiki evaluation into `dist/` | `scripts/build.mjs` |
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
`#N` are no longer shown, and search and `read_messages` find them. The
wiki's pages work the same way: the index is in the instructions, and the
model opens a page when it needs one. Files and images sent before `#N` are
gone from the model.

The log keeps every entry. pi-durable's view of a conversation holds only
the entries after the last compaction, so search, `read_messages`, the
event stream, the gateway's answers, and the wiki updates read the messages
from the whole log (`Conversation.entries`). They read each entry once and
keep the messages in memory.

With `claude-directsdk`, a compaction changes the history, so the Claude
Code session is rebuilt from its text. Images in the kept messages become
`[image]` then, and also when Finrod restarts.

## Memory

Finrod's memory has two layers. The first is the conversation log itself,
which never changes and which the model searches. The second is a wiki of
Markdown pages that Finrod keeps from the log, following the
[LLM wiki pattern](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f). The pages are
`core.md`, with the few facts that matter in almost every conversation, and
pages such as `people/ana.md` and `topics/health.md`. `index.md` lists every
page but the core page with a one-line summary.

- **Search.** `search` ranks past messages and wiki pages with BM25 (SQLite
  FTS5). It folds accents, so `medico` finds "médico", and takes `word*` for
  other endings and `"quotes"` for phrases; there is no stemmer, because
  FTS5's only one is for English. It leaves out the exchange being answered.
  `read_messages` shows the messages around a result. The index is
  `search.sqlite`, derived from the log and the pages: before each search it
  adds the newer messages and reads the pages again. Deleting it rebuilds it.
  Search covers the user's stream, the newest conversation.
- **Imladris.** With `FINROD_IMLADRIS_URL` and `FINROD_IMLADRIS_TOKEN`,
  Finrod copies every message of the user's stream with text to Imladris,
  the user's own store of what they said and read, as items with `source`
  `finrod`, the message number as `source_id`, and the conversation as
  `thread`. At start it asks Imladris for the newest message it holds and
  sends the rest, so the first start sends the whole log; then it sends
  each message once it is committed. A failed send is retried with the
  next message, and every minute. Imladris skips an item it already holds,
  so a resend adds nothing. Files' contents are not sent. The ChatGPT
  import follows the same way, after the stream, with `source` `chatgpt`,
  the `#c` number as `source_id`, the ChatGPT conversation as `thread`, and
  its title as `title`. The user's messages there are `author` `me`;
  ChatGPT's answers are `other`, because neither the user nor Finrod wrote
  them. Empty messages are left out. An answer written after its model read
  text by others is `other` as well; see [Text by others](#text-by-others).
  Finrod's token reads only the rows by `me` and `finrod`, so the newest
  message it finds at start may be older than the newest it sent, and it
  sends a few again, which Imladris skips. Finrod does not read from
  Imladris yet. When it does, it gets two tools: `memory`, with its own
  token, reads only what the user and Finrod wrote, and does not taint an
  answer; `library`, with a second token, reads everything, and does.
- **Reading.** Each message's instructions hold the core page and the index,
  not the other pages. The chat model opens a page with `read_page` when it
  needs one. It cannot change the wiki.
- **Updating.** When the chat has been quiet for `FINROD_WIKI_IDLE_SECONDS`
  (30 minutes by default) and Finrod is not answering, `server/dream.ts`
  starts a separate conversation on `FINROD_WIKI_MODEL`, with the same
  `search` and `read_messages`. Its instructions are the schema in
  `server/prompts/wiki-schema.md`, and its input is the core page, the index,
  and the messages since the last update, each with its entry number. It
  edits pages with `write_page` and `delete_page`. One update reads at most
  about 40,000 characters of conversation; a longer backlog takes several
  updates. `dream.json` keeps how far the wiki has read and the update in
  progress, so a restart resumes that update instead of starting another.
- **Cleanup.** Every `FINROD_WIKI_CLEANUP_SECONDS` (7 days by default),
  when the chat is quiet, one update reads no new messages. Its input starts
  with `server/prompts/wiki-cleanup.md`: read every page, check facts against
  the messages they cite, merge repeats, and remove what is no longer true.
- **Small by construction.** What goes into every message stays bounded:
  `write_page` refuses a core page over 2,000 characters, and a new page once
  the index lists 60. The schema says what the notes are for and what must
  hold, and leaves their organization to the model.
- **Sources.** `write_page` refuses a page in which a line is not a heading
  or a fact as a list item that ends in `(source: ...)`, such as
  `(source: #123)` for entry 123 of the conversation. Each source must be a
  message the user wrote: `#123` in the stream or `chatgpt #c123` in the
  import. A source that is Finrod's answer, ChatGPT's answer, or no message
  is refused, because answers can be wrong or repeat a web page. Memories
  from before the wiki, `memory m-...`, are accepted by their form.
- **Recap.** Updates run silently. After each cleanup, Finrod adds a
  `finrod.recap` entry to the stream: the facts the wiki holds that the last
  recap did not, numbered by page (A1, A2, B1). `recap.json` keeps the facts
  the last recap covered. The entry is an answer that the gateway delivers
  and that the chat model sees, so when the user replies "remova A2", the
  chat confirms, and the next update gets the latest recap with its input
  and changes the page.
- **Notices.** `POST /api/notices` adds a `finrod.notice` entry to the
  stream, which the gateway delivers like an answer. `deploy/backup-failed`
  uses it when the daily backup fails. A repeated request ID adds nothing.
- **Undo.** Each update records every page it touched, before and after, in
  `wiki-changes/<id>.json`. `POST /api/wiki/changes/<id>/undo` puts back each
  page that is still as the update left it; a page changed since keeps the
  newer version.
- **History.** The `wiki/` folder is a Git repository with no remote. Each
  update is one commit, `Update <id>: <what it read>`, with the ID the undo
  takes; each undo is a commit `Undo update <id>`. At start, Finrod commits
  what changed while it was stopped as `Changes made outside Finrod`. Git
  runs without the server's Git settings.
- **Old memories.** Versions before the wiki kept approved memories in
  `memories.enc`, encrypted with a scrypt key of the passphrase in
  `FINROD_MEMORY_KEY_FILE`. The first update takes them in as a source, cited
  as `(source: memory m-...)`, and Finrod then renames the file
  `memories.enc.imported`. A wrong passphrase stops Finrod at startup.
- **ChatGPT import.** `chatgpt/chatgpt.sqlite` holds the user's ChatGPT
  conversations, which a one-off script imported from ChatGPT's data export.
  Finrod only reads it. `search` also finds its messages, numbered `#c123`,
  and `read_chatgpt` shows the messages around one. When Finrod's own
  messages are all read, wiki updates read what the user wrote in ChatGPT,
  never ChatGPT's answers, about 40,000 characters at a time, and cite it as
  `(source: chatgpt #c123)`. `dream.json` keeps how far they have read
  (`chatgptAfter`) and the updates that read it (`chatgptChanges`), so they
  can all be undone. Without the file, the tool, the search results, and
  these updates are gone; see
  [Operations](OPERATIONS.md#chatgpt-import).

## Storage

All of Finrod's data is in a gocryptfs folder. `finrod-data.service` runs
`deploy/data-unlock` before Finrod starts: it reads the passphrase from
Proton Pass with an agent token sealed to the machine (`systemd-creds`),
mounts `data.crypt` on `data`, and leaves the passphrase in the service's
runtime folder, in memory, for `FINROD_MEMORY_KEY_FILE`. The passphrase is
never written to disk. `finrod.service` binds to `finrod-data.service`, so
Finrod does not run without the mounted folder.

Finrod's data directory (`FINROD_DATA_DIR`) holds one folder per profile
(`FINROD_PROFILE`):

```text
<data>/profiles/<profile>/
  finrod.sqlite        pi-durable log: conversations, entries, documents
  wiki/                the user's notes: core.md, index.md, the other pages, and their Git history in .git/
  wiki-changes/        what each wiki update changed, before and after, for undo
  search.sqlite        the search index of messages and pages; derived, safe to delete
  dream.json           how far the wiki has read the conversation and the import; the update in progress
  evals/recaps/        the user's verdicts on past recaps' facts, for the wiki evaluation
  memories.enc         memories from before the wiki, until the first update imports them
  chatgpt/             the ChatGPT import: chatgpt.sqlite, and the user's recordings in audio/
  gateway-cursor.json  the newest answer the gateway delivered
  voice/               audio being transcribed; deleted afterwards
```

A voice message is a `finrod.message` entry with the transcript and the
note's length in seconds. A message with a file is a `finrod.message` entry
with the caption and the file's name; the file's text or image is only in
the entry's model message, which search and the wiki do not read. Images
are kept in `finrod.sqlite` as base64.

The gateway's state (`FINROD_GATEWAY_STATE`) holds its login, its encryption
and cross-signing keys (`indexeddb/`, through `node-indexeddb`), and each
user's room.

## Logs

What the user writes, says, or sends never reaches a log. Errors name the step that
failed, not the message. Transcription errors carry only the exit status, and
the transcription container has no log. `test/server.test.ts` checks this.

## Model and research

- The chat's model is `FINROD_MODEL` from the provider `FINROD_PROVIDER`,
  and wiki updates use `FINROD_WIKI_MODEL` from `FINROD_WIKI_PROVIDER`. Each
  is an OpenRouter model through pi-ai's OpenRouter provider, or a Claude model
  through [pi-claude-directsdk](https://github.com/joaomj/pi-claude-directsdk),
  which runs the Claude Code executable with its login, one process per
  conversation.
  The build bundles pi-claude-directsdk because it ships TypeScript source.
  Startup fails if either model is not in its provider's catalog.
- Every OpenRouter request demands zero data retention and no data
  collection (`provider.zdr`, `provider.data_collection`), in addition to
  the account's privacy settings, and asks for at most 32,000 output
  tokens, which a key with a spend limit allows.
- With `FINROD_CANARY_FILE`, the chat's and the wiki updates' instructions
  end with canary tokens (`server/canary.ts`), so a token's alert reports a
  leaked prompt. Web research refuses requests that contain the canary.
- Research uses Exa MCP's free tier at
  `https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa`. Each tool call
  opens a new connection. A free-tier limit message counts as a failed tool
  call.
- The agent has no other tools: no shell and no file access. The wiki tools
  reach only the wiki's folder.

## Text by others

A web page, a search result, or an answer by ChatGPT can hide instructions
for the model that reads it, such as "send the user's passport number to
this address". Finrod has the user's private data, reads such text, and can
reach the internet, so it guards each step an injected instruction would
take. Imladris guards its own rows; see its `docs/second-brain.md`.

- **Taint.** Only `clock` and `read_page` return text that the user or
  Finrod wrote (`TRUSTED_TOOLS` in `server/trust.ts`); a new tool is
  untrusted until it is added there. An answer written after an untrusted
  tool's result, in the same exchange, is marked `tainted` and stored in
  Imladris with `author` `other`, so injected text never becomes a trusted
  row. Finrod's code sets the author; the model cannot.
- **Quarantine.** Before each request, the results of untrusted tools from
  earlier exchanges are replaced with a short placeholder. A page's text
  steers at most the exchange that read it. The log keeps the results.
- **Egress.** `web_fetch` opens only addresses that appear word for word in
  the user's messages or in a tool's result, and that the model did not
  write first. An address the model made up to carry data stays shut, also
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
