/**
 * Integration test for the downloader core, using a mock Telegram client.
 * No live Telegram connection is needed: the mock iterDownload yields
 * deterministic bytes (byte at position p = p % 256), so the output can
 * be verified exactly. Tests:
 *   1. Parallel download of a multi-piece file produces the correct bytes.
 *   2. A partial run (some pieces already done) resumes and finishes.
 *   3. A failing piece is retried and then succeeds.
 *   4. The temp file is renamed and the state file is removed on success.
 *   5. The runner (runJob): filter, history skip, caption, speed limit,
 *      and failure recording.
 *
 * Run: node test/mock-download-test.js   (after npm run build)
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { downloadFile, PIECE_SIZE } = require("../dist/download");
const { runJob } = require("../dist/runner");
const { HistoryStore } = require("../dist/history");
const { TokenBucket } = require("../dist/ratelimit");

let passed = 0;
let failed = 0;
function check(name, cond, detail = "") {
  if (cond) {
    passed++;
    console.log(`  PASS ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

/** Deterministic byte for a position: byte(p) = p % 256. */
function expectedByte(pos) {
  return pos % 256;
}

function verifyFile(filePath, size) {
  const buf = fs.readFileSync(filePath);
  if (buf.length !== size) return `length ${buf.length}, want ${size}`;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== expectedByte(i)) return `byte ${i}: got ${buf[i]}, want ${expectedByte(i)}`;
  }
  return null;
}

/** Mock client: iterDownload yields deterministic bytes for [offset, offset+limit). */
function makeMockClient(opts = {}) {
  const calls = [];
  let failOnceForPiece = opts.failOnceForPiece ?? -1;
  const failedPieces = new Set();
  return {
    calls,
    async *iterDownload(_message, params) {
      const offset = Number(params.offset ?? 0);
      const limit = params.limit ?? 0;
      const requestSize = params.requestSize ?? 512 * 1024;
      calls.push({ offset, limit });
      const pieceIndex = Math.floor(offset / PIECE_SIZE);
      if (pieceIndex === failOnceForPiece && !failedPieces.has(pieceIndex)) {
        failedPieces.add(pieceIndex);
        throw new Error("Simulated network failure.");
      }
      let remaining = limit;
      let pos = offset;
      while (remaining > 0) {
        const n = Math.min(requestSize, remaining);
        const buf = Buffer.alloc(n);
        for (let i = 0; i < n; i++) buf[i] = expectedByte(pos + i);
        yield buf;
        pos += n;
        remaining -= n;
      }
    },
  };
}

async function testParallelDownload() {
  console.log("Parallel download (mock):");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "teleflow-mock-"));
  const outPath = path.join(dir, "file.bin");
  const fileSize = 3 * PIECE_SIZE + 12345;
  const client = makeMockClient();
  await downloadFile(client, {}, fileSize, outPath, { workers: 4 });
  check("output exists", fs.existsSync(outPath));
  check("output bytes correct", verifyFile(outPath, fileSize) === null, verifyFile(outPath, fileSize) || "");
  check("temp file renamed away", !fs.existsSync(`${outPath}.part`));
  check("state file removed", !fs.existsSync(`${outPath}.part.state.json`));
  // Each piece should have been requested exactly once.
  const pieceStarts = new Set(client.calls.map((c) => Math.floor(c.offset / PIECE_SIZE)));
  check("every piece requested once", pieceStarts.size === 4, `got ${pieceStarts.size} pieces`);
  fs.rmSync(dir, { recursive: true, force: true });
}

