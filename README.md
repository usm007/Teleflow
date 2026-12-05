<p align="center">
  <img src="docs/images/teleflow-banner.svg" alt="Teleflow — resumable, parallel Telegram downloads" width="1200">
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-5.0.0-blue" alt="version 5.0.0">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="license MIT">
  <img src="https://img.shields.io/badge/node-%3E%3D18-brightgreen" alt="Node.js 18+">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey" alt="Windows, macOS, Linux">
</p>

# Teleflow — a Telegram file downloader that doesn't give up

**Resumable, parallel Telegram downloads with no 20 MB cap.** Teleflow is a
Telegram file downloader built on MTProto as a user client — not the Bot API,
which caps downloads at 20 MB. It splits every file into 1 MB pieces,
downloads them in parallel, and resumes exactly where it left off, even
after a hard kill. CLI, local server, web GUI, and a self-contained desktop
app — one codebase, Windows, macOS and Linux.

![Teleflow GUI — Downloads view](docs/images/gui-downloads.png)

## Why Teleflow

Most Telegram downloaders are unstable for the same reason: they are missing
the pieces that make a long download survive the real world. Teleflow has
them.

- **Parallel pieces.** Every file is split into 1 MB pieces, downloaded
  4 at a time by default. A slow or failed piece never blocks the rest.
- **Resume that survives a hard kill.** Completed pieces are recorded in
  `<file>.part.state.json`. Kill the process (even with SIGKILL), restart,
  and it re-fetches only the missing pieces — 0 re-fetch of finished work.
  A partially written piece is never trusted; it is re-downloaded in full.
- **File-reference refresh.** If a file reference expires mid-download,
  the downloader re-resolves the message and retries the piece (up to
  3 refreshes per piece) instead of failing the run.
- **FloodWait honoured.** On `FloodWaitError` it waits exactly the seconds
  Telegram demands (plus a small buffer), then retries the same piece
  without burning a retry.
- **Per-piece retry + atomic finish.** Failed pieces retry with
  exponential backoff (5 by default). Data goes to `<file>.part` and is
  only renamed to the final name after the size is verified, so you never
  get a half file that looks complete.
- **Bulk channel + batch.** Download a whole channel, a message range, or
  a list of links from a text file — with type/name filters, auto-organise
  into subfolders, skip-duplicates history, captions saved as `.txt`, a
  speed limit, and `teleflow resume` for everything interrupted.
- **A real GUI.** A web interface (Astryx design) with Downloads,
  Channels, Batch, History and Settings; browse every chat and channel in
  your Telegram account, search by name, preview files, and watch live
  progress with speed and ETA. A first-time login wizard walks you through
  the `api_id` / `api_hash` setup.
- **Desktop app.** The server + GUI in one double-clickable app — no
  terminal, no separate server to run. Installers for Windows, macOS and
  Linux (see below).

## Screenshots

| Channels — every dialog, grouped and searchable | Settings — session and defaults |
|---|---|
| ![Teleflow GUI — Channels view](docs/images/gui-channels.png) | ![Teleflow GUI — Settings view](docs/images/gui-settings.png) |
| Browse channels, supergroups, groups, chats, bots and Saved Messages, with a name search. Falls back to clearly labelled demo data when the server isn't running. | Your MTProto session, login, and the defaults every new download uses — output folder, workers, speed limit, notifications. |

**First-time setup.** The login wizard explains where to get an
`api_id` and `api_hash` (my.telegram.org), then walks through phone
number, code, and 2FA if enabled.

![Teleflow GUI — first-time setup wizard](docs/images/gui-onboarding.png)

## Quick start

Node.js 18+ is required.

```sh
npm install
npm run build
```

Get an `api_id` and `api_hash` from https://my.telegram.org (free, takes
about a minute), then export them — or let the GUI's first-time wizard
save them for you:

