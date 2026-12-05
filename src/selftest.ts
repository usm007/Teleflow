/**
 * Self-test for the parts that can be verified without a live Telegram
 * connection: link parsing, resume-state round-trip, piece boundaries and
 * config validation. A live download needs TG_API_ID/TG_API_HASH and a
 * phone code, which only the user can provide.
 *
 * Run: npm test   (after npm run build)
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Api } from "teleproto";
import { parseLink } from "./resolve";
import { PIECE_SIZE, readState, writeState } from "./download";
import { loadConfig } from "./config";
import {
  classifyMedia,
  globToRegExp,
  matchGlob,
  matchesFilter,
} from "./filters";
import { organisePath, sanitizeSegment } from "./organise";
import { captionPath, writeCaption } from "./caption";
import { TokenBucket } from "./ratelimit";
import { HistoryStore } from "./history";
import { parseChannelRef } from "./channel";
import { parseLinkListFile, specsFromPositionals } from "./linklist";
import { findPartFiles, outPathForPart } from "./resume";

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    passed++;
    console.log(`  PASS ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function testParseLink(): void {
  console.log("Link parsing:");
  const pub = parseLink("https://t.me/somechannel/123");
  check("public link", pub.entity === "somechannel" && pub.messageId === 123);

  const pubNoScheme = parseLink("t.me/somechannel/456");
  check("public link, no scheme", pubNoScheme.entity === "somechannel" && pubNoScheme.messageId === 456);

  const priv = parseLink("https://t.me/c/123456789/42");
  check("private link adds -100", priv.entity === "-100123456789" && priv.messageId === 42);

  const two = parseLink("somechannel", "77");
  check("two-arg form", two.entity === "somechannel" && two.messageId === 77);

  let threw = false;
  try {
    parseLink("https://example.com/not-a-telegram-link");
  } catch {
    threw = true;
  }
  check("invalid link throws", threw);

  threw = false;
  try {
    parseLink("somechannel", "not-a-number");
  } catch {
    threw = true;
  }
  check("invalid message id throws", threw);
}

function testResumeState(): void {
  console.log("Resume state:");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "teleflow-test-"));
  const tempPath = path.join(dir, "file.bin.part");
  const fileSize = 5 * PIECE_SIZE + 12345;

  // Fresh: nothing done.
  check("empty state", readState(tempPath, fileSize).size === 0);

  // Write some pieces, read them back.
  const done = new Set<number>([0, 2, 5]);
  writeState(tempPath, fileSize, done);
  const back = readState(tempPath, fileSize);
  check(
    "round-trip keeps done pieces",
    back.size === 3 && back.has(0) && back.has(2) && back.has(5),
  );

  // A state file for a different size is ignored (prevents stale resume).
  check("wrong size ignored", readState(tempPath, fileSize + 1).size === 0);

  // A corrupt state file is ignored, not fatal.
  fs.writeFileSync(`${tempPath}.state.json`, "{not json");
  check("corrupt state ignored", readState(tempPath, fileSize).size === 0);

  fs.rmSync(dir, { recursive: true, force: true });
}

function testPieceBoundaries(): void {
  console.log("Piece boundaries:");
  const cases: Array<[number, number]> = [
    [0, 0],
    [1, 1],
    [PIECE_SIZE, 1],
    [PIECE_SIZE + 1, 2],
    [5 * PIECE_SIZE + 12345, 6],
    [2 * 1024 * 1024 * 1024, 2048],
  ];
  let ok = true;
  for (const [size, expectedPieces] of cases) {
    const pieces = Math.ceil(size / PIECE_SIZE);
    if (pieces !== expectedPieces) {
      ok = false;
      console.log(`    size ${size}: got ${pieces} pieces, want ${expectedPieces}`);
    }
    // Pieces must cover [0, size) exactly, no gaps or overlaps.
    let covered = 0;
    for (let i = 0; i < pieces; i++) {
      const s = i * PIECE_SIZE;
      const e = Math.min(s + PIECE_SIZE, size);
      if (s !== covered) ok = false;
      covered = e;
    }
    if (covered !== size) ok = false;
  }
  check("piece counts and coverage", ok);
}

function testConfig(): void {
  console.log("Config:");
  const savedId = process.env.TG_API_ID;
  const savedHash = process.env.TG_API_HASH;
  delete process.env.TG_API_ID;
  delete process.env.TG_API_HASH;
  let threw = false;
  try {
    loadConfig();
  } catch (e) {
    threw = /Missing Telegram API credentials/.test((e as Error).message);
  }
  check("missing credentials throws a clear error", threw);
  process.env.TG_API_ID = "123456";
  process.env.TG_API_HASH = "abcdef0123456789abcdef0123456789";
  const cfg = loadConfig();
  check("valid credentials load", cfg.apiId === 123456 && cfg.apiHash.length === 32);
  if (savedId !== undefined) process.env.TG_API_ID = savedId;
  else delete process.env.TG_API_ID;
  if (savedHash !== undefined) process.env.TG_API_HASH = savedHash;
  else delete process.env.TG_API_HASH;
}

function testLinkList(): void {
  console.log("Link list:");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "teleflow-test-"));
  const listPath = path.join(dir, "links.txt");
  fs.writeFileSync(
    listPath,
    [
      "# a comment",
      "",
      "https://t.me/somechannel/123",
      "https://t.me/c/123456789/42",
      "otherchannel 77",
      "   ",
      "https://t.me/third/9",
    ].join("\n"),
  );
  const specs = parseLinkListFile(listPath);
  check(
    "list file parses links, comments and pairs",
    specs.length === 4 &&
      specs[0].link === "https://t.me/somechannel/123" &&
      specs[0].extraArg === undefined &&
      specs[1].link === "https://t.me/c/123456789/42" &&
      specs[2].link === "otherchannel" &&
      specs[2].extraArg === "77" &&
      specs[3].link === "https://t.me/third/9",
  );

  const two = specsFromPositionals(["somechannel", "77"]);
  check(
    "two-arg form preserved",
    two.length === 1 && two[0].link === "somechannel" && two[0].extraArg === "77",
  );
  const multi = specsFromPositionals([
    "https://t.me/a/1",
    "https://t.me/b/2",
    "https://t.me/c/3",
  ]);
  check(
    "multiple positionals are separate links",
    multi.length === 3 && multi[1].link === "https://t.me/b/2",
  );
  const one = specsFromPositionals(["https://t.me/a/1"]);
  check("single positional is one link", one.length === 1);
  fs.rmSync(dir, { recursive: true, force: true });
}

function testFilters(): void {
  console.log("Filters:");
  check("type video matches video", matchesFilter("video", "movie.mp4", { type: "video" }));
  check("type audio rejects video", !matchesFilter("video", "movie.mp4", { type: "audio" }));
  check("type all matches anything", matchesFilter("document", "x.zip", { type: "all" }));
  check("no media never matches", !matchesFilter(null, "x", {}));
  check("glob *.pdf matches", matchesFilter("document", "report.pdf", { match: "*.pdf" }));
  check("glob is case-insensitive", matchesFilter("document", "report.pdf", { match: "*.PDF" }));
  check("glob rejects other suffix", !matchesFilter("document", "notes.txt", { match: "*.pdf" }));
  check("glob ? matches one char", matchGlob("file?.txt", "file1.txt"));
  check("glob ? rejects two chars", !matchGlob("file?.txt", "file12.txt"));
  check("glob escapes dots", !matchGlob("a.txt", "axtxt"));
  check("globToRegExp anchors", globToRegExp("*.pdf").test("report.pdf") && !globToRegExp("*.pdf").test("report.pdf.bak"));

  // classifyMedia, with prototype-correct mock media objects.
  const photoMedia = Object.create(Api.MessageMediaPhoto.prototype);
  check(
    "photo media -> photo",
    classifyMedia({ media: photoMedia } as unknown as Api.Message) === "photo",
  );
  const docFor = (mime: string): Api.Message => {
    const doc = Object.create(Api.Document.prototype) as Api.Document;
    (doc as { mimeType: string }).mimeType = mime;
    const media = Object.create(Api.MessageMediaDocument.prototype) as Api.MessageMediaDocument;
    (media as { document: Api.Document }).document = doc;
    return { media } as unknown as Api.Message;
  };
  check("video mime -> video", classifyMedia(docFor("video/mp4")) === "video");
  check("audio mime -> audio", classifyMedia(docFor("audio/mpeg")) === "audio");
  check("image doc -> photo", classifyMedia(docFor("image/jpeg")) === "photo");
  check("pdf mime -> document", classifyMedia(docFor("application/pdf")) === "document");
  check("no media -> null", classifyMedia({} as Api.Message) === null);
}

function testOrganise(): void {
  console.log("Organise:");
  const ctx = { channelName: "Some Channel", date: 0, kind: "video" as const };
  check(
    "none keeps the file at the top",
    organisePath("/out", "none", ctx, "movie.mp4") === path.join("/out", "movie.mp4"),
  );
  check(
    "channel uses the channel name",
    organisePath("/out", "channel", ctx, "movie.mp4") ===
      path.join("/out", "Some Channel", "movie.mp4"),
  );
  check(
    "type uses the media kind",
    organisePath("/out", "type", ctx, "movie.mp4") ===
      path.join("/out", "video", "movie.mp4"),
  );
  // 2026-03-15 12:00 UTC: the 15th stays in March in every timezone.
  const march = Math.floor(Date.UTC(2026, 2, 15, 12, 0, 0) / 1000);
  check(
    "date uses YYYY-MM of the message date",
    organisePath("/out", "date", { ...ctx, date: march }, "movie.mp4") ===
      path.join("/out", "2026-03", "movie.mp4"),
  );
  check(
    "channel name is sanitized",
    sanitizeSegment("a/b:c?d") === "a_b_c_d",
  );
  check("empty channel name falls back", sanitizeSegment("   ") === "unknown");
}

function testHistory(): void {
  console.log("History:");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "teleflow-test-"));
  const histPath = path.join(dir, "history.json");
  const store = HistoryStore.load(histPath);
  check("fresh history is empty", store.all().length === 0);

  const outPath = path.join(dir, "movie.mp4");
  fs.writeFileSync(outPath, Buffer.alloc(1234));
  store.recordCompleted("somechannel", 42, "movie.mp4", 1234, outPath);
  check(
    "completed entry is found",
    store.get("somechannel", 42)?.status === "completed",
  );
  check(
    "skip when file exists with the right size",
    store.isAlreadyDownloaded("somechannel", 42, outPath, 1234),
  );
  fs.writeFileSync(outPath, Buffer.alloc(999));
  check(
    "no skip when the size differs",
    !store.isAlreadyDownloaded("somechannel", 42, outPath, 1234),
  );
  fs.unlinkSync(outPath);
  check(
    "no skip when the file is gone",
    !store.isAlreadyDownloaded("somechannel", 42, outPath, 1234),
  );

  store.recordStarted("other", 7, "song.mp3", 100, path.join(dir, "song.mp3"));
  check(
    "in-progress is not skipped",
    !store.isAlreadyDownloaded("other", 7, path.join(dir, "song.mp3"), 100),
  );
  check(
    "byStatus finds in-progress",
    store.byStatus("in-progress").length === 1 &&
      store.byStatus("in-progress")[0].messageId === 7,
  );
  store.recordFailed("other", 7, "song.mp3", 100, path.join(dir, "song.mp3"), "boom");
  check(
    "failed entry keeps its error",
    store.get("other", 7)?.status === "failed" &&
      store.get("other", 7)?.error === "boom",
  );

  // Reloading from disk keeps the entries.
  const reloaded = HistoryStore.load(histPath);
  check(
    "history survives a reload",
    reloaded.get("somechannel", 42)?.status === "completed" &&
      reloaded.get("other", 7)?.status === "failed",
  );

  // A corrupt history file loads empty instead of crashing.
  fs.writeFileSync(histPath, "{not json");
  check("corrupt history loads empty", HistoryStore.load(histPath).all().length === 0);
  fs.rmSync(dir, { recursive: true, force: true });
}

function testCaption(): void {
  console.log("Caption:");
  check("caption path swaps the extension", captionPath("/a/b/movie.mp4") === "/a/b/movie.txt");
  check(
    "caption path drops only the last extension",
    captionPath("/a/b/archive.tar.gz") === "/a/b/archive.tar.txt",
  );
  check("caption path appends when no extension", captionPath("/a/b/noext") === "/a/b/noext.txt");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "teleflow-test-"));
  const outPath = path.join(dir, "movie.mp4");
  writeCaption(outPath, "  Hello caption  ");
  check(
    "caption is written trimmed with a newline",
    fs.readFileSync(path.join(dir, "movie.txt"), "utf8") === "Hello caption\n",
  );
  writeCaption(outPath, "   ");
  check(
    "empty caption writes nothing",
    fs.readdirSync(dir).filter((f) => f.endsWith(".txt")).length === 1,
  );
  fs.rmSync(dir, { recursive: true, force: true });
}

async function testTokenBucket(): Promise<void> {
  console.log("Speed limit (token bucket):");
  const bucket = new TokenBucket(1_000_000);
  check("bucket starts full", bucket.tryConsume(1_000_000));
  check("empty bucket refuses", !bucket.tryConsume(1));
  const small = new TokenBucket(600_000);
  check("partial consume ok", small.tryConsume(400_000));
  check("overdraft refused", !small.tryConsume(300_000));
  check("exact remainder ok", small.tryConsume(200_000));

  let threw = false;
  try {
    new TokenBucket(0);
  } catch {
    threw = true;
  }
  check("zero rate throws", threw);

  // Timing: a 1 MB/s bucket, drained, then 500 KB should take ~0.5s.
  const timed = new TokenBucket(1_000_000);
  timed.tryConsume(1_000_000);
  const start = Date.now();
  await timed.consume(500_000);
  const elapsed = Date.now() - start;
  check(
    "consume waits for the rate",
    elapsed >= 300 && elapsed <= 3000,
    `elapsed ${elapsed}ms`,
  );
}

function testResumeScan(): void {
  console.log("Resume scan:");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "teleflow-test-"));
  const sub = path.join(dir, "sub");
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(dir, "a.mp4.part"), "");
  fs.writeFileSync(path.join(dir, "a.mp4.part.state.json"), "{}");
  fs.writeFileSync(path.join(sub, "b.mkv.part"), "");
  fs.writeFileSync(path.join(dir, "done.mp4"), "");
  fs.writeFileSync(path.join(dir, "notes.txt"), "");
  const found = findPartFiles(dir).sort();
  check(
    "finds .part files recursively, nothing else",
    found.length === 2 &&
      found[0].endsWith(path.join("a.mp4.part")) &&
      found[1].endsWith(path.join("sub", "b.mkv.part")),
  );
  check(
    "out path strips .part",
    outPathForPart(path.join(dir, "a.mp4.part")) === path.join(dir, "a.mp4"),
  );
  check("empty dir finds nothing", findPartFiles(path.join(dir, "nope")).length === 0);
  fs.rmSync(dir, { recursive: true, force: true });
}

function testChannelRef(): void {
  console.log("Channel ref:");
  check("username", parseChannelRef("somechannel") === "somechannel");
  check(
    "public t.me link",
    parseChannelRef("https://t.me/somechannel") === "somechannel",
  );
  check(
    "private t.me link adds -100",
    parseChannelRef("https://t.me/c/123456789") === "-100123456789",
  );
  check(
    "message link gives the channel",
    parseChannelRef("https://t.me/somechannel/42") === "somechannel",
  );
  check(
    "private message link gives the id",
    parseChannelRef("https://t.me/c/123456789/42") === "-100123456789",
  );
  check("numeric id passes through", parseChannelRef("-100123456789") === "-100123456789");
  let threw = false;
  try {
    parseChannelRef("   ");
  } catch {
    threw = true;
  }
  check("empty ref throws", threw);
}

(async () => {
  testParseLink();
  testResumeState();
  testPieceBoundaries();
  testConfig();
  testLinkList();
  testFilters();
  testOrganise();
  testHistory();
  testCaption();
  await testTokenBucket();
  testResumeScan();
  testChannelRef();

  console.log(`\n${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exitCode = 1;
})();
