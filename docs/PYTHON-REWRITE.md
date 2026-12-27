# Python rewrite plan

Status: **Complete.** Steps 0-4 were executed in the 2026-12-24 cutover
window (see "Step 4" below, including the reboot gate), and Step 5
(decommission and document) landed with the removal of the pi-based
TypeScript Finrod from the repository and the server. The Python Finrod
in `finrod/` is the production Finrod; this document is kept as the record
of the plan and the spike findings behind it. It supersedes the pi 1.10
migration, which was scoped and rejected: the pi-* stack was judged
overkill for a chatbot with tools.

## Why

- Finrod is a single-user (potentially few-user) personal chatbot: connect to
  LLM providers, call tools and MCP servers, compact context, remember in
  Imladris, answer in Element. Pi was built for coding agents — forks,
  subagents, child tasks, code mode, file-mutation queues — none of which
  Finrod uses. Its README even warns the pi-durable API is experimental and
  changes without notice; the 1.4.0 → 1.10.0 breakage is that cost coming due.
- Simplicity = fewest components **and** fewest concepts to maintain. Every
  dependency must justify itself against the behavior list below. Rent
  protocols (Matrix, PDF, image resize); own the loop.
- The rewrite also **deletes boundaries the port would otherwise carry over**:
  the gateway/core HTTP seam, the per-note STT container, dynamic-discovery
  machinery forced by pi-durable's registry, and log-replay reconstruction of
  conversation state. Preserving a behavior never means preserving the
  mechanism that implemented it under pi.

## Decisions

1. **Language: Python, agent framework: Pydantic AI — used thinly.** The
   maintainer is very experienced in Python. Go was rejected: under the folded
   architecture there is no small Go slice — Go would mean the whole Finrod
   process written at learning speed, while Pydantic AI deletes the agent
   loop (provider streaming, tool calls) a Go no-framework version must
   hand-roll. A Go gateway-only slice would resurrect the process boundary
   this plan removes. Use Pydantic AI for the agent loop, tools, history, and
   streaming events only — not its logfire/evals/platform surface. Pin the
   version.
2. **Element (the app) is required. No custom UI** will be built or kept.
   Therefore a Matrix server stays: it is what Element talks to.
3. **Target: 2 runtime units** — one homeserver (Synapse container, or
   the Tuwunel binary if its spike passes, Decision 14) + one Finrod
   process (Matrix adapter embedded in the core process). Plus platform
   pieces that are not Finrod services: the gocryptfs unlock unit and
   Tailscale.
   Everything else folds in or stays a genuinely separate product:
   - **Voice transcription: whisper.cpp as a subprocess per note.**
     `ffmpeg` decodes the note to 16 kHz mono WAV and `whisper-cli`
     transcribes it, one subprocess per voice note (the step-1 voice
     spike measures model-reload latency on short notes; the
     managed-server shape is the fallback if reload hurts). This deletes the per-note
     Podman container, the STT venv/setup script, and the whole
     faster-whisper pip chain (ctranslate2, PyAV, tokenizers,
     onnxruntime, huggingface-hub, numpy), and the unused `--from`
     partial-transcription path. Accepted cost: a system `ffmpeg` and a
     pinned `whisper-cli` binary + model file (small, ~466 MiB) become
     deployment artifacts. Gain over in-process: a native whisper crash
     fails one note, not the process; the no-transcript-in-logs rule is
     enforced by capturing subprocess stdout and never logging it (or
     the audio path's contents) rather than by `--log-driver none`.
   - **Imladris stays an external product, reached over MCP** (Decision 9).

   One environment file is the config — no separate gateway env, no gateway
   token, no port, because there is no internal HTTP API (Decision 8). One
   deployed profile today, so the env *is* the profile: no profile registry
   layer. A core object per known Matrix user (today: one) is enough if a
   second user arrives.
4. **Fresh homeserver database instead of in-place MAS surgery.** The
   homeserver runs native
   password auth (registration off, admin-created accounts); MAS and its
   Postgres are dropped by *not migrating the database*, not by removing MAS
   from a live one. The plan already abandons the encrypted room, resets
   every password, and forces re-login — and the core log, not Element
   scrollback, is the source of truth. So the most delicate step of the
   in-place plan (reverse-migrating a MAS-owned database) buys back almost
   nothing it values: old-room media is encrypted blobs a plaintext bot
   cannot use, files are not retained by design, and server-side account
   data (push rules, preferences) is regenerable. Accepted loss, stated
   plainly: old rooms' history/media in Element, and every device re-logs
   in once. The old `/data` is snapshotted before the window, so the fresh
   start is reversible.
5. **Protection layer: plaintext rooms + encrypted volume** (chosen over
   keeping E2EE, because no Python Matrix client offers cross-signing —
   see Risks). The fresh homeserver `/data` (config, signing key, database,
   media store) lives on Finrod's gocryptfs volume from the start —
   no later move step — unlocked from Proton Pass at boot by
   `finrod-data.service`, which the homeserver requires/after. The bot
   needs no
   separate state directory beyond its sync store inside the same volume.
   Accepted risk: room content is plaintext to anything running on the
   unlocked host or holding a homeserver account. Mitigations already in
   place: registration closed, the homeserver bound to loopback, published
   only via Tailscale Serve, federation off, strong account passwords.
   One consequence to verify in the spike, on either homeserver: with
   plaintext rooms the push gateway (matrix.org, for iPhone notifications)
   may receive notification content beyond the event IDs it sees today
   from encrypted rooms.
   Consequences: a **new unencrypted DM room** (encryption state is immutable
   per room); the README's privacy promises updated ("messages are
   end-to-end encrypted" goes away; "encrypted on the server's disk" becomes
   literally true for both stores); core-side continuity is unaffected.
