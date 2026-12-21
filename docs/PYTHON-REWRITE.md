# Python rewrite plan

Status: **decided, not started.** Agreed after the pi 1.10 migration was scoped
and the pi-* stack was judged overkill for a chatbot with tools. This document
is the plan to return to; it supersedes the pi 1.10 migration for the Finrod
core.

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
3. **Target: 2 runtime units** — one Synapse container + one Finrod process
   (Matrix adapter embedded in the core process). Plus platform pieces that
   are not Finrod services: the gocryptfs unlock unit and Tailscale.
   Everything else folds in or stays a genuinely separate product:
   - **Voice transcription runs in-process.** faster-whisper joins Finrod's
     own venv; the model loads once and transcription runs off the event
     loop (thread). This deletes the per-note Podman container, the STT
     venv/setup script, the JSON subprocess protocol, the staging directory,
     and the unused `--from` partial-transcription path. Accepted cost: a
     native whisper crash can take the process down (the one-process trade
     already accepted), and the no-transcript-in-logs rule is now enforced
     by code discipline alone instead of `--log-driver none`.
   - **Imladris stays an external product, reached over MCP** (Decision 9).

   One environment file is the config — no separate gateway env, no gateway
   token, no port, because there is no internal HTTP API (Decision 8). One
   deployed profile today, so the env *is* the profile: no profile registry
   layer. A core object per known Matrix user (today: one) is enough if a
   second user arrives.
4. **Fresh Synapse instead of in-place MAS surgery.** Synapse runs native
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
   keeping E2EE, because the Python Matrix stack cannot do cross-signing —
   see Risks). The fresh Synapse `/data` (config, signing key, SQLite
   database, media store) lives on Finrod's gocryptfs volume from the start —
   no later move step — unlocked from Proton Pass at boot by
   `finrod-data.service`, which Synapse requires/after. The bot needs no
   separate state directory beyond its sync store inside the same volume.
   Accepted risk: room content is plaintext to anything running on the
   unlocked host or holding a Synapse account. Mitigations already in place:
   registration closed, Synapse bound to loopback, published only via
   Tailscale Serve, federation off, strong account passwords.
   Consequences: a **new unencrypted DM room** (encryption state is immutable
   per room); the README's privacy promises updated ("messages are
   end-to-end encrypted" goes away; "encrypted on the server's disk" becomes
   literally true for both stores); core-side continuity is unaffected.
6. **Drop all `@earendil-works/*` dependencies** (`chord` was one constant;
   `pi-durable` and `pi-ai` are replaced by the Python core; `pi-mcp` is
   replaced by Pydantic AI's MCP support). Do **not** migrate them to 1.10
   first — that would be work thrown away.
7. **Keep commodities, never hand-rolled:** Synapse (Matrix is a protocol
   standard), Pillow for image resize, and a Markdown renderer
   (e.g. mistune for the HTML Element renders; behavior, not
   markdown-it byte-equivalence, is the criterion). No PDF library:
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
   crash is deduped by Synapse (verify nio exposes txn ids in the spike;
   fallback is a `delivered` column). Missed-while-down comes from nio's
   persisted sync token — not a port of `rooms.json` seen-timestamps plus a
   startup scrollback loop.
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
    rows), and the pi-era compaction tunings.
13. **Deployment shrinks with no Node build.** Release = source tarball;
    `finrod-update` creates/updates the venv only when dependencies change,
    flips `current`, restarts, and probes with `finrod health`. The
    esbuild bundle, `npm ci` in the tarball, and the manual Node install go
    away. Backup coverage is unchanged in kind — the encrypted folder now
    also holds Synapse `/data`.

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
- **Changed:** rooms are no longer end-to-end encrypted; Synapse's
  database/media are plaintext at rest only inside the encrypted volume.
  **Changed:** fresh Synapse database — all accounts/devices re-login once,
  old room history/media in Element is not carried over (snapshotted, not
  migrated).

## Target architecture

