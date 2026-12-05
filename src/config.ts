import * as fs from "fs";
import * as path from "path";

/**
 * Runtime configuration for the Telegram downloader.
 * Credentials come from environment variables (never hard-coded):
 *   TG_API_ID     - api_id from https://my.telegram.org
 *   TG_API_HASH   - api_hash from https://my.telegram.org
 *   TG_PHONE      - phone number in international format (optional; prompted if missing)
 *   TG_SESSION    - path to the session file (optional)
 *   TG_OUT_DIR    - default download directory (optional)
 */

export interface Config {
  apiId: number;
  apiHash: string;
  phone?: string;
  sessionPath: string;
  outDir: string;
}

const DATA_DIR = path.join(process.cwd(), ".teleflow");

/** Directory for local state (session, history). */
export function dataDir(): string {
  return DATA_DIR;
}

export function defaultOutDir(): string {
  return process.env.TG_OUT_DIR || path.join(process.cwd(), "downloads");
}

export function loadConfig(): Config {
  const apiIdRaw = process.env.TG_API_ID;
  const apiHash = process.env.TG_API_HASH;
  if (!apiIdRaw || !apiHash) {
    throw new Error(
      "Missing Telegram API credentials.\n" +
        "Get api_id and api_hash from https://my.telegram.org, then export them:\n" +
        "  export TG_API_ID=123456\n" +
        "  export TG_API_HASH=abcdef0123456789abcdef0123456789",
    );
  }
  const apiId = Number(apiIdRaw);
  if (!Number.isInteger(apiId) || apiId <= 0) {
    throw new Error(`TG_API_ID must be a positive integer, got: ${apiIdRaw}`);
  }
  return {
    apiId,
    apiHash,
    phone: process.env.TG_PHONE || undefined,
    sessionPath: process.env.TG_SESSION || path.join(DATA_DIR, "session.txt"),
    outDir: defaultOutDir(),
  };
}

export function ensureDataDir(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

export function readSession(sessionPath: string): string {
  try {
    const s = fs.readFileSync(sessionPath, "utf8").trim();
    return s;
  } catch {
    return "";
  }
}

export function writeSession(sessionPath: string, session: string): void {
  fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
  fs.writeFileSync(sessionPath, session, { mode: 0o600 });
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n;
  let u = -1;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v.toFixed(2)} ${units[u]}`;
}

export function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}
