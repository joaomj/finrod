# Changelog

This file records user-facing changes.

## [Unreleased]

### Fixed

- Stranger text can no longer steer Finrod to open an invented web address: it now opens only addresses you sent or a web search returned, as promised, instead of any address the model itself wrote.
- Web answers now show their sources again: the collected source links are attached even though a web answer is marked as written by someone else, instead of being silently dropped.

### Removed

- The old pi-based Finrod is gone. The Node gateway and core, the npm build and release archive, the daily release updater, the Synapse/MAS installer, and the speech-to-text container setup are deleted from the repository and the server. The Python Finrod that has run since the 24 December cutover is the only Finrod; deploys are copying its tree to the server and restarting it, and the daily backup now stops `finrod-py` and Tuwunel (not the deleted `finrod.service`) while packing.

### Changed

- Finrod's manner is more fatherly and less dogmatic, in the spirit of Alfred in Nolan's Batman films: it raises a concern once, plainly as its own view rather than settled truth, and then respects the person's decision and helps with it.
- What the model can read (images, PDFs, context window) now comes from the provider's own model list at startup instead of a built-in table in Finrod, so a new model works by configuration alone. Finrod's own spending limits (150,000-token context, 32,000 output tokens, file sizes) are unchanged.
- Finrod chats on OpenCode Go with DeepSeek V4.1 Flash 1214 (`deepseek-v4.1-flash`) at low reasoning effort, instead of OpenRouter with Gemini Helium. Model, endpoint (`FINROD_MODEL_BASE_URL`), and effort (`FINROD_REASONING_EFFORT`) are settings, not code. The key comes from the `api-key` field of the Proton Pass item `finrod-llm-key` as `OPENCODE_GO_API_KEY`. The model reads images but no PDFs, so a PDF attachment is refused instead of answered.

## [0.20.1] - 2026-12-19

### Changed

- Memory is read through a generic MCP client: Finrod discovers the memory server's read tools with `tools/list` and exposes them verbatim, instead of writing SQL against its schema. Discovery retries every minute, so memory tools appear without a restart when the server comes back. This replaces the `sql` tool Imladris removed.

## [0.20.0] - 2026-12-19

### Added

- `FINROD_MODEL=google/gemini-helium` works. pi-ai's model catalog lacks it, so Finrod adds it with OpenRouter's limits and prices. Like every OpenRouter model, it is used only through endpoints that keep no prompts; Google Vertex offers those.

### Removed

- Chatting through the Claude Code login. Finrod chats through OpenRouter only. The settings `FINROD_PROVIDER`, `CLAUDE_DIRECTSDK_COMMAND`, and `DISABLE_AUTOUPDATER` are gone, and `finrod-update` no longer installs Claude Code.

## [0.19.0] - 2026-12-12

### Changed

- Finrod remembers through Imladris: it searches everything you said to it and to ChatGPT there, and is reminded beside each of your messages to look when the past could matter. A new `library` tool also reads what you saved from the web and X; an answer that used it is stored as written by someone else. Finrod's server needs a second Imladris token, read-only with `--reads all`, in the `library` field of the Proton Pass item `imladris-token-finrod`. Fill the field before updating; after `finrod-update`, run `systemctl --user restart finrod-data.service finrod.service` so the token is read, and check that Finrod's log says `library on`.
- Answers that looked up your past are trusted again: what Finrod reads from your own messages no longer marks an answer as written by someone else.

### Removed

- The wiki of notes about you, its weekly recap, and Finrod's own search index. Imladris keeps every message, so nothing you said is lost; old recaps stay in the chat. A message can no longer be forgotten, because Imladris never deletes one. The settings `FINROD_WIKI_PROVIDER`, `FINROD_WIKI_MODEL`, `FINROD_WIKI_IDLE_SECONDS`, `FINROD_WIKI_CLEANUP_SECONDS`, and `FINROD_MEMORY_KEY_FILE` are gone.

