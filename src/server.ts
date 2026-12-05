import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import { Api, TelegramClient, errors } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { computeCheck } from "teleproto/Password";
import {
  Config,
  dataDir,
  defaultOutDir,
  ensureDataDir,
  loadApiCredentials,
  readSession,
  saveApiCredentials,
  writeSession,
} from "./config";
import { createClient } from "./client";
import { HistoryStore } from "./history";
import { TokenBucket } from "./ratelimit";
import { OrganiseMode } from "./organise";
import { classifyMedia } from "./filters";
import { parseLink, resolveFile, resolveMessage } from "./resolve";
import {
  DownloadJob,
  JobResult,
  RunOptions,
  runJob,
} from "./runner";

/**
 * The local HTTP server behind the Teleflow GUI. The GUI is a static
 * page on another origin, so this server answers JSON on localhost and
 * sends permissive CORS headers. It binds 127.0.0.1 only and never
 * exposes anything on the network.
 *
 * The Telegram client is created lazily: `teleflow serve` starts and
 * answers /api/session with no session and no credentials. A client is
 * only created and connected when an endpoint needs it (login flow,
 * dialogs, downloads). Credentials come from the environment or from
 * .teleflow/api.json (written by the GUI's first-time wizard); they are
 * never logged or printed.
 */

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

export interface ServerSettings {
  outDir: string;
  workers: number;
  /** MB/s cap; 0 means no limit. */
  speedLimitMBps: number;
  organise: OrganiseMode;
  saveCaption: boolean;
  skipDuplicates: boolean;
}

export type ServerJobStatus =
  | "downloading"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

export interface ServerJob {
  jobId: string;
  name: string;
  status: ServerJobStatus;
  downloaded: number;
  total: number;
  percent: number;
  speed: number;
  eta: number;
  error?: string;
  /** Resolved download, kept so pause/resume can re-run it. */
  job?: DownloadJob;
  entity?: string;
  abort?: AbortController;
  /** When the job started (ms since epoch), for speed/ETA. */
  startedAt: number;
}

export interface DialogInfo {
  id: string;
  name: string;
  type: "channel" | "supergroup" | "group" | "chat" | "bot" | "saved";
  username?: string;
}

interface PendingLogin {
  phone: string;
  phoneCodeHash: string;
}

interface CachedDialog extends DialogInfo {
  entity: unknown;
}

function settingsFilePath(): string {
  return path.join(dataDir(), "server-settings.json");
}

function defaultSettings(): ServerSettings {
  return {
    outDir: defaultOutDir(),
    workers: 4,
    speedLimitMBps: 0,
    organise: "none",
    saveCaption: false,
    skipDuplicates: true,
  };
}

function loadSettings(): ServerSettings {
  const base = defaultSettings();
  try {
    const raw = fs.readFileSync(settingsFilePath(), "utf8");
    const data = JSON.parse(raw) as Partial<ServerSettings>;
    if (typeof data.outDir === "string" && data.outDir) base.outDir = data.outDir;
    if (typeof data.workers === "number" && Number.isInteger(data.workers) && data.workers >= 1)
      base.workers = data.workers;
    if (typeof data.speedLimitMBps === "number" && data.speedLimitMBps >= 0)
      base.speedLimitMBps = data.speedLimitMBps;
    if (
      data.organise === "channel" ||
      data.organise === "date" ||
      data.organise === "type" ||
      data.organise === "none"
    )
      base.organise = data.organise;
    if (typeof data.saveCaption === "boolean") base.saveCaption = data.saveCaption;
    if (typeof data.skipDuplicates === "boolean")
      base.skipDuplicates = data.skipDuplicates;
  } catch {
    // No saved settings yet; use defaults.
  }
  return base;
}

function saveSettings(s: ServerSettings): void {
  ensureDataDir();
  fs.writeFileSync(settingsFilePath(), JSON.stringify(s, null, 2), "utf8");
}

/** Error type for API failures, carrying the HTTP status to answer with. */
class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function notLoggedIn(): ApiError {
  return new ApiError(401, "Not logged in");
}

