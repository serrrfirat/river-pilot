/** A host name or address on this machine: `localhost` and its subdomains, `127.x.x.x`, `[::1]`, or the any-address `0.0.0.0`. */
const LOOPBACK_HOST =
  /^(?:localhost|(?:[a-z0-9-]+\.)+localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)$/i;

/** `text` as an http(s) URL whose whole host is on this machine, the any-address read as `localhost`. */
export function loopbackUrl(text: string): string | undefined {
  let url: URL;
  try {
    url = new URL(text.replace(/[.,;:!?]+$/, ''));
  } catch {
    return;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (!LOOPBACK_HOST.test(url.hostname)) return;
  if (url.hostname === '0.0.0.0') url.hostname = 'localhost';
  return url.href;
}