## [0.18.0] - 2026-12-12

### Added

- Your ChatGPT history moves into Imladris too, when Finrod has a ChatGPT import: your messages as yours, ChatGPT's answers marked as written by someone else, each with its conversation and title. It is sent once; a restart sends only what Imladris lacks.

### Security

- A web page or other text by strangers can no longer make Finrod send your data out. Finrod opens only web addresses that you sent or that a search returned, at most 10 pages per message, and a link in an answer to an address nobody sent shows as code you cannot click.
- Text by strangers now steers at most the one answer that read it: later messages no longer carry it.
- An answer that Finrod wrote after reading text by strangers is stored in Imladris as written by someone else, so it never enters your trusted memory. Imladris must be updated first, with a read scope and write rules for each token; give Finrod's token `--reads trusted`.

## [0.17.0] - 2026-12-12

### Added

- Finrod copies every message of your conversation to Imladris, your store of what you said and read, when `FINROD_IMLADRIS_URL` and `FINROD_IMLADRIS_TOKEN` are set. The first start sends the whole conversation; after that, each message follows once it is saved, and messages sent while Imladris was unreachable follow when it is back. File contents stay out. On the server, both come from the Proton Pass item `imladris-token-finrod`: grant the agent token that item, install the new `finrod.service`, and restart `finrod-data.service`.

### Fixed

- A Finrod server that fails at every start stops after 5 tries in 10 minutes instead of restarting forever. Install the new `finrod.service` to get this.

## [0.16.3] - 2026-12-12

### Fixed

- Finrod starts again. Claude Code stopped listing the model name `opus`, so Finrod, which used it for wiki updates, failed at every start. Wiki updates now use `claude-opus-5-5` by default; `FINROD_WIKI_MODEL` still overrides it.

## [0.16.2] - 2026-12-03

### Fixed

- Finrod answers in English when you write in Portuguese. In 0.16.1, about a third of such replies still came back in Portuguese. Ask for another language and it answers in that one, without comment.

## [0.16.1] - 2026-12-03

### Changed

- Finrod answers in English, also when you write or speak in Portuguese, unless you ask for another language. The weekly recap and the gateway's notices are in English too.

## [0.16.0] - 2026-12-03

### Added

- Finrod reads the images, PDF files, and text files you send in Element, with your caption. It reads the text of a PDF on the server, so a scanned PDF without text gets a reply that it cannot be read yet. Large photos are scaled down to 2,000 pixels a side before the model sees them. Files stay out of memory: search and the wiki see only your caption and the file's name.
- The conversation the chat model reads stops at 150,000 tokens, set by `FINROD_CONTEXT_TOKENS`. Older messages leave the model's context without a summary, and the model searches them when it needs them. Files and images sent before then are gone from it, so it asks you to send one again.

### Changed

- Finrod talks with you through DeepSeek V4.1 Flash on OpenRouter by default, and keeps updating its wiki through the Claude Code login with Opus. `FINROD_WIKI_PROVIDER` chooses where the wiki runs, apart from the chat's `FINROD_PROVIDER`.
- On the server, the OpenRouter key comes from the Proton Pass item `finrod-llm-key` at start, like the data passphrase, and stays out of `finrod.env`. To move to this version: grant the agent token that item, install the new `finrod.service`, remove `OPENROUTER_API_KEY` and `FINROD_PROVIDER` from `finrod.env`, and restart `finrod-data.service`.
- Finrod sounds like an old friend who looks after you: warm and calm, honest when you are about to make a mistake, and brief. Example replies in its instructions show that voice instead of rules against it, and the em and en dashes models favor reach you as commas and hyphens.

### Fixed

- A request to OpenRouter asks for at most 32,000 output tokens. Before, it asked for the model's whole limit, 393,216 tokens for DeepSeek, which OpenRouter refuses on a key with a spend limit.
- Search, `read_messages`, and the wiki's source check read the whole conversation log. Before, they read only what the model still saw, so they would have lost older messages once the conversation was compacted.

