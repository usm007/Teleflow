import * as path from "path";
import { MediaKind } from "./filters";

/**
 * Auto-organise mode for --organise: which subfolder a download goes
 * into under the output directory.
 *   channel — <out>/<channel-name>/
 *   date    — <out>/<YYYY-MM>/  (message date, local time)
 *   type    — <out>/<video|audio|photo|document>/
 *   none    — <out>/  (no subfolder)
 */
export type OrganiseMode = "channel" | "date" | "type" | "none";

export interface OrganiseContext {
  /** Display name of the channel/chat (sanitized for use as a folder). */
  channelName: string;
  /** Message date as a Unix timestamp in seconds. */
  date: number;
  kind: MediaKind;
}

export function sanitizeSegment(name: string): string {
  return (
    name.replace(/[\\/<>:"|?*\x00-\x1f]/g, "_").trim().slice(0, 120) ||
    "unknown"
  );
}

/** Build the output path for a file under the given organise mode. */
export function organisePath(
  outDir: string,
  mode: OrganiseMode,
  ctx: OrganiseContext,
  fileName: string,
): string {
  switch (mode) {
    case "channel":
      return path.join(outDir, sanitizeSegment(ctx.channelName), fileName);
    case "date": {
      const d = new Date(ctx.date * 1000);
      const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      return path.join(outDir, ym, fileName);
    }
    case "type":
      return path.join(outDir, ctx.kind, fileName);
    default:
      return path.join(outDir, fileName);
  }
}
