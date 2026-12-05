import * as fs from "fs";
import * as path from "path";
import { dataDir } from "./config";

/**
 * Download history (.teleflow/history.json). One entry per (channel, message
 * id). It powers two features:
 *   - Skip duplicates: a download is skipped when its entry is
 *     "completed" and the file exists on disk with the recorded size.
 *   - Resume: entries left "in-progress" or "failed" (an interrupted or
 *     failed download) can be re-attempted with `teleflow resume`.
 * The history file is local state, not a credential; it holds only file
 * names, sizes and paths.
 */

export type HistoryStatus = "in-progress" | "completed" | "failed";

export interface HistoryEntry {
  entity: string;
  messageId: number;
  fileName: string;
  fileSize: number;
  outPath: string;
  status: HistoryStatus;
  /** ISO timestamp, set when the download completes. */
  completedAt?: string;
  /** Error message, set when the download fails. */
  error?: string;
}

export function historyFilePath(): string {
  return path.join(dataDir(), "history.json");
}

function fileExistsWithSize(p: string, size: number): boolean {
  try {
    return fs.statSync(p).size === size;
  } catch {
    return false;
  }
}

export class HistoryStore {
  private entries = new Map<string, HistoryEntry>();

  constructor(private readonly filePath: string) {}

  /** Load the history file; a missing or corrupt file starts empty. */
  static load(filePath: string = historyFilePath()): HistoryStore {
    const store = new HistoryStore(filePath);
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const data = JSON.parse(raw) as Record<string, HistoryEntry>;
      for (const [key, entry] of Object.entries(data || {})) {
        if (
          entry &&
          typeof entry.entity === "string" &&
          Number.isInteger(entry.messageId)
        ) {
          store.entries.set(key, entry);
        }
      }
    } catch {
      // No history yet, or unreadable; start empty.
    }
    return store;
  }

  key(entity: string, messageId: number): string {
    return `${entity}/${messageId}`;
  }

  get(entity: string, messageId: number): HistoryEntry | undefined {
    return this.entries.get(this.key(entity, messageId));
  }

  set(entry: HistoryEntry): void {
    this.entries.set(this.key(entry.entity, entry.messageId), entry);
    this.save();
  }

  save(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const obj: Record<string, HistoryEntry> = {};
    for (const [k, v] of this.entries) obj[k] = v;
    fs.writeFileSync(this.filePath, JSON.stringify(obj, null, 2), "utf8");
  }

  all(): HistoryEntry[] {
    return [...this.entries.values()];
  }

  byStatus(status: HistoryStatus): HistoryEntry[] {
    return this.all().filter((e) => e.status === status);
  }

  recordStarted(
    entity: string,
    messageId: number,
    fileName: string,
    fileSize: number,
    outPath: string,
  ): void {
    this.set({
      entity,
      messageId,
      fileName,
      fileSize,
      outPath,
      status: "in-progress",
    });
  }

  recordCompleted(
    entity: string,
    messageId: number,
    fileName: string,
    fileSize: number,
    outPath: string,
  ): void {
    this.set({
      entity,
      messageId,
      fileName,
      fileSize,
      outPath,
      status: "completed",
      completedAt: new Date().toISOString(),
    });
  }

  recordFailed(
    entity: string,
    messageId: number,
    fileName: string,
    fileSize: number,
    outPath: string,
    error: string,
  ): void {
    this.set({
      entity,
      messageId,
      fileName,
      fileSize,
      outPath,
      status: "failed",
      error,
    });
  }

  /**
   * True when this (channel, message id) is recorded as completed and the
   * file is on disk with the right size — either at the recorded path or
   * at the path the caller intends to write to now.
   */
  isAlreadyDownloaded(
    entity: string,
    messageId: number,
    outPath: string,
    fileSize: number,
  ): boolean {
    const entry = this.get(entity, messageId);
    if (!entry || entry.status !== "completed") return false;
    if (fileExistsWithSize(entry.outPath, entry.fileSize)) return true;
    if (outPath !== entry.outPath && fileExistsWithSize(outPath, fileSize)) {
      return true;
    }
    return false;
  }
}
