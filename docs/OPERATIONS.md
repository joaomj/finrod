# Operations

Finrod runs on the home server as systemd user services. You talk to it in
Element, through a Matrix server (Tuwunel) on the same machine. Finrod is
one Python process (`finrod-py.service`) running the tree in
`~/finrod-build`; there is no gateway process and no internal HTTP API.

Three units make up the running system:

- **finrod-data** (`finrod-data.service`): mounts the encrypted data
  folder and reads the secrets Finrod needs from Proton Pass into memory.
- **Tuwunel** (`tuwunel.service`): the Matrix server, on `127.0.0.1:8008`,
  published only over Tailscale Serve. Its database lives inside the
  encrypted data folder.
- **Finrod** (`finrod-py.service`): the Matrix adapter and the
  conversation core in one process. It needs `finrod-data` mounted before
  it starts.

## Privacy of logs

What the user writes or says is kept only in Finrod's conversation storage,
never in the system log. Errors name the step that failed, not the message.
Voice transcription runs as a subprocess whose output is captured and never
logged. A behavior test (`tests/`) fails if a typed message or a transcript,
from a success or a failure, reaches Finrod's output.

## Configuration

Finrod reads its settings from the environment and refuses to start when one
is wrong. The error names the setting and how to fix it. On the server the
settings live in `~/.local/share/finrod/finrod-py.env` (mode `0600`); see
`deploy/finrod-py.env.example`. Secrets are not in that file:
`finrod-data.service` reads them from Proton Pass at start into the runtime
folder (`/run/user/<uid>/finrod/`), and the unit loads them after the
settings file.