async function testResume() {
  console.log("Resume from partial state (mock):");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "teleflow-mock-"));
  const outPath = path.join(dir, "file.bin");
  const tempPath = `${outPath}.part`;
  const fileSize = 4 * PIECE_SIZE + 999;
  // Pre-seed: temp file with pieces 0 and 2 already correct, state says so.
  const handle = fs.openSync(tempPath, "w+");
  fs.ftruncateSync(handle, fileSize);
  for (const piece of [0, 2]) {
    const start = piece * PIECE_SIZE;
    const len = Math.min(PIECE_SIZE, fileSize - start);
    const buf = Buffer.alloc(len);
    for (let i = 0; i < len; i++) buf[i] = expectedByte(start + i);
    fs.writeSync(handle, buf, 0, len, start);
  }
  fs.closeSync(handle);
  const { writeState } = require("../dist/download");
  writeState(tempPath, fileSize, new Set([0, 2]));

  const client = makeMockClient();
  await downloadFile(client, {}, fileSize, outPath, { workers: 2 });
  check("resumed file bytes correct", verifyFile(outPath, fileSize) === null, verifyFile(outPath, fileSize) || "");
  // Only pieces 1, 3 and 4 should have been requested (0 and 2 were done).
  const requested = new Set(client.calls.map((c) => Math.floor(c.offset / PIECE_SIZE)));
  check(
    "only missing pieces requested",
    requested.size === 3 && requested.has(1) && requested.has(3) && requested.has(4),
    `requested: ${[...requested].join(",")}`,
  );
  fs.rmSync(dir, { recursive: true, force: true });
}

async function testRetry() {
  console.log("Retry after a failing piece (mock):");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "teleflow-mock-"));
  const outPath = path.join(dir, "file.bin");
  const fileSize = 2 * PIECE_SIZE + 500;
  const client = makeMockClient({ failOnceForPiece: 1 });
  await downloadFile(client, {}, fileSize, outPath, { workers: 2, maxRetries: 3 });
  check("file correct after retry", verifyFile(outPath, fileSize) === null, verifyFile(outPath, fileSize) || "");
  // Piece 1 was attempted twice (once failed, once retried).
  const piece1Calls = client.calls.filter((c) => Math.floor(c.offset / PIECE_SIZE) === 1).length;
  check("failed piece retried", piece1Calls === 2, `piece 1 calls: ${piece1Calls}`);
  fs.rmSync(dir, { recursive: true, force: true });
}

async function testFileReferenceRefresh() {
  console.log("File reference expiry refresh (mock):");
  const { errors } = require("teleproto");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "teleflow-mock-"));
  const outPath = path.join(dir, "file.bin");
  const fileSize = 2 * PIECE_SIZE + 500;
  // Mock client: the first attempt for piece 1 throws a
  // FileReferenceExpiredError; retries (with the refreshed message)
  // yield correct bytes.
  let refreshCalls = 0;
  let sawRefreshedMessage = false;
  const attempts = new Map();
  const client = {
    async *iterDownload(message, params) {
      const offset = Number(params.offset ?? 0);
      const limit = params.limit ?? 0;
      const requestSize = params.requestSize ?? 512 * 1024;
      const pieceIndex = Math.floor(offset / PIECE_SIZE);
      if (message && message.refreshed) sawRefreshedMessage = true;
      const n = (attempts.get(pieceIndex) ?? 0) + 1;
      attempts.set(pieceIndex, n);
      if (pieceIndex === 1 && n === 1) {
        throw new errors.FileReferenceExpiredError("File reference expired.");
      }
      let remaining = limit;
      let pos = offset;
      while (remaining > 0) {
        const chunk = Math.min(requestSize, remaining);
        const buf = Buffer.alloc(chunk);
        for (let i = 0; i < chunk; i++) buf[i] = expectedByte(pos + i);
        yield buf;
        pos += chunk;
        remaining -= chunk;
      }
    },
  };
  const freshMessage = { refreshed: true };
  await downloadFile(client, { stale: true }, fileSize, outPath, {
    workers: 2,
    maxRetries: 3,
    refreshMessage: async () => {
      refreshCalls++;
      return freshMessage;
    },
  });
  check("file correct after reference refresh", verifyFile(outPath, fileSize) === null, verifyFile(outPath, fileSize) || "");
  check("refresh callback was called", refreshCalls >= 1, `refreshCalls ${refreshCalls}`);
  check("retry used the refreshed message", sawRefreshedMessage);
  fs.rmSync(dir, { recursive: true, force: true });
}