6. **Drop all `@earendil-works/*` dependencies** (`chord` was one constant;
   `pi-durable` and `pi-ai` are replaced by the Python core; `pi-mcp` is
   replaced by Pydantic AI's MCP support). Do **not** migrate them to 1.10
   first — that would be work thrown away.
7. **Keep commodities, never hand-rolled:** the homeserver, whichever
   the spike chooses (Decision 14; Matrix is a protocol standard),
   Pillow for image resize, and a Markdown renderer
   (e.g. mistune for the HTML Element renders; behavior, not
   markdown-it byte-equivalence, is the criterion). One deliberate
   exception: the **Matrix client is hand-rolled over httpx** — no nio,
   no mautrix-python. Plaintext removes the only reason to pay for those
   libraries (their E2EE stacks and dependency trees), and the used
   surface is ~8 client API calls (login, sync, join, send, typing,
   media download, redact, joined members). No PDF library:
   PDFs are native pass-through only (Decision 11).
8. **No internal HTTP API.** The folded process calls the core directly.
   The two current HTTP consumers become CLI subcommands in the same
   package, used by the existing shell/systemd scripts:
   - `finrod notice "..."` — the backup-failure notice (replaces
     `POST /api/notices` + token + retry loop).
   - `finrod health` — the update script's rollback probe (replaces polling
     `/api/stream` with the gateway token).
   Tests drive the core and a fake Matrix adapter directly; no SSE, no
   base64-over-HTTP for voice/files, no `FINROD_GATEWAY_TOKEN`,
   `FINROD_PORT`, or ack-cursor file. Delivery idempotence comes from the
   protocol: dedupe inbound by Matrix `event_id` (unique column) and send
   answers with a deterministic transaction id per part so a resend after a
   crash is deduped by the homeserver (the hand-rolled client picks the
   txn id, so this is guaranteed by construction, not a library feature;
   the `delivered` column remains as belt-and-braces). Missed-while-down
   comes from the client's persisted sync token — not a port of
   `rooms.json` seen-timestamps plus a startup scrollback loop.
9. **Imladris is a separate product; Finrod stays a generic MCP client.**
   No coupling beyond the MCP contract: Finrod discovers whatever read
   tools the configured store advertises (by its `readOnlyHint`
   annotation), finds the batch-append tool by its advertised
   idempotence/shape, and knows neither Imladris's tool names nor its
   storage — exactly as today, so the store can rename tools or Finrod can
   point at another MCP store. The trusted-vs-library distinction remains
   two tokens scoped by the server, exposed under `memory_`/`library_`
   prefixes Finrod owns. What simplifies is only the lifecycle pi-durable
   forced (a live registry with per-minute rediscovery and signature
   diffing): build/refresh the toolset per run, retry on the next run if
   the server was down, keep a persistent client instead of a fresh
   connection per call. Same stance for Exa: Finrod's own `web_search` /
   `web_fetch` tools wrap Exa's MCP server (egress checks stay in
   Finrod); no switch to a vendor REST API and its key.
10. **Store: one messages table, derived state written at commit.**
    Columns: preserved entry `id`, role, timestamps, text, voice seconds,
    file name, and the flags today's `Transcript` reconstructs by replaying
    the log — `tainted`, `unseen`, `sources` — stamped when the exchange
    commits, plus `event_id` (inbound dedupe), `delivered`, and
    `mirrored` (the Imladris outbox watermark, replacing the separate
    mirror-state file; appends stay idempotent server-side). Tool calls and
    results exist only in the live run's history; quarantine (replace
    untrusted results from earlier exchanges with a placeholder) and egress
    (seen-address set + fetch budget) live in run-scoped state passed via
    agent deps, not in a `callId` lookup against a replayed transcript.
    Token counting for compaction uses provider-reported usage from the
    last turn: when over the cap (150k default), the boundary advances to
    the latest user message behind a pointer — a hard rule, no background
    pre-compaction, no "keep newest 20k" tuning, no tokenizer dependency.
11. **PDFs: native pass-through only.** Send the file as
    `BinaryContent(application/pdf)` to a model with native PDF input,
    with OpenRouter's `native` file-parser engine pinned. That is the
    whole design — deliberately no other paths:
    - No OpenRouter server-side parsing and no OCR engines (Mistral,
      Cloudflare, …): no per-page OCR billing on every turn the PDF stays
      in context, and no new subprocessors receiving the document. The
      PDF goes only to the zero-retention model provider, as extracted
      text does today.
    - No local text-extraction fallback for non-native models. A model
      without native PDF input refuses PDFs **at admission**, exactly as
      a model without image input refuses images today
      (`readsImages` gate → unreadable-file reply in the room). PDF
      support is therefore a model choice, stated at config time.
    - Capability is enforced, not assumed: Pydantic AI defaults
      `supports_document_input=True` on OpenRouter *because* OpenRouter
      will parse server-side — that default must be overridden per model,
      and the `native` engine pin makes OpenRouter reject non-native
      models rather than silently parse. The spike verifies both.
    - Scanned PDFs become readable on native models (a roadmap item
      anyway); today's “has no text” refusal goes away for them.
    - Remaining limits are the existing ones, minus the old 100k-char
      extraction cap: byte-size admission limit, and the 150k context cap
      (provider usage after the first turn drives compaction). A corrupt
      PDF is rejected by the provider on its first turn; that failure
      surfaces as the unreadable-file reply and the blob is not committed
      to history, so it cannot poison later turns. The PDF blob is stored
      only until it leaves context at the compaction boundary.
