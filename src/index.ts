#!/usr/bin/env node
import * as path from "path";
import { Api, TelegramClient } from "teleproto";
import { loadConfig, defaultOutDir } from "./config";
import { connectOrThrow, createClient, login } from "./client";
import { parseLink, resolveFile, resolveMessage, ResolvedFile } from "./resolve";
import { classifyMedia, FileFilter, TypeFilter } from "./filters";
import { OrganiseMode } from "./organise";
import { HistoryStore } from "./history";
import { TokenBucket } from "./ratelimit";
import {
  DownloadJob,
  JobResult,
  RunOptions,
  RunSummary,
  emptySummary,
  runJob,
  tally,
} from "./runner";
import {
  parseChannelRef,
  iterChannelMessages,
  channelDisplayName,
} from "./channel";
import {
  parseLinkListFile,
  specsFromPositionals,
  LinkSpec,
} from "./linklist";
import { findPartFiles, outPathForPart } from "./resume";
import { ProgressBar } from "./progress";

const USAGE = `teleflow — Telegram file downloader (MTProto, resumable, parallel)

Usage:
  teleflow login
      Log in once and save the session. Prompts for phone, code and 2FA
      password if set. The session is saved to .teleflow/session.txt (mode 0600).

  teleflow download <link> [options]
      Download the file from a Telegram message link.
        https://t.me/<channel>/<messageId>
        https://t.me/c/<channelId>/<messageId>   (private channel)
      Or: teleflow download <channel> <messageId>
      Several links download one after another; a failure does not stop
      the rest. --list reads links from a text file instead.

  teleflow channel <channel> [options]
      Download every file in a channel or group (public or private, as
      long as you are a member). <channel> is a username, a t.me link,
      or a private-channel id. --from/--to limit the message id range,
      --limit caps how many files are downloaded.

  teleflow resume [options]
      Resume every interrupted or failed download: partial .part files
      are picked up where they left off, and downloads recorded as
      failed in the history are tried again.

  teleflow serve [--port <n>]
      Start the local HTTP server the Teleflow GUI talks to, on
      http://127.0.0.1:8787 by default (localhost only, never the
      network). The GUI lists your real dialogs, browses files, starts
      downloads and shows live progress through it. The server starts
      even with no session and no API credentials; the GUI's first-time
      wizard supplies the api_id and api_hash through it. Stop it with
      Ctrl+C.

Download options:
  --out <dir>        Output directory (default: ./downloads)
  --name <file>      Override the output file name (single download only)
  --workers <n>      Parallel pieces (default: 4)
  --retries <n>      Retries per piece (default: 5)
  --list <file>      Text file with one link per line (# comments, blank
                     lines ignored; "<channel> <id>" pairs also work)
  --type <kind>      Only download this kind: video, audio, photo,
                     document, all (default: all)
  --match <glob>     Only download files whose name matches, e.g. "*.pdf"
  --organise <mode>  Sort into subfolders: channel, date (YYYY-MM),
                     type, none (default: none)
  --force            Re-download even if already downloaded
  --save-caption     Save the message text next to the file as .txt
  --speed-limit <n>  Cap total download speed, in MB/s

Server options:
  --port <n>         Port for teleflow serve (default: 8787)

Channel options (in addition to the download options above, except --name):
  --from <id>        First message id to consider (inclusive)
  --to <id>          Last message id to consider (inclusive)
  --limit <n>        Download at most this many files

Credentials (from https://my.telegram.org):
  TG_API_ID, TG_API_HASH   (required)
  TG_PHONE                 (optional; prompted if missing)
  TG_SESSION               (optional session file path)
  TG_OUT_DIR               (optional default output directory)

Resume: downloads are split into 1 MB pieces. Completed pieces are recorded
in <file>.part.state.json, so a killed or crashed run resumes where it left
off. A partial file is kept as <file>.part and renamed only when complete.
Completed downloads are recorded in .teleflow/history.json, so a repeat run
skips them (use --force to re-download) and teleflow resume can pick up
interrupted or failed ones.
`;

interface Flags {
  out?: string;
  name?: string;
  workers?: number;
  retries?: number;
  list?: string;
  type?: string;
  match?: string;
  organise?: string;
  force?: boolean;
  saveCaption?: boolean;
  speedLimit?: number;
  from?: number;
  to?: number;
  limit?: number;
  port?: number;
  positional: string[];
}