/** Friendly message for a Telegram RPC error (no secret values in it). */
function rpcMessage(err: unknown): string {
  const e = err as Error & { seconds?: number; errorMessage?: string };
  if (err instanceof errors.FloodWaitError && typeof e.seconds === "number") {
    return `Telegram asked us to wait ${e.seconds}s before trying again (flood wait).`;
  }
  if (err instanceof errors.PhoneCodeInvalidError) {
    return "The code is wrong. Check the code Telegram sent and try again.";
  }
  if (err instanceof errors.PhoneCodeExpiredError) {
    return "The code has expired. Ask for a new code and try again.";
  }
  if (err instanceof errors.PhoneNumberInvalidError) {
    return "That phone number looks invalid. Use international format, e.g. +91...";
  }
  if (err instanceof errors.SessionPasswordNeededError) {
    return "Two-step verification is on for this account.";
  }
  const msg = e?.message || "Unknown Telegram error";
  // Telegram RPC errors carry a code like PHONE_CODE_INVALID; surface the
  // message, which never contains a secret value.
  return msg;
}

function userInfo(user: Api.User): { firstName: string; username: string; id: number } {
  return {
    firstName:
      [user.firstName, user.lastName].filter(Boolean).join(" ") ||
      user.username ||
      String(user.id),
    username: user.username || "",
    id: Number(user.id),
  };
}

// ---- Static GUI (for `teleflow serve` and the desktop app) ----

/**
 * Directory holding the GUI (gui/index.html). Candidates, in order:
 *  TELEFLOW_GUI_DIR (explicit override) → gui/ next to the compiled
 *  dist/ (repo checkout, and the packaged app where dist/ and gui/
 *  sit side by side under resources/app) → gui/ under the working
 *  directory. Returns the first candidate that contains index.html,
 *  or the dist-relative one when none exists (so the error is clear).
 */
export function guiDir(): string {
  const candidates: string[] = [];
  if (process.env.TELEFLOW_GUI_DIR) candidates.push(process.env.TELEFLOW_GUI_DIR);
  candidates.push(path.join(__dirname, "..", "gui"));
  candidates.push(path.join(process.cwd(), "gui"));
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, "index.html"))) return dir;
    } catch {
      // Ignore; try the next candidate.
    }
  }
  return candidates[1];
}

const GUI_CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * The GUI hard-codes its API base as http://127.0.0.1:8787. When the
 * server serves the GUI itself, rewrite that one literal to a
 * same-origin (relative) base at serve time, so the page works on
 * whatever port the server actually listens on. The file on disk is
 * never modified; only the bytes sent to the browser are rewritten.
 */
const GUI_API_BASE_LITERAL = 'var API_BASE = "http://127.0.0.1:8787";';

export class TeleflowServer {
  private client: TelegramClient | null = null;
  private clientConnected = false;
  private loginState: PendingLogin | null = null;
  private settings: ServerSettings = loadSettings();
  private jobs = new Map<string, ServerJob>();
  private jobSeq = 0;
  private dialogsCache = new Map<string, CachedDialog>();
  private server: http.Server | null = null;
  private listeningPort = 0;

  /** Port the server is listening on (0 until listen() resolves). */
  get port(): number {
    return this.listeningPort;
  }

  /**
   * Serve the static GUI. GET / serves gui/index.html; GET /gui/* serves
   * a file under gui/. Returns true when it answered the request, false
   * when the path is not a GUI path or the file does not exist (the
   * caller then routes to /api, which answers 404 JSON).
   */
  private serveGui(pathname: string, res: http.ServerResponse): boolean {
    let rel: string | null = null;
    if (pathname === "/" || pathname === "/index.html") rel = "index.html";
    else if (pathname.startsWith("/gui/")) rel = pathname.slice("/gui/".length);
    if (rel === null || rel === "") return false;
    const root = guiDir();
    const file = path.resolve(root, rel);
    // Refuse paths that escape the gui directory.
    if (file !== root && !file.startsWith(root + path.sep)) return false;
    let data: Buffer;
    try {
      data = fs.readFileSync(file);
    } catch {
      return false;
    }
    const ext = path.extname(file).toLowerCase();
    let body: Buffer = data;
    if (ext === ".html") {
      // Rewrite the hard-coded API base to same-origin at serve time.
      const text = data.toString("utf8");
      if (text.includes(GUI_API_BASE_LITERAL)) {
        body = Buffer.from(
          text.replace(GUI_API_BASE_LITERAL, 'var API_BASE = "";'),
          "utf8",
        );
      }
    }
    res.writeHead(200, {
      "Content-Type": GUI_CONTENT_TYPES[ext] ?? "application/octet-stream",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-cache",
    });
    res.end(body);
    return true;
  }

