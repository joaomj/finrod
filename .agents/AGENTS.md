# Instructions for agents working on Finrod

Finrod is a personal assistant. The user talks to it in Element (Matrix), by
text and voice. It runs on one server, the mini PC. The repository is
public: `joaomj/finrod`. Keep server names, addresses, and personal details
out of it.

## Git workflow

- Work on `master` only. Do not create branches or pull requests. Commit
  each change to `master` and push it.
- Tag a release at each milestone, when the user asks for one: bump `version`
  in `pyproject.toml`, add a `CHANGELOG.md` entry, then push the tag `vX.Y.Z`.
  There is no release-build workflow; deploying a release is copying the
  tree to the server's `~/finrod-build` (see `docs/OPERATIONS.md`).
- Never commit `PLAN-*.md`. Do not use `git add -A`; name the paths.

## Documentation

- Keep `README.md`, `docs/`, `CHANGELOG.md`, and the comments in `deploy/`
  aligned with the code. Update them in the same commit as the change that
  makes them wrong.
- Before you push a branch, search the docs for every name, path, setting,
  and command that the change touches, and fix each one that is out of date.

## Checks

- `python -m pytest -q` runs the behavior tests in `tests/` (a scripted
  model and fakes; no network, ports, or real data). CI runs the same.
- `tests/smoke_e2e.py` is a manual, env-gated smoke test against a real
  Tuwunel homeserver.
- Each new test must fail on the old code. Show that it does.

## Server (mini PC)

- Connect with `tailscale ssh joao@minipc-linux`. The home folder is
  `/home/joao`. For interactive scripts, give the user
  `tailscale ssh -t joao@minipc-linux /home/joao/<full path>`. A `~` typed
  on the laptop expands to the laptop's home folder.
- The server runs the Python Finrod from `~/finrod-build` (a copy of this
  repository). Deploying is copying the tree there and restarting
  `finrod-py`; there is no release updater.
- User services: `finrod-data` (the gocryptfs mount Finrod and Tuwunel
  store data on), `tuwunel` (the Matrix server), `finrod-py` (Finrod).
  Restarting `finrod-data` means stopping `finrod-py` and `tuwunel` first.
- All data is in `data.crypt`, mounted at `data/`. The passphrase is in
  Proton Pass. The server reads it with the
  agent token `finrod-minipc` (sealed in `pass-token.cred`). The agent token
  sees each item only through an item share. Find the share by the item's
  title; a `pass://minipc/...` reference fails.
- `XDG_RUNTIME_DIR` is not set in a remote `tailscale ssh` command. Use
  `/run/user/$(id -u)`.
- Before you replace, delete, or stop anything on the server, keep a way
  back, and tell the user how long Finrod is down.

## Credentials

### Rules

- Never print, log, or pass a secret as a command argument, and never write
  it to a file in Git. Pipe it, for example to `curl -K -`, or pass it as an
  environment variable.
- To see which fields an item has, read the item as JSON and print only the
  field names. Do not print values.
- The user creates passphrases and tokens in Proton Pass. Do not generate
  them for the user.
- The permission system blocks commands that write `*.env` paths. Ask the
  user to edit those files.

### Items in Proton Pass

List only the items that Finrod's code or tests read. Other items in the
vault stay out of this public file.

All items are in the vault `minipc`. On the laptop, `pass-cli` is logged in
as the user. On the server, only the agent token `finrod-minipc` can read
items, and only the item it has access to.

| Item | Field | Used for | Read by |
|---|---|---|---|
| `finrod-joao-encryption-key` | Custom item, field `secret key` | Passphrase of `data.crypt` (gocryptfs) | `finrod-data-unlock` on the server, at each start of `finrod-data.service` |
| `finrod-llm-key` | field `api-key` | OpenCode Go API key | `finrod-data-unlock` on the server, at each start of `finrod-data.service` (written to the runtime folder as `OPENCODE_GO_API_KEY`) |
| `imladris-token-finrod` | Custom item, fields `password`, `library`, and `URL` | Finrod's Imladris token, its read-only `finrod-library` token, and Imladris's MCP endpoint | `finrod-data-unlock` on the server, at each start of `finrod-data.service` |
| `exa mcp key` | custom fields `API Key`, `Secret`, `Expiry Date`, `Permissions` | Exa API key | Not used: research uses Exa's keyless free tier (`finrod/tools.py`) |

The agent token `finrod-minipc` is a viewer of `finrod-joao-encryption-key`,
`finrod-llm-key`, and `imladris-token-finrod` only, and expires one year after 2026-11-08. It sees each item through an item share, not through the vault,
so scripts find the share by the item's title (see `deploy/data-unlock`).
Renewal steps are in `docs/OPERATIONS.md`.

### Secrets on the server only

These are in `~/.local/share/finrod/` on the mini PC, not in Proton Pass:

- `pass-token.cred`: the agent token, sealed to the server's TPM with
  `systemd-creds`.
- `finrod-py.env`: Finrod's settings (`FINROD_MODEL`, endpoint, users,
  whisper binary paths). No keys: the model and Imladris keys are read
  from Proton Pass at start into the runtime folder.
- `canary` and `canary-manage.json`: the canary tokens that `FINROD_CANARY_FILE`
  in `finrod-py.env` names, and their management links on canarytokens.org.
  Never print the tokens: an agent's model provider would see them, and a
  leak there would look like a leak from Finrod.
- `data/matrix-state.json`: the Matrix bot's login token and sync position.

## Privacy

- Logs hold only status and metadata. Never log user text, speech, or
  transcriptions.

## Voice

- Transcription runs on the mini PC: `ffmpeg` decodes a note and a pinned
  `whisper-cli` binary (small q8_0 model) transcribes it as a subprocess
  per note (`finrod/voice.py`; binary and model paths are settings).

## UI testing

- The UI is Element. To test it, use Pi's browser-use extension, which
  starts a Chrome browser, and take screenshots as proof.

## Prompts

- Keep each prompt in its own file in a separate folder. Never put a prompt
  in the application code.
- Do not use prompts to enforce rules or workflows. Enforce them in code
  (admission gates, egress checks, quarantine in `finrod/`).

## Research

- Use the Exa MCP server for web search and to read websites. Do not use
  curl for that.
