import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";

import {
  claimTrackPreparation,
  closeDatabaseForTests,
  createFavoriteVideo,
  createOrReuseTrack,
  getTrackByCandidateId,
  getTrackById,
  isFavoriteBvid,
  markExpiredReadyTracks,
  updateTrack
} from "../lib/db";
import { normalizeRawSearchResult, saveCandidateMetadata } from "../lib/search/cache";
import { getSyncedTrack, isTrackExpired, prepareTrack, refreshTrack } from "../lib/tracks";
import { DELETE as deleteFavorite } from "../app/api/favorites/[candidateId]/route";
import { POST as postFavorite } from "../app/api/favorites/route";
import { POST as prepare } from "../app/api/tracks/prepare/route";
import { GET as streamTrack } from "../app/api/tracks/[id]/stream/route";
import type { CandidateVideo } from "../lib/models";

type KernelCall = { url: string; method: string; body: Record<string, unknown> | null };

type KernelMockOptions = {
  submit?: (body: Record<string, unknown> | null) => Response;
  favoriteCache?: (body: Record<string, unknown> | null) => Response;
  jobStatus?: Record<string, unknown>;
  artifacts?: Array<Record<string, unknown>>;
};

function setup(bvid = "BV1favcache1"): CandidateVideo {
  closeDatabaseForTests();
  process.env.DATABASE_PATH = path.join(os.tmpdir(), `favorite-cache-${crypto.randomUUID()}.sqlite`);
  process.env.APP_LIBRARY_MODE = "local";
  process.env.APP_SINGLE_USER_MODE = "1";
  process.env.APP_OWNER_ID = "local";
  return saveCandidateMetadata(
    normalizeRawSearchResult({ bvid, title: "favorite cache test", creatorMid: "123", creatorName: "UP" }, "favorite", "test")
  );
}

function installKernelMock(options: KernelMockOptions = {}) {
  const calls: KernelCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method || "GET").toUpperCase();
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ url, method, body });
    const pathname = new URL(url).pathname;
    if (pathname === "/v1/profiles" && method === "POST") {
      return Response.json({ profile_id: "test-profile", external_owner_id: "local", status: "exists" });
    }
    if (pathname === "/v1/jobs" && method === "POST") {
      return options.submit
        ? options.submit(body)
        : Response.json({ job_id: body?.job_id ?? "test-job", status: "queued", stage: "queued" });
    }
    if (pathname.endsWith("/favorite-cache") && method === "POST") {
      return options.favoriteCache
        ? options.favoriteCache(body)
        : Response.json({
            favorite_cache_requested: true,
            favorite_cached: false,
            favorite_cache_bytes: 0,
            favorite_cache_max_bytes: 2 * 1024 * 1024 * 1024
          });
    }
    if (pathname.endsWith("/artifacts") && method === "GET") {
      const jobId = decodeURIComponent(pathname.split("/")[3]);
      return Response.json({
        job_id: jobId,
        artifacts: options.artifacts ?? [audioArtifact()]
      });
    }
    if (pathname.includes("/artifacts/") && method === "GET") {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "audio/mp4", "content-length": "3" }
      });
    }
    if (/^\/v1\/jobs\/[^/]+$/.test(pathname) && method === "GET") {
      const jobId = decodeURIComponent(pathname.split("/")[3]);
      return Response.json({
        job_id: jobId,
        status: "succeeded",
        stage: "done",
        selected_strategy: "api_dash",
        sanitized_error: null,
        ...options.jobStatus
      });
    }
    return Response.json({ error: "unexpected kernel call: " + url }, { status: 500 });
  };
  return {
    calls,
    favoriteCacheCalls: () => calls.filter((call) => call.url.includes("/favorite-cache")),
    jobSubmissions: () => calls.filter((call) => call.url.endsWith("/v1/jobs") && call.method === "POST"),
    restore: () => {
      globalThis.fetch = original;
    }
  };
}

function audioArtifact() {
  return {
    name: "audio.m4a",
    type: "m4a",
    size_bytes: 3,
    sha256: "a".repeat(64),
    created_at: new Date().toISOString(),
    producer_strategy: "api_dash",
    mime_guess: "audio/mp4"
  };
}

function readyTrack(candidate: CandidateVideo, input: {
  jobId?: string;
  expiresAt?: string | null;
  cached?: boolean;
} = {}) {
  const created = createOrReuseTrack(candidate, "local");
  claimTrackPreparation(created.id, input.jobId ?? "test-job", "local", "local");
  return updateTrack(created.id, {
    status: "ready",
    kernelJobId: input.jobId ?? "test-job",
    artifactName: "audio.m4a",
    artifactSha256: "a".repeat(64),
    artifactSizeBytes: 3,
    artifactMimeType: "audio/mp4",
    expiresAt: input.expiresAt === undefined ? new Date(Date.now() + 60_000).toISOString() : input.expiresAt,
    favoriteCacheRequested: input.cached ?? false,
    favoriteCached: input.cached ?? false
  }, "local");
}