```sh
export TG_API_ID=123456
export TG_API_HASH=abcdef0123456789abcdef0123456789
```

```sh
# Log in once. Prompts for phone, the code Telegram sends, and the 2FA
# password if set. The session is saved to .teleflow/session.txt (mode 0600).
node dist/index.js login

# Download a file from a message link.
node dist/index.js download https://t.me/<channel>/<messageId>

# Download every file in a channel (public or private, as long as you are a member).
node dist/index.js channel somechannel

# Resume every interrupted or failed download.
node dist/index.js resume

# Start the local server for the GUI.
node dist/index.js serve   # http://127.0.0.1:8787
```

Or skip the terminal: build the desktop app (below), open it, and the
login wizard handles the first run.

## Supported platforms and devices

| Device | Works? | Notes |
|---|---|---|
| Windows 10 / 11 | Yes | CLI, server, and desktop app (`.exe` installer + portable). The main target. |
| macOS | Yes | CLI, server, and desktop app (`.dmg`, Intel + Apple Silicon). |
| Linux | Yes | CLI, server, and desktop app (`.AppImage` + `.deb`). Also runs on a Raspberry Pi or home server. |
| Any browser (desktop) | Yes, as the GUI | Open the GUI in the browser; it talks to the server on the same machine (`localhost:8787`). |
| Android phone / iPhone | As a remote | The GUI opens in the mobile browser, but it needs the server — on the phone it looks for `localhost` on the phone, so it cannot reach a server on your PC out of the box. Point it at your PC's address (server-address setting) to control the PC server from your phone. |
| Android / iOS app | Not yet | No native mobile app and no packaged `.exe` for the CLI yet. The desktop app installers (below) are the packaged form. |

## How it works

![Teleflow architecture](docs/images/architecture.svg)

- **CLI** (`teleflow download`, `channel`, `resume`, `serve`) and the
  **server** share the same download engine.
- The **server** (`teleflow serve`) binds `127.0.0.1:8787` — localhost
  only, never reachable from the network — and exposes the GUI's API.
- The **GUI** is a static page: it fetches your dialogs, files, jobs and
  history from the server, and starts real downloads through it.
- The **desktop app** bundles the server + GUI in one Electron app, so
  there is nothing extra to run.

## Desktop app (installers)

The desktop app is the server + GUI in one double-clickable app. It
starts its own internal server on localhost, opens the GUI in its own
window, and stops the server when you quit. No terminal, no separate
`teleflow serve` to remember. The first run shows the login wizard
(api_id and api_hash from https://my.telegram.org, then your phone
number and the code Telegram sends); after that it just opens.

You need Node.js 18+ and npm only to **build** the installers. The
installed app itself needs nothing else — Electron bundles Chromium
and Node.js inside it.

```sh
npm install
npm run build          # compile the TypeScript server first
npm run dist           # installer for the OS you are on
npm run dist:win       # Windows installer + portable exe
npm run dist:mac       # macOS .dmg
npm run dist:linux     # Linux .AppImage + .deb
```

Installers are written to `dist-installers/`. What each one produces:

| OS | Output |
|---|---|
| Windows | `Teleflow Setup 5.0.0.exe` (one-click, per-user installer, desktop + Start menu shortcuts) and `Teleflow 5.0.0.exe` (portable, runs with no install) |
| macOS | `Teleflow-5.0.0.dmg` (Intel and Apple Silicon) |
| Linux | `Teleflow-5.0.0.AppImage` and `teleflow_5.0.0_amd64.deb` |

