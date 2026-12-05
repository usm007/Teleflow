import { Api, TelegramClient } from "teleproto";
import { LogLevel } from "teleproto/extensions/Logger";
import { StringSession } from "teleproto/sessions";
import input from "input";
import { Config, ensureDataDir, readSession, writeSession } from "./config";
import { proxyTransportFromEnv } from "./proxy";

/**
 * Create a Teleproto client, reusing a saved session when one exists.
 * The session string is the login; it lives in a file with mode 0600
 * and is never printed or logged.
 */
export async function createClient(cfg: Config): Promise<TelegramClient> {
  ensureDataDir();
  const saved = readSession(cfg.sessionPath);
  const session = new StringSession(saved);
  const client = new TelegramClient(session, cfg.apiId, cfg.apiHash, {
    connectionRetries: 5,
    // Use the HTTP egress proxy when one is configured (this VM), so
    // MTProto's raw TCP is not reset. Direct connection otherwise.
    transport: proxyTransportFromEnv(),
  });
  // Keep Teleproto's own chatter out of our output; errors still surface.
  client.setLogLevel(LogLevel.ERROR);
  return client;
}

/**
 * Log in (or reuse the saved session). On first run this prompts for the
 * phone number, the code Telegram sends, and the 2FA password if set.
 * The session is saved afterwards so later runs do not re-authenticate.
 */
export async function login(
  client: TelegramClient,
  cfg: Config,
): Promise<void> {
  await client.start({
    phoneNumber: async () => {
      if (cfg.phone) return cfg.phone;
      return input.text("Phone number (international format, e.g. +91...): ");
    },
    password: async () => input.text("2FA password: "),
    phoneCode: async () => input.text("Code sent to Telegram: "),
    onError: (err: Error) => {
      console.error(`Login error: ${err.message}`);
    },
  });
  const session = (client.session as StringSession).save();
  if (session) {
    writeSession(cfg.sessionPath, session);
    console.log(`Session saved to ${cfg.sessionPath}`);
  }
  const me = (await client.getMe()) as Api.User | undefined;
  if (me) {
    const name = [me.firstName, me.lastName].filter(Boolean).join(" ");
    console.log(`Logged in as ${name || me.username || me.id}`);
  }
}

/** Connect using the saved session only; throws if not logged in. */
export async function connectOrThrow(
  client: TelegramClient,
  cfg: Config,
): Promise<void> {
  const saved = readSession(cfg.sessionPath);
  if (!saved) {
    throw new Error(
      "Not logged in. Run `teleflow login` first (needs TG_API_ID and TG_API_HASH).",
    );
  }
  await client.connect();
  const me = await client.getMe();
  if (!me) {
    throw new Error(
      "Saved session is invalid or expired. Run `teleflow login` again.",
    );
  }
}