function favoriteRequest(candidateId: number) {
  return new Request("http://localhost/api/favorites", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ candidateId })
  });
}

function prepareRequest(candidateId: number) {
  return new Request("http://localhost/api/tracks/prepare", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ candidateId })
  });
}

test("a new favorite starts exactly one background extraction and requests cache", async () => {
  const candidate = setup();
  const kernel = installKernelMock();
  try {
    const response = await postFavorite(favoriteRequest(candidate.id));
    const payload = await response.json();
    assert.equal(response.status, 201);
    assert.equal(payload.favorite.bvid, candidate.bvid);
    assert.equal(payload.favoriteCache.status, "requested");
    assert.equal(payload.favoriteCache.requested, true);
    assert.equal(payload.favoriteCache.cached, false);
    assert.equal(kernel.jobSubmissions().length, 1);
    const cacheCalls = kernel.favoriteCacheCalls();
    assert.equal(cacheCalls.length, 1);
    assert.deepEqual(cacheCalls[0].body, { external_owner_id: "local", enabled: true });
    const track = getTrackByCandidateId(candidate.id, "local")!;
    assert.equal(track.favoriteCacheRequested, true);
    assert.equal(track.favoriteCached, false);
  } finally {
    kernel.restore();
    closeDatabaseForTests();
  }
});

test("playing an existing favorite asks the kernel to pin its ready track", async () => {
  const candidate = setup();
  const track = readyTrack(candidate, { jobId: "existing-job" });
  createFavoriteVideo(candidate.id, { externalOwnerId: "local" });
  const kernel = installKernelMock();
  try {
    const response = await prepare(prepareRequest(candidate.id));
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.track.favoriteCacheRequested, true);
    assert.equal(payload.track.favoriteCached, false);
    assert.equal(kernel.jobSubmissions().length, 0);
    assert.deepEqual(kernel.favoriteCacheCalls()[0].body, { external_owner_id: "local", enabled: true });
    assert.equal(getTrackById(track.id, "local")!.favoriteCacheRequested, true);
  } finally {
    kernel.restore();
    closeDatabaseForTests();
  }
});

test("a kernel-confirmed favorite cache never expires or is marked expired", async () => {
  const candidate = setup();
  const track = readyTrack(candidate, {
    jobId: "cached-job",
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
    cached: true
  });
  assert.equal(isTrackExpired(getTrackById(track.id, "local")!), false);
  assert.equal(markExpiredReadyTracks(), 0);
  assert.equal(getTrackById(track.id, "local")!.status, "ready");

  const kernel = installKernelMock();
  try {
    const response = await streamTrack(
      new Request(`http://localhost/api/tracks/${track.id}/stream`),
      { params: Promise.resolve({ id: String(track.id) }) }
    );
    assert.equal(response.status, 200);
  } finally {
    kernel.restore();
    closeDatabaseForTests();
  }
});

test("ordinary ready tracks still expire while a cached favorite survives", async () => {
  const candidate = setup();
  const cached = readyTrack(candidate, {
    jobId: "cached-job",
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
    cached: true
  });
  const other = saveCandidateMetadata(
    normalizeRawSearchResult({ bvid: "BV1favcache2", title: "ordinary" }, "favorite", "test")
  );
  const ordinary = readyTrack(other, {
    jobId: "ordinary-job",
    expiresAt: new Date(Date.now() - 60_000).toISOString()
  });
  assert.equal(getTrackById(cached.id, "local")!.favoriteCached, true);
  assert.equal(getTrackById(ordinary.id, "local")!.favoriteCached, false);
  assert.equal(markExpiredReadyTracks(), 1);
  assert.equal(getTrackById(cached.id, "local")!.status, "ready");
  assert.equal(getTrackById(ordinary.id, "local")!.status, "expired");
  closeDatabaseForTests();
});

test("kernel status sync stores actual favorite flags and clears expiresAt when cached", async () => {
  const candidate = setup();
  const created = createOrReuseTrack(candidate, "local");
  claimTrackPreparation(created.id, "synced-job", "local", "local");
  createFavoriteVideo(candidate.id, { externalOwnerId: "local" });
  const kernel = installKernelMock({
    jobStatus: { status: "succeeded", favorite_cache_requested: true, favorite_cached: true }
  });
  try {
    const synced = await getSyncedTrack(created.id, "local");
    assert.equal(synced?.status, "ready");
    assert.equal(synced?.favoriteCacheRequested, true);
    assert.equal(synced?.favoriteCached, true);
    assert.equal(synced?.expiresAt, null);
  } finally {
    kernel.restore();
    closeDatabaseForTests();
  }
});