const VALUE_FLAGS = new Set([
  "--out",
  "--name",
  "--workers",
  "--retries",
  "--list",
  "--type",
  "--match",
  "--organise",
  "--speed-limit",
  "--from",
  "--to",
  "--limit",
  "--port",
]);

function parseArgs(argv: string[]): { command: string; flags: Flags } {
  const flags: Flags = { positional: [] };
  let command = "";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (VALUE_FLAGS.has(a)) {
      const v = argv[++i];
      if (v === undefined) throw new Error(`Missing value for ${a}.`);
      if (a === "--out") flags.out = v;
      else if (a === "--name") flags.name = v;
      else if (a === "--list") flags.list = v;
      else if (a === "--type") flags.type = v;
      else if (a === "--match") flags.match = v;
      else if (a === "--organise") flags.organise = v;
      else if (a === "--workers") flags.workers = Number(v);
      else if (a === "--retries") flags.retries = Number(v);
      else if (a === "--speed-limit") flags.speedLimit = Number(v);
      else if (a === "--from") flags.from = Number(v);
      else if (a === "--to") flags.to = Number(v);
      else if (a === "--limit") flags.limit = Number(v);
      else if (a === "--port") flags.port = Number(v);
    } else if (a === "--force") {
      flags.force = true;
    } else if (a === "--save-caption") {
      flags.saveCaption = true;
    } else if (a === "--help" || a === "-h") {
      command = "help";
    } else if (!command) {
      command = a;
    } else {
      flags.positional.push(a);
    }
  }
  return { command, flags };
}

function validateCommonFlags(flags: Flags): void {
  if (flags.workers !== undefined && (!Number.isInteger(flags.workers) || flags.workers < 1)) {
    throw new Error("--workers must be a positive integer.");
  }
  if (flags.retries !== undefined && (!Number.isInteger(flags.retries) || flags.retries < 0)) {
    throw new Error("--retries must be a non-negative integer.");
  }
  if (
    flags.type !== undefined &&
    !["video", "audio", "photo", "document", "all"].includes(flags.type)
  ) {
    throw new Error(
      `--type must be one of video, audio, photo, document, all. Got: ${flags.type}`,
    );
  }
  if (
    flags.organise !== undefined &&
    !["channel", "date", "type", "none"].includes(flags.organise)
  ) {
    throw new Error(
      `--organise must be one of channel, date, type, none. Got: ${flags.organise}`,
    );
  }
  if (
    flags.speedLimit !== undefined &&
    (!Number.isFinite(flags.speedLimit) || flags.speedLimit <= 0)
  ) {
    throw new Error("--speed-limit must be a positive number (MB/s).");
  }
  for (const [name, v] of [
    ["--from", flags.from],
    ["--to", flags.to],
    ["--limit", flags.limit],
  ] as const) {
    if (v !== undefined && (!Number.isInteger(v) || v < 1)) {
      throw new Error(`${name} must be a positive integer.`);
    }
  }
  if (
    flags.from !== undefined &&
    flags.to !== undefined &&
    flags.from > flags.to
  ) {
    throw new Error("--from must not be greater than --to.");
  }
}

/** Shared per-run setup: history, speed limiter and the runner options. */
function buildRunOptions(
  flags: Flags,
  outDir: string,
  bar: ProgressBar,
  signal: AbortSignal,
  channelName?: string,
  log = true,
): { runOpts: RunOptions; history: HistoryStore } {
  const filter: FileFilter | undefined =
    flags.type || flags.match
      ? {
          type: (flags.type as TypeFilter | undefined) ?? "all",
          match: flags.match,
        }
      : undefined;
  const limiter =
    flags.speedLimit !== undefined
      ? new TokenBucket(flags.speedLimit * 1024 * 1024)
      : undefined;
  const history = HistoryStore.load();
  const runOpts: RunOptions = {
    outDir,
    workers: flags.workers,
    maxRetries: flags.retries,
    filter,
    organise: (flags.organise as OrganiseMode | undefined) ?? "none",
    channelName,
    force: flags.force,
    saveCaption: flags.saveCaption,
    limiter,
    signal,
    onProgress: (d, t) => bar.update(d, t),
    log,
  };
  return { runOpts, history };
}

function logResult(result: JobResult): void {
  if (result.status === "skipped") {
    console.log(
      `Skipped: ${result.label}${result.reason ? ` (${result.reason})` : ""}`,
    );
  } else if (result.status === "filtered") {
    console.log(`Skipped (filter): ${result.label}`);
  } else if (result.status === "failed") {
    console.log(
      `Failed: ${result.label}${result.error ? ` — ${result.error}` : ""}`,
    );
  }
  // "downloaded" is already announced by downloadFile's "Saved:" line.
}

