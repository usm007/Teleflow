import { Api, TelegramClient } from "teleproto";

/** Everything the downloader needs to know about one file. */
export interface ResolvedFile {
  /** Human-readable name for the output file. */
  fileName: string;
  /** Total size in bytes. */
  fileSize: number;
  /** The message the file came from (passed to iterDownload). */
  message: Api.Message;
  /** Short label for logs, e.g. "channel/123". */
  label: string;
}

export interface ParsedLink {
  /** Channel username, or the numeric channel id for private links. */
  entity: string;
  /** Message id inside the channel. */
  messageId: number;
}

/**
 * Parse a Telegram message link into (entity, messageId).
 * Supported forms:
 *   https://t.me/<username>/<id>          (public channel/group)
 *   https://t.me/c/<channelId>/<id>     (private channel/group; id without the -100 prefix)
 *   t.me/<username>/<id>                (scheme optional)
 *   <username> <id>                     (two separate arguments)
 */
export function parseLink(input: string, extraArg?: string): ParsedLink {
  const trimmed = input.trim();

  // Two-argument form: "<username-or-id> <messageId>"
  if (extraArg !== undefined) {
    const messageId = Number(extraArg);
    if (!Number.isInteger(messageId) || messageId <= 0) {
      throw new Error(`Invalid message id: ${extraArg}`);
    }
    return { entity: trimmed, messageId };
  }

  const m = trimmed.match(
    /^(?:https?:\/\/)?(?:www\.)?t\.me\/(?:c\/(\d+)|([\w-]+))\/(\d+)\/?$/,
  );
  if (!m) {
    throw new Error(
      `Could not parse message link: ${input}\n` +
        `Expected https://t.me/<channel>/<messageId> or https://t.me/c/<channelId>/<messageId>`,
    );
  }
  const messageId = Number(m[3]);
  if (m[1]) {
    // Private channel: the id in the link omits the -100 prefix.
    return { entity: `-100${m[1]}`, messageId };
  }
  return { entity: m[2], messageId };
}

/** File name for a document, from its filename attribute if present. */
function documentFileName(doc: Api.Document, fallback: string): string {
  for (const attr of doc.attributes || []) {
    if (attr instanceof Api.DocumentAttributeFilename) {
      const name = (attr as Api.DocumentAttributeFilename).fileName;
      if (name) return sanitizeFileName(name);
    }
  }
  return fallback;
}

function sanitizeFileName(name: string): string {
  // Strip path separators and control characters; keep the rest as-is.
  return name.replace(/[\\/<>:"|?*\x00-\x1f]/g, "_").slice(0, 200) || "file";
}

/**
 * Work out the file (document or photo) a message carries, its size and a
 * sensible output name. Throws when the message has no downloadable file.
 * Used directly by channel iteration (which already holds the message) and
 * by resolveFile (which fetches it first).
 */
export function resolveMessage(
  message: Api.Message,
  entity: string,
  messageId: number,
): ResolvedFile {
  const label = `${entity}/${messageId}`;
  const media = message.media as
    | Api.MessageMediaDocument
    | Api.MessageMediaPhoto
    | undefined;
  if (!media) {
    throw new Error(`Message ${label} has no file attached.`);
  }

  if (media instanceof Api.MessageMediaDocument) {
    const doc = media.document as Api.Document | undefined;
    if (!doc) {
      throw new Error(`Message ${label} has a document with no file.`);
    }
    const size = Number(doc.size);
    if (!Number.isFinite(size) || size <= 0) {
      throw new Error(`Message ${label} has an unknown file size.`);
    }
    const fallback = `telegram_${entity.replace(/[^A-Za-z0-9_-]/g, "_")}_${messageId}`;
    return {
      fileName: documentFileName(doc, fallback),
      fileSize: size,
      message,
      label,
    };
  }

  if (media instanceof Api.MessageMediaPhoto) {
    const photo = media.photo as Api.Photo | undefined;
    if (!photo || !photo.sizes || photo.sizes.length === 0) {
      throw new Error(`Message ${label} has a photo with no sizes.`);
    }
    // Largest size wins.
    let best: Api.TypePhotoSize | undefined;
    let bestSize = -1;
    for (const s of photo.sizes) {
      const sz = (s as Api.PhotoSize).size;
      if (typeof sz === "number" && sz > bestSize) {
        bestSize = sz;
        best = s;
      }
    }
    if (!best || bestSize <= 0) {
      throw new Error(`Message ${label} has a photo with an unknown size.`);
    }
    return {
      fileName: `photo_${entity.replace(/[^A-Za-z0-9_-]/g, "_")}_${messageId}.jpg`,
      fileSize: bestSize,
      message,
      label,
    };
  }

  const kind = (media as { className?: string }).className ?? "unknown";
  throw new Error(`Message ${label} has unsupported media (${kind}).`);
}

/**
 * Fetch the message and work out the file (document or photo) it carries,
 * its size and a sensible output name.
 */
export async function resolveFile(
  client: TelegramClient,
  link: string,
  extraArg?: string,
): Promise<ResolvedFile> {
  const { entity, messageId } = parseLink(link, extraArg);

  const peer = await client.getEntity(entity);
  const messages = await client.getMessages(peer, { ids: [messageId] });
  const message = messages[0];
  if (!message) {
    throw new Error(`No message ${messageId} in ${entity}.`);
  }
  return resolveMessage(message, entity, messageId);
}