test("unfavoriting releases the kernel pin and restores the normal TTL", async () => {
  const candidate = setup();
  const track = readyTrack(candidate, { jobId: "pinned-job", expiresAt: null, cached: true });
  createFavoriteVideo(candidate.id, { externalOwnerId: "local" });
  const kernel = installKernelMock({
    favoriteCache: () =>
      Response.json({
        favorite_cache_requested: false,
        favorite_cached: false,
        favorite_cache_bytes: 0,
        favorite_cache_max_bytes: 2 * 1024 * 1024 * 1024
      })
  });
  try {
    const response = await deleteFavorite(
      new Request(`http://localhost/api/favorites/${candidate.id}`, { method: "DELETE" }),
      { params: Promise.resolve({ candidateId: String(candidate.id) }) }
    );
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.deleted, true);
    assert.deepEqual(kernel.favoriteCacheCalls()[0].body, { external_owner_id: "local", enabled: false });
    assert.equal(isFavoriteBvid(candidate.bvid, "local"), false);
    const updated = getTrackById(track.id, "local")!;
    assert.equal(updated.favoriteCacheRequested, false);
    assert.equal(updated.favoriteCached, false);
    assert.ok(updated.expiresAt && Date.parse(updated.expiresAt) > Date.now());
  } finally {
    kernel.restore();
    closeDatabaseForTests();
  }
});

test("an unpin failure keeps the favorite instead of leaving a permanent orphan cache", async () => {
  const candidate = setup();
  readyTrack(candidate, { jobId: "pinned-job", expiresAt: null, cached: true });
  createFavoriteVideo(candidate.id, { externalOwnerId: "local" });
  const kernel = installKernelMock({
    favoriteCache: () => Response.json({ detail: "kernel unavailable" }, { status: 503 })
  });
  try {
    const response = await deleteFavorite(
      new Request(`http://localhost/api/favorites/${candidate.id}`, { method: "DELETE" }),
      { params: Promise.resolve({ candidateId: String(candidate.id) }) }
    );
    const payload = await response.json();
    assert.equal(response.status, 503);
    assert.equal(payload.code, "FAVORITE_CACHE_UNPIN_FAILED");
    assert.equal(payload.retryable, true);
    assert.equal(isFavoriteBvid(candidate.bvid, "local"), true);
    assert.equal(getTrackByCandidateId(candidate.id, "local")!.favoriteCached, true);
  } finally {
    kernel.restore();
    closeDatabaseForTests();
  }
});

test("a full kernel cache keeps the favorite and reports a limit without failing the request", async () => {
  const candidate = setup();
  const kernel = installKernelMock({
    favoriteCache: () =>
      Response.json(
        {
          detail: {
            code: "FAVORITE_CACHE_LIMIT",
            message: "favorite cache limit exceeded",
            used_bytes: 2_000,
            job_bytes: 200,
            max_bytes: 2_100
          }
        },
        { status: 409, headers: { "x-kernel-error-code": "FAVORITE_CACHE_LIMIT" } }
      )
  });
  try {
    const response = await postFavorite(favoriteRequest(candidate.id));
    const payload = await response.json();
    assert.equal(response.status, 201);
    assert.equal(payload.favoriteCache.status, "limit");
    assert.equal(payload.favoriteCache.limitBytes, 2_100);
    assert.equal(isFavoriteBvid(candidate.bvid, "local"), true);
    assert.equal(getTrackByCandidateId(candidate.id, "local")?.favoriteCached, false);
  } finally {
    kernel.restore();
    closeDatabaseForTests();
  }
});

test("favorite cache requests are owner-scoped and ignore client flags", async () => {
  const candidate = setup();
  createFavoriteVideo(candidate.id, { externalOwnerId: "bili:111" });
  const kernel = installKernelMock();
  try {
    const localTrack = await prepareTrack({
      candidateId: candidate.id,
      profileId: "test-profile",
      appOwnerId: "local",
      externalOwnerId: "local",
      ...({ favorite: true } as Record<string, unknown>)
    });
    assert.equal(localTrack.favoriteCacheRequested, false);
    assert.equal(kernel.favoriteCacheCalls().length, 0);

    const ownerTrack = await prepareTrack({
      candidateId: candidate.id,
      profileId: "test-profile",
      appOwnerId: "bili:111",
      externalOwnerId: "local"
    });
    assert.equal(ownerTrack.favoriteCacheRequested, true);
    assert.equal(kernel.favoriteCacheCalls().length, 1);
  } finally {
    kernel.restore();
    closeDatabaseForTests();
  }
});