  /** Config for a Telegram client, from env or api.json. Null when none. */
  private credentials(): { apiId: number; apiHash: string } | null {
    return loadApiCredentials();
  }

  private sessionPath(): string {
    return (
      process.env.TG_SESSION || path.join(dataDir(), "session.txt")
    );
  }

  private hasSavedSession(): boolean {
    return readSession(this.sessionPath()).length > 0;
  }

  /**
   * Get (creating if needed) the Telegram client. Throws ApiError when
   * there are no API credentials. Does not connect; call ensureConnected
   * for that.
   */
  private async getClient(): Promise<TelegramClient> {
    if (this.client) return this.client;
    const creds = this.credentials();
    if (!creds) {
      throw new ApiError(
        400,
        "No Telegram API credentials. Enter your api_id and api_hash first (POST /api/login/credentials).",
      );
    }
    const cfg: Config = {
      apiId: creds.apiId,
      apiHash: creds.apiHash,
      sessionPath: this.sessionPath(),
      outDir: this.settings.outDir,
    };
    // createClient reads the saved session from cfg.sessionPath.
    const client = await createClient(cfg);
    this.client = client;
    this.clientConnected = false;
    return client;
  }

  /** Connect the client (once) and verify the session is valid. */
  private async ensureConnected(): Promise<TelegramClient> {
    const client = await this.getClient();
    if (!this.clientConnected) {
      await client.connect();
      this.clientConnected = true;
    }
    return client;
  }

  /**
   * The logged-in user, or null. Connects and calls getMe when a saved
   * session and credentials exist; otherwise returns null without
   * connecting. Never throws for a missing/invalid session.
   */
  private async currentUser(): Promise<Api.User | null> {
    if (!this.hasSavedSession()) return null;
    if (!this.credentials()) return null;
    try {
      const client = await this.ensureConnected();
      const me = (await client.getMe()) as Api.User | undefined;
      return me ?? null;
    } catch {
      return null;
    }
  }

  /** Require a logged-in client; throws 401 otherwise. */
  private async requireClient(): Promise<TelegramClient> {
    const me = await this.currentUser();
    if (!me) throw notLoggedIn();
    return this.ensureConnected();
  }

  /** Drop the cached client (used when credentials change or on logout). */
  private async dropClient(): Promise<void> {
    if (this.client) {
      try {
        await this.client.disconnect();
      } catch {
        // Already disconnected; fine.
      }
    }
    this.client = null;
    this.clientConnected = false;
    this.loginState = null;
    this.dialogsCache.clear();
  }

  // ---- /api/session ----

  private async handleSession(): Promise<unknown> {
    if (!this.hasSavedSession()) {
      return { ok: true, loggedIn: false };
    }
    if (!this.credentials()) {
      return {
        ok: true,
        loggedIn: false,
        note: "A session is saved but no API credentials are available, so it cannot be validated. Enter your api_id and api_hash to continue.",
      };
    }
    const me = await this.currentUser();
    if (!me) {
      return {
        ok: true,
        loggedIn: false,
        note: "The saved session is invalid or expired. Log in again.",
      };
    }
    return { ok: true, loggedIn: true, user: userInfo(me) };
  }

  // ---- login flow ----

  private async handleLoginCredentials(body: unknown): Promise<unknown> {
    const b = (body ?? {}) as { apiId?: unknown; apiHash?: unknown };
    if (
      typeof b.apiId !== "number" ||
      !Number.isInteger(b.apiId) ||
      b.apiId <= 0
    ) {
      throw new ApiError(400, "apiId must be a positive integer.");
    }
    if (typeof b.apiHash !== "string" || b.apiHash.trim().length === 0) {
      throw new ApiError(400, "apiHash must be a non-empty string.");
    }
    const apiId = b.apiId;
    const apiHash = b.apiHash.trim();
    saveApiCredentials(apiId, apiHash);
    // Credentials changed: the old client (if any) was built with the
    // previous pair, so drop it.
    await this.dropClient();
    return { ok: true };
  }

  private async handleLoginPhone(body: unknown): Promise<unknown> {
    const b = (body ?? {}) as { phone?: unknown };
    if (typeof b.phone !== "string" || b.phone.trim().length === 0) {
      throw new ApiError(400, "phone must be a non-empty string.");
    }
    const phone = b.phone.trim();
    const creds = this.credentials();
    if (!creds) {
      throw new ApiError(
        400,
        "No Telegram API credentials. Enter your api_id and api_hash first (POST /api/login/credentials).",
      );
    }
    const client = await this.ensureConnected();
    try {
      const sent = await client.sendCode(
        { apiId: creds.apiId, apiHash: creds.apiHash },
        phone,
      );
      this.loginState = { phone, phoneCodeHash: sent.phoneCodeHash };
      return { ok: true };
    } catch (err) {
      throw new ApiError(400, rpcMessage(err));
    }
  }

