import * as fs from "fs";
import * as path from "path";
import { TelegramClient } from "teleproto";
import { ResolvedFile } from "./resolve";
import { downloadFile } from "./download";
import { HistoryStore } from "./history";
import { FileFilter, MediaKind, matchesFilter } from "./filters";
import { OrganiseMode, organisePath } from "./organise";
import { writeCaption } from "./caption";
import { TokenBucket } from "./ratelimit";
import { formatBytes } from "./config";

/**
 * One file to download, with the metadata the runner needs for filtering,
 * organising, history and captions.
 */
export interface DownloadJob {
  file: ResolvedFile;
  /** Channel/group entity (username or -100 id) for history. */
  entity: string;
  messageId: number;
  /** Message date as a Unix timestamp in seconds. */
  date: number;
  kind: MediaKind;
  /**
   * Exact output path to use instead of building one from the organise
   * mode (used by `teleflow resume`, where the partial file already sits at
   * a recorded path).
   */
  outPathOverride?: string;
}

export interface RunOptions {
  outDir: string;
  /** Override the output file name (single downloads only). */
  nameOverride?: string;
  workers?: number;
  maxRetries?: number;
  filter?: FileFilter;
  organise?: OrganiseMode;
  /** Display name for --organise channel folders. Defaults to the entity. */
  channelName?: string;
  force?: boolean;
  saveCaption?: boolean;
  /** Shared token bucket for --speed-limit (aggregate across the run). */
  limiter?: TokenBucket;
  signal?: AbortSignal;
  /** Progress callback (drives the progress bar). */
  onProgress?: (downloaded: number, total: number) => void;
  /** Log "Downloading: ..." lines as each file starts. */
  log?: boolean;
}

export type JobStatus = "downloaded" | "skipped" | "failed" | "filtered";

export interface JobResult {
  status: JobStatus;
  label: string;
  outPath?: string;
  /** Why it was skipped, or the error when it failed. */
  reason?: string;
  error?: string;
}

export interface RunSummary {
  downloaded: number;
  skipped: number;
  failed: number;
  filtered: number;
  results: JobResult[];
}

export function emptySummary(): RunSummary {
  return { downloaded: 0, skipped: 0, failed: 0, filtered: 0, results: [] };
}

export function tally(summary: RunSummary, result: JobResult): void {
  summary.results.push(result);
  summary[result.status]++;
}

/** Caption text of a message, if it has any. */
function messageText(file: ResolvedFile): string {
  const m = file.message as unknown as { message?: unknown };
  return typeof m.message === "string" ? m.message : "";
}

/**
 * Download one file, applying (in order): the type/name filter, the
 * history duplicate check, the already-on-disk check, then the download
 * itself (with resume, retry and the speed limiter), the caption, and
 * the history record. Failures are returned, not thrown, so a batch or
 * channel run can continue with the next file.
 */
export async function runJob(
  client: TelegramClient,
  job: DownloadJob,
  opts: RunOptions,
  history: HistoryStore,
): Promise<JobResult> {
  const { file } = job;
  const label = file.label;

  // 1. Filter.
  if (opts.filter && !matchesFilter(job.kind, file.fileName, opts.filter)) {
    return { status: "filtered", label, reason: "does not match filter" };
  }

  // 2. Output path.
  const outPath =
    job.outPathOverride ??
    (opts.nameOverride
      ? path.join(opts.outDir, opts.nameOverride)
      : organisePath(
          opts.outDir,
          opts.organise ?? "none",
          {
            channelName: opts.channelName ?? job.entity,
            date: job.date,
            kind: job.kind,
          },
          file.fileName,
        ));

  // 3. History duplicate check (unless --force).
  if (
    !opts.force &&
    history.isAlreadyDownloaded(job.entity, job.messageId, outPath, file.fileSize)
  ) {
    return {
      status: "skipped",
      label,
      outPath,
      reason: "already in history",
    };
  }

  // 4. Already on disk with the right size (even without history).
  if (!opts.force) {
    try {
      const st = fs.statSync(outPath);
      if (st.size === file.fileSize) {
        history.recordCompleted(
          job.entity,
          job.messageId,
          file.fileName,
          file.fileSize,
          outPath,
        );
        return {
          status: "skipped",
          label,
          outPath,
          reason: "already on disk",
        };
      }
    } catch {
      // Not present; continue.
    }
  }

  // 5. Download (resume, retry, speed limiter inside downloadFile).
  if (opts.log) {
    console.log(
      `Downloading: ${file.fileName} (${formatBytes(file.fileSize)}) from ${label}`,
    );
  }
  history.recordStarted(
    job.entity,
    job.messageId,
    file.fileName,
    file.fileSize,
    outPath,
  );
  try {
    await downloadFile(client, file.message, file.fileSize, outPath, {
      workers: opts.workers,
      maxRetries: opts.maxRetries,
      limiter: opts.limiter,
      force: opts.force,
      signal: opts.signal,
      onProgress: opts.onProgress,
      // If a file reference expires mid-download, re-fetch the message
      // so the piece retries against a fresh reference instead of
      // failing the run. Resume would also fix it on re-run, but this
      // keeps a long download going without stopping.
      refreshMessage: async () => {
        const peer = await client.getEntity(job.entity);
        const messages = await client.getMessages(peer, {
          ids: [job.messageId],
        });
        const fresh = messages[0];
        if (!fresh) {
          throw new Error(`Message ${job.messageId} no longer exists in ${job.entity}.`);
        }
        return fresh;
      },
    });
    history.recordCompleted(
      job.entity,
      job.messageId,
      file.fileName,
      file.fileSize,
      outPath,
    );
    if (opts.saveCaption) {
      writeCaption(outPath, messageText(file));
    }
    return { status: "downloaded", label, outPath };
  } catch (err) {
    const message = (err as Error).message;
    history.recordFailed(
      job.entity,
      job.messageId,
      file.fileName,
      file.fileSize,
      outPath,
      message,
    );
    return { status: "failed", label, outPath, error: message };
  }
}

/** Run a list of jobs in sequence, continuing past individual failures. */
export async function runJobs(
  client: TelegramClient,
  jobs: DownloadJob[],
  opts: RunOptions,
  history: HistoryStore,
): Promise<RunSummary> {
  const summary = emptySummary();
  for (const job of jobs) {
    if (opts.signal?.aborted) break;
    tally(summary, await runJob(client, job, opts, history));
  }
  return summary;
}