function printSummary(summary: RunSummary, extra = ""): void {
  console.log(
    `\nSummary: ${summary.downloaded} downloaded, ${summary.skipped} skipped, ` +
      `${summary.failed} failed, ${summary.filtered} filtered${extra}.`,
  );
  const failed = summary.results.filter((r) => r.status === "failed");
  if (failed.length > 0) {
    console.log("Failed:");
    for (const r of failed) {
      console.log(`  ${r.label}${r.error ? ` — ${r.error}` : ""}`);
    }
  }
}

function jobFromResolved(
  file: ResolvedFile,
  entity: string,
  messageId: number,
): DownloadJob {
  const kind = classifyMedia(file.message) ?? "document";
  const date = (file.message as Api.Message).date ?? 0;
  return { file, entity, messageId, date, kind };
}

async function cmdDownload(
  client: TelegramClient,
  flags: Flags,
  specs: LinkSpec[],
  abort: AbortController,
): Promise<void> {
  const outDir = flags.out || defaultOutDir();
  const bar = new ProgressBar();
  const single = specs.length === 1;
  const { runOpts, history } = buildRunOptions(
    flags,
    outDir,
    bar,
    abort.signal,
    undefined,
    !single,
  );
  if (single && flags.name) runOpts.nameOverride = flags.name;

  const summary = emptySummary();
  for (const spec of specs) {
    if (abort.signal.aborted) break;
    let file: ResolvedFile;
    try {
      file = await resolveFile(client, spec.link, spec.extraArg);
    } catch (err) {
      const label = spec.extraArg
        ? `${spec.link}/${spec.extraArg}`
        : spec.link;
      tally(summary, {
        status: "failed",
        label,
        error: (err as Error).message,
      });
      console.log(`Failed to resolve ${label}: ${(err as Error).message}`);
      continue;
    }
    const { entity, messageId } = parseLink(spec.link, spec.extraArg);
    if (single) {
      console.log(
        `File: ${file.fileName} (${(file.fileSize / 1024 / 1024).toFixed(2)} MB) from ${file.label}`,
      );
    }
    const result = await runJob(
      client,
      jobFromResolved(file, entity, messageId),
      runOpts,
      history,
    );
    tally(summary, result);
    if (!single) logResult(result);
    else if (result.status === "filtered") {
      console.log(`Skipped (does not match filter): ${result.label}`);
    } else if (result.status === "skipped" || result.status === "failed") {
      logResult(result);
    }
  }
  bar.finish();
  if (!single) printSummary(summary);
}

async function cmdChannel(
  client: TelegramClient,
  flags: Flags,
  abort: AbortController,
): Promise<void> {
  const ref = flags.positional[0];
  if (!ref) {
    console.error("Missing channel.\n" + USAGE);
    process.exitCode = 2;
    return;
  }
  if (flags.name) {
    throw new Error("--name only applies to a single download.");
  }
  const entity = parseChannelRef(ref);
  const outDir = flags.out || defaultOutDir();
  const bar = new ProgressBar();
  const peer = await client.getEntity(entity);
  const channelName = channelDisplayName(peer, entity);
  const { runOpts, history } = buildRunOptions(
    flags,
    outDir,
    bar,
    abort.signal,
    channelName,
    true,
  );

  const summary = emptySummary();
  let noMedia = 0;
  let scanned = 0;
  for await (const message of iterChannelMessages(client, peer, {
    from: flags.from,
    to: flags.to,
  })) {
    if (abort.signal.aborted) break;
    if (flags.limit !== undefined && summary.downloaded >= flags.limit) break;
    scanned++;
    const kind = classifyMedia(message);
    if (!kind) {
      noMedia++;
      continue;
    }
    let file: ResolvedFile;
    try {
      file = resolveMessage(message, entity, message.id);
    } catch {
      noMedia++;
      continue;
    }
    const job: DownloadJob = {
      file,
      entity,
      messageId: message.id,
      date: message.date ?? 0,
      kind,
    };
    const result = await runJob(client, job, runOpts, history);
    tally(summary, result);
    logResult(result);
  }
  bar.finish();
  console.log(`\nScanned ${scanned} message(s) in ${channelName}.`);
  printSummary(summary, `, ${noMedia} without a file`);
}

