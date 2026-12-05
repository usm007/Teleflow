import * as fs from "fs";
import * as path from "path";

/**
 * Save captions (--save-caption): the message text/caption is written as a
 * .txt file next to the download, with the same base name.
 *   downloads/movie.mp4  ->  downloads/movie.txt
 *   downloads/archive.tar.gz  ->  downloads/archive.tar.txt
 */

/** The .txt path that goes with a download path. */
export function captionPath(outPath: string): string {
  const ext = path.extname(outPath);
  if (ext) return outPath.slice(0, -ext.length) + ".txt";
  return `${outPath}.txt`;
}

/** Write the caption text next to the download. No-op for empty text. */
export function writeCaption(outPath: string, text: string): void {
  const trimmed = (text || "").trim();
  if (!trimmed) return;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(captionPath(outPath), trimmed + "\n", "utf8");
}
