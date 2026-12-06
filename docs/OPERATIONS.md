# Operations

Finrod runs on the home server as systemd user services. You talk to it in
Element, through a Matrix server on the same machine. The server runs
released builds only. Code is written and built elsewhere, and GitHub Actions
builds each release archive.

Two processes make up Finrod:

- **Finrod** (`finrod.service`, `dist/server/main.js`): the conversation, the
  model, research, and voice transcription. It listens on `127.0.0.1` and
  answers only requests that carry the gateway token.
- **The gateway** (`finrod-gateway.service`, `dist/gateway/main.js`): the
  Matrix bot. It passes each message to Finrod and posts the answers back.

## Privacy of logs

What the user writes or says is kept only in Finrod's conversation storage,
never in the system log. Errors name the step that failed, not the message.
The transcription container runs with `--log-driver none`, because its
output is the transcript. A test (`test/server.test.ts`) fails if a typed
message or a transcript, from a success or a failure, reaches Finrod's
output.

## Configuration

Finrod reads its settings from the environment and refuses to start when one
is wrong. The error names the setting and how to fix it.

| Setting | Required | Default | Meaning |
| --- | --- | --- | --- |
| `OPENROUTER_API_KEY` | When either provider is `openrouter` | None | OpenRouter API key. On the server, `finrod-data.service` reads it from Proton Pass; leave it out of `finrod.env`. Each request asks for at most 32,000 output tokens, so a key with a spend limit works |
| `FINROD_PROVIDER` | No | `openrouter` | Where the chat's answers come from: `openrouter`, or `claude-directsdk` for the Claude Code login on the server; see [Claude subscription](#claude-subscription) |
| `FINROD_WIKI_PROVIDER` | No | `claude-directsdk` | Where wiki updates and cleanups run: `openrouter` or `claude-directsdk` |
| `FINROD_GATEWAY_TOKEN` | Yes | None | Secret the gateway sends with every request, at least 32 characters. Create it with `openssl rand -hex 32` |
| `FINROD_TRANSCRIBE_COMMAND` | For voice | None | Executable that gets `AUDIO` and prints `{"duration", "segments": [{"start", "end", "text"}]}`. On the server: `/home/joao/.local/share/finrod/current/deploy/stt/transcribe`; see [Voice](#voice) |
| `FINROD_CANARY_FILE` | No | None | File with canary tokens, such as a Canarytokens URL or AWS key. Finrod adds its text to every model's instructions, so an alert from a token reports a leaked prompt; see [Canary](#canary) |
| `FINROD_MEMORY_KEY_FILE` | Yes | None | File with the passphrase, at least 16 characters, of `memories.enc`, the memories approved before the wiki. Finrod moves them into the wiki once and renames the file `memories.enc.imported`. `finrod.service` sets it; see [Encrypted data](#encrypted-data) |
| `FINROD_WIKI_MODEL` | No | `opus` with `claude-directsdk`, `deepseek/deepseek-v4.1-flash-1017` with `openrouter` | Model ID, from `FINROD_WIKI_PROVIDER`, that updates the wiki. Updates run after the conversation, so a slower, stronger model costs no wait |
| `FINROD_WIKI_CLEANUP_SECONDS` | No | `604800` (7 days) | How often Finrod checks the whole wiki against its sources, merges, and prunes. A cleanup also waits for a quiet chat |
| `FINROD_WIKI_IDLE_SECONDS` | No | `1800` | How long the chat stays quiet before Finrod updates the wiki from it |
| `FINROD_MODEL` | No | `deepseek/deepseek-v4.1-flash-1017` with `openrouter`, `sonnet` with `claude-directsdk` | Model ID of the chat, in the catalog of `FINROD_PROVIDER` |
| `FINROD_CONTEXT_TOKENS` | No | `8000` | T, the newest tokens of conversation that the chat model keeps word for word: at least 1,000 and at most half the model's window. When the conversation passes 2T tokens, older messages leave the model's context, and it finds them with search. See [Architecture](ARCHITECTURE.md#context) |
| `FINROD_PORT` | No | `8787` | Port on `127.0.0.1` |
| `FINROD_DATA_DIR` | No | `.finrod` | Data directory; the service sets it |
| `FINROD_PROFILE` | No | `default` | Profile name: lowercase letters, digits, hyphens |
| `FINROD_BACKUP_BUCKET` | For backups | None | Cloud Storage bucket, as `gs://name`, that `finrod-backup.timer` copies the encrypted data to; see [Backup and restore](#backup-and-restore) |
| `CLAUDE_DIRECTSDK_COMMAND` | With `claude-directsdk` on the server | `claude` on `PATH` | Path of the Claude Code executable. The user services do not have `~/.local/bin` on `PATH` |
| `DISABLE_AUTOUPDATER` | With `claude-directsdk` | None | `1` keeps Claude Code at the installed version; see [Claude subscription](#claude-subscription) |

Every OpenRouter request sets `provider.zdr: true` and
`provider.data_collection: "deny"`, so OpenRouter routes it only to endpoints
that it lists as retaining no prompts. Also set the account's privacy settings to
Zero Data Retention only: otherwise OpenRouter can still route to Safety
Retention endpoints, which keep prompts for abuse checks. These flags bind
OpenRouter's choice of endpoint only. An endpoint can still forward the prompt
to another company; the canary is how you find out.

### Canary

A canary token is a secret that exists only in Finrod's prompts. Anyone who
uses it has read a prompt, so its alert reports a leak at a model provider or
at a hop on the way.

1. Create one or more tokens at `https://canarytokens.org`, for example a web
   bug URL and an AWS API key, with an alert email that you read.
2. Write them to a file on the server, such as
   `~/.local/share/finrod/canary`, with mode 0600. Each token must have at
   least 16 characters and a digit.
3. Add `FINROD_CANARY_FILE=` with the file's full path to `finrod.env`, and
   restart Finrod.

Finrod refuses web research whose request contains part of the canary, so
Finrod itself never fires an alert. Treat an alert as a leak: note the time,
check which provider and model served Finrod then, and replace the token. Web research uses Exa's free tier.

## Layout on the server

```text
~/.local/opt/node/                   Node 22.19 or later, installed by hand
~/.local/bin/finrod-update           update script
~/.config/systemd/user/              finrod.service, finrod-data.service, finrod-gateway.service, finrod-update.service, finrod-update.timer, finrod-backup.service, finrod-backup.timer, finrod-backup-failed.service
~/.local/share/finrod/
  finrod.env                         Finrod settings, mode 0600
  gateway.env                        gateway settings, mode 0600
  data/                              all chats (Finrod's only state)
  gateway/                           the bot's login and encryption keys
  stt/                               speech-to-text environment and model
  releases/finrod-vX.Y.Z/            unpacked releases, the newest 3 kept
  current -> releases/finrod-vX.Y.Z  the running release
```

Updates and rollbacks change only `releases/` and `current`.

## First install

Prerequisites: a published release with a `finrod-vX.Y.Z.tar.gz` archive,
lingering enabled for the user (`loginctl enable-linger`), Podman, and the
[Matrix server](#matrix-server).

1. Install Node 22.19 or later under `~/.local/opt/node`.
2. Copy `deploy/finrod-update` to `~/.local/bin/` and make it executable.
3. Copy the files in `deploy/systemd/` to `~/.config/systemd/user/`.
4. Write `finrod.env` with `FINROD_GATEWAY_TOKEN` and
   `FINROD_TRANSCRIBE_COMMAND`, and `gateway.env` as in [Gateway](#gateway).
   Set both to mode `0600`.
5. Set up [encrypted data](#encrypted-data), with `deploy/data-encrypt` from the
   release archive.
6. Run `systemctl --user enable finrod.service finrod-gateway.service finrod-update.timer`.
7. Run `finrod-update`. It installs the latest release and starts Finrod and
   the gateway.
8. Run `~/.local/share/finrod/current/deploy/stt/setup` for voice.

Success: `finrod-update` prints `Finrod vX.Y.Z is installed and answering.`

## Encrypted data

All of Finrod's data, chats, the wiki, and recordings in progress, is in a
gocryptfs folder, `~/.local/share/finrod/data.crypt`. The files on disk and
in the cloud backup are always encrypted. Finrod sees them in plain form
only at `data/`, while it runs.

The passphrase is the `secret key` field of the Proton Pass item
`finrod-joao-encryption-key`, and it is nowhere on the server's disk. The
OpenRouter key, the `api-key` field of `finrod-llm-key`, is not either. The
agent token sees these two items only, through item shares, so the scripts
find them by title, not through the `minipc` vault.

`finrod.service` needs `finrod-data.service`, which holds the mount. When it
starts, `finrod-data-unlock` (`deploy/data-unlock`):

1. Logs in to Proton Pass with an agent token, in a throwaway session in
   `$XDG_RUNTIME_DIR/finrod/`, which is in memory.
2. Reads the passphrase and the OpenRouter key, and logs out.
3. Mounts `data.crypt` at `data/`, and leaves the passphrase in the same
   runtime folder for `memories.enc`, the memory file of versions before
   the wiki, which is also encrypted with it (AES-256-GCM, key from scrypt).
   The key goes to `openrouter.env` there, which `finrod.service` loads.

A restart of Finrod keeps the mount. When `finrod-data.service` stops,
systemd stops Finrod, unmounts the folder, and deletes the runtime folder.
Finrod cannot start when Proton Pass is unreachable.

The agent token is sealed to this machine with `systemd-creds`
(`pass-token.cred`), so a copy of the disk cannot use it. Give it read
access to those two items only, and revoke it in Proton Pass if the server
is lost.

### Set up

1. Install gocryptfs: `sudo apt install gocryptfs`.
2. On a computer with your Proton Pass session, create the agent token and
   allow it to read only the passphrase item. The token is shown once:

   ```sh
   pass-cli agent create finrod-minipc --expiration 1y
   pass-cli agent access grant finrod-minipc --vault-name minipc --item-title finrod-joao-encryption-key --role viewer
   pass-cli agent access grant finrod-minipc --vault-name minipc --item-title finrod-llm-key --role viewer
   ```

3. On the server, run `~/.local/share/finrod/current/deploy/data-encrypt` and
   paste the token; it is not shown. The script seals the token, encrypts
   the existing data folder, checks the copy, and starts Finrod on it. It
   keeps the plain copy in `data.plain` until you delete it.

The token expires after one year. Before then, run
`pass-cli agent renew finrod-minipc --expiration 1y` and run `data-encrypt`
again with the new token. To restore on other hardware, restore
`data.crypt` and run the setup again.

## Voice

Voice notes are transcribed on the server with faster-whisper. The Python
environment cannot run on the host Python, so it is built and run inside
`python:3.12-slim` with Podman:

- `deploy/stt/setup` builds the venv from `deploy/stt/requirements.txt`
  (pinned versions) and downloads the Whisper model into
  `~/.local/share/finrod/stt/`. It takes several minutes and about 1 GB. It
  is safe to run again, and it rebuilds the venv when the requirements
  change.
- `deploy/stt/transcribe` runs `transcribe.py` in that image with no network
  and no container log.

A note of about 5 seconds takes about 4 seconds, container start included.
To check by hand, run the command on an audio file inside
`~/.local/share/finrod/`.

## Claude subscription

Wiki updates run through the Claude Code executable and its login on the
server, on the paid Claude plan, unless `FINROD_WIKI_PROVIDER=openrouter`.
With `FINROD_PROVIDER=claude-directsdk`, the chat does too, instead of
OpenRouter. One `claude` process serves each conversation. Research still
uses Exa.

Claude Code is pinned, because the Agent SDK inside Finrod reads Claude
Code's messages and a new version can change them. The file
`claude-code-version` in the repository names the tested version, and each
release carries it. `finrod-update` installs that version if it is missing
and points `~/.local/bin/claude` at it before it restarts Finrod. A rollback
points it back at the previous release's version. Claude Code does not update
itself.

### Set up

1. Install the version in `claude-code-version`. It goes to
   `~/.local/bin/claude`:

   ```sh
   curl -fsSL https://claude.ai/install.sh | bash -s "$(cat ~/.local/share/finrod/current/claude-code-version)"
   ```

2. Stop it from updating itself when you run it by hand:
   put `{"env": {"DISABLE_AUTOUPDATER": "1"}}` in `~/.claude/settings.json`.
3. Log in as the user that runs Finrod. Open the link it prints in a
   browser, sign in to the Claude account, and paste the code back:

   ```sh
   claude auth login
   ```

   The login is in `~/.claude/.credentials.json`, mode `0600`. Claude Code
   renews it while Finrod uses it.
4. Add to `finrod.env` (`FINROD_PROVIDER` only to move the chat to Claude
   as well):

   ```sh
   FINROD_PROVIDER=claude-directsdk
   CLAUDE_DIRECTSDK_COMMAND=/home/joao/.local/bin/claude
   DISABLE_AUTOUPDATER=1
   ```

5. Run `systemctl --user restart finrod.service`.

Success: `journalctl --user -u finrod.service` shows
`Finrod listening on ... (profile default, chat claude-directsdk/sonnet, wiki claude-directsdk/opus)`,
and Finrod answers in Element.

To move the chat back to OpenRouter, remove `FINROD_PROVIDER` and restart
Finrod.

### Update Claude Code

1. On another machine, install the new version, then run `npm run build` and
   `scripts/claude-smoke.sh` in the repository. It starts Finrod on the
   Claude Code login, sends one message, and prints the answer.
   The script warns when that version is not the one in
   `claude-code-version`.
2. Write the new version in `claude-code-version` and release Finrod. The
   next `finrod-update` installs it on the server.

## Updates

The timer runs `finrod-update` once a day. To update now from another
machine:

```sh
tailscale ssh <user>@<server> finrod-update
```

`finrod-update` does these steps:

1. Read the latest release of the public repository on GitHub.
2. Download the archive and its SHA-256 file, and verify the checksum.
3. Unpack the release and point `current` at it.
4. Restart Finrod and wait up to 30 seconds for it to answer on `127.0.0.1`,
   then restart the gateway.
5. If it does not answer, point `current` back at the previous release and
   restart again. The script exits with an error in both failure cases.

Only one update runs at a time. Node updates are manual.

A restart loses no saved message; an answer cut off by the restart shows as
interrupted.

## Releases

Pushing a `vX.Y.Z` tag that matches `package.json` runs the checks and then
publishes a GitHub release with the archive and its checksum. The archive
holds `dist/`, production `node_modules`, and `deploy/`. The server never
runs npm or builds anything.

## ChatGPT import

`data/profiles/default/chatgpt/` holds the user's ChatGPT conversations
(`chatgpt.sqlite`) and their recordings (`audio/`), imported once from
ChatGPT's data export. Finrod finds the folder at start. Search then covers
the import, and wiki updates read what the user wrote there. The next weekly
recap lists what they learned.

The import takes conversations and recordings only. ChatGPT's saved memories
are not imported, and neither are images.

### Run the import

`deploy/chatgpt-import` builds the folder from the export's zip. It needs only
the host's `python3`, and it transcribes the recordings with
`FINROD_TRANSCRIBE_COMMAND`, so set up [Voice](#voice) first.

1. Make a [backup](#backup-and-restore).
2. Copy the export to the server, outside the repository and Git:
   `tailscale scp chatgpt-YYYYMMDD.zip <user>@<server>:`.
3. Stop Finrod and leave the data folder mounted, then import:

   ```sh
   systemctl --user stop finrod.service
   set -a; . ~/.local/share/finrod/finrod.env; set +a
   ~/.local/share/finrod/current/deploy/chatgpt-import ~/chatgpt-YYYYMMDD.zip \
     ~/.local/share/finrod/data/profiles/default
   systemctl --user start finrod.service
   ```

   The script prints how many conversations and messages it imported and
   which audio attachments the export left out. If a transcription fails, run
   it again: it keeps the database and transcribes only what is missing.
4. Delete the zip from the server: `rm ~/chatgpt-YYYYMMDD.zip`. The import
   is in the encrypted folder; the zip is not.

### Roll back

Make a [backup](#backup-and-restore) before the import; restoring it is the
complete rollback. To undo only the import and keep everything since:

1. Undo the wiki updates that read the import, newest first. `dream.json`
   lists them in `chatgptChanges`. An update that changed no page has
   nothing to undo and returns 404.

   ```sh
   set -a; . ~/.local/share/finrod/finrod.env; set +a
   profile=~/.local/share/finrod/data/profiles/default
   for id in $(~/.local/opt/node/bin/node -p "require('$profile/dream.json').chatgptChanges.reverse().join(' ')"); do
     printf 'header = "Authorization: Bearer %s"\n' "$FINROD_GATEWAY_TOKEN" |
       curl -sS -K - -X POST "http://127.0.0.1:${FINROD_PORT:-8787}/api/wiki/changes/$id/undo"; echo
   done
   ```

   A page changed again after an update keeps the newer version.
2. Stop Finrod, delete the folder, and start Finrod. At start, search drops
   the import's messages, and updates stop reading it.

   ```sh
   systemctl --user stop finrod.service
   rm -r ~/.local/share/finrod/data/profiles/default/chatgpt
   systemctl --user start finrod.service
   ```

## Wiki history

The wiki folder, `data/profiles/default/wiki/`, is a Git repository with no
remote, so its history stays in the encrypted folder and in its backups.
Finrod commits each update, each undo, and, at start, what changed while it
was stopped. Git must be installed.

To read the history on the server:

```sh
cd ~/.local/share/finrod/data/profiles/default/wiki
git log --stat          # every update, newest first
git log -p core.md      # how one page changed
```

To correct a page by hand, stop Finrod, edit the page, and start Finrod; the
edit becomes a commit. To take back an update, use its ID from the commit
subject with `POST /api/wiki/changes/<id>/undo`, as in
[Roll back](#roll-back); the undo is also a commit.

## Wiki evaluation

`data/profiles/default/evals/recaps/` holds the user's verdicts on the facts
of past recaps: one JSON file per recap, named by the recap's entry number.
Each fact has its label, `kept` or `removed`, and the text of the messages it
cites. The files are the user's data, so they stay in the encrypted folder and
never in Git.

`dist/wiki-eval.js` asks the wiki model, with the instructions in
`server/prompts/wiki-schema.md`, whether it keeps each labelled fact. It
reports how many facts the user removed it would still keep, and how many the
user kept it would drop, by fact number only. It changes no page. Run it after
each change to the wiki's instructions, from a build of that change, such as
the one `scripts/server-test.sh` leaves in `~/finrod-dev`:

```sh
cd ~/finrod-dev
CLAUDE_DIRECTSDK_COMMAND=$HOME/.local/bin/claude node dist/wiki-eval.js \
  ~/.local/share/finrod/data/profiles/default/evals/recaps/*.json
```

It runs on `FINROD_WIKI_MODEL`, `opus` by default, through the server's
Claude Code login, one session per page, so it uses subscription quota.

To add a recap, write its file with `recap`, `facts`, and each fact's `id`,
`page`, `fact`, `source`, and `label` from the user's replies, then add the
cited texts from the laptop:

```sh
ssh <user>@<server> 'cd ~/.local/share/finrod/data/profiles/default && python3 - evals/recaps/<recap>.json' < scripts/recap-sources.py
```

## Memory evaluation

The memory eval measures two things for the chat model:

- **Trigger.** It checks whether the model calls a memory tool when a
  message needs a past fact.
- **Retrieval.** It checks whether search returns the message that says
  the fact, measured by hit@5, MRR@10, and strict precision@5.

The eval runs outside Finrod on a snapshot of the profile. It never writes to
`finrod.sqlite` or to the chat. Everything that it writes stays in
`data/profiles/default/evals/memory/`, in the encrypted folder, and never
in Git:

| Path | Content |
| --- | --- |
| `snapshots/<id>/` | The stream as messages and a copy of the wiki pages. The ID is a hash of the content. |
| `golden/draft.jsonl`, `golden/review.jsonl` | The drafted probes and the verdicts on them, from the judge or the user. |
| `golden/judge.jsonl` | The judge model's decision and reasons for each probe. |
| `golden/golden-v<N>.jsonl` | The frozen golden set and its SHA-256. A version never changes. |
| `runs/<time>-<commit>-<model>-context<N>/` | `config.json`, `smoke.jsonl`, `events.jsonl`, `baseline.jsonl`, `metrics.json`, and `summary.txt`. |
| `logs/` | The output of each command. |

Each probe keeps the fact and the text of the messages that it cites. The
golden set stays valid if the wiki is deleted.

`deploy/memory-eval` runs `dist/memory-eval.js`. It reads the
OpenRouter key from the Proton Pass item `finrod-eval` with Finrod's sealed
agent token, so the agent token needs viewer access to that item. On the
server, run these commands in order:

```sh
cd ~/.local/share/finrod/current
deploy/memory-eval snapshot                  # prints <snapshot>
deploy/memory-eval golden draft <snapshot>   # one probe per wiki fact
deploy/memory-eval golden judge              # a judge model decides the clear probes
deploy/memory-eval golden review             # interactive; q stops, a rerun resumes
deploy/memory-eval golden freeze 1
deploy/memory-eval run <snapshot> \
  ~/.local/share/finrod/data/profiles/default/evals/memory/golden/golden-v1.jsonl
```

The run compares the `push` arm, which is Finrod today with the core page
and the index in the prompt, with the `pull` arm, which has no wiki and only
search. It also scores the probe text as a search query without a model. The
chat model is `deepseek/deepseek-v4.1-flash-1017` at temperature 0, with 3
repeats per probe. The intervals resample probes, not runs. Every command
continues from where a stopped run left off, or does nothing when its work is
already done. The exception is `run`, which always starts a new run folder.

`golden judge` accepts or rejects each probe with a judge model from another
family than the generator. `golden review` then shows the user only the
probes that the judge could not decide, the preferences, and a blind sample
of about 10% of its decisions. `golden freeze` reports how often the judge
agreed with the user on that sample.

`run --context <N>` puts the newest N messages of the conversation before
each probe, and `--context all` puts the whole conversation. Without it, each
probe arrives alone. Before the full run, `run` sends 4 probes through each
arm. It stops if one of them fails, or if the projected cost with a 20% margin
is more than the eval may still spend. It also stops at the first request
that OpenRouter refuses with 401, 402, or 403.

The eval records what OpenRouter charged for each request. OpenRouter puts
the charge in the answer's own data (`usage.cost`), and the eval reads it
there. OpenRouter keeps no record of a zero-retention request to look it up
later. What the eval may still spend is the smaller of two amounts:

- What the key's limit leaves, from `GET /api/v1/key`.
- The account's balance, from `GET /api/v1/credits`. Only a management key
  reads it. Put one in the `management-key` field of the Proton Pass item
  `finrod-eval`, and `deploy/memory-eval` passes it to the eval. Without it,
  the eval checks the key's limit only.

[Memory decisions](MEMORY-DECISIONS.md#evidence-from-the-memory-eval) has
the results of the first run.

## Backup and restore

The encrypted data folder, `data.crypt`, is the only state: chats, the wiki,
and the ChatGPT import. Code, the voice model, and the settings files are not
in it; releases, `deploy/stt/setup`, and Proton Pass bring them back.

`finrod-backup.timer` copies the folder to Cloud Storage at 04:30 each day
(`deploy/data-backup`):

1. Stop Finrod for a few seconds, so the SQLite files are consistent, pack
   `data.crypt`, and start Finrod again.
2. Upload the archive to `$FINROD_BACKUP_BUCKET/daily/`.
3. Download it again, compare it with the upload, mount it read-only with the
   passphrase of the running mount, and check every SQLite database in it.

Only encrypted files leave the server; the passphrase is in Proton Pass. The
bucket deletes each archive after 90 days.

When a run fails, `finrod-backup-failed.service` (`deploy/backup-failed`)
sends a message to Element with the time and the run's last log line. It
waits up to 10 minutes for Finrod to answer, since Finrod may be the reason
the backup failed.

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

3. Add `FINROD_BACKUP_BUCKET=gs://<bucket>` to `finrod.env`.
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

2. Stop Finrod and its mount, put the archive's `data.crypt` in place, and
   start Finrod:

   ```sh
   systemctl --user stop finrod-data.service
   mv ~/.local/share/finrod/data.crypt ~/.local/share/finrod/data.crypt.old
   tar -C ~/.local/share/finrod -xzf ~/finrod-data-<time>.tar.gz
   systemctl --user start finrod.service
   ```

3. When Finrod answers, delete `data.crypt.old` and the archive.

Backups made by hand before v0.7.0 hold the chats in plain form: keep them
private and out of Git.

## Matrix server

The messenger channel is a Matrix server on the mini PC. It runs as user
`joao`.

| Part | Where |
|---|---|
| Server name | `example.org`; user IDs are `@<name>:example.org`. Federation is off |
| Synapse | `127.0.0.1:8008`, published at `https://host.tailnet.ts.net:8448` |
| Matrix Authentication Service (MAS) | `127.0.0.1:8090`, published at `https://host.tailnet.ts.net:8449` |
| PostgreSQL, for MAS only | `127.0.0.1:5433` |
| Units | `~/.config/containers/systemd/matrix-{pg,mas,synapse}.container` (Podman Quadlet) |
| State | `~/matrix/`, mode `0700`: `secrets.env`, `mas/config.yaml`, `synapse/`, `pg/`, `accounts/` |
| Discovery | None. `example.org` has no public address, so the Tailscale name of the mini PC is not published. Clients sign in with the Synapse address |
| Tailnet access | The policy grant from the iPhone, laptop, and Mac mini to `minipc` allows `tcp:8448-8449` |

### Install

Copy `deploy/matrix-install.sh` to the mini PC and run it as `joao`, with
`MATRIX_SERVER_NAME` set to the server name, `MATRIX_HOST` to the mini
PC's Tailscale Serve name, and `MATRIX_USERS` to the people's user names,
separated by spaces. Set them in the environment or in
`~/matrix/install.conf`, which the script reads if it exists:

```sh
MATRIX_SERVER_NAME=example.org
MATRIX_HOST=host.tailnet.ts.net
MATRIX_USERS="alice bob"
```

It is safe to run again: it keeps existing secrets, configs, and accounts. It:

1. Writes the MAS and Synapse configs. Two settings differ from the
   generated files: the MAS `issuer` must be the public address, and
   Synapse must bind to `127.0.0.1` without the federation listener. The
   script stops if either is wrong.
2. Writes and starts the three Quadlet units.
3. Publishes the ports with Tailscale Serve. On `:8448`,
   `/_matrix/client/v3/{login,logout,refresh}` go to MAS, so that password
   login works for the bot and for Element X.
4. Creates an account for each name in `MATRIX_USERS`, and `finrod` (the bot). Each
   first password is in `~/matrix/accounts/<name>`, mode `0600`.

After the first sign-in, each person changes their password at
`https://host.tailnet.ts.net:8449/account/` and deletes their
file in `accounts/`. Keep `accounts/finrod`: the gateway reads it.

### Clients

Element X on the iPhones; Element Desktop on the computers. To sign in,
enter the server address `https://host.tailnet.ts.net:8448`. The
account is `@<name>:example.org`. Set up key backup and keep the recovery
key. For notifications, turn on **Settings > Notifications > Enable
notifications on this device** in Element X. Notifications need the mini
PC to reach `matrix.org`; they carry only event IDs.

### Gateway

The gateway is signed in as `finrod`. It joins a direct room only when a
known user invites it, and answers only in a room with exactly that user and
the bot. It sends text, voice notes, images, PDF files, and text files to
the user's Finrod; other files get a reply that lists what Finrod reads.

Settings, in `~/.local/share/finrod/gateway.env`, mode `0600`:

| Setting | Value |
| --- | --- |
| `MATRIX_HOMESERVER` | `https://host.tailnet.ts.net:8448`. Not `127.0.0.1:8008`: only this address sends password sign-in to MAS |
| `MATRIX_USER` | `@finrod:example.org` |
| `MATRIX_PASSWORD_FILE` | `/home/joao/matrix/accounts/finrod` |
| `FINROD_GATEWAY_TOKEN` | The same value as in `finrod.env`; create it with `openssl rand -hex 32` |
| `FINROD_GATEWAY_USERS` | `@marcos:example.org=http://127.0.0.1:8787`; separate more pairs with commas |

The unit sets `FINROD_GATEWAY_STATE` to `~/.local/share/finrod/gateway/`.
It holds the bot's login (`login.json`), its encryption and cross-signing
keys (`indexeddb/`), each user's room (`rooms.json`), and the reactions already handled (`reactions.json`). Keep it: with a
new state, the bot becomes a new device and cannot read older messages, and a
second cross-signing reset needs approval in MAS. The daily backup includes
it.

After the [first install](#first-install), start a direct chat with
`@finrod:example.org` in Element.
`finrod-update` restarts the gateway with each new release.

### Updates

The image versions are pinned in `deploy/matrix-install.sh`. To update,
change the version, run the script, and restart the three units with
`systemctl --user restart matrix-pg matrix-mas matrix-synapse`. Read the
Synapse and MAS upgrade notes first.

### Backup

The mini PC's daily backup (`minipc-backup.timer`, 03:15) includes
`~/matrix/`. It takes a read-only Btrfs snapshot of `/home` and uploads it
to Cloud Storage, so the PostgreSQL and SQLite files are crash-consistent.
A restore must bring back all of `~/matrix/`: the signing key and media in
`synapse/`, the MAS database in `pg/`, and `secrets.env`. Losing
`synapse/` or `pg/` loses every account and all history.

The archive is not encrypted before upload. It holds `secrets.env`, the
signing key, and the first passwords in `accounts/`. Messages in encrypted
rooms are stored encrypted. A restore of Matrix has not been tested.

## Troubleshooting

- **Finrod does not start:** run `journalctl --user -u finrod.service`. A
  configuration error names the setting to fix.
- **Model not found at startup:** set `FINROD_MODEL` to an ID in the provider's
  catalog. The error lists the first IDs of the catalog.
- **Update failed:** run `journalctl --user -u finrod-update.service`, or run
  `finrod-update` by hand to see its message.
- **Claude Code not found, or not logged in:** the error names the fix. Check
  `CLAUDE_DIRECTSDK_COMMAND` in `finrod.env`, and run `claude auth login`
  again as the user that runs Finrod.
- **Research rate limit:** Exa's free tier limits searches; wait and ask again.
- **Voice note answered with an error:** run the transcribe command by hand on an
  audio file in `~/.local/share/finrod/` to see its output. Finrod does not log it.
- **File answered with "Não consegui ler esse arquivo":** the PDF has no
  text, as a scan does, or the image or PDF is damaged. Finrod reads the text
  of a PDF, not its pictures.
- **Gateway does not answer:** run `journalctl --user -u finrod-gateway.service`.
- **Storage failure:** Finrod exits so systemd restarts it. Check disk space
  and the journal.
