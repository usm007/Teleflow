import { HttpProxyTransport } from "teleproto";

/**
 * Build an HTTP proxy transport from the HTTPS_PROXY / https_proxy env var,
 * when one is set. This VM reaches the internet through an HTTP egress
 * proxy, and MTProto's raw TCP connection is reset without it. On a machine
 * with no proxy env var, returns undefined and the client connects directly.
 *
 * The proxy URL can contain a password; it is parsed here and never logged.
 */
export function proxyTransportFromEnv(): HttpProxyTransport | undefined {
  const raw =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy;
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:") return undefined;
  const host = url.hostname;
  if (!host) return undefined;
  const port = Number(url.port) || 3128;
  const username = url.username ? decodeURIComponent(url.username) : undefined;
  const password = url.password ? decodeURIComponent(url.password) : undefined;
  return new HttpProxyTransport({ host, port, username, password });
}