| Setting | Required | Default | Meaning |
| --- | --- | --- | --- |
| `OPENCODE_GO_API_KEY` | Yes, to chat | None | OpenCode Go API key. On the server, the `api-key` field of the Proton Pass item `finrod-llm-key`; leave it out of `finrod-py.env` |
| `FINROD_MODEL` | No | `deepseek-v4.1-flash` | Chat model. At startup Finrod reads the provider's model list at `FINROD_MODEL_BASE_URL` and takes what the model can read (images, PDFs, window) from there; a model the provider does not list, or does not describe, is refused at startup |
| `FINROD_MODEL_BASE_URL` | No | `https://opencode.ai/inference/go/openai/v1` | Model endpoint |
| `FINROD_REASONING_EFFORT` | No | `low` | One of `none`, `low`, `medium`, `high`, `xhigh`, `max` |
| `FINROD_CONTEXT_TOKENS` | No | `150000` | Most tokens of conversation the chat model reads, at least 64,000 and at most the model's window. Older messages leave its context, and it finds them with `memory`; see [Architecture](ARCHITECTURE.md#context) |
| `FINROD_USERS` | Yes, to serve | None | Matrix user to profile pairs, such as `@marcos:example.org=default`. Finrod answers only these users, each with its own core and transcript |
| `FINROD_DATA_DIR` | No | `.finrod` | Data directory; the service sets it to the mounted encrypted folder |
| `FINROD_CANARY_FILE` | No | None | File with canary tokens, such as a Canarytokens URL or AWS key. Finrod adds its text to every model's instructions, so an alert from a token reports a leaked prompt; see [Canary](#canary) |
| `FINROD_IMLADRIS_URL` | No | None | Imladris's MCP endpoint, such as `http://<server>:8765/mcp`. With `FINROD_IMLADRIS_TOKEN`, Imladris is Finrod's memory: Finrod copies every message there and reads it back with `memory`; set both or neither. Without them, Finrod remembers only what its context holds. On the server, `finrod-data.service` reads them and the library token from the Proton Pass item `imladris-token-finrod`; leave them out of `finrod-py.env`. See [Architecture](ARCHITECTURE.md#memory) |
| `FINROD_IMLADRIS_TOKEN` | With `FINROD_IMLADRIS_URL` | None | Finrod's Imladris token, with `read` and `write` access, the `trusted` read scope, and the writes it makes, created with `imladris token-add finrod --access read,write --reads trusted --writes finrod:me,finrod:finrod,finrod:other,chatgpt:me,chatgpt:other` |
| `FINROD_IMLADRIS_LIBRARY_TOKEN` | No | None | A read-only Imladris token for the `library` tool, which reads every row, also text by strangers, created with `imladris token-add finrod-library --access read --reads all`. Without it, there is no `library`. On the server, the `library` field of `imladris-token-finrod` |
| `MATRIX_HOMESERVER` | No | `http://127.0.0.1:8018` | Homeserver the bot talks to; on the server, `http://127.0.0.1:8008` |
| `MATRIX_USER` | Yes, to serve | None | The bot's full Matrix user ID, such as `@finrod:example.org` |
| `MATRIX_PASSWORD_FILE` | Yes, to serve | None | File holding the bot's password, mode `0600`. Finrod logs in once and persists the session in `matrix-state.json`; never probe-login: Tuwunel rate-limits repeated password logins |
| `FINROD_WHISPER_CLI` | For voice | None | The `whisper-cli` binary; set it and `FINROD_WHISPER_MODEL` together, or voice is off |
| `FINROD_WHISPER_MODEL` | For voice | None | The Whisper model file (small q8_0) |
| `FINROD_FFMPEG` | No | `ffmpeg` | `ffmpeg` binary used to decode voice notes |
| `FINROD_STT_LANGUAGE` | No | `pt` | Language to transcribe voice notes in |
| `FINROD_TRANSCRIBE_TIMEOUT_MS` | No | `300000` | Transcription timeout per voice note |
| `FINROD_PUSH_LISTEN` | No | off | Loopback `host:port` Finrod listens on for its own `event_id_only` pusher sink. Element registers its own pushers; this is only a local sink |
| `FINROD_BACKUP_BUCKET` | For backups | None | Cloud Storage bucket, as `gs://name`, that `finrod-backup.timer` copies the encrypted data to; see [Backup and restore](#backup-and-restore) |

### Canary

A canary token is a secret that exists only in Finrod's prompts. Anyone who
uses it has read a prompt, so its alert reports a leak at a model provider or
at a hop on the way.

1. Create one or more tokens at `https://canarytokens.org`, for example a web
   bug URL and an AWS API key, with an alert email that you read.
2. Write them to a file on the server, such as
   `~/.local/share/finrod/canary`, with mode 0600. Each token must have at
   least 16 characters and a digit.
3. Add `FINROD_CANARY_FILE=` with the file's full path to `finrod-py.env`, and
   restart Finrod.

Finrod refuses web research whose request contains part of the canary, so
Finrod itself never fires an alert. Treat an alert as a leak: note the time,
check which provider and model served Finrod then, and replace the token. Web
research uses Exa's free tier.

## Layout on the server

```text
~/finrod-build/                      the Finrod tree the service runs (with .venv/)
~/.config/systemd/user/              finrod-py.service, finrod-data.service, tuwunel.service,
                                     finrod-backup.service, finrod-backup.timer,
                                     finrod-backup-failed.service
~/.config/finrod/tuwunel.toml        the homeserver's config
~/.local/bin/finrod-data-unlock      the data-unlock script the unit runs
~/.local/share/finrod/
  finrod-py.env                      Finrod settings, mode 0600 (no keys in it)
  canary                             canary tokens, mode 0600
  pass-token.cred                    the Proton Pass agent token, sealed to this machine
  data.crypt                         the encrypted data folder (all chats, the import, Tuwunel's database)
  data/                              data.crypt mounted here while finrod-data runs
    matrix-state.json                the bot's Matrix login and sync position
    profiles/default/transcript.sqlite
  tuwunel/                           (outside data/) nothing; see data/tuwunel/
```

The encrypted folder holds everything stateful: Finrod's transcripts per
profile and Tuwunel's database (`data/tuwunel/db`) live inside it. Only code
(`~/finrod-build`), settings, and the sealed agent token live outside.

## First install

Prerequisites: Python 3.12 or later on the server, `uv`, `gocryptfs`,
`ffmpeg`, a built `whisper-cli` binary and its model file (see
[Voice](#voice)), Tuwunel (see [Matrix server](#matrix-server)), lingering
enabled for the user (`loginctl enable-linger`), and the
[encrypted data](#encrypted-data) set up.

1. Copy this repository's tree to `~/finrod-build` and create the
   environment: `uv sync` (or `python3 -m venv .venv && .venv/bin/pip install .`).
2. Copy `deploy/data-unlock` to `~/.local/bin/finrod-data-unlock` and make it
   executable, and copy the files in `deploy/systemd/` to
   `~/.config/systemd/user/`.
3. Write `finrod-py.env` from `deploy/finrod-py.env.example` with the paths
   on this server (data dir, users, bot user and password file, whisper
   binary and model), mode `0600`. The keys come from Proton Pass at start;
   do not put them in the file.
4. Set up [encrypted data](#encrypted-data), with `deploy/data-encrypt`.
5. Run `systemctl --user daemon-reload` and
   `systemctl --user enable finrod-py.service tuwunel.service finrod-backup.timer`.
6. Start in order: `finrod-data.service`, then `tuwunel.service`, then
   `finrod-py.service` (see [Matrix server](#matrix-server) for Tuwunel's
   config and accounts).

Success: `finrod health` exits 0 and Finrod answers in Element.

## Encrypted data

All of Finrod's data — chats, the ChatGPT import, recordings in progress,
and Tuwunel's database — is in a gocryptfs folder,
`~/.local/share/finrod/data.crypt`. The files on disk and in the cloud
backup are always encrypted. Finrod and Tuwunel see them in plain form only
at `data/`, while the mount is up.

The passphrase is the `secret key` field of the Proton Pass item
`finrod-joao-encryption-key`, and it is nowhere on the server's disk. The
OpenCode Go key, the `api-key` field of `finrod-llm-key`, is not either, nor
Finrod's Imladris address and two tokens, the `URL`, `password`, and
`library` fields of `imladris-token-finrod`. The agent token sees these
three items only, through item shares, so the scripts find them by title,
not through the `minipc` vault.

`finrod-py.service` and `tuwunel.service` both need `finrod-data.service`,
which holds the mount. When it starts, `finrod-data-unlock`
(`deploy/data-unlock`):

1. Logs in to Proton Pass with an agent token, in a throwaway session in
   `$XDG_RUNTIME_DIR/finrod/`, which is in memory.
2. Reads the passphrase, the OpenCode Go key, and the Imladris address and
   tokens, and logs out.
3. Mounts `data.crypt` at `data/`, and leaves the passphrase in the same
   runtime folder for the backup's restore check. The model key goes to
   `opencode-go.env` there, and the Imladris address and tokens to
   `imladris.env`; `finrod-py.service` loads both.

A restart of Finrod keeps the mount. To restart the mount itself, stop
`finrod-py.service` and `tuwunel.service` first, then restart
`finrod-data.service`, then start them again — both write inside the folder,
so unmounting under them would corrupt their databases. When
`finrod-data.service` stops, the runtime folder and its secrets are deleted.
Finrod cannot start when Proton Pass is unreachable.

The agent token is sealed to this machine with `systemd-creds`
(`pass-token.cred`), so a copy of the disk cannot use it. Give it read
access to those three items only, and revoke it in Proton Pass if the server
is lost.

### Set up

1. Install gocryptfs: `sudo apt install gocryptfs`.
2. On a computer with your Proton Pass session, create the agent token and
   allow it to read only the three items Finrod needs. The token is shown
   once:

   ```sh
   pass-cli agent create finrod-minipc --expiration 1y
   pass-cli agent access grant finrod-minipc --vault-name minipc --item-title finrod-joao-encryption-key --role viewer
   pass-cli agent access grant finrod-minipc --vault-name minipc --item-title finrod-llm-key --role viewer
   pass-cli agent access grant finrod-minipc --vault-name minipc --item-title imladris-token-finrod --role viewer
   ```

3. On the server, run `~/finrod-build/deploy/data-encrypt` and paste the
   token; it is not shown. The script seals the token, encrypts the existing
   data folder, checks the copy, and starts Finrod on it. It keeps the plain
   copy in `data.plain` until you delete it.

The token expires after one year. Before then, run
`pass-cli agent renew finrod-minipc --expiration 1y` and run `data-encrypt`
again with the new token. To restore on other hardware, restore
`data.crypt` and run the setup again.

## Voice

Voice notes are transcribed on the server with whisper.cpp: `ffmpeg`
decodes a note to 16 kHz mono WAV and a pinned `whisper-cli` binary (small
q8_0 model, built for the server's CPU) transcribes it, one subprocess per
note. The measured cost is about 4 seconds for a 5-second note, model reload
included. The binary and model file are deployment artifacts: put them on
the server (for example under `~/voice-spike/`) and point
`FINROD_WHISPER_CLI` and `FINROD_WHISPER_MODEL` at them in `finrod-py.env`.
Transcripts are captured from the subprocess's output and never logged; a
transcription failure degrades to the unreadable-file reply for that note.

## Updates

Deploying is copying the repository tree to `~/finrod-build` on the server
(keeping `.venv/`), then restarting `finrod-py.service`. If
`pyproject.toml` or `uv.lock` changed, refresh the environment first
(`uv sync` in `~/finrod-build`). Verify with `finrod health` (exit 0). To
roll back, copy the previous tree back the same way and restart.

```sh
git archive HEAD | ssh <user>@<server> 'tar -x -C ~/finrod-build'
ssh <user>@<server> 'systemctl --user restart finrod-py.service'
```

A release that changes `deploy/data-unlock` (a new secret, a new item) takes
effect only after the unlock script is reinstalled and the mount restarted:

```sh
install -m 755 ~/finrod-build/deploy/data-unlock ~/.local/bin/finrod-data-unlock
systemctl --user stop finrod-py.service tuwunel.service
systemctl --user restart finrod-data.service
systemctl --user start tuwunel.service finrod-py.service
```

A new unit file likewise needs copying to `~/.config/systemd/user/` and
`systemctl --user daemon-reload` before the restart. A restart loses no
saved message; an answer cut off by the restart shows as interrupted.

## Releases

Pushing a `vX.Y.Z` tag that matches `version` in `pyproject.toml` marks the
version; there is no built release archive. The deployed artifact is the
repository tree in `~/finrod-build` (see [Updates](#updates)).

## ChatGPT import

`data/profiles/default/chatgpt/` holds the user's ChatGPT conversations
(`chatgpt.sqlite`) and their recordings (`audio/`), imported once from
ChatGPT's data export. Finrod finds the folder at start and copies the
import to Imladris once, as described in
[Architecture](ARCHITECTURE.md#memory). `memory` then finds what the user
wrote there, and `library` also ChatGPT's answers.

The import takes conversations and recordings only. ChatGPT's saved memories
are not imported, and neither are images.

### Run the import

`deploy/chatgpt-import` builds the folder from the export's zip. It needs
only the host's `python3`. Recordings are transcribed only if you give it a
transcribe command; the import Finrod already runs on the server was made
with transcripts from the previous pipeline, so a fresh import today keeps
the export's own transcripts and leaves audio without one untranscribed
until a `whisper-cli` pass fills them (the script's
`FINROD_TRANSCRIBE_COMMAND` takes an executable that reads the audio path in
`AUDIO` and prints the transcript segments as JSON).

1. Make a [backup](#backup-and-restore).
2. Copy the export to the server, outside the repository and Git:
   `tailscale scp chatgpt-YYYYMMDD.zip <user>@<server>:`.
3. Stop Finrod and leave the data folder mounted, then import:

   ```sh
   systemctl --user stop finrod-py.service
   ~/finrod-build/deploy/chatgpt-import ~/chatgpt-YYYYMMDD.zip \
     ~/.local/share/finrod/data/profiles/default
   systemctl --user start finrod-py.service
   ```

   The script prints how many conversations and messages it imported and
   which audio attachments the export left out. If a transcription fails, run
   it again: it keeps the database and transcribes only what is missing.
4. Delete the zip from the server: `rm ~/chatgpt-YYYYMMDD.zip`. The import
   is in the encrypted folder; the zip is not.

### Roll back

Imladris never deletes a row, so what Finrod copied there stays. To stop
Finrod from copying an import, stop Finrod, delete the folder, and start
Finrod:

```sh
systemctl --user stop finrod-py.service
rm -r ~/.local/share/finrod/data/profiles/default/chatgpt
systemctl --user start finrod-py.service
```

## Backup and restore

The encrypted data folder, `data.crypt`, is Finrod's only state: chats, the
ChatGPT import, and Tuwunel's database. Imladris, Finrod's memory, has its
own backup. Code, the voice binary and model, and the settings files are not
in it; the repository tree, `finrod-py.env`, and Proton Pass bring them back.

`finrod-backup.timer` copies the folder to Cloud Storage at 04:30 each day
(`deploy/data-backup`):

1. Stop Finrod and Tuwunel for a few seconds, so their databases are
   consistent, pack `data.crypt`, and start them again.
2. Upload the archive to `$FINROD_BACKUP_BUCKET/daily/`.
3. Download it again, compare it with the upload, mount it read-only with the
   passphrase of the running mount, and check every SQLite database in it.

Only encrypted files leave the server; the passphrase is in Proton Pass. The
bucket deletes each archive after 90 days.

When a run fails, `finrod-backup-failed.service` (`deploy/backup-failed`)
records a notice in Finrod's transcript, which Finrod delivers to Element
with the time and the run's last log line. It waits up to 10 minutes for
Finrod to take the notice, since Finrod may be the reason the backup failed.

### Set up

1. Log in to gcloud as the user that runs Finrod: `gcloud auth login`.
2. Create a bucket that blocks public access and deletes archives after 90
   days:

   ```sh
   gcloud storage buckets create gs://<bucket> --project=<project> --location=southamerica-east1 \
     --uniform-bucket-level-access --public-access-prevention
   echo '{"rule":[{"action":{"type":"Delete"},"condition":{"age":90}}]}' > /tmp/lifecycle.json
   gcloud storage buckets update gs://<bucket> --lifecycle-file=/tmp/lifecycle.json
   ```

3. Add `FINROD_BACKUP_BUCKET=gs://<bucket>` to `finrod-py.env`.
4. Copy `deploy/systemd/finrod-backup*` to `~/.config/systemd/user/`, then
   run `systemctl --user daemon-reload` and
   `systemctl --user enable --now finrod-backup.timer`.
5. Run `systemctl --user start finrod-backup.service`.

Success: `journalctl --user -u finrod-backup.service` ends with
`Restore check passed` and `Backed up gs://...`.

### Restore

Restoring replaces every conversation on the server.

1. List the archives and copy the one to restore:

   ```sh
   gcloud storage ls "$FINROD_BACKUP_BUCKET/daily/"
   gcloud storage cp "$FINROD_BACKUP_BUCKET/daily/finrod-data-<time>.tar.gz" ~/
   ```

2. Stop Finrod, Tuwunel, and the mount, put the archive's `data.crypt` in
   place, and start them again:

   ```sh
   systemctl --user stop finrod-py.service tuwunel.service finrod-data.service
   mv ~/.local/share/finrod/data.crypt ~/.local/share/finrod/data.crypt.old
   tar -C ~/.local/share/finrod -xzf ~/finrod-data-<time>.tar.gz
   systemctl --user start finrod-data.service tuwunel.service finrod-py.service
   ```

3. When Finrod answers, delete `data.crypt.old` and the archive.

## Matrix server

The messenger channel is a Matrix server on the mini PC. It runs as user
`joao`. Tuwunel (a single-binary Rust homeserver) serves native password
auth; there is no MAS and no Postgres.

| Part | Where |
|---|---|
| Server name | `example.org`; user IDs are `@<name>:example.org`. Federation is off |
| Tuwunel | `127.0.0.1:8008`, published at `https://host.tailnet.ts.net:8448` |
| Config | `~/.config/finrod/tuwunel.toml` (see `deploy/systemd/tuwunel.service`) |
| State | Inside the encrypted volume: `data/tuwunel/db` (RocksDB) |
| Registration | Off. Accounts are created with the Synapse-admin shared-secret endpoint (`POST /_synapse/admin/v1/register`), whose secret is in `~/.config/finrod/tuwunel-shared-secret` |
| Discovery | None. `example.org` has no public address, so the Tailscale name of the mini PC is not published. Clients sign in with the Tailscale Serve address |
| Tailnet access | The policy grant from the iPhone, laptop, and Mac mini to `minipc` allows `tcp:8448` |

Rooms are plaintext (no end-to-end encryption): the homeserver's database
and media are plaintext only inside the encrypted volume, the listener is
loopback-only behind Tailscale Serve, federation is off, and registration is
closed. Element X registers its own per-device pusher with
`format: event_id_only`, so the matrix.org push gateway receives only
event IDs and counts — the same as it did from encrypted rooms.

### Install

1. Download the pinned Tuwunel binary (checksum verified), place it on the
   server, and write `~/.config/finrod/tuwunel.toml`:

   ```toml
   [global]
   server_name = "example.org"
   database_path = "/home/joao/.local/share/finrod/data/tuwunel/db"
   address = ["127.0.0.1"]
   port = 8008
   [global.federation]
   enable = false
   [global.registration]
   shared_secret_file = "/home/joao/.config/finrod/tuwunel-shared-secret"
   ```

2. Copy `deploy/systemd/tuwunel.service` (and `finrod-data.service`) to
   `~/.config/systemd/user/`, enable lingering, and start
   `finrod-data.service` first — the database path is inside the mount.
3. Publish the port over the tailnet only:
   `tailscale serve --bg --https 8448 --set-path / http://127.0.0.1:8008`
   (check `tailscale serve status --json` for leftover path handlers from
   older setups when decommissioning anything).
4. Create the accounts (`@<name>:example.org` for each person, and
   `@finrod:example.org` for the bot) through the shared-secret admin
   register endpoint, with passwords from Proton Pass. Write the bot's
   password to the file `MATRIX_PASSWORD_FILE` names (mode `0600`); Finrod
   logs in once and persists its session. Repeated password logins are
   rate-limited, so never probe-login from scripts.
5. Enable `tuwunel.service` and `finrod-py.service`.

### Clients

Element X on the iPhones; Element Desktop on the computers. To sign in,
enter the server address `https://host.tailnet.ts.net:8448`. The account is
`@<name>:example.org`, with password sign-in (no SSO). For notifications,
turn on **Settings > Notifications > Enable notifications on this device**
in Element X. Notifications need the mini PC to reach `matrix.org`; with
`event_id_only` pushers they carry only event IDs and counts. There is no
key backup to set up: rooms are plaintext.

### The bot

The bot is signed in as `finrod`. It joins a direct room only when a known
user invites it, and answers only in a room with exactly that user and the
bot. It sends text, voice notes, images, PDF files (only to a model that
reads PDFs), and text files to that user's core; other files get a reply
that lists what Finrod reads. Its login and sync position are in
`data/matrix-state.json`. Keep that file: with a new state the bot logs in
as a new device and re-reads room history (dedupe by event ID still
prevents double answers, but the read-back is wasted work).

After the [first install](#first-install), start a direct chat with
`@finrod:example.org` in Element.

### Updates

Download the new pinned Tuwunel binary, replace the old one, and restart
`tuwunel.service`. Read the release notes first. There is no migration path
between homeservers, so a homeserver change means a fresh database (see
[Python rewrite](PYTHON-REWRITE.md)).

### Backup

Covered by the encrypted-folder backup above (`data.crypt` includes
Tuwunel's database) and by the mini PC's daily whole-home backup. A restore
must bring back the whole encrypted folder: the signing key and media live
in Tuwunel's database inside it. Losing it loses every account and all room
history, but not Finrod's transcripts or Imladris memory.

## Troubleshooting

- **Finrod does not start:** run `journalctl --user -u finrod-py.service`. A
  configuration error names the setting to fix.
- **Model not found at startup:** set `FINROD_MODEL` to a model the provider
  lists at `FINROD_MODEL_BASE_URL/models` with its input types and context
  window; Finrod refuses to start until it can read that list.
- **Model answers fail with an authentication error:** the server is
  probably running an older build than the key in Proton Pass. Check which
  endpoint the journal shows, deploy the current tree (see
  [Updates](#updates)), and restart `finrod-data.service` if
  `deploy/data-unlock` changed.
- **Update failed:** deploys are manual copies; check the journal after
  restarting `finrod-py.service`, and copy the previous tree back to roll
  back.
- **Research rate limit:** Exa's free tier limits searches; wait and ask again.
- **Voice note answered with an error:** run the `whisper-cli` binary by hand
  on a decoded audio file in `~/.local/share/finrod/` to see its output.
  Finrod does not log transcripts.
- **File answered with "I couldn't read that file":** the current model
  reads images but not PDFs, or the file is damaged or unsupported. A PDF
  needs a model whose provider listing includes native PDF input.
- **Finrod does not answer in Element:** check `finrod-py.service` and
  `tuwunel.service` are active, then `journalctl --user -u finrod-py.service`.
  Remember the bot only answers in a direct room with a known user.
- **Storage failure:** Finrod exits so systemd restarts it. Check disk space
  and the journal.
