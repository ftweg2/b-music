// Pure helpers for Bilibili links pasted by the user (shared by the search box and server).

const SHORT_HOSTS = new Set(["b23.tv", "www.b23.tv", "bili2233.cn", "www.bili2233.cn"]);
const BILIBILI_HOST = /(^|\.)bilibili\.com$/i;
const URL_IN_TEXT = /https?:\/\/[^\s<>"'，。！？、；：（）【】「」]+/gi;

export function isBiliShortHost(hostname: string): boolean {
  return SHORT_HOSTS.has(hostname.toLowerCase());
}

export function isBilibiliHost(hostname: string): boolean {
  return BILIBILI_HOST.test(hostname);
}

function linksIn(text: string): URL[] {
  const urls: URL[] = [];
  for (const match of String(text ?? "").matchAll(URL_IN_TEXT)) {
    try {
      urls.push(new URL(match[0].replace(/[.,;:!?)\]}]+$/, "")));
    } catch {
      continue;
    }
  }
  return urls;
}

/** The first b23.tv / bili2233.cn link in pasted share text, e.g. "【标题】 https://b23.tv/AbCdEf1". */
export function findBiliShortLink(text: string): string | null {
  const url = linksIn(text).find((item) => isBiliShortHost(item.hostname) && item.pathname.length > 1);
  return url ? url.toString() : null;
}

/** The first Bilibili video or short link in pasted share text, without the surrounding title. */
export function findBilibiliLink(text: string): string | null {
  const url = linksIn(text).find((item) => (isBiliShortHost(item.hostname) && item.pathname.length > 1)
    || (isBilibiliHost(item.hostname) && /BV[0-9A-Za-z]{10}/.test(item.pathname)));
  return url ? url.toString() : null;
}
