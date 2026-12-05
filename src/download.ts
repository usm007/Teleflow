import * as fs from "fs";
import * as path from "path";
import { Api, TelegramClient, errors } from "teleproto";
import { formatBytes } from "./config";
import { TokenBucket } from "./ratelimit";

/**
 * The stable core. A file is split into fixed-size pieces (default 1 MB).
 * Each piece is downloaded independently with iterDownload(offset, limit)
 * and written to the right position in a temp file. Completed pieces are
 * recorded in a small state file, so a killed or crashed run resumes from
 * the pieces it already has instead of starting over.
 *
 * Failures are retried per piece (not per file) with exponential backoff.
 * A FloodWaitError makes the worker wait exactly the seconds Telegram
 * demands (plus a small buffer) before retrying the same piece.
 */

export const PIECE_SIZE = 1024 * 1024; // 1 MB
const REQUEST_SIZE = 512 * 1024; // 512 KB per MTProto request
const DEFAULT_WORKERS = 4;
const DEFAULT_MAX_RETRIES = 5;

export interface DownloadOptions {
  workers?: number;
  maxRetries?: number;
  onProgress?: (downloaded: number, total: number) => void;
  /** AbortSignal to cancel the download. */
  signal?: AbortSignal;
  /**
   * Shared token bucket for --speed-limit. Every chunk written goes
   * through it, so the cap is aggregate across all workers (and, when the
   * same bucket is shared, across a whole batch or channel run).
   */
  limiter?: TokenBucket;
  /**
   * Re-download even when the final file already exists with the right
   * size. The existing file (and any partial state) is removed first.
   */
  force?: boolean;
  /**
   * Re-fetch the message (a fresh file reference) when Telegram reports
   * that the file reference expired mid-download. Without this, a piece
   * whose reference expired inside one running process fails after its
   * retries; with it, the piece is retried against the fresh message.
   * Re-running the download also fixes it (resume re-resolves), but this
   * keeps a long download going without stopping.
   */
  refreshMessage?: () => Promise<Api.Message>;
}

interface ResumeState {
  fileName: string;
  fileSize: number;
  pieceSize: number;
  /** Sorted list of completed piece indices. */
  done: number[];
}

function statePath(tempPath: string): string {
  return `${tempPath}.state.json`;
}

export function readState(tempPath: string, fileSize: number): Set<number> {
  try {
    const raw = fs.readFileSync(statePath(tempPath), "utf8");
    const state = JSON.parse(raw) as ResumeState;
    if (state.fileSize !== fileSize || state.pieceSize !== PIECE_SIZE) {
      return new Set();
    }
    return new Set(state.done.filter((i) => Number.isInteger(i) && i >= 0));
  } catch {
    return new Set();
  }
}

export function writeState(tempPath: string, fileSize: number, done: Set<number>): void {
  const state: ResumeState = {
    fileName: path.basename(tempPath),
    fileSize,
    pieceSize: PIECE_SIZE,
    done: [...done].sort((a, b) => a - b),
  };
  fs.writeFileSync(statePath(tempPath), JSON.stringify(state));
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Download cancelled."));
      return;
    }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new Error("Download cancelled."));
      },
      { once: true },
    );
  });
}

function floodWaitSeconds(err: unknown): number | null {
  if (err instanceof errors.FloodWaitError) {
    const s = (err as errors.FloodWaitError).seconds;
    if (typeof s === "number" && s > 0) return s;
  }
  return null;
}

/** True when the error means the file reference is stale/expired. */
function isFileReferenceError(err: unknown): boolean {
  return (
    err instanceof errors.FileReferenceExpiredError ||
    err instanceof errors.FileReferenceInvalidError ||
    err instanceof errors.FileReferenceEmptyError
  );
}

/**
 * Download one piece (a byte range) by streaming it from Telegram and
 * writing it at the right offset in the temp file. `messageRef` holds the
 * message to download from; it is replaced in place when a refresh
 * supplies a fresh file reference, so all workers use the fresh one.
 */
async function downloadPiece(
  client: TelegramClient,
  messageRef: { current: Api.Message },
  tempHandle: fs.promises.FileHandle,
  pieceIndex: number,
  fileSize: number,
  opts: Required<Pick<DownloadOptions, "maxRetries">> & {
    onPieceProgress?: (bytes: number) => void;
    signal?: AbortSignal;
    limiter?: TokenBucket;
    /** Re-fetch the message; shared across workers, deduped by caller. */
    refresh?: () => Promise<Api.Message>;
  },
): Promise<void> {
  const start = pieceIndex * PIECE_SIZE;
  const end = Math.min(start + PIECE_SIZE, fileSize);
  const length = end - start;
  let attempt = 0;
  let refreshes = 0;
  const MAX_REFRESHES_PER_PIECE = 3;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (opts.signal?.aborted) throw new Error("Download cancelled.");
    try {
      let written = 0;
      const gen = client.iterDownload(messageRef.current, {
        offset: start,
        limit: length,
        requestSize: REQUEST_SIZE,
      });
      for await (const chunk of gen) {
        if (opts.signal?.aborted) throw new Error("Download cancelled.");
        const buf = chunk as Buffer;
        await tempHandle.write(buf, 0, buf.length, start + written);
        written += buf.length;
        // Pace the write through the shared limiter (--speed-limit).
        if (opts.limiter) await opts.limiter.consume(buf.length, opts.signal);
        opts.onPieceProgress?.(buf.length);
      }
      if (written !== length) {
        throw new Error(
          `Piece ${pieceIndex}: got ${written} bytes, expected ${length}.`,
        );
      }
      return;
    } catch (err) {
      if (isFileReferenceError(err) && opts.refresh && refreshes < MAX_REFRESHES_PER_PIECE) {
        // The file reference expired mid-download. Re-resolve the
        // message and retry this piece against the fresh reference,
        // without burning a retry attempt.
        refreshes++;
        console.log(
          `\nPiece ${pieceIndex}: file reference expired, re-resolving the message (refresh ${refreshes}/${MAX_REFRESHES_PER_PIECE})...`,
        );
        try {
          const fresh = await opts.refresh();
          messageRef.current = fresh;
        } catch (refreshErr) {
          console.log(
            `\nPiece ${pieceIndex}: re-resolve failed: ${(refreshErr as Error).message}. Falling back to normal retry.`,
          );
        }
        continue;
      }
      const wait = floodWaitSeconds(err);
      if (wait !== null) {
        // Telegram told us exactly how long to wait. Honour it, then retry
        // the same piece without burning a retry attempt.
        const ms = (wait + 5) * 1000;
        console.log(
          `\nFloodWait: Telegram asked us to wait ${wait}s. Waiting ${Math.ceil(ms / 1000)}s...`,
        );
        await sleep(ms, opts.signal);
        continue;
      }
      attempt++;
      if (attempt > opts.maxRetries) throw err;
      const backoff = Math.min(1000 * 2 ** (attempt - 1), 30000);
      console.log(
        `\nPiece ${pieceIndex} failed (attempt ${attempt}/${opts.maxRetries}): ${(err as Error).message}. Retrying in ${backoff / 1000}s...`,
      );
      await sleep(backoff, opts.signal);
    }
  }
}

