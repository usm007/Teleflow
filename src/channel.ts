import { Api, TelegramClient } from "teleproto";

/**
 * Bulk channel downloads. A channel reference is a username, a t.me link
 * to the channel, or a private-channel id. A message link is also
 * accepted — the message id is dropped and the channel is used.
 *   somechannel
 *   https://t.me/somechannel
 *   https://t.me/c/123456789
 *   https://t.me/somechannel/42   (message link; channel part is used)
 *   -100123456789
 */

export function parseChannelRef(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Missing channel.");

  // t.me link, with or without a message id.
  const m = trimmed.match(
    /^(?:https?:\/\/)?(?:www\.)?t\.me\/(?:c\/(\d+)|([\w-]+))(?:\/\d+)?\/?$/,
  );
  if (m) {
    if (m[1]) return `-100${m[1]}`;
    return m[2];
  }
  // Plain username or numeric id (public or private).
  return trimmed;
}

export interface ChannelRange {
  /** Start message id (inclusive). Omit to start from the first message. */
  from?: number;
  /** End message id (inclusive). Omit for no upper bound. */
  to?: number;
}

/**
 * Iterate a channel's messages oldest-first, optionally within a message
 * id range. The iterator is lazy (fetches page by page), so stopping early
 * — e.g. after --limit files — does not fetch the whole history. The
 * range is also enforced in the loop, so it stays correct even if the
 * server-side offset behaves differently than expected.
 */
export async function* iterChannelMessages(
  client: TelegramClient,
  peer: unknown,
  range: ChannelRange = {},
): AsyncGenerator<Api.Message> {
  const offsetId = range.from ? range.from - 1 : 0;
  const iter = client.iterMessages(peer as never, {
    reverse: true,
    offsetId,
  });
  for await (const raw of iter as AsyncIterable<Api.Message>) {
    const message = raw as Api.Message;
    if (!message || typeof message.id !== "number") continue;
    if (range.from && message.id < range.from) continue;
    if (range.to && message.id > range.to) break;
    yield message;
  }
}

/** A display name for a channel/chat, for --organise channel folders. */
export function channelDisplayName(peer: unknown, fallback: string): string {
  const p = peer as {
    title?: string;
    username?: string;
    firstName?: string;
    className?: string;
  };
  if (p && typeof p.title === "string" && p.title) return p.title;
  if (p && typeof p.username === "string" && p.username) return p.username;
  if (p && typeof p.firstName === "string" && p.firstName) return p.firstName;
  return fallback;
}
