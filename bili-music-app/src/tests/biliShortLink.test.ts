import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { findBilibiliLink, findBiliShortLink } from "../lib/biliLink";
import { resolveBiliShortLink, type RedirectFetcher } from "../lib/biliShortLink";
import { closeDatabaseForTests, getCandidateByBvid } from "../lib/db";
import { resetRateLimitsForTests } from "../lib/rateLimit";
import { runSearch, SearchProviderError } from "../lib/search/cache";

const BVID = "BV1k1Gcz9ETR";
const SHARE_TEXT = "【【4K Hi-Res】晴天-周杰伦-哔哩哔哩】 https://b23.tv/AbCd123";

function database() {
  closeDatabaseForTests();
  process.env.DATABASE_PATH = path.join(os.tmpdir(), `b-music-b23-${crypto.randomUUID()}.sqlite`);
  resetRateLimitsForTests();
}

function redirects(map: Record<string, string | null>, seen: string[] = []): RedirectFetcher {
  return async (url) => {
    seen.push(url);
    const location = map[url];
    return location === undefined ? { status: 200, location: null } : { status: 302, location };
  };
}

const noRemoteSearch = { name: "test", searchVideos: async () => { throw new Error("keyword search must not run for a share link"); } };

test("finds Bilibili share links inside pasted share text", () => {
  assert.equal(findBiliShortLink(SHARE_TEXT), "https://b23.tv/AbCd123");
  assert.equal(findBiliShortLink("https://bili2233.cn/xyz9"), "https://bili2233.cn/xyz9");
  assert.equal(findBiliShortLink("晴天 周杰伦"), null);
  assert.equal(findBiliShortLink("https://b23.tv/"), null);
  assert.equal(findBiliShortLink("https://notb23.tv/AbCd123"), null);
  assert.equal(findBilibiliLink(`标题 https://www.bilibili.com/video/${BVID}?share_source=copy_web`), `https://www.bilibili.com/video/${BVID}?share_source=copy_web`);
  assert.equal(findBilibiliLink(SHARE_TEXT), "https://b23.tv/AbCd123");
  assert.equal(findBilibiliLink("https://www.bilibili.com/"), null);
});

test("resolves a short link through redirects to its BV id", async () => {
  resetRateLimitsForTests();
  const seen: string[] = [];
  const bvid = await resolveBiliShortLink("https://b23.tv/AbCd123", { fetcher: redirects({
    "https://b23.tv/AbCd123": `https://m.bilibili.com/video/${BVID}?share_medium=android&unique_k=AbCd123`,
  }, seen) });
  assert.equal(bvid, BVID);
  assert.deepEqual(seen, ["https://b23.tv/AbCd123"]);
});

test("never follows a short link to another host and rejects non-video targets", async () => {
  resetRateLimitsForTests();
  const seen: string[] = [];
  await assert.rejects(resolveBiliShortLink("https://b23.tv/evil", { fetcher: redirects({
    "https://b23.tv/evil": "https://example.com/video/BV1k1Gcz9ETR",
  }, seen) }), /没有指向视频/);
  assert.deepEqual(seen, ["https://b23.tv/evil"]);
  await assert.rejects(resolveBiliShortLink("https://b23.tv/live", { fetcher: redirects({
    "https://b23.tv/live": "https://live.bilibili.com/123456",
  }) }), /没有指向视频/);
  await assert.rejects(resolveBiliShortLink("https://b23.tv/dead", { fetcher: redirects({}) }), /没有指向视频/);
  await assert.rejects(resolveBiliShortLink("https://b23.tv/down", { fetcher: async () => { throw new Error("ECONNRESET"); } }), /解析失败：ECONNRESET/);
});

test("online search turns a pasted b23.tv share text into the direct video", async () => {
  database();
  const result = await runSearch({
    keyword: SHARE_TEXT, useRemote: true, limit: 20, searchProvider: noRemoteSearch,
    shortLinkFetcher: redirects({ "https://b23.tv/AbCd123": `https://www.bilibili.com/video/${BVID}` }),
  });
  assert.equal(result.source, "direct");
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].bvid, BVID);
  assert.ok(getCandidateByBvid(BVID));
});

test("a failed short-link lookup is an explicit error, not an unrelated keyword search", async () => {
  database();
  await assert.rejects(runSearch({
    keyword: SHARE_TEXT, useRemote: true, limit: 20, searchProvider: noRemoteSearch,
    shortLinkFetcher: redirects({}),
  }), (error: unknown) => error instanceof SearchProviderError && /没有指向视频/.test(error.message));
});

test("local-only search never contacts the short-link host", async () => {
  database();
  let calls = 0;
  const result = await runSearch({
    keyword: SHARE_TEXT, useRemote: false, limit: 20, searchProvider: noRemoteSearch,
    shortLinkFetcher: async () => { calls++; return { status: 200, location: null }; },
  });
  assert.equal(calls, 0);
  assert.equal(result.source, "local");
});

test("links that already carry a BV id skip the short-link lookup", async () => {
  database();
  let calls = 0;
  const result = await runSearch({
    keyword: `https://b23.tv/${BVID}`, useRemote: true, limit: 20, searchProvider: noRemoteSearch,
    shortLinkFetcher: async () => { calls++; return { status: 200, location: null }; },
  });
  assert.equal(calls, 0);
  assert.equal(result.candidates[0].bvid, BVID);
});