## [0.15.0] - 2026-11-28

### Changed

- The wiki keeps who you are and how you think, and leaves out the logistics of your tasks: purchases, equipment, settings, paperwork, cases, job applications, and the steps and amounts of any task. Search still finds them in your messages. The weekly cleanup removes stored facts of that kind too.
- The wiki keeps only facts that rest on what you wrote. An update can no longer save a fact that cites one of Finrod's answers, one of ChatGPT's answers in the import, or a message that does not exist. A wrong answer or a web page that an answer repeats no longer becomes a fact about you.

## [0.14.0] - 2026-11-28

### Added

- The wiki keeps its history in Git, in the encrypted data folder and never on a remote. Each update and each undo is one commit, and an edit made by hand while Finrod was stopped is committed at the next start. Read it with `git log -p` in the wiki folder; see Operations. Git must be installed.
- A failed daily backup sends a message to Element with the time and the reason. Copy `finrod-backup-failed.service` to the user units with the other backup units.

## [0.13.0] - 2026-11-28

### Added

- A daily backup of the encrypted chats and wiki to Cloud Storage. Each run downloads the new copy and checks that it restores. Set `FINROD_BACKUP_BUCKET` and enable `finrod-backup.timer`; see Operations.

### Fixed

- A correction to the weekly list, such as "remova A2", now changes the right fact when you send it hours or days after the list. Before, the wiki update that read the correction no longer had the list, so it could not tell which fact A2 was.

## [0.12.0] - 2026-11-22

### Changed

- Finrod no longer reports each wiki update. Once a week, after the wiki cleanup, it sends a numbered list of the facts it learned since the last list, such as A1 and A2 for the first page. Reply with a number to correct a fact, such as "remova A2" or "B1: na verdade é ...". The first list holds every fact in the wiki. A 👎 no longer undoes an update.

### Fixed

- Answers reach Element again after a message too large for Matrix. Since 2026-11-20, a large wiki report was refused by the Matrix server and held back every later answer. Finrod now splits a long answer into several messages, and if the Matrix server still refuses a message, Finrod sends a short notice in its place and goes on.

## [0.11.0] - 2026-11-21

### Added

- Every OpenRouter request demands zero data retention and no data collection, whatever the account settings are.
- Canary tokens: set `FINROD_CANARY_FILE` to a file with tokens from canarytokens.org, and every prompt carries them, so their alert reports a leaked prompt. See Canary in `docs/OPERATIONS.md`.

## [0.10.2] - 2026-11-20

### Changed

- `finrod-update` downloads releases from the public repository without a GitHub token. After the server has installed this release, revoke `finrod-github-release-token` on GitHub and delete it from Proton Pass.

## [0.10.1] - 2026-11-20

### Fixed

- Finrod starts after a reboot again, and the daily update runs again. Both failed because systemd did not find `pass-cli` in `~/.local/bin`. Copy `deploy/systemd/finrod-data.service` and `deploy/systemd/finrod-update.service` to `~/.config/systemd/user/` and run `systemctl --user daemon-reload`.

## [0.10.0] - 2026-11-20

### Added

