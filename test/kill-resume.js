/**
 * Cross-process kill/resume test harness for teleflow's real download.ts.
 * Uses a mock Telegram client yielding deterministic bytes (byte(p)=p%256)
 * with an artificial per-chunk delay, so a download can be killed mid-way.
 *
 * Modes:
 *   node test/kill-resume.js start <outDir> <sizeMB> <chunkDelayMs>
 *     Starts a download, writes its PID to <outDir>/pid, logs progress.
 *   node test/kill-resume.js inspect <outDir> <sizeMB>
 *     Reads .part + .part.state.json; reports which pieces are fully
 *     correct, partially written, untouched, and what state.json claims.
 *   node test/kill-resume.js resume <outDir> <sizeMB> <chunkDelayMs>
 *     Resumes the same download in a fresh process; prints requested
 *     pieces, final SHA-256 vs expected SHA-256, MATCH/MISMATCH.
 *
 * No credentials, no network. Deterministic bytes only.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { downloadFile, PIECE_SIZE, readState } = require("../dist/download");

const REQUEST_SIZE = 512 * 1024;

function expectedByte(pos) {
  return pos % 256;
}

function expectedHash(size) {
  const h = crypto.createHash("sha256");
  const CHUNK = 1024 * 1024;
  let done = 0;
  while (done < size) {
    const n = Math.min(CHUNK, size - done);
    const buf = Buffer.alloc(n);
    for (let i = 0; i < n; i++) buf[i] = expectedByte(done + i);
    h.update(buf);
    done += n;
  }
  return h.digest("hex");
}

function fileHash(filePath) {
  const h = crypto.createHash("sha256");
  h.update(fs.readFileSync(filePath));
  return h.digest("hex");
}

function makeMockClient(delayMs, calls) {
  return {
    async *iterDownload(_message, params) {
      const offset = Number(params.offset ?? 0);
      const limit = params.limit ?? 0;
      const requestSize = params.requestSize ?? REQUEST_SIZE;
      calls.push({ offset, limit });
      let remaining = limit;
      let pos = offset;
      while (remaining > 0) {
        const n = Math.min(requestSize, remaining);
        const buf = Buffer.alloc(n);
        for (let i = 0; i < n; i++) buf[i] = expectedByte(pos + i);
        await new Promise((r) => setTimeout(r, delayMs));
        yield buf;
        pos += n;
        remaining -= n;
      }
    },
  };
}

async function start(outDir, sizeMB, delayMs) {
  const size = sizeMB * 1024 * 1024;
  const outPath = path.join(outDir, "file.bin");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "pid"), String(process.pid));
  console.log(`PID ${process.pid} — downloading ${sizeMB} MB (${Math.ceil(size / PIECE_SIZE)} pieces)`);
  const calls = [];
  const client = makeMockClient(delayMs, calls);
  let lastLoggedMB = -1;
  try {
    await downloadFile(client, {}, size, outPath, {
      workers: 4,
      onProgress: (downloaded) => {
        const mb = Math.floor(downloaded / (1024 * 1024));
        if (mb !== lastLoggedMB) {
          lastLoggedMB = mb;
          console.log(`progress: ${downloaded}/${size} bytes`);
        }
      },
    });
    console.log("COMPLETED (not killed)");
    console.log(`hash: ${fileHash(outPath)}`);
    console.log(`expected: ${expectedHash(size)}`);
  } catch (e) {
    console.log(`download ended with error: ${e.message}`);
  }
}

function inspect(outDir, sizeMB) {
  const size = sizeMB * 1024 * 1024;
  const outPath = path.join(outDir, "file.bin");
  const tempPath = `${outPath}.part`;
  const totalPieces = Math.ceil(size / PIECE_SIZE);
  const done = readState(tempPath, size);
  console.log(`state.json done pieces: [${[...done].sort((a, b) => a - b).join(", ")}] (${done.size} pieces)`);
  const buf = fs.readFileSync(tempPath);
  console.log(`temp file size: ${buf.length} (expected ${size})`);
  const full = [];
  const partial = [];
  const untouched = [];
  const corrupt = [];
  for (let i = 0; i < totalPieces; i++) {
    const start = i * PIECE_SIZE;
    const len = Math.min(PIECE_SIZE, size - start);
    let correct = 0;
    let firstBad = -1;
    for (let j = 0; j < len; j++) {
      if (buf[start + j] === expectedByte(start + j)) correct++;
      else if (firstBad === -1) firstBad = j;
    }
    if (correct === len) full.push(i);
    else if (correct === 0) untouched.push(i);
    else {
      // Partial: check the written prefix is correct and the rest is zeros.
      const restZero = buf.subarray(start + correct, start + len).every((b) => b === 0);
      if (restZero && firstBad === correct) partial.push([i, correct]);
      else corrupt.push([i, correct, firstBad]);
    }
  }
  console.log(`fully correct pieces: [${full.join(", ")}] (${full.length})`);
  console.log(`partial pieces (correct bytes, rest zeros): ${JSON.stringify(partial)}`);
  console.log(`untouched pieces: [${untouched.join(", ")}] (${untouched.length})`);
  console.log(`corrupt pieces (non-zero wrong bytes): ${JSON.stringify(corrupt)}`);
  const claimedButNotFull = [...done].filter((i) => !full.includes(i));
  const fullButNotClaimed = full.filter((i) => !done.has(i));
  console.log(`state claims a piece that is NOT fully correct: ${JSON.stringify(claimedButNotFull)}`);
  console.log(`fully correct pieces NOT claimed in state: ${JSON.stringify(fullButNotClaimed)}`);
  console.log(
    `VERDICT: ${claimedButNotFull.length === 0 && fullButNotClaimed.length === 0 ? "state is consistent (no partial piece trusted)" : "STATE INCONSISTENT"}`,
  );
}

async function resume(outDir, sizeMB, delayMs) {
  const size = sizeMB * 1024 * 1024;
  const outPath = path.join(outDir, "file.bin");
  const tempPath = `${outPath}.part`;
  const before = readState(tempPath, size);
  console.log(`state.json before resume: [${[...before].sort((a, b) => a - b).join(", ")}] (${before.size} pieces)`);
  const calls = [];
  const client = makeMockClient(delayMs, calls);
  await downloadFile(client, {}, size, outPath, { workers: 4 });
  const requested = [...new Set(calls.map((c) => Math.floor(c.offset / PIECE_SIZE)))].sort((a, b) => a - b);
  console.log(`pieces requested on resume: [${requested.join(", ")}] (${requested.length})`);
  const refetchedDone = requested.filter((i) => before.has(i));
  console.log(`of those, pieces already marked done (wasted re-fetch): ${JSON.stringify(refetchedDone)}`);
  const actual = fileHash(outPath);
  const expected = expectedHash(size);
  console.log(`final hash:   ${actual}`);
  console.log(`expected hash: ${expected}`);
  console.log(`HASH ${actual === expected ? "MATCH" : "MISMATCH"}`);
  console.log(`final size: ${fs.statSync(outPath).size} (expected ${size})`);
  console.log(`temp file left: ${fs.existsSync(tempPath)}, state file left: ${fs.existsSync(`${tempPath}.state.json`)}`);
}

(async () => {
  const [mode, outDir, sizeMB, delayMs] = process.argv.slice(2);
  if (mode === "start") await start(outDir, Number(sizeMB), Number(delayMs));
  else if (mode === "inspect") inspect(outDir, Number(sizeMB));
  else if (mode === "resume") await resume(outDir, Number(sizeMB), Number(delayMs));
  else {
    console.error("usage: start|inspect|resume <outDir> <sizeMB> [chunkDelayMs]");
    process.exitCode = 2;
  }
})().catch((e) => {
  console.error("Harness crashed:", e);
  process.exitCode = 1;
});