Where the app keeps its data: the desktop app stores its session,
api credentials, history and settings in the OS app-data folder —
`%APPDATA%/Teleflow` on Windows,
`~/Library/Application Support/Teleflow` on macOS,
`~/.config/Teleflow` on Linux. Downloads go to your OS Downloads
folder by default (change it in the GUI's Settings). This is different
from the CLI, which keeps its state in `.teleflow/` next to where you
run it. The two do not share a session: log in once in the app, and
once on the CLI if you use both.

Unsigned apps: no code signing is configured (no certificate here), so
the Windows installer will show a SmartScreen warning ("Windows
protected your PC" → More info → Run anyway) and macOS will need a
right-click → Open the first time (Gatekeeper), because the app is
unsigned. Add a certificate and the signing options in
`electron-builder.yml` to remove those warnings.

Building a Windows installer from Linux or macOS works with
electron-builder, but the resulting `.exe` cannot be tested on Linux —
build it there and test it on a Windows PC.

## Usage (CLI)

```sh
# Download a file from a message link.
node dist/index.js download https://t.me/<channel>/<messageId>
node dist/index.js download https://t.me/c/<channelId>/<messageId>
node dist/index.js download <channel> <messageId>

# Several links in one go (downloaded in sequence; a failure does not
# stop the rest, and a summary is printed at the end).
node dist/index.js download https://t.me/a/1 https://t.me/b/2 https://t.me/c/3

# A list of links from a text file (one per line; # comments and blank
# lines ignored; "<channel> <id>" pairs also work).
node dist/index.js download --list links.txt

# Download every file in a channel or group (public or private, as long
# as you are a member). A username, a t.me link, or a private-channel id.
node dist/index.js channel somechannel
node dist/index.js channel https://t.me/somechannel --from 100 --to 200
node dist/index.js channel somechannel --limit 50 --type video

# Resume every interrupted or failed download.
node dist/index.js resume
node dist/index.js resume --out ./downloads

# Options (download, channel and resume):
#   --out <dir>        Output directory (default: ./downloads)
#   --name <file>      Override the output file name (single download only)
#   --workers <n>      Parallel pieces (default: 4)
#   --retries <n>      Retries per piece (default: 5)
#   --list <file>      Text file with one link per line
#   --type <kind>      Only this kind: video, audio, photo, document, all
#   --match <glob>     Only files whose name matches, e.g. "*.pdf"
#   --organise <mode>  Sort into subfolders: channel, date, type, none
#   --force            Re-download even if already downloaded
#   --save-caption     Save the message text next to the file as .txt
#   --speed-limit <n>  Cap total download speed, in MB/s
# Channel options (also): --from <id>, --to <id>, --limit <n>
```

Press Ctrl+C to stop. Progress is saved, so run the same command again to
resume. If a complete file already exists with the right size, it is skipped.

## Teleflow server (for the GUI)

The GUI is a static page, so it talks to a small local server for
everything real: your dialogs, file browsing, downloads and progress.

```sh
teleflow serve                 # http://127.0.0.1:8787
teleflow serve --port 9000     # another port
```

The server binds **localhost only** (`127.0.0.1`) — it is never reachable
from the network. It starts even with no session and no API credentials;
the GUI's first-time wizard supplies the `api_id` and `api_hash` through
it, and they are saved to `.teleflow/api.json` (mode 0600) for later runs.
The CLI also reads that file, so `TG_API_ID`/`TG_API_HASH` in the
environment are no longer the only way to provide credentials (they still
take priority when set). Stop the server with Ctrl+C; it disconnects
cleanly.

Endpoints (all under `/api`, all JSON, CORS enabled for the GUI):

| Endpoint | What it does |
|---|---|
| `GET /api/session` | Whether a saved session is valid; `{loggedIn, user?}` |
| `POST /api/login/credentials` | Save `{apiId, apiHash}` (validated first) |
| `POST /api/login/phone` | Send the login code to `{phone}` |
| `POST /api/login/code` | Submit `{code}`; `{needsPassword}` when 2FA is on |
| `POST /api/login/password` | Submit the 2FA `{password}` |
| `POST /api/login/resend` | Resend the login code |
| `GET /api/dialogs` | All dialogs: channels, supergroups, groups, chats, bots, Saved Messages, sorted by name |
| `GET /api/dialogs/:id/files?limit=50` | Recent files in a dialog, newest first (max 200) |
| `POST /api/download` | Start a download from a message `{link}` or `{dialogId, messageId}`; returns a `jobId` at once |
| `GET /api/jobs` | Download jobs with live progress (downloaded, total, percent, speed, ETA) |
| `POST /api/jobs/:id/pause` / `resume` / `cancel` | Control a job |
| `GET /api/history` | Download history from `.teleflow/history.json` |
| `GET` / `POST /api/settings` | Server defaults: output dir, workers, speed limit, organise, save-caption, skip-duplicates |
| `POST /api/logout` | Disconnect and delete the saved session |

Every response is `{ok:true, ...}` on success or
`{ok:false, error:"..."}` on failure, with a matching HTTP status.

## History, duplicates and resume

Completed downloads are recorded in `.teleflow/history.json` (channel, message
id, file name, size, path, when it finished). A repeat run skips anything
already recorded as completed whose file is still on disk with the right
size; `--force` re-downloads it. A download that is interrupted or fails
is recorded as `in-progress` or `failed`, and `teleflow resume` picks those
up again — partial `.part` files resume from the pieces they already have.
`teleflow resume` also scans the output directory for `.part` files; one with
no history entry (so its source message is unknown) is reported and left
alone.

## Organising, filtering and captions

- `--organise channel` puts each file under `<out>/<channel-name>/`;
  `date` under `<out>/<YYYY-MM>/` (message date); `type` under
  `<out>/<video|audio|photo|document>/`. Default `none` keeps files flat.
- `--type` and `--match` filter what is downloaded. A photo is any image
  (a photo, or an image sent as a file); anything else that is a file
  (PDF, zip, ...) is a document. `--match` is a glob (`*.pdf`, `*.mp3`),
  matched case-insensitively.
- `--save-caption` writes the message text next to the file as `.txt`
  (same base name), so the context travels with the download.
- `--speed-limit` caps the total throughput in MB/s across all workers
  (and across a whole batch or channel run), using a token bucket.

## Why this one is stable

The usual reason a Telegram downloader is unstable is not the language —
it is the missing pieces. This one has them:

- **Parallel pieces.** A file is split into 1 MB pieces. Each piece is
  downloaded independently with `iterDownload(offset, limit)`, 4 at a time
  by default. A slow or failed piece never blocks the rest.
- **Resume.** Completed pieces are recorded in `<file>.part.state.json`.
  A killed or crashed run resumes from the pieces it already has. The
  temp file is opened without truncating, so already-downloaded pieces
  are kept. Resume works between sessions: re-run the same command (or
  `teleflow resume`) and it picks up exactly where it left off. A partially
  written piece is never trusted — it is not marked done, so it is
  re-downloaded in full.
- **File-reference refresh.** If a file reference expires in the middle
  of a long download, the downloader re-fetches the message and retries
  the piece against the fresh reference (up to 3 refreshes per piece),
  so the run keeps going instead of failing. Re-running also fixes it,
  since resume always re-resolves the message.
- **Per-piece retry.** A failed piece is retried with exponential backoff
  (up to 5 times by default). A transient network error never kills the
  whole download.
- **FloodWait honoured.** On `FloodWaitError` the worker waits exactly the
  seconds Telegram demands (plus a small buffer), then retries the same
  piece without burning a retry.
- **Atomic finish.** Data goes to `<file>.part`. Only after the size is
  verified is it renamed to the final name, so you never get a half file
  that looks complete.
- **Streaming.** Chunks are written to disk as they arrive; the whole file
  is never held in memory.

## What's new in v5.0

A complete rewrite of Teleflow. v5.0 replaces the Python/PySide6 v4.0 with a
TypeScript + Node.js downloader and a web GUI, keeping the same goal — fast,
stable, resumable Telegram downloads — and fixing the instability that made
v4.0 unreliable. The v4.0 Python code is preserved on the `legacy/v4`
branch. Highlights over v4.0:

- Parallel 1 MB pieces with per-piece retry and FloodWait handling.
- Pause and resume that survives between sessions (even after a hard kill),
  with a file-reference refresh so long downloads don't fail mid-way.
- Bulk channel download, batch link lists, type/name filters, auto-organise,
  skip-duplicates history, captions, speed limit, and `teleflow resume`.
- A web GUI with channel browsing, settings, history, drag and drop, and a
  light/dark theme — plus a local server (`teleflow serve`) and a
  self-contained desktop app with installers.
- Cross-platform: one codebase runs on Windows, Linux and macOS.

## Tests

```sh
npm test                          # pure logic: links, resume state, pieces, config,
                                  # link lists, filters, organise, history, captions,
                                  # speed limiter, resume scan, channel refs
node test/mock-download-test.js   # downloader core + runner with a mock Telegram client
```

The mock test verifies, without any Telegram connection, that parallel
download produces the exact bytes, that a partial run resumes and only
fetches the missing pieces, and that a failing piece is retried — and that
the runner filters, skips duplicates from history, writes captions,
paces with the speed limiter, and records failures.

A live end-to-end download needs your own `TG_API_ID` / `TG_API_HASH`
and a phone code; that part cannot be tested without your credentials.

## Layout

- `src/index.ts` — CLI (`login`, `download`, `channel`, `resume`, `serve`, flags).
- `src/client.ts` — Teleproto client, auth, session persistence.
- `src/server.ts` — local HTTP server for the GUI (`/api`, CORS, localhost only).
- `src/resolve.ts` — message-link parsing, file resolution (name/size).
- `src/download.ts` — parallel pieces, resume state, retry, FloodWait,
  speed limiter, `--force`.
- `src/channel.ts` — channel references, message iteration, ranges.
- `src/linklist.ts` — batch link lists and multi-link arguments.
- `src/runner.ts` — per-file orchestration: filter, history, organise,
  caption, download, summary.
- `src/filters.ts` — media kinds, glob matching, type/name filters.
- `src/organise.ts` — `--organise` subfolder paths.
- `src/history.ts` — `.teleflow/history.json`: completed/failed/in-progress.
- `src/ratelimit.ts` — token-bucket speed limiter.
- `src/caption.ts` — `--save-caption` .txt files.
- `src/resume.ts` — scanning for `.part` files.
- `src/progress.ts` — progress bar (percent, speed, ETA).
- `src/config.ts` — credentials, paths, formatting helpers.
- `src/selftest.ts` — pure-logic self-test.
- `electron/main.js` — desktop app: starts the internal server, opens the GUI window.
- `gui/index.html` — the web GUI bundled into the desktop app.
- `test/mock-download-test.js` — mock-client integration test.

## Notes

- Uses [teleproto](https://npmjs.com/package/teleproto), the actively
  maintained fork of GramJS (`telegram` on npm is archived and no longer
  maintained).
- If `HTTPS_PROXY` / `https_proxy` is set, the client connects to Telegram
  through that HTTP proxy (CONNECT tunnel). This is required on machines
  whose egress goes through an HTTP proxy, where raw MTProto TCP is reset.
  With no proxy env var it connects directly.
- The session file is a login credential. Keep `.teleflow/session.txt` private
  (it is written with mode 0600) and never share it. The same goes for
  `.teleflow/api.json`, which holds your `api_id` and `api_hash`.
- Downloads are limited by Telegram to 2 GB per file (4 GB on Premium).

## Contributing

Issues and pull requests are welcome. If you change the downloader, run
`npm test` and `node test/mock-download-test.js` and keep them green. The
old Python v4.0 lives on the [`legacy/v4`](https://github.com/usm007/Teleflow/tree/legacy/v4)
branch if you need it.

## License

MIT — see [LICENSE](LICENSE).
