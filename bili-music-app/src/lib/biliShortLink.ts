// Bilibili app share links (https://b23.tv/<code>) carry no BV id. Resolve one by
// following only its redirect Location headers to a bilibili.com video URL. No page
// body is read or stored, other hosts are never contacted, and the lookup is
// user-triggered, rate-limited and timeout-bound like the metadata search.
import { isBilibiliHost, isBiliShortHost } from "./biliLink";
import { assertRateLimit } from "./rateLimit";
import { sanitizeBvid, sanitizeText } from "./sanitize";

export { findBiliShortLink } from "./biliLink";

const MAX_REDIRECTS = 4;

export type RedirectStep = { status: number; location: string | null };
export type RedirectFetcher = (url: string, signal: AbortSignal) => Promise<RedirectStep>;

export class BiliShortLinkError extends Error {}

const fetchRedirect: RedirectFetcher = async (url, signal) => {
  const response = await fetch(url, {
    method: "GET",
    redirect: "manual",
    signal,
    headers: { "user-agent": "bili-music-app short-link resolver" },
    cache: "no-store",
  });
  await response.body?.cancel().catch(() => undefined);
  return { status: response.status, location: response.headers.get("location") };
};

/** Resolve a short link to its BV id, or throw BiliShortLinkError with a user-facing message. */
export async function resolveBiliShortLink(
  link: string,
  options: { timeoutMs?: number; fetcher?: RedirectFetcher } = {},
): Promise<string> {
  assertRateLimit("bilibili-short-link", 20, 60_000);
  const fetcher = options.fetcher ?? fetchRedirect;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 6_000);
  let current = link;
  try {
    for (let hop = 0; hop < MAX_REDIRECTS; hop += 1) {
      const { status, location } = await fetcher(current, controller.signal);
      if (status < 300 || status >= 400 || !location) break;
      const next = new URL(location, current);
      if (isBilibiliHost(next.hostname)) {
        const bvid = sanitizeBvid(next.pathname);
        if (bvid) return bvid;
        break;
      }
      if (!isBiliShortHost(next.hostname)) break;
      current = next.toString();
    }
  } catch (error) {
    const reason = controller.signal.aborted ? "超时" : sanitizeText(error instanceof Error ? error.message : error);
    throw new BiliShortLinkError(`B站短链接解析失败：${reason}`);
  } finally {
    clearTimeout(timeout);
  }
  throw new BiliShortLinkError("这个 B站短链接没有指向视频，目前只支持视频分享链接");
}
