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
 *   TELEFLOW_DATA_DIR - directory for local state (session, history,
 *      api.json). The desktop app sets this to the OS app-data folder;
 *      the CLI defaults to .teleflow/ under the working directory.
 */

export interface Config {
  apiId: number;
  apiHash: string;
  phone?: string;
  sessionPath: string;
  outDir: string;
}

const DATA_DIR =
  process.env.TELEFLOW_DATA_DIR || path.join(process.cwd(), ".teleflow");

/** Directory for local state (session, history). */
export function dataDir(): string {
  return DATA_DIR;
}

export function defaultOutDir(): string {
  return process.env.TG_OUT_DIR || path.join(process.cwd(), "downloads");
}

export function apiCredentialsPath(): string {
  return path.join(DATA_DIR, "api.json");
}

/**
 * API credentials, resolved in this order:
 *   1. TG_API_ID / TG_API_HASH environment variables
 *   2. .teleflow/api.json (written by `teleflow serve` when the GUI's
 *      first-time wizard supplies the credentials)
 * Returns null when neither source has a usable pair. The values are
 * never logged or printed.
 */
export function loadApiCredentials(): {
  apiId: number;
  apiHash: string;
} | null {
  const envIdRaw = process.env.TG_API_ID;
  const envHash = process.env.TG_API_HASH;
  if (envIdRaw && envHash) {
    const apiId = Number(envIdRaw);
    if (Number.isInteger(apiId) && apiId > 0) {
      return { apiId, apiHash: envHash };
    }
    throw new Error(`TG_API_ID must be a positive integer, got: ${envIdRaw}`);
  }
  try {
    const raw = fs.readFileSync(apiCredentialsPath(), "utf8");
    const data = JSON.parse(raw) as { apiId?: unknown; apiHash?: unknown };
    if (
      typeof data.apiId === "number" &&
      Number.isInteger(data.apiId) &&
      data.apiId > 0 &&
      typeof data.apiHash === "string" &&
      data.apiHash.length > 0
    ) {
      return { apiId: data.apiId, apiHash: data.apiHash };
    }
  } catch {
    // No api.json, unreadable, or invalid; fall through to null.
  }
  return null;
}

/** Save API credentials to .teleflow/api.json (mode 0600). */
export function saveApiCredentials(apiId: number, apiHash: string): void {
  ensureDataDir();
  fs.writeFileSync(
    apiCredentialsPath(),
    JSON.stringify({ apiId, apiHash }),
    { mode: 0o600 },
  );
}

export function loadConfig(): Config {
  const creds = loadApiCredentials();
  if (!creds) {
    throw new Error(
      "Missing Telegram API credentials.\n" +
        "Get api_id and api_hash from https://my.telegram.org, then export them:\n" +
        "  export TG_API_ID=123456\n" +
        "  export TG_API_HASH=abcdef0123456789abcdef0123456789",
    );
  }
  const apiId = creds.apiId;
  if (!Number.isInteger(apiId) || apiId <= 0) {
    throw new Error(`TG_API_ID must be a positive integer, got: ${apiId}`);
  }
  return {
    apiId,
    apiHash: creds.apiHash,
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