/**
 * Download a resolved file to `outPath` with parallel pieces, resume and
 * retry. Returns the final path. The file is written to `<out>.part` and
 * atomically renamed only after the size is verified.
 */
export async function downloadFile(
  client: TelegramClient,
  message: Api.Message,
  fileSize: number,
  outPath: string,
  opts: DownloadOptions = {},
): Promise<string> {
  const workers = Math.max(1, opts.workers ?? DEFAULT_WORKERS);
  const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
  const tempPath = `${outPath}.part`;
  const totalPieces = Math.ceil(fileSize / PIECE_SIZE);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  // With --force, remove any existing final file (and partial state) so
  // the download starts from scratch instead of being skipped.
  if (opts.force) {
    for (const p of [outPath, tempPath, statePath(tempPath)]) {
      try {
        fs.unlinkSync(p);
      } catch {
        // Not present; fine.
      }
    }
  }

  // If a complete final file already exists, skip.
  try {
    const st = fs.statSync(outPath);
    if (st.size === fileSize) {
      console.log(`Already downloaded: ${outPath}`);
      return outPath;
    }
  } catch {
    // Not present; continue.
  }

  // Open (or create) the temp file and pre-size it so pieces can be
  // written at arbitrary offsets. Open with "r+" first so a resume keeps
  // the pieces already on disk; "w+" would truncate and destroy them.
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(tempPath, "r+");
  } catch {
    handle = await fs.promises.open(tempPath, "w+");
  }
  try {
    await handle.truncate(fileSize);
  } catch {
    // Truncate may fail on some filesystems; writes still land at offsets.
  }

  const done = readState(tempPath, fileSize);
  let downloaded = 0;
  for (const i of done) {
    const s = i * PIECE_SIZE;
    downloaded += Math.min(PIECE_SIZE, fileSize - s);
  }
  const report = () => opts.onProgress?.(downloaded, fileSize);
  report();

  // Shared work queue: piece indices not yet done.
  const queue: number[] = [];
  for (let i = 0; i < totalPieces; i++) {
    if (!done.has(i)) queue.push(i);
  }

  // The message to download from, shared by all workers. A refresh
  // replaces it in place so every worker uses the fresh file reference.
  const messageRef = { current: message };
  // Dedupe concurrent refreshes: if several workers hit an expired
  // reference at once, they share one re-resolve instead of each
  // fetching the message separately.
  let refreshInFlight: Promise<Api.Message> | null = null;
  const refresh = async (): Promise<Api.Message> => {
    if (!opts.refreshMessage) throw new Error("No refresh callback.");
    if (!refreshInFlight) {
      refreshInFlight = opts.refreshMessage().finally(() => {
        refreshInFlight = null;
      });
    }
    const fresh = await refreshInFlight;
    messageRef.current = fresh;
    return fresh;
  };

  const runWorker = async (): Promise<void> => {
    while (queue.length > 0) {
      if (opts.signal?.aborted) throw new Error("Download cancelled.");
      const piece = queue.shift();
      if (piece === undefined) return;
      await downloadPiece(client, messageRef, handle, piece, fileSize, {
        maxRetries,
        signal: opts.signal,
        limiter: opts.limiter,
        refresh: opts.refreshMessage ? refresh : undefined,
        onPieceProgress: (bytes) => {
          downloaded += bytes;
          report();
        },
      });
      done.add(piece);
      writeState(tempPath, fileSize, done);
    }
  };

  const pool: Promise<void>[] = [];
  for (let w = 0; w < Math.min(workers, Math.max(queue.length, 1)); w++) {
    pool.push(runWorker());
  }
  await Promise.all(pool);
  await handle.close();

  // Verify, then atomically rename into place.
  const finalStat = fs.statSync(tempPath);
  if (finalStat.size !== fileSize) {
    throw new Error(
      `Size mismatch after download: got ${finalStat.size}, expected ${fileSize}. Resume state kept; run again to finish.`,
    );
  }
  fs.renameSync(tempPath, outPath);
  try {
    fs.unlinkSync(statePath(tempPath));
  } catch {
    // State file already gone; fine.
  }
  console.log(`\nSaved: ${outPath} (${formatBytes(fileSize)})`);
  return outPath;
}