- Finrod searches everything you and it said before, with BM25 ranking: accents do not matter, and `word*` finds other endings. It searches before it answers about something you told it, and it can read the messages around a result.
- Memory is a wiki of Markdown pages: a core page, pages about people and topics, and an index. After the chat has been quiet for 30 minutes (`FINROD_WIKI_IDLE_SECONDS`), Finrod updates the pages from what was said, and each fact names the message it came from. Each message carries only the core page and the index; Finrod opens other pages when it needs them, so a longer memory no longer makes every request longer. The core page holds at most 2,000 characters and the index at most 60 pages.
- Wiki updates run on `FINROD_WIKI_MODEL`, by default Opus with the Claude subscription, while the chat stays on `FINROD_MODEL`.
- Once a week, when the chat is quiet, Finrod checks the whole wiki against the messages it came from, merges repeats, and removes what is no longer true (`FINROD_WIKI_CLEANUP_SECONDS`).
- After each update, Finrod posts the facts it added and removed. A 👎 on that message undoes the update.
- Finrod can use your ChatGPT history once it is imported: search finds what you and ChatGPT said, and the wiki learns from what you wrote there. Deleting the import takes it out again; see [Operations](docs/OPERATIONS.md#chatgpt-import).
- `deploy/chatgpt-import` imports a ChatGPT data export once and transcribes its recordings with the voice transcriber. ChatGPT's saved memories and images are not imported.

### Changed

- Finrod no longer asks to keep each memory with 👍 or 👎. The memories approved before move into the wiki at the first update, and `memories.enc` is renamed `memories.enc.imported`.
- When the core is down, the gateway no longer answers each message with an error. It puts ⏳ on the message, retries it until the core is back, and removes the ⏳ once the core takes it.
- With `FINROD_PROVIDER=claude-directsdk`, `finrod-update` installs the Claude Code version the release was tested with, named in `claude-code-version`, and a rollback goes back to the previous release's version. Claude Code no longer needs to be updated by hand on the server.

## [0.9.1] - 2026-11-11

### Fixed

- After a change of `FINROD_PROVIDER` or `FINROD_MODEL`, Finrod answers in the existing conversation with the new model. Before, every message there failed with no answer.

## [0.9.0] - 2026-11-11

### Added

- Finrod can answer through the Claude subscription instead of OpenRouter. Set `FINROD_PROVIDER=claude-directsdk` after installing Claude Code on the server and logging in; see Claude subscription in `docs/OPERATIONS.md`. OpenRouter stays the default.

### Changed

- The release archive no longer includes the Agent SDK's bundled Claude Code binaries, about 314 MB; Finrod uses the Claude Code installed on the server.

### Upgrade

- A server still on v0.7.0 cannot update itself: its `finrod-update` reads the private releases without a token. Copy `deploy/finrod-update` from this repository to `~/.local/bin/finrod-update` once, then run it.

## [0.8.0] - 2026-11-08

### Changed

- A voice note is transcribed in one request to Finrod. A Finrod restart can no longer lose a note halfway through.

### Removed

- The plain-text memory file from before v0.6.0 is no longer converted at start.

## [0.7.1] - 2026-11-08

### Fixed

- `finrod-update` works with the private repository. It reads a read-only GitHub token from Proton Pass with the server's agent token and downloads the release through the GitHub API.

## [0.7.0] - 2026-11-08

### Changed

- All of Finrod's data, chats included, is in a gocryptfs folder. At each start, Finrod reads the passphrase from Proton Pass with an agent token sealed to the server, and the passphrase is never stored on the server's disk. `deploy/data-encrypt` sets this up once.

### Removed

- `deploy/memory-key`: the memory file's passphrase now comes from Proton Pass too.

## [0.6.0] - 2026-11-08

### Added

- Memory approval in Element. Finrod posts each memory it proposes as a question; react 👍 to keep it or 👎 to discard it.
- Ask Finrod to forget something, and it deletes that memory.

### Changed

- Memories are encrypted on disk with a key derived from your passphrase, which `deploy/memory-key` seals to the server. `FINROD_MEMORY_KEY_FILE` is required.

### Fixed

- `finrod-update` replaces itself with the copy in each new release, so a change to the update steps reaches the server. It also starts an enabled gateway that is not running.

## [0.5.0] - 2026-11-08

### Removed

- The web app. Element is the only way to talk to Finrod. File attachments, votes, search, deletion, and Exa sign-in went with it; research uses Exa's free tier.
- `FINROD_PUBLIC_URL`.

### Changed

- What you write or say never reaches the system log. Errors name the failed step only; the transcription container has no log.
- Every request to Finrod needs `FINROD_GATEWAY_TOKEN`, and Finrod refuses to start without it.
- Voice transcription is part of the release: `deploy/stt/setup` builds the environment and `deploy/stt/transcribe` runs it.

## [0.4.0] - 2026-11-08

### Added

- Chat with Finrod in Element through a self-hosted Matrix server. A gateway signs in as the Finrod account, answers only in a direct room with a known user, and sends text and voice notes to that user's Finrod. Answers return as formatted, end-to-end encrypted messages, and Element shows typing while Finrod works.
- The gateway keeps its device and encryption keys across restarts, so it stays verified and answers messages sent while it was down.
- `FINROD_GATEWAY_TOKEN`: the gateway proves itself with it; without it, Finrod refuses Matrix messages.

## [0.3.0] - 2026-11-01

### Added

- Finrod runs on the home server as one Node service and opens as a web app on the phone, over the tailnet only.
- One continuous stream per profile, with one divider per day, that any tailnet device can reopen. Search opens as a sheet and jumps to the message.
- Restart safety: every message and answer part is saved before it appears; an answer cut off by a restart shows as interrupted.
- Web research through Exa, with the sources collapsed into one line under each answer (“3 páginas”). Optional sign-in to your own Exa account.
- Images, PDFs, and text files in a message, up to 20 MB each. PDF pages without a text layer are named in the message.
- Thumbs up or down on each answer.
- Memory: Finrod proposes a memory when you state a lasting fact. You approve, edit, or delete it in the memory sheet; only approved memories reach the model.
- Voice input: hold the send button to record, with pause, cancel, and chunked upload. The server transcribes locally with faster-whisper while you speak, so the text is ready a few seconds after you stop, and deletes the audio.
- Messages sent while an answer runs wait in a queue that you can withdraw.
- Keyboard handling for the iPhone: the shell follows `visualViewport`, and the header hides while you type.
- Home-screen install on the iPhone, with a manifest and icons.
- Release archives with checksums, a systemd user service, and a daily update check that rolls back if the new release does not answer.

### Changed

- Finrod is now a personal assistant on the home server. The v0.2.0 browser product is retired.
- The conversation list and temporary conversations are gone.

### Removed

- The browser-only app, its local history, export and restore, and the Cloudflare Pages deployment.

### Known limits

- Voice needs `FINROD_TRANSCRIBE_COMMAND`; recording and the keyboard are not yet verified on an iPhone.
- No way yet to forget a single message.
- One profile per server.
- Chats, files, and memories are not encrypted on the server's disk.
- Two end-to-end tests cover chat and restart safety; the phone checks are done by hand.

## [0.2.0] - 2026-10-12

### Added

- Browser-local chat with a dark interface, streamed answers, Markdown, and source links.
- Separate conversations, sequential chat IDs, automatic titles, and local answer feedback.
- IndexedDB history, reopening, earlier browser migration, and all-chat export/restore.
- Direct OpenRouter inference and Exa MCP research without a Finrod conversation backend.
- Optional personal Exa credentials, with independent model and research key controls.
- Visible interruption, storage failures, and protection against simultaneous history writers.

### Changed

- Finrod is now a browser-only AI chat companion distributed as static files.
- Build commands, CI, requirements, architecture, and operations now target browser chat.

### Fixed

- Exa free-limit text now appears as failed research instead of successful activity.
- Configured credential values are redacted from external results and persisted errors.
- A rejected research key remains visible without silent fallback to free access.

### Removed

- Server runtime, bot integration, Linux installer, service template, and server-only dependencies and tests.

### Known limits

- History, saved keys, and backups are not application-encrypted.
- There is no automatic synchronization, voice, imported-source retrieval, or complete execution-log export.
- Full phone acceptance remains open.

## [0.1.0] - 2026-10-10

- Initial release.