12. **Not ported:** the ChatGPT-import mirroring module (verify the mirror
    watermark is complete during migration; the import stays a standalone
    script and its SQLite an archive Finrod no longer reads), the canary
    feature (not in the behaviors list; re-add later if wanted), the
    `finrod.notice`/`finrod.recap` entry kinds (exported as plain assistant
    rows), the pi-era compaction tunings, and the gateway's ⏳ retry
    reaction (an artifact of the two-process split: folded, core-down
    means process-down, so nothing is left to mark).
13. **Deployment shrinks with no Node build.** Release = source tarball;
    `finrod-update` creates/updates the venv only when dependencies change,
    flips `current`, restarts, and probes with `finrod health`. The
    esbuild bundle, `npm ci` in the tarball, and the manual Node install go
    away. Backup coverage is unchanged in kind — the encrypted folder now
    also holds the homeserver `/data`.
14. **Homeserver: Tuwunel (decided 2026-12-24; spike was validation, not a
    comparison).** The maintainer chose Tuwunel outright, so no Synapse
    candidate was run. The spike checked whether Tuwunel works for this
    deployment (see Spike findings); it passed every gate tested on the
    server. Synapse remains the fallback only if a deferred gate (reboot/
    unlock at cutover) fails.
    Tuwunel is a single-binary Rust homeserver (successor to conduwuit,
    Apache-2.0, staffed development) with an embedded RocksDB database,
    native password auth, Simplified Sliding Sync (what Element X needs
    on iOS; legacy Element's classic sync also works), Synapse-admin-API
    compatibility, and a built-in OIDC option. What it buys over Synapse
    at this scale is operational, not functional: one binary under
    systemd instead of a Podman container image and generated config,
    one readable config file, far less idle memory/CPU. What it costs:
    a younger server that Element's own testing reaches second, config
    that has changed between releases, a RocksDB store less forgiving to
    copy live than one SQLite file, and a one-way door — there is no
    Tuwunel→Synapse migration path (nor Synapse→Tuwunel). The fresh
    database (Decision 4) makes switching free exactly once, now.
    The step-1 deployment spike runs one candidate against a fixed
    pass/fail checklist (below); the loser is not carried forward.
    Dendrite is excluded without a spike: maintenance mode, and no
    Simplified Sliding Sync means Element X cannot connect.

## Behaviors to preserve (the spec)

From `README.md` "What it does" — these are the acceptance criteria, with
the deliberate changes from Decisions 4–5 noted:

- Answers text messages and voice notes in a direct Element chat; voice
  transcribed on-server. Typing indicator while answering; Markdown answers.
- Reads images, PDFs, and text files sent with a caption (PDFs only on
  models with native PDF input; other models refuse them at admission).
  Files are not retained beyond the exchange's context; only the caption
  is kept (and the model's reading of the file).
- Web research tools; memory search over Imladris with the
  trusted-vs-library distinction intact (untrusted text never becomes
  Finrod's own voice); ChatGPT import searchable *in Imladris* (Decision 12).
- Context capped at 150k tokens (or the configured limit): older messages
  leave the model's context behind a pointer, remain in the full log, and
  are findable via `memory`. Compaction is a pointer, not a summary.
- A restart loses no saved message; answers sent while down are delivered
  once; an answer interrupted by a restart shows as interrupted.
- Invite gating: the bot joins only 1:1 rooms with known users; answers
  are held if a room stops being a direct room. Unseen-link neutralization
  in delivered Markdown. Messages never reach logs.
- **Changed:** rooms are no longer end-to-end encrypted; the homeserver's
  database/media are plaintext at rest only inside the encrypted volume.
  **Changed:** fresh homeserver database — all accounts/devices re-login
  once, old room history/media in Element is not carried over
  (snapshotted, not migrated).

## Target architecture

```
Element (phone/desktop)
        │  Matrix over Tailscale Serve :8448
        ▼
┌─────────────────────────────┐        ┌──────────────────────────────┐
│ Homeserver (Synapse cont.   │  bot   │ Finrod process (Python)      │
│ or Tuwunel binary; native   │◄──────►│  ├ matrix adapter (hand-     │
│ auth, no MAS/PG, /data on   │ client │  │   rolled, over httpx)      │
│ gocryptfs volume)           │        │  ├ agent core (Pydantic AI)  │
└─────────────────────────────┘        │  ├ tools: memory, research,  │
                                       │  │   clock (MCP servers are  │
        finrod-data.service unlocks    │  │   external products)      │
        gocryptfs before both start    │  ├ own SQLite log + audits   │
                                       │  └ voice: whisper.cpp        │
                                       │      subprocess per note     │
                                       └──────────────┬───────────────┘
                                                      │ MCP (HTTP)
                                              Imladris (external)
```

One core object per known Matrix user, routed by the bot exactly as the
gateway does today; per-user data stays in that user's profile directory
under the data dir. The backup-failure notice and update health probe are
CLI subcommands, not an API.

## Migration order

0. **Snapshots & verification:** full snapshots of `~/matrix` and Finrod's
   encrypted data; confirm the Imladris mirror watermark covers the full
   transcript and the ChatGPT import (Decision 12 depends on it).
1. **Three spikes (time-boxed):**
   - *Deployment (Decision 14 — Synapse vs Tuwunel, same checklist):*
     fresh homeserver with native auth on the gocryptfs volume —
     Element (versions in use, incl. iOS) password-logs in, admin-created
     users, registration off, typing/media/thumbnails work, and **push
     notifications arrive on a real iPhone with the app closed**
     (matrix.org gateway; badge counts correct; note what notification
     content the gateway receives from plaintext rooms); survives a
     reboot cycle on the encrypted volume with the database intact
     (SQLite locking for Synapse, RocksDB integrity for Tuwunel);
     backup→restore of the stopped data directory verified; unlock
     failure leaves both units down with a clear failure (accepted
     coupling). *If native password login fails on an Element version in
     use, MAS stays (Synapse only) and the process fold + plaintext
     decisions proceed.*
   - *Voice:* whisper.cpp subprocess per note vs the current
     faster-whisper, over the ChatGPT-import recordings corpus on the
     server — transcript agreement at the `small` size (quantized
     q8_0/q5_0 vs int8), seconds per minute of audio on the server CPU,
     peak RSS, and model-reload latency per short note. Reload pain
     promotes the managed `whisper-server` subprocess shape.
   - *Vertical slice (becomes the new process skeleton):* hand-rolled
     Matrix client plaintext DM (send/receive, media, persisted sync
     token for catch-up, deterministic send txn id) → Pydantic AI
     against OpenRouter (streaming /
     typing, tool calling, generic MCP discovery against Imladris and Exa)
     → reply in Element. Includes the PDF spike: verify the `native`
     engine pin and per-model `supports_document_input` override (Decision
     11), the admission refusal on a non-native model, and multi-turn
     token cost of a resent PDF.
2. **Build the single Python process** to the behaviors above, behind
   ported behavior tests: `server.test.ts` scenarios become direct core
   calls with a fake model; gateway behaviors (invite gating, delivery,
   Markdown splitting/unseen links) port as behavior against a fake
   Matrix adapter. One real-homeserver smoke test (against whichever
   server the spike chose) replaces the encrypted-test-user harness.
3. **Data migration:** export messages from the pi-durable SQLite log into
   the new table — messages only, entry IDs and order preserved (Imladris
   items reference message numbers), notices/recaps as assistant rows,
   derived flags (`tainted`/`unseen`/`sources`) carried over. No requestId
   registry, cursor file, or mirror-state file: `event_id`, `delivered`,
   and `mirrored` columns take their place.
4. **One maintenance window:** stop the old Finrod units; remove MAS/
   Postgres units and the MAS Tailscale Serve paths; start the fresh
   homeserver (native auth, registration off, `/data` on the volume)
   with recreated accounts; rewrite `deploy/matrix-install.sh`
   accordingly (for Synapse: generate config, Synapse-native account
   creation, no `mas-cli`; for Tuwunel: one TOML config and a binary
   unit, no container);
   create the new unencrypted DM room; start the Python bot; verify each
   behavior (text, voice, image, PDF, unreadable-file replies,
   missed-while-down, restart-mid-answer, stranger invite ignored).
   Rollback during the window: restore the snapshot and the old units.
5. **Decommission & document:** remove old TS gateway/core units,
   containers, STT container setup, and release-build machinery; update
   `README.md` (privacy section), `docs/ARCHITECTURE.md`,
   `docs/OPERATIONS.md`, and the systemd units to the 2-unit shape.

## Spike findings

### Step 0 — snapshots & mirror verification (2026-12-24)

- Fresh manual backups taken and verified in the daily Cloud Storage
  bucket: Finrod's `data.crypt` (restore check: 4 databases intact) and
  Imladris's encrypted data (2 databases, 10,255 items). `~/matrix` is
  covered by the mini PC's daily restic backup (Btrfs snapshot of `/home`),
  which succeeded the same morning.
- Imladris mirror verified complete, both by watermark and by row count in
  Imladris itself: Finrod thread 2 has 226 text messages, max ID 3607 =
  watermark 3607, and Imladris holds `finrod` 226 items (max source_id
  3607). The ChatGPT import has 9,341 messages (none empty), max ID 9341 =
  watermark 9341, and Imladris holds `chatgpt` 9,341 items. The trusted
  subset (222 Finrod / 4,419 ChatGPT) reflects tainted/other rows stored
  outside the trusted read scope, as designed.

### Deployment spike — Tuwunel validation (2026-12-24)

Tuwunel v2.1.1 (x86_64-v1 `.zst` binary, SHA256 verified against the
release `SHA256SUMS`) run as a systemd user unit on the mini PC: loopback
only, temporary Tailscale Serve port, `server_name` test name, federation
off, registration off, database inside Finrod's gocryptfs volume.
Production `~/matrix` was not touched. Idle RSS ~93 MiB.

Passed:

- Native password auth; registration off enforced (403). Accounts created
  the production way, via Synapse-admin shared-secret registration
  (`/_synapse/admin/v1/register` HMAC) — the cutover install script can
  rely on this.
- Plaintext DM room create/join/send; typing works.
- Classic `/sync` works (the bot's path). Element X's path also works:
  **simplified sliding sync** at
  `POST /_matrix/client/unstable/org.matrix.simplified_msc3575/sync`,
  with `timeline_limit` **inside each list**, not top-level. The classic
  MSC3575 endpoint and `/v1/sync` are not routed (404).
- Media: upload works; the legacy unauthenticated `/media/v3/` download
  is disabled by default ("Unauthenticated media is disabled").
  Authenticated media works: `/_matrix/client/v1/media/download/...` and
  `/thumbnail/...`. The hand-rolled client must use the v1 paths.
- Restart persistence (accounts, rooms, sessions survive a unit restart)
  and backup→restore: a stopped copy of the RocksDB directory started on
  another port answers `whoami` with a pre-copy token and syncs the same
  room.

Push notifications (plaintext rooms) — the main privacy gate:

- Pusher registration is `POST /_matrix/client/v3/pushers/set` (PUT gets
  405). What the push gateway receives depends only on the pusher's
  `format` (Tuwunel `send.rs`, `route.event_id_only()`):
  - Default format: the gateway receives `content: {body, msgtype}`
    plus sender/room display names — i.e. the message text leaves for
    matrix.org.
  - `data.format = "event_id_only"`: the gateway receives only
    `event_id`, `room_id`, and unread counts. No body, no sender.
- Element X on iOS registers its pusher with **`format: .eventIdOnly`**
  (element-x-ios `NotificationService.swift`, release 26.12.3), so under
  plaintext rooms matrix.org learns no more than it does today from
  encrypted rooms. This was verified by capturing a local pusher payload
  (the spike temporarily set `network.http.ip_range_denylist = []`;
  production keeps the default denylist, which refuses loopback/private
  pusher URLs and does not affect the public matrix.org gateway).

Operational notes:

- Repeated password logins are rate-limited (429, retry after ~4
  minutes). Normal sign-in is unaffected; the cutover script must log in
  once and persist the session, never probe-login.
- Config is the v2 shape: `[global]` with `server_name`,
  `database_path`, `address`, `port`; `[global.federation] enable`;
  `[global.registration] shared_secret_file`;
  `[global.authentication] emergency_password`.
- A real-device Element X sign-in to the spike was deliberately skipped:
  multi-account support in Element X iOS only landed in Dec 2026, and
  older builds are single-account, so testing meant logging the
  maintainer out of the production account. The endpoint Element X
  uses (simplified sliding sync) is verified; device login remains a
  cutover-window check, together with the deferred reboot-on-gocryptfs
  and unlock-failure gates.

### Voice spike — whisper.cpp subprocess (2026-12-24)

Whisper.cpp v1.9.6 `whisper-cli` (built from source, `-march=native`, 4
threads) vs the current faster-whisper `small`/int8 Portuguese pipeline,
over the 6 ChatGPT-import recordings on the server (6 files, 1,117 s
total, m4a decoded to 16 kHz mono WAV with a static ffmpeg 7.0.2).
Reference transcripts are the ones the current pipeline stored at import.
Agreement is measured as word error rate between the two transcripts
(both are the same Whisper `small` model; this measures disagreement
between implementations, not accuracy against a human transcript).

- **small q8_0 (253 MiB model) — adopted.** All 6 files: **5.3%
  disagreement** (5.25% ignoring accents), **341 s wall for 1,117 s of
  audio (~3× realtime)**, peak RSS **650 MiB**.
- **small f16 (466 MiB):** on the 2 longest files, 6.5% disagreement,
  3.1× realtime, 863 MiB peak. Bigger and slower for no agreement gain
  (the int8 reference naturally agrees most with another quantized
  model).
- **small q5_1 (182 MiB): rejected.** First file already showed 9.0%
  disagreement vs q8_0's 5.9% on the same file, and slower wall time
  (80.7 s vs 56.7 s) despite the smaller model. Dominated on every axis
  except disk/RSS.
- **Short-note cold start (5 s clip, q8_0, model loaded per note):
  4.0 s wall**, consistent across 3 runs. The current container pipeline
  measured 4.2–5.8 s on the same clip. Per-note model reload is
  therefore **not a regression** — today also loads the model (and
  starts a container) per note. A managed `whisper-server` would save
  part of those ~4 s and is not worth the extra lifecycle.

Verdict: Decision 3 stands as written — `ffmpeg` decode +
`whisper-cli` subprocess per note, `small` **q8_0**, language `pt`,
stdout captured and never logged. Deployment artifacts to pin:
whisper.cpp v1.9.6 binary (built `-march=native` for the server CPU)
and the q8_0 model file.

### Vertical slice — Matrix client + Pydantic AI + MCP + PDF (2026-12-24)

Code: `spike/vertical-slice/` (`matrix_client.py`, `spike_tests.py`),
run on the mini PC against the Tuwunel spike with no manual steps
(accounts created via the admin API, triggers sent via the API, replies
verified via a second user's sync). Pydantic AI **2.84.0** (to pin in
the production project's dependencies), httpx.

- **Hand-rolled Matrix client: all checks pass.** Login persists
  token/device (no re-login against the rate limiter); sync token is
  saved only after a batch is processed; deterministic send transaction
  IDs dedupe a resend (same txn twice = one timeline event); typing is
  visible to the other user in sync ephemera; authenticated v1 media
  download/thumbnail return the uploaded bytes.
- **Join edge (Decision 8 amendment):** a message sent *before* the bot
  joins never arrives via sync — the token advances past the invite and
  the join. On join (and startup catch-up) the bot must read
  `GET /rooms/{id}/messages` history back and dedupe by `event_id`.
  Verified: a trigger sent before the bot started was caught this way
  and answered once. Steady-state catch-up while down is still just
  the persisted sync token.
- **Crash replay works as designed:** the bot was killed mid-turn
  (before saving token or processed-ID) and on restart replayed the
  same event and answered exactly once — processed IDs are saved only
  after a successful send, and the reply txn ID is deterministic.
- **Streaming:** in 2.84, `agent.run_stream_events()` is an async
  context manager (`async with ... as stream`); final output is taken
  from the result event. Typing on → streamed run → send worked
  end-to-end in Element-facing rooms (verified via API).
- **MCP discovery is generic as Decision 9 requires.** Imladris
  advertises `search_items`, `get_item`, `get_thread`, `list_items`
  (read-only) and `append` (write); the agent called `search_items`
  through `MCPToolset` with no Finrod-side tool names. Exa likewise
  (`web_search_exa` called). The read/write filter reads the tools'
  `readOnlyHint` annotation (FastMCP has renamed the attribute to
  `read_only_hint`; read both). Exa stays wrapped by Finrod's own
  `web_search`/`web_fetch` tools in production, per Decision 9.
- **PDFs (Decision 11), with one correction:** pin the native engine
  via `extra_body` plugins
  (`{"id": "file-parser", "pdf": {"engine": "native"}}`) plus
  zero-retention provider settings. The production model
  (google/gemini-helium) read a test PDF's marker on both turns
  (622 input tokens turn 1; 719 turn 2 — the PDF is resent in history
  and charged again, as expected). A text-only model
  (~deepseek/deepseek-pro-latest) was rejected by the provider (400)
  under the native pin **both** with our profile override and when
  bypassing it — server-side parsing never happens. **Correction:**
  in pydantic-ai 2.84 the `supports_document_input=False` profile
  override alone did not stop the request locally (the rejection
  surfaced as a provider error). Production must therefore gate PDF
  admission in Finrod's own model-capability config (like today's
  `readsImages` gate) *and* keep the native pin — both layers, neither
  trusted alone.

### Step 2 — build the single Python process (2026-12-24)

Built in the repo on `python-rewrite` (`finrod/` package, `pyproject.toml`
with pydantic-ai pinned at 2.84.0):

- `config.py` — one env file, validated at startup: model-capability
  registry (image/PDF support per model; unknown model refused),
  context-token floor, `FINROD_USERS` (`@user:server=profile`),
  canary, Imladris pair, whisper pair. No port, no gateway token.
- `store.py` — one SQLite transcript per profile (WAL, synchronous
  FULL): message numbers are ids in append order; `event_id` unique
  (inbound dedupe), `delivered` (pending sends), `mirrored` (Imladris
  watermark per row), compaction boundary, pending file blobs deleted
  past the cap. Supports Step 3's entry-id-preserving import.
- `core.py` — per-profile exchanges behind a lock: startup recovery
  (unanswered user message → "Interrupted."), history rebuilt from
  the store with tainted answers quarantined (tool name retained),
  the unstored reminder note beside the latest user message,
  capability-gated file admission before commit, PDF provider
  rejection converts to an unreadable-file reply with the blob never
  joining history, compaction by reported usage at
  `FINROD_CONTEXT_TOKENS` (matching TS reserve-token semantics: cap
  moved to the configured token count), mirroring after each commit,
  ChatGPT import, notices.
- `memory_mcp.py` / `tools.py` — generic MCP discovery over
  *persistent* FastMCP clients; read tools exposed as Finrod-owned
  `memory_`/`library_` dynamic tools (advertised JSON schema carried
  via the tool `prepare` hook), write tools never offered to the
  model; append tool found by advertised annotations. Egress
  accounting (`seen`/`written` places with the echo rule), fetch
  budget, canary refusals, sources, unseen links ported from
  `chat.ts`/`tools.ts` — including taint on any untrusted tool and
  the model-written-address echo exclusion.
- `voice.py` — ffmpeg decode + whisper.cpp subprocess per note
  (small q8_0), private temp dir deleted after transcription,
  transcripts never logged.
- `files.py` — image fit ported (Pillow), PDF passed natively with a
  minimal structural check, text extraction capped; admission
  refuses oversize/unsupported/model-cannot before commit.
- `matrix_client.py` / `adapter.py` / `delivery.py` — the gateway's
  replacement: persisted login/sync, invite gating (known join +
  history read-back, strangers left, third-person rooms ignored),
  encrypted-media decryption, plain refusal replies, typing,
  deterministic-txn delivery resumed from `pending_deliveries`,
  markdown rendering with unseen links as code, dash cleanup
  outside code, long-answer splitting with balanced fences, and an
  `event_id_only` pusher to a loopback sink listener
  (`FINROD_PUSH_LISTEN`, default `127.0.0.1:8788`).
- `cli.py` — `finrod serve|notice|health` (notice/health reproduce
  the operator tools without the old kind system).

Tests: 31 behavior tests (`tests/`, scripted FunctionModel + MCP
stand-ins + fake Matrix client) port the `server.test.ts` /
`gateway.test.ts` scenarios — recovery, dedupe, canary, injection
and budget refusals, trusted/tainted memory quarantine, discovery
retry, compaction, mirror-once across outages, ChatGPT authors,
voice labeling, unseen/sources, invite gating, read-back, encrypted
voice, delivery resume, splitting. **Real-homeserver smoke
(`tests/smoke_e2e.py`, manual/env-gated) passed against the Tuwunel
spike with the production model**: invite join, pre-join message
answered via read-back, text roundtrip, adapter restart with
nothing pending or duplicated, `event_id_only` pusher registered,
transcript committed in order. (Smoke accounts are created via the
shared-secret admin register — its body must carry the `password`
field, or the user is created passwordless.)

Step 2 remaining at cutover only: a real-device Element login/push
sanity check (deferred gate, Step 4).

### Step 3 — data migration (2026-12-24)

`finrod migrate --old-db <pi-durable finrod.sqlite> [--profile NAME]`
(`finrod/migrate.py`) replays the TS `Transcript` fold over the old
conversation's entries — including tool-result trust state, voice/file
extras, notice/recap rows, error rows — and writes the new store
with entry ids preserved, rows marked delivered and mirrored, and
the compaction boundary taken from the pi.compaction head.

Dry run on a copy of the production log (inside the encrypted
volume; copy removed after): 358 entries → **226 messages** (111
user, 115 assistant; 20 tainted, 16 with sources, 1 with unseen),
max id **3607** (the Step 0 watermark), boundary 2367 (the
compaction head). Cross-check server-side against Imladris
(library token): the finrod source's item id set and the migrated
non-empty id set are **identical** (226 = 226, no diffs either way).
The real migration runs fresh at cutover so messages sent in the
meantime are included.

### Step 4 — cutover window (2026-12-24, executed; reboot gate pending)

Executed with the operator present. Fresh backup taken first;
old TS Finrod/gateway and Synapse/MAS/Postgres stopped and disabled
(not deleted — rollback intact). Production Tuwunel (2.1.1) started
on loopback :8008 behind the existing Tailscale Serve :8448, so the
Element URL and MXIDs (@marcos/@finrod:bilbobaggins.app) are
unchanged. Both accounts created via shared-secret registration
with passwords piped from Proton Pass (vault `minipc`, items
`finrod-matrix-bot` / `finrod-matrix-marcos` — created by the
operator; the agent token's three existing items were verified
present first: `finrod-llm-key/api-key`, `imladris-token-finrod`
password/library/URL, `finrod-joao-encryption-key/secret key`).
Real migration re-run: 226 messages → transcript.sqlite. Python bot
started under `finrod-py.service` (unlock env via `%t` runtime dir).

Findings during the window:

- **Leftover MAS routes in Tailscale Serve** (`/login`, `/logout`,
  `/refresh` → dead MAS :8090) made Element login fail with 502s
  while direct loopback worked. Removed with
  `tailscale serve --bg --https 8448 --set-path <path> off`;
  login then returned 200. Check `tailscale serve status --json`
  for path handlers whenever decommissioning.
- **No bot pusher.** Tuwunel's SSRF denylist refuses loopback
  pusher URLs, and none is needed: Element X registers its own
  per-device pusher. Push verified on iPhone (notification arrived
  with the app closed; body shown is the device's iOS preview
  setting, fetched by the app after wake — server-side pusher
  format recheck pending a login-throttle cooldown).
- **Login throttling.** Repeated password logins from scripts hit
  Tuwunel `403 M_FORBIDDEN` for >4 minutes. Log in once and persist
  the session (the client does); don't script repeated logins.
- Element 1.12 removed menu sign-out: Settings → Account →
  "Remove this device" (Devices → Current session ⋯ also works).
  Device verification between two new sessions timed out and was
  skipped (iOS identity reset) — harmless for plaintext rooms.
- systemd unit specifier trap: `%u` is the username; runtime dir
  env files need `%t`.

Verified: API text roundtrip, Vivobook + iPhone Element logins,
push delivery, bot answers in the new DM.

**Reboot gate (done 2026-12-24, after one fix).** Operator rebooted
the host (`minipc` is the only sudo account; `joao` has none).
`finrod-data` unlocked unaided and Tuwunel's database opened on
the encrypted volume, but the old **Podman quadlet** units
(`~/.config/containers/systemd/matrix-{synapse,mas,pg}.container`)
are `generated` — `disable` does not apply, and the generator
recreated them at boot: Synapse squatted `127.0.0.1:8008`, Tuwunel
failed to bind, and the bot's login got Synapse's MAS-mode 404
until its systemd start-limit stopped retries. Fix: move the three
`.container` files to `~/.config/containers/systemd.disabled/`
(rollback = move back), `daemon-reload`, start Tuwunel + bot.
Post-fix: both units active, bot syncing with its persisted token,
`matrix-synapse.service` now `not-found`. The generator only sees
files present at boot, so the next reboot stays clean. (Sudo note:
only `minipc@minipc-linux` has sudo.) Merge + release tag after
this gate; Step 5 decommissions the remaining old files.

## Risks and open points

- **Hand-rolled Matrix client.** The ~8-call plaintext surface is ours
  to get right: sync parsing, media download, error shapes, retry on
  429/5xx. Contained by the slice spike against the real homeserver
  (send/receive, media, **persisted sync token**, deterministic txn
  ids). Accepted deliberately over nio/mautrix-python, whose value is
  E2EE machinery plaintext rooms don't use.
- **Fresh-database loss (accepted, Decision 4).** Anything only in the
  old homeserver's database — other rooms, account data, media — does
  not carry over. The snapshot is the mitigation; do not let the window
  start without one.
- **PDFs: native only (Decision 11).** The failure modes of the rejected
  designs — repeated OCR billing, extra subprocessors — are excluded by
  construction. What remains: proving the native-engine pin and the
  capability override actually stop server-side parsing, and accepting
  that a PDF's tokens are charged every turn until it compacts out.
- **Markdown equivalence.** Unseen-link neutralization and size-splitting
  were tuned against markdown-it + Element's renderer. A Python renderer
  will differ in details; behavior (safe links, readable parts, intact
  code fences) is the criterion, covered by tests.
- **Pydantic AI churn.** Pin the version; keep usage thin so upgrades stay
  boring. We are trading pi's experimental churn for a mature project's —
  still a trade to watch, per-PR in CI.
- **STT as a whisper.cpp subprocess.** Model reload per note is the
  known cost (spike-verified; managed `whisper-server` is the fallback).
  `ffmpeg` + the pinned `whisper-cli` binary + the model file are
  release artifacts the update path must carry. Transcription failure
  degrades to the unreadable-file reply for that note, never a dead
  turn. Original speech is decoded transiently and never written to
  logs; subprocess stderr is not logged either (it can echo file paths).
- **Tuwunel, if chosen, is a one-way door (Decision 14).** No migration
  back to Synapse exists; config churn between releases and
  second-to-reach-Element-testing are the standing costs, bought with
  a much smaller operational surface. The spike's iPhone push and
  gocryptfs/RocksDB results are the evidence; without them Synapse
  stays.
- **Generic MCP lifecycle (Decision 9).** Per-run toolset building must
  reproduce today's guarantees: a store down at start gains tools without
  a restart (next run suffices), renamed tools replace the old offer, and
  a failed call surfaces as unavailable-tool output to the model, not a
  dead turn. The slice spike verifies this against Imladris and Exa.
- **Failure isolation is mostly given up.** A Matrix sync storm can
  stall the agent and vice versa; a core update drops the Matrix
  connection. STT is the exception by design (subprocess, Decision 3).
  This is the accepted cost of one process.

## Rejected alternatives (recorded so they stay rejected)

- Migrate pi-* to 1.10 and keep the runtime.
- Go for Finrod (whole-app or gateway-only) — see Decision 1.
- Keep E2EE in Python (no Python client offers cross-signing; spec
  v1.18 clients should not share room keys with non-cross-signed
  devices), and keep E2EE plus the encrypted volume both (paying for
  two protection layers).
- In-place MAS→native-auth surgery on the live Synapse database —
  preserves state the plan elsewhere declares non-authoritative, through
  the riskiest operation in the migration (Decision 4).
- Pinning Imladris tool names/schemas in Finrod — couples two separate
  products; the generic MCP discovery contract stays (Decision 9).
- Keeping an internal HTTP API/sync-token-free catch-up/ack cursor after
  the fold — seam leftovers with in-process and protocol-level
  replacements (Decision 8).
- STT as a Podman container — the container existed because Node
  needed a Python environment; the rewrite is Python and whisper.cpp
  needs no environment at all. A `whisper-cli` subprocess per note is
  the chosen shape instead (Decision 3).
- nio / mautrix-python as the Matrix client — heavyweight, E2EE-oriented
  libraries whose main value plaintext rooms discard (Decision 7).
  Dendrite as the homeserver — maintenance mode, and no Simplified
  Sliding Sync, so Element X cannot connect (Decision 14).
- PDFs via OpenRouter server-side parsing/OCR, or local text extraction
  as a fallback for non-native models — repeated per-turn OCR billing and
  extra subprocessors, or a second code path to own. Native pass-through
  or refusal at admission (Decision 11).
- Drop Matrix/Element for a custom web UI (Element is required).
- Hosted Matrix (matrix.org) to delete the homeserver — trades a
  container for the server holding your chats; against the privacy model.
- LangGraph/Agno/OpenAI Agents SDK as the core — each reintroduces a
  platform-shaped runtime larger than the problem, or an OpenAI-centered
  one. Pydantic AI is the thin option that fits.

## Done criteria

- [ ] Spikes passed (**all done 2026-12-24**, see Spike findings:
      Tuwunel deployment incl. push format, whisper.cpp benchmark,
      vertical slice incl. sync token/txn ids and PDF native-only
      gate. Still deferred to the cutover window: host reboot on
      gocryptfs, unlock-failure behavior, real-device Element login)
- [ ] One Finrod process replaces gateway + core(s); tests green incl.
      real-homeserver smoke test against the new process
- [ ] Transcript migrated with entry IDs preserved; Imladris mirror
      verified complete (incl. ChatGPT import)
- [ ] Fresh homeserver on native auth only; MAS + Postgres decommissioned;
      new unencrypted DM room in service
- [ ] Reboot and unlock-failure behavior verified end-to-end
- [ ] Full behavior checklist verified at cutover
- [ ] README/ARCHITECTURE/OPERATIONS updated; old units, STT container,
      and Node release machinery removed