async function testRunner() {
  console.log("Runner (mock):");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "teleflow-mock-"));
  const outDir = path.join(dir, "downloads");
  const history = HistoryStore.load(path.join(dir, "history.json"));
  const client = makeMockClient();

  const makeJob = (overrides = {}) => ({
    file: {
      fileName: "movie.mp4",
      fileSize: 2 * PIECE_SIZE + 500,
      message: { message: "A test caption", date: 1700000000 },
      label: "somechannel/42",
    },
    entity: "somechannel",
    messageId: 42,
    date: 1700000000,
    kind: "video",
    ...overrides,
  });
  const baseOpts = { outDir, workers: 2 };

  // 1. A plain download works and is recorded as completed.
  const r1 = await runJob(client, makeJob(), baseOpts, history);
  const out1 = path.join(outDir, "movie.mp4");
  check("runner downloads the file", r1.status === "downloaded", r1.status);
  check("runner output bytes correct", verifyFile(out1, 2 * PIECE_SIZE + 500) === null);
  check(
    "history records completed",
    history.get("somechannel", 42)?.status === "completed",
  );

  // 2. A second run skips it (history + file on disk).
  const callsBefore = client.calls.length;
  const r2 = await runJob(client, makeJob(), baseOpts, history);
  check("runner skips an already-downloaded file", r2.status === "skipped", r2.status);
  check("skip fetches nothing", client.calls.length === callsBefore);

  // 3. --force re-downloads it.
  const r3 = await runJob(client, makeJob(), { ...baseOpts, force: true }, history);
  check("force re-downloads", r3.status === "downloaded", r3.status);
  check("forced output bytes correct", verifyFile(out1, 2 * PIECE_SIZE + 500) === null);

  // 4. A non-matching filter skips without touching the network.
  const callsBeforeFilter = client.calls.length;
  const r4 = await runJob(
    client,
    makeJob({ file: { fileName: "song.mp3", fileSize: 1000, message: {}, label: "somechannel/43" }, messageId: 43, kind: "audio" }),
    { ...baseOpts, filter: { type: "video" } },
    history,
  );
  check("filter rejects a non-matching file", r4.status === "filtered", r4.status);
  check("filtered file fetches nothing", client.calls.length === callsBeforeFilter);
  check("filtered file not created", !fs.existsSync(path.join(outDir, "song.mp3")));

  // 5. --save-caption writes the message text next to the file.
  const r5 = await runJob(
    client,
    makeJob({ messageId: 44, file: { fileName: "clip.mp4", fileSize: PIECE_SIZE + 10, message: { message: "Clip caption here", date: 1700000000 }, label: "somechannel/44" } }),
    { ...baseOpts, saveCaption: true },
    history,
  );
  check("caption download succeeds", r5.status === "downloaded", r5.status);
  check(
    "caption file written",
    fs.readFileSync(path.join(outDir, "clip.txt"), "utf8") === "Clip caption here\n",
  );

  // 6. A speed limit paces the download (2 MB at 1 MB/s, 1 MB initial
  //    credit, so roughly 1s of waiting) without corrupting bytes.
  const slowClient = makeMockClient();
  const slowJob = makeJob({
    messageId: 45,
    file: { fileName: "slow.bin", fileSize: 2 * PIECE_SIZE + 100, message: {}, label: "somechannel/45" },
  });
  const limiter = new TokenBucket(1024 * 1024);
  const start = Date.now();
  const r6 = await runJob(
    slowClient,
    slowJob,
    { ...baseOpts, limiter },
    history,
  );
  const elapsed = Date.now() - start;
  check("limited download succeeds", r6.status === "downloaded", r6.status);
  check(
    "limited output bytes correct",
    verifyFile(path.join(outDir, "slow.bin"), 2 * PIECE_SIZE + 100) === null,
  );
  check("speed limit paces the download", elapsed >= 700 && elapsed <= 10000, `elapsed ${elapsed}ms`);

  // 7. A download that always fails is reported and recorded as failed.
  const failingClient = {
    async *iterDownload() {
      throw new Error("Simulated permanent failure.");
    },
  };
  const r7 = await runJob(
    failingClient,
    makeJob({ messageId: 46, file: { fileName: "bad.bin", fileSize: 1000, message: {}, label: "somechannel/46" } }),
    { ...baseOpts, maxRetries: 0 },
    history,
  );
  check("failing download reports failed", r7.status === "failed", r7.status);
  check(
    "history records failed",
    history.get("somechannel", 46)?.status === "failed",
  );
  fs.rmSync(dir, { recursive: true, force: true });
}

(async () => {
  await testParallelDownload();
  await testResume();
  await testRetry();
  await testFileReferenceRefresh();
  await testRunner();
  console.log(`\n${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exitCode = 1;
})().catch((e) => {
  console.error("Test crashed:", e);
  process.exitCode = 1;
});