async function cmdResume(
  client: TelegramClient,
  flags: Flags,
  abort: AbortController,
): Promise<void> {
  const outDir = flags.out || defaultOutDir();
  const bar = new ProgressBar();
  const { runOpts, history } = buildRunOptions(
    flags,
    outDir,
    bar,
    abort.signal,
    undefined,
    true,
  );

  const candidates = [
    ...history.byStatus("in-progress"),
    ...history.byStatus("failed"),
  ];
  const partFiles = findPartFiles(outDir);
  const knownOutPaths = new Set(candidates.map((c) => c.outPath));
  for (const pf of partFiles) {
    if (!knownOutPaths.has(outPathForPart(pf))) {
      console.log(
        `Cannot resume ${pf}: no history entry for it (unknown source message).`,
      );
    }
  }

  if (candidates.length === 0) {
    console.log("Nothing to resume.");
    return;
  }

  const summary = emptySummary();
  for (const entry of candidates) {
    if (abort.signal.aborted) break;
    let file: ResolvedFile;
    try {
      file = await resolveFile(client, entry.entity, String(entry.messageId));
    } catch (err) {
      tally(summary, {
        status: "failed",
        label: `${entry.entity}/${entry.messageId}`,
        error: (err as Error).message,
      });
      console.log(
        `Failed to resolve ${entry.entity}/${entry.messageId}: ${(err as Error).message}`,
      );
      continue;
    }
    const job: DownloadJob = {
      ...jobFromResolved(file, entry.entity, entry.messageId),
      outPathOverride: entry.outPath,
    };
    const result = await runJob(client, job, runOpts, history);
    tally(summary, result);
    logResult(result);
  }
  bar.finish();
  printSummary(summary);
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));

  if (!command || command === "help") {
    console.log(USAGE);
    return;
  }

  // Validate the download arguments before demanding credentials, so a
  // bare `teleflow download` reports the missing link, not missing API keys.
  if (command === "download" && !flags.positional[0] && !flags.list) {
    console.error("Missing link.\n" + USAGE);
    process.exitCode = 2;
    return;
  }
  if (command === "channel" && !flags.positional[0]) {
    console.error("Missing channel.\n" + USAGE);
    process.exitCode = 2;
    return;
  }

  // `serve` starts with no session and no credentials: the GUI's
  // first-time wizard supplies the api_id/api_hash through it. Handle
  // it before loadConfig(), which would otherwise demand credentials.
  if (command === "serve") {
    if (
      flags.port !== undefined &&
      (!Number.isInteger(flags.port) || flags.port < 1 || flags.port > 65535)
    ) {
      throw new Error("--port must be an integer between 1 and 65535.");
    }
    const { serve } = await import("./server");
    await serve(flags.port ?? 8787);
    return;
  }

  const cfg = loadConfig();

  if (command === "login") {
    const client = await createClient(cfg);
    try {
      await client.connect();
      await login(client, cfg);
    } finally {
      await client.disconnect();
    }
    return;
  }

  if (command === "download" || command === "channel" || command === "resume") {
    validateCommonFlags(flags);
    let specs: LinkSpec[] = [];
    if (command === "download") {
      // Read the list file before connecting, so a bad path fails fast.
      specs = [
        ...(flags.list ? parseLinkListFile(flags.list) : []),
        ...specsFromPositionals(flags.positional),
      ];
      if (specs.length === 0) {
        console.error("Missing link.\n" + USAGE);
        process.exitCode = 2;
        return;
      }
      if (flags.name && specs.length > 1) {
        throw new Error("--name only applies to a single download.");
      }
    }
    if (command === "resume" && flags.name) {
      throw new Error("--name only applies to a single download.");
    }

    const client = await createClient(cfg);
    const abort = new AbortController();
    process.on("SIGINT", () => {
      console.log("\nInterrupted. Progress is saved — run the same command to resume.");
      abort.abort();
    });
    try {
      await connectOrThrow(client, cfg);
      if (command === "download") {
        await cmdDownload(client, flags, specs, abort);
      } else if (command === "channel") {
        await cmdChannel(client, flags, abort);
      } else {
        await cmdResume(client, flags, abort);
      }
    } finally {
      await client.disconnect();
    }
    return;
  }

  console.error(`Unknown command: ${command}\n` + USAGE);
  process.exitCode = 2;
}

main().catch((err: Error) => {
  console.error(`Error: ${err.message}`);
  process.exitCode = 1;
});
