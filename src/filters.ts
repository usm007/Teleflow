import { Api } from "teleproto";

/**
 * Media kinds a Telegram message can carry, for --type filtering and
 * --organise type. A photo is any image (a MessageMediaPhoto, or a
 * document whose mime type is image/*, e.g. a photo sent as a file).
 * Anything else that is a file (PDF, zip, ...) is a "document".
 */
export type MediaKind = "video" | "audio" | "photo" | "document";
export type TypeFilter = MediaKind | "all";

export interface FileFilter {
  type?: TypeFilter;
  /** Glob pattern matched against the file name, e.g. "*.pdf". */
  match?: string;
}

/**
 * Classify a message's media. Returns null when the message has no
 * downloadable file (no media, or media that is not a file/photo).
 */
export function classifyMedia(message: Api.Message): MediaKind | null {
  const media = message.media as
    | Api.MessageMediaDocument
    | Api.MessageMediaPhoto
    | undefined;
  if (!media) return null;

  if (media instanceof Api.MessageMediaPhoto) return "photo";

  if (media instanceof Api.MessageMediaDocument) {
    const doc = media.document as Api.Document | undefined;
    if (!doc) return null;
    const mime = ((doc as Api.Document).mimeType || "").toLowerCase();
    if (mime.startsWith("video/")) return "video";
    if (mime.startsWith("audio/")) return "audio";
    if (mime.startsWith("image/")) return "photo";
    return "document";
  }

  return null;
}

/**
 * Convert a glob pattern to a RegExp. `*` matches any run of characters,
 * `?` matches one character, everything else is literal. Matching is
 * case-insensitive, so "*.PDF" also matches "report.pdf".
 */
export function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const pattern = escaped.replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${pattern}$`, "i");
}

export function matchGlob(glob: string, name: string): boolean {
  return globToRegExp(glob).test(name);
}

/**
 * Does a file (of a given kind and name) pass the filter? A file with no
 * downloadable media (kind null) never passes.
 */
export function matchesFilter(
  kind: MediaKind | null,
  fileName: string,
  filter: FileFilter,
): boolean {
  if (kind === null) return false;
  if (filter.type && filter.type !== "all" && kind !== filter.type) {
    return false;
  }
  if (filter.match && !matchGlob(filter.match, fileName)) return false;
  return true;
}