test("an old kernel without the cache endpoint keeps favorites and playback working", async () => {
  const candidate = setup();
  const kernel = installKernelMock({
    favoriteCache: () => Response.json({ detail: "Not Found" }, { status: 404 }),
    jobStatus: { status: "running_api_dash", favorite_cache_requested: undefined, favorite_cached: undefined }
  });
  try {
    const response = await postFavorite(favoriteRequest(candidate.id));
    const payload = await response.json();
    assert.equal(response.status, 201);
    assert.equal(payload.favoriteCache.status, "unsupported");
    assert.equal(isFavoriteBvid(candidate.bvid, "local"), true);
    const track = getTrackByCandidateId(candidate.id, "local")!;
    assert.equal(track.favoriteCacheRequested, false);
    assert.equal(track.favoriteCached, false);

    kernel.calls.length = 0;
    const synced = await getSyncedTrack(track.id, "local");
    assert.equal(synced?.status, "preparing");
    assert.equal(synced?.favoriteCached, false);
  } finally {
    kernel.restore();
    closeDatabaseForTests();
  }
});

test("refreshing a cached favorite releases the old job before pinning the replacement", async () => {
  const candidate = setup();
  const track = readyTrack(candidate, { jobId: "old-pinned-job", expiresAt: null, cached: true });
  createFavoriteVideo(candidate.id, { externalOwnerId: "local" });
  const kernel = installKernelMock({
    favoriteCache: (body) => Response.json({
      favorite_cache_requested: body?.enabled === true,
      favorite_cached: false,
      favorite_cache_bytes: 0,
      favorite_cache_max_bytes: 2 * 1024 * 1024 * 1024
    })
  });
  try {
    const refreshed = await refreshTrack(track.id, {
      profileId: "test-profile",
      appOwnerId: "local",
      externalOwnerId: "local"
    });
    assert.equal(refreshed.favoriteCacheRequested, true);
    assert.equal(kernel.jobSubmissions().length, 1);
    const cacheCalls = kernel.favoriteCacheCalls();
    assert.equal(cacheCalls.length, 2);
    assert.match(cacheCalls[0].url, /old-pinned-job/);
    assert.deepEqual(cacheCalls[0].body, { external_owner_id: "local", enabled: false });
    assert.doesNotMatch(cacheCalls[1].url, /old-pinned-job/);
    assert.deepEqual(cacheCalls[1].body, { external_owner_id: "local", enabled: true });
  } finally {
    kernel.restore();
    closeDatabaseForTests();
  }
});

test("refresh stops when the old favorite cache cannot be released", async () => {
  const candidate = setup();
  const track = readyTrack(candidate, { jobId: "old-pinned-job", expiresAt: null, cached: true });
  createFavoriteVideo(candidate.id, { externalOwnerId: "local" });
  const kernel = installKernelMock({
    favoriteCache: () => Response.json({ detail: "kernel unavailable" }, { status: 503 })
  });
  try {
    await assert.rejects(refreshTrack(track.id, {
      profileId: "test-profile",
      appOwnerId: "local",
      externalOwnerId: "local"
    }), /旧音频/);
    assert.equal(kernel.jobSubmissions().length, 0);
    assert.equal(getTrackById(track.id, "local")!.favoriteCached, true);
    assert.equal(isFavoriteBvid(candidate.bvid, "local"), true);
  } finally {
    kernel.restore();
    closeDatabaseForTests();
  }
});

test("a busy kernel keeps the favorite pending for the existing automatic retry", async () => {
  const candidate = setup();
  const kernel = installKernelMock({
    submit: () =>
      Response.json(
        { detail: "kernel is busy; retry later" },
        { status: 503, headers: { "x-kernel-job-accepted": "false", "retry-after": "3" } }
      )
  });
  try {
    const response = await postFavorite(favoriteRequest(candidate.id));
    const payload = await response.json();
    assert.equal(response.status, 201);
    assert.equal(payload.favoriteCache.status, "unavailable");
    assert.equal(isFavoriteBvid(candidate.bvid, "local"), true);
    const track = getTrackByCandidateId(candidate.id, "local")!;
    assert.equal(track.status, "pending");
    assert.match(track.failureReason!, /自动重试/);
    assert.equal(kernel.favoriteCacheCalls().length, 0);
  } finally {
    kernel.restore();
    closeDatabaseForTests();
  }
});
