/**
 * Connection test: verifies TG_API_ID / TG_API_HASH are accepted and that
 * Telegram's servers are reachable, without logging in (no phone/code).
 * Credentials come from env vars only; nothing is printed or stored.
 * Run: TG_API_ID=... TG_API_HASH=... node test/connection-test.js
 */
const { TelegramClient } = require("teleproto");
const { StringSession } = require("teleproto/sessions");
const { LogLevel } = require("teleproto/extensions/Logger");
const { proxyTransportFromEnv } = require("../dist/proxy");

(async () => {
  const apiId = Number(process.env.TG_API_ID);
  const apiHash = process.env.TG_API_HASH;
  if (!Number.isInteger(apiId) || apiId <= 0 || !apiHash || !/^[0-9a-f]{32}$/i.test(apiHash)) {
    console.log("FAIL: TG_API_ID must be a positive integer and TG_API_HASH a 32-char hex string.");
    process.exitCode = 2;
    return;
  }
  const client = new TelegramClient(new StringSession(""), apiId, apiHash, {
    connectionRetries: 2,
    transport: proxyTransportFromEnv(),
  });
  client.setLogLevel(LogLevel.ERROR);
  try {
    await client.connect();
    console.log("OK: connected to Telegram with the provided api_id/api_hash.");
    console.log("Not logged in yet — a phone number and code are still needed for a download.");
  } catch (e) {
    console.log(`FAIL: could not connect: ${e.message}`);
    process.exitCode = 1;
  } finally {
    try {
      await client.disconnect();
    } catch {
      // Already disconnected.
    }
  }
})();