  private async handleLoginCode(body: unknown): Promise<unknown> {
    const b = (body ?? {}) as { code?: unknown };
    if (typeof b.code !== "string" || b.code.trim().length === 0) {
      throw new ApiError(400, "code must be a non-empty string.");
    }
    if (!this.loginState) {
      throw new ApiError(
        400,
        "No login in progress. Send the phone number first (POST /api/login/phone).",
      );
    }
    const { phone, phoneCodeHash } = this.loginState;
    const code = b.code.trim();
    const client = await this.ensureConnected();
    try {
      const auth = await client.invoke(
        new Api.auth.SignIn({ phoneNumber: phone, phoneCodeHash, phoneCode: code }),
      );
      if (!(auth instanceof Api.auth.Authorization)) {
        // A fresh number with no Telegram account: sign-up is out of
        // scope for the downloader.
        throw new ApiError(
          400,
          "No Telegram account is registered with this phone number.",
        );
      }
      const user = auth.user as Api.User;
      const session = (client.session as StringSession).save();
      if (session) writeSession(this.sessionPath(), session);
      this.loginState = null;
      return { ok: true, needsPassword: false, user: userInfo(user) };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (err instanceof errors.SessionPasswordNeededError) {
        return { ok: true, needsPassword: true };
      }
      throw new ApiError(400, rpcMessage(err));
    }
  }

  private async handleLoginPassword(body: unknown): Promise<unknown> {
    const b = (body ?? {}) as { password?: unknown };
    if (typeof b.password !== "string" || b.password.length === 0) {
      throw new ApiError(400, "password must be a non-empty string.");
    }
    const password = b.password;
    const client = await this.ensureConnected();
    try {
      const pwd = await client.invoke(new Api.account.GetPassword());
      const check = await computeCheck(pwd, password);
      const { user } = (await client.invoke(
        new Api.auth.CheckPassword({ password: check }),
      )) as Api.auth.Authorization;
      const me = user as Api.User;
      const session = (client.session as StringSession).save();
      if (session) writeSession(this.sessionPath(), session);
      this.loginState = null;
      return { ok: true, user: userInfo(me) };
    } catch (err) {
      throw new ApiError(400, rpcMessage(err));
    }
  }

  private async handleLoginResend(): Promise<unknown> {
    if (!this.loginState) {
      throw new ApiError(
        400,
        "No login in progress. Send the phone number first (POST /api/login/phone).",
      );
    }
    const { phone, phoneCodeHash } = this.loginState;
    const client = await this.ensureConnected();
    try {
      const sent = await client.invoke(
        new Api.auth.ResendCode({ phoneNumber: phone, phoneCodeHash }),
      );
      if (sent instanceof Api.auth.SentCode) {
        this.loginState = { phone, phoneCodeHash: sent.phoneCodeHash };
      }
      return { ok: true };
    } catch (err) {
      throw new ApiError(400, rpcMessage(err));
    }
  }

  // ---- dialogs ----

  private static dialogInfo(dialog: {
    entity?: unknown;
    name?: string;
  }): DialogInfo | null {
    const entity = dialog.entity as
      | Api.Channel
      | Api.Chat
      | Api.User
      | undefined;
    if (!entity) return null;
    const idNum = Number(
      (entity as { id?: unknown }).id as number | bigint | undefined,
    );
    if (!Number.isFinite(idNum)) return null;

    if (entity instanceof Api.Channel) {
      const type = entity.megagroup ? "supergroup" : "channel";
      const info: DialogInfo = {
        id: `-100${idNum}`,
        name: entity.title || dialog.name || "Channel",
        type,
      };
      if (entity.username) info.username = entity.username;
      return info;
    }
    if (entity instanceof Api.Chat) {
      return {
        id: `-${idNum}`,
        name: entity.title || dialog.name || "Group",
        type: "group",
      };
    }
    if (entity instanceof Api.User) {
      const name =
        [entity.firstName, entity.lastName].filter(Boolean).join(" ") ||
        entity.username ||
        dialog.name ||
        "User";
      const type = entity.bot ? "bot" : entity.self ? "saved" : "chat";
      const info: DialogInfo = { id: `${idNum}`, name, type };
      if (entity.username) info.username = entity.username;
      return info;
    }
    return null;
  }

