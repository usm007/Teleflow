/**
 * Live session / file-reference checks for teleflow. Run from the project dir
 * with TG_API_ID and TG_API_HASH in the environment (the saved session in
 * .teleflow/session.txt is used; no code or phone is asked for).
 *
 *   node test/session-check.js whoami
 *     Connect with the saved session and print who is logged in.
 *     (Proves the session survives across processes/sessions.)
 *
 *   node test/session-check.js find-small [refFile]
 *     Scan Saved Messages ("me") for a document/photo <= 1 MB, download
 *     its first 64 KB, and save {entity, messageId, fileName, fileSize,
 *     first64kHash} to refFile (default /tmp/teleflow-small-ref.json).
 *
 *   node test/session-check.js verify-small [refFile]
 *     In a FRESH client, re-fetch the same message and download its first
 *     64 KB again; compare hashes. MATCH proves a file reference obtained
 *     in one session still resolves in a later one.
 *
 * Reads the session file only; never writes it. Downloads at most 64 KB.
 */
const fs = require("fs");
const crypto = require("crypto");
const { loadConfig } = require("../dist/config");
const { createClient, connectOrThrow } = require("../dist/client");
const { resolveMessage } = require("../dist/resolve");

const MAX_SMALL = 1024 * 1024;
const PROBE = 64 * 1024;

async function first64k(client, message) {
  const chunks = [];
  let n = 0;
  for await (const chunk of client.iterDownload(message, {
    offset: 0,
    limit: PROBE,
    requestSize: PROBE,
  })) {
    chunks.push(Buffer.from(chunk));
    n += chunk.length;
    if (n >= PROBE) break;
  }
  const buf = Buffer.concat(chunks).subarray(0, PROBE);
  return { buf, hash: crypto.createHash("sha256").update(buf).digest("hex") };
}

async function whoami() {
  const cfg = loadConfig();
  const client = await createClient(cfg);
  try {
    await connectOrThrow(client, cfg);
    const me = await client.getMe();
    console.log(
      `LOGGED IN: firstName=${JSON.stringify(me.firstName)} lastName=${JSON.stringify(me.lastName || "")} username=${JSON.stringify(me.username || "")} id=${me.id}`,
    );
  } finally {
    await client.disconnect().catch(() => {});
  }
}

async function findSmall(refFile) {
  const cfg = loadConfig();
  const client = await createClient(cfg);
  try {
    await connectOrThrow(client, cfg);
    const me = await client.getEntity("me");
    const messages = await client.getMessages(me, { limit: 50 });
    console.log(`scanned ${messages.length} recent Saved Messages`);
    for (const m of messages) {
      let file;
      try {
        file = resolveMessage(m, "me", m.id);
      } catch {
        continue;
      }
      if (file.fileSize > MAX_SMALL) {
        console.log(`  skip ${m.id}: ${file.fileName} (${file.fileSize} bytes, over 1 MB)`);
        continue;
      }
      console.log(`  candidate ${m.id}: ${file.fileName} (${file.fileSize} bytes)`);
      const { hash } = await first64k(client, m);
      const ref = {
        entity: "me",
        messageId: m.id,
        fileName: file.fileName,
        fileSize: file.fileSize,
        first64kHash: hash,
      };
      fs.writeFileSync(refFile, JSON.stringify(ref, null, 2));
      console.log(`FOUND: ${JSON.stringify(ref)}`);
      console.log(`ref saved to ${refFile}`);
      return;
    }
    console.log("NO SMALL FILE FOUND in the last 50 Saved Messages.");
  } finally {
    await client.disconnect().catch(() => {});
  }
}

async function verifySmall(refFile) {
  const ref = JSON.parse(fs.readFileSync(refFile, "utf8"));
  const cfg = loadConfig();
  const client = await createClient(cfg);
  try {
    await connectOrThrow(client, cfg);
    const me = await client.getEntity("me");
    const [m] = await client.getMessages(me, { ids: [ref.messageId] });
    if (!m) {
      console.log(`MESSAGE GONE: ${ref.messageId} no longer in Saved Messages.`);
      return;
    }
    const file = resolveMessage(m, "me", ref.messageId);
    console.log(`re-fetched: ${file.fileName} (${file.fileSize} bytes)`);
    if (file.fileSize !== ref.fileSize) {
      console.log(`SIZE CHANGED: was ${ref.fileSize}, now ${file.fileSize}`);
    }
    const { hash } = await first64k(client, m);
    console.log(`first 64 KB hash: ${hash}`);
    console.log(`stored hash:      ${ref.first64kHash}`);
    console.log(hash === ref.first64kHash ? "HASH MATCH" : "HASH MISMATCH");
  } finally {
    await client.disconnect().catch(() => {});
  }
}

(async () => {
  const [mode, arg] = process.argv.slice(2);
  if (mode === "whoami") await whoami();
  else if (mode === "find-small") await findSmall(arg || "/tmp/teleflow-small-ref.json");
  else if (mode === "verify-small") await verifySmall(arg || "/tmp/teleflow-small-ref.json");
  else {
    console.error("usage: whoami | find-small [refFile] | verify-small [refFile]");
    process.exitCode = 2;
  }
})().catch((e) => {
  console.error(`FAILED: ${e.message}`);
  process.exitCode = 1;
});