```
Element (phone/desktop)
        │  Matrix over Tailscale Serve :8448
        ▼
┌─────────────────────────────┐        ┌──────────────────────────────┐
│ Synapse container (native   │  bot   │ Finrod process (Python)      │
│ auth, no MAS/PG, /data on   │◄──────►│  ├ matrix adapter (nio)      │
│ gocryptfs volume)           │ client │  ├ agent core (Pydantic AI)  │
└─────────────────────────────┘        │  ├ tools: memory, research,  │
                                       │  │   clock (MCP servers are  │
        finrod-data.service unlocks    │  │   external products)      │
        gocryptfs before both start    │  ├ own SQLite log + audits   │
                                       │  └ voice in-process          │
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
1. **Two spikes (time-boxed):**
   - *Deployment:* fresh Synapse with native auth on a Podman bind mount of
     the gocryptfs volume — Element (versions in use) password-logs in,
     admin-created users, registration off, typing/media/push work;
     survives a reboot cycle with SQLite locking correct; unlock failure
     leaves both units down with a clear failure (accepted coupling).
     *If native password login fails on an Element version in use, MAS
     stays and only the process fold + plaintext decisions proceed.*
   - *Vertical slice (becomes the new process skeleton):* nio plaintext DM
     (send/receive, media, persisted sync token for catch-up,
     deterministic send txn id) → Pydantic AI against OpenRouter (streaming /
     typing, tool calling, generic MCP discovery against Imladris and Exa)
     → reply in Element. Includes the PDF spike: verify the `native`
     engine pin and per-model `supports_document_input` override (Decision
     11), the admission refusal on a non-native model, and multi-turn
     token cost of a resent PDF.
2. **Build the single Python process** to the behaviors above, behind
   ported behavior tests: `server.test.ts` scenarios become direct core
   calls with a fake model; gateway behaviors (invite gating, delivery,
   Markdown splitting/unseen links, ⏳ retry marking) port as behavior
   against a fake Matrix adapter. One real-Synapse smoke test replaces the
   encrypted-test-user harness.
3. **Data migration:** export messages from the pi-durable SQLite log into
   the new table — messages only, entry IDs and order preserved (Imladris
   items reference message numbers), notices/recaps as assistant rows,
   derived flags (`tainted`/`unseen`/`sources`) carried over. No requestId
   registry, cursor file, or mirror-state file: `event_id`, `delivered`,
   and `mirrored` columns take their place.
4. **One maintenance window:** stop the old Finrod units; remove MAS/
   Postgres units and the MAS Tailscale Serve paths; start the fresh
   Synapse (native auth, registration off, `/data` on the volume) with
   recreated accounts; rewrite `deploy/matrix-install.sh` accordingly
   (generate config, Synapse-native account creation, no `mas-cli`);
   create the new unencrypted DM room; start the Python bot; verify each
   behavior (text, voice, image, PDF, unreadable-file replies,
   missed-while-down, restart-mid-answer, stranger invite ignored).
   Rollback during the window: restore the snapshot and the old units.
5. **Decommission & document:** remove old TS gateway/core units,
   containers, STT container setup, and release-build machinery; update
   `README.md` (privacy section), `docs/ARCHITECTURE.md`,
   `docs/OPERATIONS.md`, and the systemd units to the 2-unit shape.

## Risks and open points

- **nio is the weak link.** Response-objects-instead-of-exceptions API, and
  its E2EE stack just switched libolm→vodozemac with the merging PR warning
  "don't test with real accounts yet." Plaintext sidesteps E2EE; the slice
  spike must verify media/timeline, **sync-token persistence**, and
  **deterministic transaction ids**. mautrix-python is the fallback.
- **Fresh-database loss (accepted, Decision 4).** Anything only in
  Synapse's old database — other rooms, account data, media — does not
  carry over. The snapshot is the mitigation; do not let the window start
  without one.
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
- **In-process STT.** The Whisper model now shares the process's memory
  (measure RSS on the server) and CPU; run transcription in a thread so a
  long note cannot stall sync. Original speech files are decoded from
  memory and never written except transiently by the decoder.
- **Generic MCP lifecycle (Decision 9).** Per-run toolset building must
  reproduce today's guarantees: a store down at start gains tools without
  a restart (next run suffices), renamed tools replace the old offer, and
  a failed call surfaces as unavailable-tool output to the model, not a
  dead turn. The slice spike verifies this against Imladris and Exa.
- **Failure isolation is given up.** A Matrix sync storm can stall the
  agent and vice versa; a core update drops the Matrix connection. This
  is the accepted cost of one process.

## Rejected alternatives (recorded so they stay rejected)

- Migrate pi-* to 1.10 and keep the runtime.
- Go for Finrod (whole-app or gateway-only) — see Decision 1.
- Keep E2EE in Python (nio has no cross-signing; spec v1.18 clients should
  not share room keys with non-cross-signed devices), and keep E2EE plus
  the encrypted volume both (paying for two protection layers).
- In-place MAS→native-auth surgery on the live Synapse database —
  preserves state the plan elsewhere declares non-authoritative, through
  the riskiest operation in the migration (Decision 4).
- Pinning Imladris tool names/schemas in Finrod — couples two separate
  products; the generic MCP discovery contract stays (Decision 9).
- Keeping an internal HTTP API/sync-token-free catch-up/ack cursor after
  the fold — seam leftovers with in-process and protocol-level
  replacements (Decision 8).
- STT as a subprocess/container in a Python process — the container
  existed because Node needed a Python environment; the rewrite is one
  (Decision 3).
- PDFs via OpenRouter server-side parsing/OCR, or local text extraction
  as a fallback for non-native models — repeated per-turn OCR billing and
  extra subprocessors, or a second code path to own. Native pass-through
  or refusal at admission (Decision 11).
- Drop Matrix/Element for a custom web UI (Element is required).
- Hosted Matrix (matrix.org) to delete the Synapse container — trades a
  container for the server holding your chats; against the privacy model.
- LangGraph/Agno/OpenAI Agents SDK as the core — each reintroduces a
  platform-shaped runtime larger than the problem, or an OpenAI-centered
  one. Pydantic AI is the thin option that fits.

## Done criteria

- [ ] Spikes passed (fresh Synapse on gocryptfs; nio slice incl. sync
      token/txn ids; PDF native-only gate verified)
- [ ] One Finrod process replaces gateway + core(s); tests green incl.
      real-Synapse smoke test against the new process
- [ ] Transcript migrated with entry IDs preserved; Imladris mirror
      verified complete (incl. ChatGPT import)
- [ ] Fresh Synapse on native auth only; MAS + Postgres decommissioned;
      new unencrypted DM room in service
- [ ] Reboot and unlock-failure behavior verified end-to-end
- [ ] Full behavior checklist verified at cutover
- [ ] README/ARCHITECTURE/OPERATIONS updated; old units, STT container,
      and Node release machinery removed
