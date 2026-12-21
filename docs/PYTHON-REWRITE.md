# Python rewrite plan

Status: **decided, not started.** Agreed after the pi 1.10 migration was scoped
and the pi-* stack was judged overkill for a chatbot with tools. This document
is the plan to return to; it supersedes the pi 1.10 migration for the Finrod
core (the migration doc `PI-1.10-MIGRATION.md` is deleted by its own plan when
that work lands — see Prerequisites).

## Why

- Finrod is a single-user (potentially few-user) personal chatbot: connect to
  LLM providers, call tools and MCP servers, compact context, remember in
  Imladris, answer in Element. Pi was built for coding agents — forks,
  subagents, child tasks, code mode, file-mutation queues — none of which
  Finrod uses. Its README even warns the pi-durable API is experimental and
  changes without notice; the 1.4.0 → 1.10.0 breakage (Task 2) is that cost
  coming due.
- Simplicity = fewest components **and** fewest concepts to maintain. Every
  dependency must justify itself against the behavior list below. Rent
  protocols (Matrix, PDF, image resize); own the loop.

## Decisions

1. **Language: Python, agent framework: Pydantic AI.** The maintainer is very
   experienced in Python. Go was rejected for this rewrite: under the folded
   architecture there is no small Go slice — Go would mean the whole Finrod
   process written at learning speed, while Pydantic AI deletes the agent
   loop (provider streaming, tool calls) that a Go no-framework version must
   hand-roll. A Go gateway-only slice would resurrect the process boundary
   this plan removes. Go remains attractive for a future self-contained
   project or small utility, not for this rewrite.
2. **Element (the app) is required. No custom UI** will be built or kept.
   Therefore Synapse stays: it is the Matrix server Element talks to.
3. **Target: 2 runtime units** — one Synapse container + one Finrod process
   (Matrix adapter embedded in the core process). Plus internal/platform
   pieces that are not separate Finrod services: the gocryptfs unlock unit,
   the Python STT script invoked as a subprocess, Tailscale, and Imladris
   (kept external for now; folding it in is a later, separate decision).
4. **Drop MAS + its Postgres.** Synapse runs its native password auth.
   Element still password-logs in on non-MAS servers (confirmed for current
   Element X), and the Matrix docs say small admin-provisioned servers do
   not need MAS. Account creation stays administrator-only
   (`enable_registration: false`), done via Synapse's admin mechanisms.
   This needs a one-time surgery (see Migration step 4): MAS owns today's
   passwords/sessions, there is no supported reverse migrator, so each
   user's password is reset in Synapse and every device re-logs in. There
   are only a handful of accounts (owner, any family users, the bot).
5. **Protection layer: plaintext rooms + encrypted volume** (chosen over
   keeping E2EE, because the Python Matrix stack cannot do cross-signing —
   see Risks). Synapse's whole `/data` (config, signing key, SQLite
   database, media store) moves under Finrod's existing gocryptfs volume,
   which is unlocked from Proton Pass at boot by `finrod-data.service`.
   Accepted risk: room content is plaintext to anything running on the
   unlocked host or holding a Synapse account. Mitigations already in
   place: registration closed, Synapse bound to loopback, published only
   via Tailscale Serve, federation off, strong account passwords.
   Consequences to handle explicitly:
   - A **new unencrypted DM room** (encryption state is immutable per
     room). Core-side conversation continuity is unaffected; the core log
     is the source of truth, not Element scrollback.
   - The README's privacy promises must be updated ("messages are
     end-to-end encrypted" goes away; "encrypted on the server's disk"
     becomes literally true for both stores).
   - The gateway/bot state directory, currently
     `~/.local/share/finrod/gateway` (permissions-only, outside the
     encrypted volume), moves under the encrypted data dir.
