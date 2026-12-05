import * as fs from "fs";
import * as path from "path";

/**
 * Resume scan: find interrupted downloads by looking for temp files.
 * A download in progress leaves "<name>.part" (and "<name>.part.state.json")
 * behind. The scan only finds the files; matching them to a Telegram
 * message is done through the history (which records the channel and
 * message id for every download that was started).
 */

/** Recursively find all *.part files under a directory. */
export function findPartFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const full = path.join(d, item.name);
      if (item.isDirectory()) {
        walk(full);
      } else if (item.isFile() && item.name.endsWith(".part")) {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out;
}

/** The final output path a .part file belongs to. */
export function outPathForPart(partPath: string): string {
  return partPath.slice(0, -".part".length);
}