  private async handleDialogs(): Promise<unknown> {
    const client = await this.requireClient();
    const dialogs = await client.getDialogs({});
    const out: CachedDialog[] = [];
    for (const d of dialogs) {
      const info = TeleflowServer.dialogInfo(d);
      if (!info) continue;
      out.push({ ...info, entity: d.entity });
    }
    out.sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
    );
    this.dialogsCache = new Map(out.map((d) => [d.id, d]));
    return {
      ok: true,
      dialogs: out.map(({ id, name, type, username }) => ({
        id,
        name,
        type,
        ...(username ? { username } : {}),
      })),
    };
  }

  private async resolveDialogEntity(id: string): Promise<{
    entity: unknown;
    entityStr: string;
  }> {
    const cached = this.dialogsCache.get(id);
    if (cached) return { entity: cached.entity, entityStr: id };
    // Not cached (server restarted, or the list was never fetched): ask
    // Telegram to resolve the peer id directly.
    const client = await this.requireClient();
    const peer = await client.getEntity(id);
    return { entity: peer, entityStr: id };
  }

  private async handleDialogFiles(
    id: string,
    query: URLSearchParams,
  ): Promise<unknown> {
    const client = await this.requireClient();
    let limit = Number(query.get("limit") ?? "50");
    if (!Number.isFinite(limit) || limit <= 0) limit = 50;
    limit = Math.min(Math.floor(limit), 200);

    let entity: unknown;
    try {
      ({ entity } = await this.resolveDialogEntity(id));
    } catch {
      throw new ApiError(404, `Dialog not found: ${id}`);
    }
    if (!entity) throw new ApiError(404, `Dialog not found: ${id}`);

    // Scan newest first; collect up to `limit` files. The scan cap
    // bounds the work when a dialog has few files among many messages.
    const scanCap = Math.min(Math.max(limit * 10, 100), 1000);
    const files: {
      messageId: number;
      fileName: string;
      size: number;
      type: string;
      date: number;
    }[] = [];
    let scanned = 0;
    for await (const raw of client.iterMessages(entity as never, {
      limit: scanCap,
    })) {
      const message = raw as Api.Message;
      scanned++;
      if (!message || typeof message.id !== "number") continue;
      const kind = classifyMedia(message);
      if (!kind) continue;
      try {
        const file = resolveMessage(message, id, message.id);
        files.push({
          messageId: message.id,
          fileName: file.fileName,
          size: file.fileSize,
          type: kind,
          date: message.date ?? 0,
        });
      } catch {
        // Unsupported media for this message; skip it.
        continue;
      }
      if (files.length >= limit) break;
    }
    void scanned;
    return { ok: true, files };
  }

  // ---- downloads ----

  private jobPublic(j: ServerJob): unknown {
    return {
      jobId: j.jobId,
      name: j.name,
      status: j.status,
      downloaded: j.downloaded,
      total: j.total,
      percent: j.percent,
      speed: j.speed,
      eta: j.eta,
      ...(j.error ? { error: j.error } : {}),
    };
  }

  private async handleDownload(body: unknown): Promise<unknown> {
    const client = await this.requireClient();
    const b = (body ?? {}) as {
      link?: unknown;
      dialogId?: unknown;
      messageId?: unknown;
      fileName?: unknown;
    };
    let file: { fileName: string; fileSize: number; message: Api.Message; label: string };
    let entity: string;
    let messageId: number;
    if (typeof b.link === "string" && b.link.trim()) {
      const resolved = await resolveFile(client, b.link.trim());
      file = resolved;
      ({ entity, messageId } = parseLink(b.link.trim()));
    } else if (
      typeof b.dialogId === "string" &&
      b.dialogId.trim() &&
      (typeof b.messageId === "number" || typeof b.messageId === "string")
    ) {
      const mid = Number(b.messageId);
      if (!Number.isInteger(mid) || mid <= 0) {
        throw new ApiError(400, "messageId must be a positive integer.");
      }
      entity = b.dialogId.trim();
      messageId = mid;
      const { entity: peer } = await this.resolveDialogEntity(entity);
      if (!peer) throw new ApiError(404, `Dialog not found: ${entity}`);
      const messages = await client.getMessages(peer as never, { ids: [mid] });
      const message = messages[0];
      if (!message) {
        throw new ApiError(404, `No message ${mid} in ${entity}.`);
      }
      file = resolveMessage(message, entity, mid);
    } else {
      throw new ApiError(
        400,
        "Provide a message link, or dialogId + messageId.",
      );
    }

    const name =
      typeof b.fileName === "string" && b.fileName.trim()
        ? b.fileName.trim()
        : file.fileName;
    const jobId = `job-${++this.jobSeq}-${Date.now().toString(36)}`;
    const kind = classifyMedia(file.message) ?? "document";
    const job: DownloadJob = {
      file,
      entity,
      messageId,
      date: (file.message as Api.Message).date ?? 0,
      kind,
    };
    const record: ServerJob = {
      jobId,
      name,
      status: "downloading",
      downloaded: 0,
      total: file.fileSize,
      percent: 0,
      speed: 0,
      eta: 0,
      job,
      entity,
      startedAt: Date.now(),
    };
    this.jobs.set(jobId, record);
    // Run in the background; the handler returns the job id at once.
    void this.runServerJob(client, record);
    return { ok: true, jobId };
  }

  /** Execute one server download job, updating its in-memory progress. */
  private async runServerJob(
    client: TelegramClient,
    record: ServerJob,
  ): Promise<void> {
    const abort = new AbortController();
    record.abort = abort;
    const history = HistoryStore.load();
    const limiter =
      this.settings.speedLimitMBps > 0
        ? new TokenBucket(this.settings.speedLimitMBps * 1024 * 1024)
        : undefined;
    const runOpts: RunOptions = {
      outDir: this.settings.outDir,
      workers: this.settings.workers,
      organise: this.settings.organise,
      force: !this.settings.skipDuplicates,
      saveCaption: this.settings.saveCaption,
      limiter,
      signal: abort.signal,
      onProgress: (downloaded, total) => {
        record.downloaded = downloaded;
        record.total = total;
        record.percent = total > 0 ? Math.round((downloaded / total) * 100) : 0;
        const elapsed = Math.max((Date.now() - record.startedAt) / 1000, 0.1);
        record.speed = Math.round(downloaded / elapsed);
        record.eta =
          record.speed > 0
            ? Math.round((total - downloaded) / record.speed)
            : 0;
      },
    };
    if (!record.job) {
      record.status = "failed";
      record.error = "Job has no resolved file.";
      return;
    }
    try {
      const result: JobResult = await runJob(
        client,
        record.job,
        runOpts,
        history,
      );
      if (abort.signal.aborted) {
        // Pause/cancel already set the status; leave it.
        return;
      }
      if (result.status === "downloaded" || result.status === "skipped") {
        record.status = "completed";
        record.downloaded = record.total;
        record.percent = 100;
        record.speed = 0;
        record.eta = 0;
      } else {
        record.status = "failed";
        record.error = result.error || result.reason || "Download failed.";
      }
    } catch (err) {
      if (abort.signal.aborted) return;
      record.status = "failed";
      record.error = (err as Error).message;
    }
  }

  private handleJobs(): unknown {
    return {
      ok: true,
      jobs: [...this.jobs.values()].map((j) => this.jobPublic(j)),
    };
  }

  private async handleJobAction(
    jobId: string,
    action: "pause" | "resume" | "cancel",
  ): Promise<unknown> {
    const record = this.jobs.get(jobId);
    if (!record) throw new ApiError(404, `Unknown job: ${jobId}`);
    if (action === "pause") {
      if (record.status !== "downloading") {
        throw new ApiError(
          400,
          `Job ${jobId} is ${record.status}; only a downloading job can be paused.`,
        );
      }
      record.abort?.abort();
      record.status = "paused";
      record.speed = 0;
      return { ok: true };
    }
    if (action === "cancel") {
      if (record.status === "downloading") record.abort?.abort();
      record.status = "cancelled";
      record.speed = 0;
      record.eta = 0;
      return { ok: true };
    }
    // resume
    if (record.status !== "paused" && record.status !== "failed") {
      throw new ApiError(
        400,
        `Job ${jobId} is ${record.status}; only a paused or failed job can be resumed.`,
      );
    }
    if (!record.job) {
      throw new ApiError(400, `Job ${jobId} has no resolved file to resume.`);
    }
    const client = await this.requireClient();
    record.status = "downloading";
    record.error = undefined;
    record.startedAt = Date.now();
    void this.runServerJob(client, record);
    return { ok: true };
  }

  // ---- history / settings / logout ----

  private handleHistory(): unknown {
    const history = HistoryStore.load();
    return { ok: true, history: history.all() };
  }

  private handleGetSettings(): unknown {
    return { ok: true, settings: { ...this.settings } };
  }

  private handlePostSettings(body: unknown): unknown {
    const b = (body ?? {}) as Partial<ServerSettings>;
    const next: ServerSettings = { ...this.settings };
    if (b.outDir !== undefined) {
      if (typeof b.outDir !== "string" || !b.outDir.trim()) {
        throw new ApiError(400, "outDir must be a non-empty string.");
      }
      next.outDir = b.outDir.trim();
    }
    if (b.workers !== undefined) {
      if (typeof b.workers !== "number" || !Number.isInteger(b.workers) || b.workers < 1) {
        throw new ApiError(400, "workers must be a positive integer.");
      }
      next.workers = b.workers;
    }
    if (b.speedLimitMBps !== undefined) {
      if (typeof b.speedLimitMBps !== "number" || b.speedLimitMBps < 0) {
        throw new ApiError(400, "speedLimitMBps must be a non-negative number (0 = no limit).");
      }
      next.speedLimitMBps = b.speedLimitMBps;
    }
    if (b.organise !== undefined) {
      if (
        b.organise !== "channel" &&
        b.organise !== "date" &&
        b.organise !== "type" &&
        b.organise !== "none"
      ) {
        throw new ApiError(400, "organise must be channel, date, type or none.");
      }
      next.organise = b.organise;
    }
    if (b.saveCaption !== undefined) {
      if (typeof b.saveCaption !== "boolean") {
        throw new ApiError(400, "saveCaption must be a boolean.");
      }
      next.saveCaption = b.saveCaption;
    }
    if (b.skipDuplicates !== undefined) {
      if (typeof b.skipDuplicates !== "boolean") {
        throw new ApiError(400, "skipDuplicates must be a boolean.");
      }
      next.skipDuplicates = b.skipDuplicates;
    }
    this.settings = next;
    saveSettings(next);
    return { ok: true, settings: { ...next } };
  }

  private async handleLogout(): Promise<unknown> {
    for (const record of this.jobs.values()) {
      if (record.status === "downloading") {
        record.abort?.abort();
        record.status = "cancelled";
      }
    }
    await this.dropClient();
    try {
      fs.unlinkSync(this.sessionPath());
    } catch {
      // No session file; fine.
    }
    return { ok: true };
  }

  // ---- HTTP plumbing ----

  private sendJson(
    res: http.ServerResponse,
    status: number,
    payload: unknown,
  ): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end(body);
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      size += buf.length;
      if (size > MAX_BODY_BYTES) {
        throw new ApiError(413, "Request body too large (max 1 MB).");
      }
      chunks.push(buf);
    }
    if (size === 0) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new ApiError(400, "Request body is not valid JSON.");
    }
  }

  private async route(
    method: string,
    pathname: string,
    query: URLSearchParams,
    body: unknown,
  ): Promise<{ status: number; payload: unknown }> {
    const parts = pathname.split("/").filter(Boolean);
    // All routes live under /api.
    if (parts[0] !== "api") {
      throw new ApiError(404, "Not found.");
    }
    const rest = parts.slice(1);

    if (method === "GET" && rest.length === 1 && rest[0] === "session") {
      return { status: 200, payload: await this.handleSession() };
    }
    if (method === "POST" && rest.length === 2 && rest[0] === "login" && rest[1] === "credentials") {
      return { status: 200, payload: await this.handleLoginCredentials(body) };
    }
    if (method === "POST" && rest.length === 2 && rest[0] === "login" && rest[1] === "phone") {
      return { status: 200, payload: await this.handleLoginPhone(body) };
    }
    if (method === "POST" && rest.length === 2 && rest[0] === "login" && rest[1] === "code") {
      return { status: 200, payload: await this.handleLoginCode(body) };
    }
    if (method === "POST" && rest.length === 2 && rest[0] === "login" && rest[1] === "password") {
      return { status: 200, payload: await this.handleLoginPassword(body) };
    }
    if (method === "POST" && rest.length === 2 && rest[0] === "login" && rest[1] === "resend") {
      return { status: 200, payload: await this.handleLoginResend() };
    }
    if (method === "GET" && rest.length === 1 && rest[0] === "dialogs") {
      return { status: 200, payload: await this.handleDialogs() };
    }
    if (
      method === "GET" &&
      rest.length === 3 &&
      rest[0] === "dialogs" &&
      rest[2] === "files"
    ) {
      return {
        status: 200,
        payload: await this.handleDialogFiles(decodeURIComponent(rest[1]), query),
      };
    }
    if (method === "POST" && rest.length === 1 && rest[0] === "download") {
      return { status: 200, payload: await this.handleDownload(body) };
    }
    if (method === "GET" && rest.length === 1 && rest[0] === "jobs") {
      return { status: 200, payload: this.handleJobs() };
    }
    if (
      method === "POST" &&
      rest.length === 3 &&
      rest[0] === "jobs" &&
      (rest[2] === "pause" || rest[2] === "resume" || rest[2] === "cancel")
    ) {
      return {
        status: 200,
        payload: await this.handleJobAction(
          decodeURIComponent(rest[1]),
          rest[2] as "pause" | "resume" | "cancel",
        ),
      };
    }
    if (method === "GET" && rest.length === 1 && rest[0] === "history") {
      return { status: 200, payload: this.handleHistory() };
    }
    if (method === "GET" && rest.length === 1 && rest[0] === "settings") {
      return { status: 200, payload: this.handleGetSettings() };
    }
    if (method === "POST" && rest.length === 1 && rest[0] === "settings") {
      return { status: 200, payload: this.handlePostSettings(body) };
    }
    if (method === "POST" && rest.length === 1 && rest[0] === "logout") {
      return { status: 200, payload: await this.handleLogout() };
    }
    throw new ApiError(404, "Not found.");
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const started = Date.now();
    let status = 200;
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = (req.method ?? "GET").toUpperCase();
      if (method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        });
        res.end();
        status = 204;
        return;
      }
      const body =
        method === "POST" ? await this.readJsonBody(req) : undefined;
      // The static GUI is served same-origin; everything else is /api.
      if (method === "GET" && this.serveGui(url.pathname, res)) {
        status = 200;
        return;
      }
      const { status: s, payload } = await this.route(
        method,
        url.pathname,
        url.searchParams,
        body,
      );
      status = s;
      this.sendJson(res, status, payload);
    } catch (err) {
      if (err instanceof ApiError) {
        status = err.status;
        this.sendJson(res, status, { ok: false, error: err.message });
      } else {
        status = 500;
        this.sendJson(res, 500, {
          ok: false,
          error: (err as Error).message || "Internal server error.",
        });
      }
    } finally {
      const ms = Date.now() - started;
      console.log(
        `${req.method} ${req.url} ${status} (${ms}ms)`,
      );
    }
  }

  /** Start listening on 127.0.0.1:port. Resolves once listening. */
  listen(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleRequest(req, res);
      });
      this.server = server;
      server.on("error", reject);
      server.listen(port, "127.0.0.1", () => {
        this.listeningPort = port;
        console.log(`Teleflow server listening on http://127.0.0.1:${port}`);
        resolve();
      });
    });
  }

  /** Stop the HTTP server and disconnect the Telegram client. */
  async close(): Promise<void> {
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server!.close(() => resolve());
      });
      this.server = null;
    }
    await this.dropClient();
  }
}

/** Run the server until SIGINT/SIGTERM, then disconnect cleanly. */
export async function serve(port: number): Promise<void> {
  const server = new TeleflowServer();
  await server.listen(port);
  await new Promise<void>((resolve) => {
    const shutdown = async () => {
      console.log("\nShutting down…");
      await server.close();
      resolve();
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
  });
}

/**
 * Start a server on startPort, or the next free port when it is busy.
 * Used by the desktop app, which shows the GUI from the port it really
 * got. Returns the server and the port it is listening on. Only
 * EADDRINUSE is retried; any other listen error is thrown.
 */
export async function startOnFreePort(
  startPort: number,
  maxTries = 20,
): Promise<{ server: TeleflowServer; port: number }> {
  let lastError: unknown = null;
  for (let i = 0; i < maxTries; i++) {
    const port = startPort + i;
    const server = new TeleflowServer();
    try {
      await server.listen(port);
      return { server, port };
    } catch (err) {
      lastError = err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EADDRINUSE") throw err;
      // Port busy: try the next one.
    }
  }
  throw lastError;
}