6. **Drop all `@earendil-works/*` dependencies** (`chord` was one constant;
   `pi-durable` and `pi-ai` are replaced by the Python core; `pi-mcp` is
   replaced by Pydantic AI's MCP client). Do **not** migrate them to 1.10
   first — that would be work thrown away. (Task 2 of
   `PI-1.10-MIGRATION.md` is cancelled by this plan; its Tasks 1/3/4 are
   independent and already done in PR #15.)
7. **Keep commodities:** Synapse (Matrix is a protocol standard), the STT
   script initially, and small single-purpose libraries for PDF text,
   image resize, and Markdown rendering — equivalents, never hand-rolled.

## Behaviors to preserve (the spec)

From `README.md` "What it does" — these are the acceptance criteria, with
the two deliberate changes from Decisions 4–5 noted:

- Answers text messages and voice notes in a direct Element chat; voice
  transcribed on-server. Typing indicator while answering; Markdown answers.
- Reads images, PDFs, and text files sent with a caption. Files are not
  retained; only the caption is kept (and the model's reading of the file).
- Web research tools; memory search over Imladris with the
  trusted-vs-library distinction intact (untrusted text never becomes
  Finrod's own voice); ChatGPT import searchable.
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
  **Changed:** all accounts/devices re-login once (MAS removal).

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
                                       │  │   clock, library (MCP)    │
        finrod-data.service unlocks    │  ├ own SQLite log + audits   │
        gocryptfs before both start    │  └ voice via STT subprocess  │
                                       └──────────────┬───────────────┘
                                                      │ MCP (HTTP)
                                              Imladris (external)
```

Module sketch for the Python process: `config`, `matrix/` (adapter,
Markdown rendering/splitting, media), `core/` (agent loop, per-profile
cores in one process), `store/` (SQLite entries, compaction boundary,
delivery cursor), `tools/` (memory, research, clock), `trust/`
(canary/quarantine, egress rules), `voice/`, `files/`, `imladris/`
(client + mirroring), `chatgpt/` (import reading). One process holds a
core per user profile, selected by room owner as the gateway does today.
A loopback-only HTTP API may remain inside the process for the
backup-notice script and tests; it is no longer a process boundary, and
the gateway token goes away with the seam.

## Migration order (agreed)

0. **Prerequisites:** PR #15 (type fix + CI + Dependabot split) merged;
   master green. Full snapshots of `~/matrix` and Finrod's encrypted data.
1. **Spikes (time-boxed, throwaway):**
   - Synapse without MAS: Element (the versions in use) password-logs in,
     admin-created users, registration off, typing/media/push work.
   - Podman bind-mounting a data dir onto the gocryptfs mount: survives a
     reboot cycle; SQLite reads/writes and locking behave; unlock failure
     leaves services down with a clear unit failure (accepted coupling).
   - nio plaintext bot: unencrypted DM, send/receive, media download and
     upload, timeline pagination for missed-while-down catch-up.
   - Pydantic AI against OpenRouter: streaming, tool calling, MCP tools
     from Imladris/Exa, partial-text events for the typing indicator.
2. **Build the single Python process** behind the existing test suite.
   Keep the TypeScript gateway test's clients (real Synapse, encrypted
   *test users* are the harness's concern, not the gateway's) as the
   reference Element; the behaviors above are the acceptance gate.
   Port Markdown splitting/unseen-link logic and the retry/queue/⏳-mark
   delivery logic as behavior, not line-by-line.
3. **Data migration:** export the full transcript from the pi-durable
   SQLite log into the new entries table, preserving entry order and IDs
   (Imladris items reference message numbers — IDs must not change),
   requestId dedupe state as far as needed, and the gateway ack cursor.
4. **Synapse surgery (maintenance window):** stop matrix units; remove
   the `matrix_authentication_service` block; enable native password auth
   with registration off; reset passwords for all accounts including the
   bot; start Synapse alone; verify logins. Remove MAS/Postgres units and
   the MAS Tailscale Serve paths; rewrite `deploy/matrix-install.sh`
   accordingly (Synapse-native account creation, no `mas-cli`).
5. **Move Synapse `/data`** under the gocryptfs volume; make
   `matrix-synapse` require/after `finrod-data.service`; move bot state
   under the same volume. Reboot test end-to-end.
6. **Cutover:** create the new unencrypted DM room; point the bot at it;
   verify each README behavior (text, voice, image, PDF, unreadable-file
   replies, missed-while-down, restart-mid-answer, stranger invite
   ignored). Old encrypted room is left unread in Element; the core log
   is continuity.
7. **Decommission & document:** remove old TS gateway/core units and
   containers; update `README.md` (privacy section), `docs/ARCHITECTURE.md`,
   `docs/OPERATIONS.md`, and the systemd units to the 2-unit shape.

## Risks and open points

- **nio is the weak link.** Response-objects-instead-of-exceptions API,
  and its E2EE stack just switched libolm→vodozemac with the merging PR
  warning "don't test with real accounts yet." The plaintext decision
  sidesteps E2EE entirely, but verify media/timeline behavior in the
  spike; mautrix-python is the fallback if nio disappoints.
- **Markdown equivalence.** The unseen-link neutralization and
  size-splitting were tuned against markdown-it + Element's renderer.
  A Python renderer (e.g. mistune) will differ in details; behavior
  (safe links, readable parts, intact code fences) is the criterion,
  covered by tests.
- **Pydantic AI churn.** Pin the version; keep usage thin (agent, tools,
  MCP toolsets, streaming events) so future upgrades stay boring. We are
  trading pi's experimental churn for a mature project's — still a trade
  to watch, per-PR in CI.
- **Token counting for compaction.** Today pi-durable does the accounting
  (with a `reserveTokens` override hack in `server/chat.ts`). The Python
  core must count/estimate context tokens well enough to trigger at
  150k; provider-reported usage per turn is the available signal.
- **Multi-profile in one process.** The current design runs one core
  process per profile. The folded design holds all profiles in-process;
  acceptable for a personal server, but keep per-profile data dirs and
  config strictly separate.
- **Failure isolation is given up.** A Matrix sync storm can stall the
  agent and vice versa; a core update drops the Matrix connection. This
  is the accepted cost of one process.
- **If the native-auth spike fails** (an Element version refuses legacy
  login), MAS stays and only the process fold + plaintext/encryption
  decisions proceed; revisit MAS removal later. The plan degrades
  gracefully — nothing else depends on it.

## Rejected alternatives (recorded so they stay rejected)

- Migrate pi-* to 1.10 and keep the runtime (Task 2 as written).
- Go for Finrod (whole-app or gateway-only) — see Decision 1.
- Keep E2EE in Python (nio has no cross-signing; spec v1.18 clients
  should not share room keys with non-cross-signed devices).
- Keep E2EE + encrypted volume both (paying for two protection layers).
- Drop Matrix/Element for a custom web UI (Element is required).
- Hosted Matrix (matrix.org) to delete the Synapse container — trades a
  container for the server holding your chats; against the privacy model.
- LangGraph/Agno/OpenAI Agents SDK as the core — each reintroduces a
  platform-shaped runtime larger than the problem, or an OpenAI-centered
  one. Pydantic AI is the thin option that fits.

## Done criteria

- [ ] Spikes passed (native auth, gocryptfs+Podman, nio plaintext, Pydantic AI)
- [ ] One Finrod process replaces gateway + core(s); tests green incl.
      real-Synapse gateway test against the new process
- [ ] Transcript migrated with entry IDs preserved
- [ ] MAS + Postgres decommissioned; Synapse native auth only
- [ ] Synapse `/data` and bot state inside the gocryptfs volume; reboot
      and unlock-failure behavior verified
- [ ] New unencrypted DM room in service; full behavior checklist verified
- [ ] README/ARCHITECTURE/OPERATIONS updated; old units removed
