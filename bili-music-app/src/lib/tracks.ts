import {
  claimTrackPreparation,
  createOrReuseTrack,
  getCandidateByBvid,
  getCandidateById,
  getOrHydrateFavoriteCandidateByBvid,
  getTrackByCandidateId,
  getTrackById,
  isFavoriteBvid,
  updateTrack
} from "./db";
import {
  getKernelJob,
  KernelRequestError,
  listKernelArtifacts,
  requestKernelFavoriteCache,
  submitKernelAudioJob,
  type KernelArtifact,
  type KernelFavoriteCacheAttempt,
  type KernelJobStatus,
  type KernelStrategyName
} from "./kernelClient";
import type { Track } from "./models";
import { sanitizeText } from "./sanitize";
import { sanitizeVideoRef, videoSource } from "./videoRef";

type StrategyName = KernelStrategyName;
type StrategyMode = "auto" | "force";

export type FavoriteCacheStatus =
  | "cached"
  | "requested"
  | "limit"
  | "unsupported"
  | "unavailable"
  | "error"
  | "none";

export type FavoriteCacheReport = {
  status: FavoriteCacheStatus;
  requested: boolean;
  cached: boolean;
  message: string;
  bytes: number | null;
  limitBytes: number | null;
};

export type PrepareTrackInput = {
  candidateId?: number;
  bvid?: string;
  profileId: string;
  appOwnerId?: string;
  externalOwnerId?: string;
  strategyMode?: StrategyMode;
  strategy?: StrategyName;
  strategyOrder?: StrategyName[];
  forceRefresh?: boolean;
  onFavoriteCache?: (report: FavoriteCacheReport) => void;
};

const TERMINAL_FAILED = new Set(["failed", "cancelled"]);
const syncingTracks = new Map<string, Promise<Track>>();

type ReusableTrackInput = Pick<
  PrepareTrackInput,
  "candidateId" | "bvid" | "appOwnerId" | "externalOwnerId" | "strategyMode" | "strategy"
>;

export function getReusablePreparedTrack(input: ReusableTrackInput): Track | null {
  const strategyMode = normalizeStrategyMode(input.strategyMode);
  if (strategyMode === "force" && !input.strategy) {
    throw new Error("强制策略模式需要指定 strategy");
  }
  const candidate = resolvePlayableCandidate(input);
  if (!candidate) {
    throw new Error("候选视频不存在");
  }
  const appOwnerId = sanitizeText(input.appOwnerId || "local", 128) || "local";
  const existing = getTrackByCandidateId(candidate.id, appOwnerId);
  if (!existing) {
    return null;
  }
  const track = expireIfNeeded(existing);
  if (track.status === "ready" || (track.status === "preparing" && track.kernelJobId)) {
    return track;
  }
  return null;
}

export async function prepareTrack(input: PrepareTrackInput): Promise<Track> {
  const candidate = resolvePlayableCandidate(input);
  if (!candidate) {
    throw new Error("候选视频不存在");
  }
  const profileId = sanitizeRequired(input.profileId, "请先填写 kernel profile_id");
  const externalOwnerId = sanitizeText(
    input.externalOwnerId || process.env.KERNEL_EXTERNAL_OWNER_ID || process.env.APP_OWNER_ID || "local",
    128
  );
  const appOwnerId = sanitizeText(input.appOwnerId || "local", 128) || "local";
  const strategyMode = normalizeStrategyMode(input.strategyMode);
  if (strategyMode === "force" && !input.strategy) {
    throw new Error("强制策略模式需要指定 strategy");
  }

  let track = createOrReuseTrack(candidate, appOwnerId);
  track = expireIfNeeded(track);
  if (!input.forceRefresh && track.status === "ready") {
    return syncFavoriteCacheForTrack(track, appOwnerId, input.onFavoriteCache);
  }
  if (track.status === "preparing" && track.kernelJobId) {
    return syncFavoriteCacheForTrack(track, appOwnerId, input.onFavoriteCache);
  }
  if (input.forceRefresh && track.kernelJobId && (track.favoriteCacheRequested || track.favoriteCached)) {
    const released = await applyFavoriteCache(track, false);
    if (released.favoriteCacheRequested || released.favoriteCached) {
      throw new Error("暂时无法解除旧音频的收藏缓存，请稍后重试");
    }
    track = released;
  }

  const jobId = newKernelJobId(track.id);
  const claimed = claimTrackPreparation(track.id, jobId, appOwnerId, externalOwnerId);
  if (!claimed) {
    return getTrackById(track.id, appOwnerId) || track;
  }
  track = claimed;
  try {
    await submitKernelAudioJob(
      videoSource(candidate.bvid) === "douyin"
        ? {
            // Douyin has a single kernel strategy. Its source audio is usually MP3,
            // which the kernel's m4a remux cannot hold, so keep the raw file.
            jobId,
            externalOwnerId,
            profileId,
            url: candidate.sourceUrl,
            strategyMode: "force",
            strategy: "douyin_music",
            outputs: ["raw"]
          }
        : {
            jobId,
            externalOwnerId,
            profileId,
            url: candidate.sourceUrl,
            strategyMode,
            strategy: input.strategy,
            strategyOrder: input.strategyOrder
          }
    );
    return syncFavoriteCacheForTrack(track, appOwnerId, input.onFavoriteCache);
  } catch (error) {
    const retryableAdmission = error instanceof KernelRequestError && error.retryable && error.submissionRejected;
    const definitiveRejection = error instanceof KernelRequestError && !error.retryable;
    const updated = updateTrack(track.id, {
      status: retryableAdmission ? "pending" : definitiveRejection ? "failed" : "preparing",
      failureReason: sanitizeText(
        retryableAdmission
          ? `内核正在处理另一首音乐，将自动重试：${sanitizeText(error)}`
          : definitiveRejection
            ? `内核拒绝了任务：${sanitizeText(error)}`
            : `内核任务提交状态待确认：${sanitizeText(error)}`
      ),
      expiresAt: null
    }, appOwnerId);
    input.onFavoriteCache?.({
      status: retryableAdmission ? "unavailable" : "error",
      requested: false,
      cached: false,
      message: retryableAdmission
        ? "内核忙碌，稍后播放时会自动重试并申请长期缓存"
        : "收藏已保存，但暂时无法开始提取",
      bytes: null,
      limitBytes: null
    });
    return updated;
  }
}

/**
 * Align one track's kernel cache protection with the server-side favorite row.
 *
 * The favorite flag always comes from SQLite for the current owner; callers
 * never pass a client-supplied favorite flag. Existing favorites are only
 * touched when their track is prepared or played.
 */
export async function syncFavoriteCacheForTrack(
  track: Track,
  appOwnerId = "local",
  onReport?: (report: FavoriteCacheReport) => void
): Promise<Track> {
  const favorite = isFavoriteBvid(track.bvid, appOwnerId);
  if (favorite) {
    if (track.favoriteCached) {
      return track.expiresAt === null
        ? track
        : updateTrack(track.id, { expiresAt: null }, track.externalOwnerId);
    }
    return applyFavoriteCache(track, true, onReport);
  }
  if (!track.favoriteCacheRequested && !track.favoriteCached) {
    return track;
  }
  return applyFavoriteCache(track, false, onReport);
}

async function applyFavoriteCache(
  track: Track,
  enabled: boolean,
  onReport?: (report: FavoriteCacheReport) => void
): Promise<Track> {
  if (!track.kernelJobId) {
    if (!enabled) {
      const updated = updateTrack(track.id, {
        favoriteCacheRequested: false,
        favoriteCached: false,
        expiresAt: track.status === "ready" ? expiresAtIso() : track.expiresAt
      }, track.externalOwnerId);
      onReport?.({
        status: "none",
        requested: false,
        cached: false,
        message: "已解除收藏长期缓存，恢复普通清理",
        bytes: null,
        limitBytes: null
      });
      return updated;
    }
    onReport?.({
      status: "error",
      requested: false,
      cached: false,
      message: "内核任务尚未创建，稍后播放时会再次申请长期缓存",
      bytes: null,
      limitBytes: null
    });
    return track;
  }

  const attempt = await requestKernelFavoriteCache(track.kernelJobId, track.kernelOwnerId, enabled);

  if (attempt.supported && attempt.ok) {
    const updated = updateTrack(track.id, {
      favoriteCacheRequested: attempt.requested,
      favoriteCached: attempt.cached,
      expiresAt: enabled
        ? attempt.cached
          ? null
          : track.expiresAt
        : track.status === "ready"
          ? expiresAtIso()
          : track.expiresAt
    }, track.externalOwnerId);
    onReport?.(
      enabled
        ? {
            status: attempt.cached ? "cached" : "requested",
            requested: attempt.requested,
            cached: attempt.cached,
            message: attempt.cached
              ? "已加入内核收藏长期缓存"
              : "已申请收藏长期缓存，提取完成后生效",
            bytes: attempt.bytes,
            limitBytes: attempt.limitBytes
          }
        : {
            status: "none",
            requested: attempt.requested,
            cached: attempt.cached,
            message: "已解除收藏长期缓存，恢复普通清理",
            bytes: attempt.bytes,
            limitBytes: attempt.limitBytes
          }
    );
    return updated;
  }

  if (!attempt.supported) {
    // A pre-favorite-cache kernel: keep favorites and playback working, but do
    // not claim that this App can promise long-lived artifacts.
    if (!enabled || track.favoriteCacheRequested || track.favoriteCached) {
      const updated = updateTrack(track.id, {
        favoriteCacheRequested: false,
        favoriteCached: false,
        expiresAt: track.status === "ready" ? expiresAtIso() : track.expiresAt
      }, track.externalOwnerId);
      onReport?.({
        status: "unsupported",
        requested: false,
        cached: false,
        message: enabled
          ? "当前内核不支持收藏长期缓存，收藏和播放仍可正常使用"
          : "当前内核不支持收藏缓存接口，已按普通清理",
        bytes: null,
        limitBytes: null
      });
      return updated;
    }
    onReport?.({
      status: "unsupported",
      requested: false,
      cached: false,
      message: "当前内核不支持收藏长期缓存，收藏和播放仍可正常使用",
      bytes: null,
      limitBytes: null
    });
    return track;
  }

  const failureStatus: FavoriteCacheStatus =
    attempt.reason === "limit" ? "limit" : attempt.retryable ? "unavailable" : "error";
  onReport?.({
    status: failureStatus,
    requested: track.favoriteCacheRequested,
    cached: track.favoriteCached,
    message:
      attempt.reason === "limit"
        ? "内核收藏缓存空间已满，收藏已保存；稍后播放时会再次尝试"
        : enabled
          ? "暂时无法申请收藏长期缓存，收藏已保存；稍后播放时会重试"
          : "暂时无法解除内核收藏缓存，请稍后重试",
    bytes: attempt.bytes,
    limitBytes: attempt.limitBytes
  });
  return track;
}

export function favoriteCacheReportFromTrack(track: Track): FavoriteCacheReport {
  if (track.favoriteCached) {
    return {
      status: "cached",
      requested: track.favoriteCacheRequested,
      cached: true,
      message: "已加入内核收藏长期缓存",
      bytes: null,
      limitBytes: null
    };
  }
  if (track.favoriteCacheRequested) {
    return {
      status: "requested",
      requested: true,
      cached: false,
      message: "已申请收藏长期缓存，提取完成后生效",
      bytes: null,
      limitBytes: null
    };
  }
  return {
    status: "none",
    requested: false,
    cached: false,
    message:
      track.status === "pending" || track.status === "preparing"
        ? "已开始后台提取，稍后播放时会再次申请长期缓存"
        : "已保存收藏，稍后播放时会再次申请长期缓存",
    bytes: null,
    limitBytes: null
  };
}


export async function refreshTrack(
  trackId: number,
  input: Omit<PrepareTrackInput, "candidateId" | "forceRefresh">
): Promise<Track> {
  const appOwnerId = sanitizeText(input.appOwnerId || "local", 128) || "local";
  const track = getTrackById(trackId, appOwnerId);
  if (!track) {
    throw new Error("Track 不存在");
  }
  return prepareTrack({
    ...input,
    appOwnerId,
    candidateId: track.candidateId,
    forceRefresh: true
  });
}

function resolvePlayableCandidate(
  input: Pick<PrepareTrackInput, "candidateId" | "bvid" | "appOwnerId" | "externalOwnerId">
) {
  if (Number.isFinite(input.candidateId)) {
    const candidate = getCandidateById(Number(input.candidateId));
    if (candidate) {
      return candidate;
    }
  }
  const bvid = sanitizeVideoRef(input.bvid);
  if (!bvid) {
    return null;
  }
  const externalOwnerId = sanitizeText(
    input.externalOwnerId || process.env.KERNEL_EXTERNAL_OWNER_ID || process.env.APP_OWNER_ID || "local",
    128
  );
  const appOwnerId = sanitizeText(input.appOwnerId || externalOwnerId, 128);
  return (
    getCandidateByBvid(bvid) ||
    getOrHydrateFavoriteCandidateByBvid(bvid, appOwnerId)
  );
}

export async function getSyncedTrack(trackId: number, appOwnerId = "local"): Promise<Track | null> {
  const track = getTrackById(trackId, appOwnerId);
  if (!track) {
    return null;
  }
  const fresh = expireIfNeeded(track);
  if (fresh.status === "preparing" && fresh.kernelJobId) {
    const key = `${appOwnerId}:${trackId}`;
    const running = syncingTracks.get(key);
    if (running) return running;
    const pending = syncTrackWithKernel(fresh).finally(() => syncingTracks.delete(key));
    syncingTracks.set(key, pending);
    return pending;
  }
  return fresh;
}

export async function syncTrackWithKernel(track: Track): Promise<Track> {
  if (!track.kernelJobId) {
    return updateTrack(track.id, { status: "pending", failureReason: null }, track.externalOwnerId);
  }
  try {
    const job = await getKernelJob(track.kernelJobId, track.kernelOwnerId);
    if (job.status === "succeeded") {
      return await syncSucceededJob(track, job);
    }
    const favoriteFlags = kernelFavoriteFlags(job, track);
    if (TERMINAL_FAILED.has(job.status)) {
      return updateTrack(track.id, {
        status: "failed",
        failureReason: sanitizeText(job.sanitized_error || `kernel job ${job.status}`),
        expiresAt: null,
        ...favoriteFlags
      }, track.externalOwnerId);
    }
    return updateTrack(track.id, {
      status: "preparing",
      failureReason: null,
      expiresAt: favoriteFlags.favoriteCached ? null : track.expiresAt,
      ...favoriteFlags
    }, track.externalOwnerId);
  } catch (error) {
    if (error instanceof KernelRequestError && !error.retryable) {
      return updateTrack(track.id, {
        status: "failed",
        failureReason: sanitizeText(
          error.status === 404
            ? "内核任务不存在，请重新准备"
            : `内核任务无法继续：${error.message}`
        ),
        expiresAt: null
      }, track.externalOwnerId);
    }
    return updateTrack(track.id, {
      status: "preparing",
      failureReason: sanitizeText(`暂时无法连接内核，将继续重试：${sanitizeText(error)}`)
    }, track.externalOwnerId);
  }
}

export function selectPlayableArtifact(artifacts: KernelArtifact[]): KernelArtifact | null {
  return (
    artifacts.find((artifact) => artifact.name === "audio.m4a") ||
    artifacts.find((artifact) => artifact.type === "m4a") ||
    artifacts.find((artifact) => (artifact.mime_guess || "").toLowerCase().startsWith("audio/")) ||
    null
  );
}

export function isTrackExpired(track: Track): boolean {
  // Kernel-pinned favorite artifacts live until the owner unfavorites them.
  if (track.favoriteCached) {
    return false;
  }
  return Boolean(track.expiresAt && Date.parse(track.expiresAt) <= Date.now());
}

function expireIfNeeded(track: Track): Track {
  if (track.status === "ready" && isTrackExpired(track)) {
    return updateTrack(
      track.id,
      { status: "expired", failureReason: "音频缓存已过期" },
      track.externalOwnerId
    );
  }
  return track;
}

async function syncSucceededJob(track: Track, job: KernelJobStatus): Promise<Track> {
  const artifactList = await listKernelArtifacts(job.job_id, track.kernelOwnerId);
  const artifact = selectPlayableArtifact(artifactList.artifacts);
  if (!artifact) {
    return updateTrack(track.id, {
      status: "failed",
      failureReason: "kernel job succeeded but no playable audio artifact was found",
      expiresAt: null,
      ...kernelFavoriteFlags(job, track)
    }, track.externalOwnerId);
  }
  const favoriteFlags = kernelFavoriteFlags(job, track);
  return updateTrack(track.id, {
    kernelJobId: job.job_id,
    artifactName: artifact.name,
    artifactSha256: artifact.sha256,
    artifactSizeBytes: artifact.size_bytes,
    artifactMimeType: artifact.mime_guess || "audio/mp4",
    status: "ready",
    failureReason: null,
    expiresAt: favoriteFlags.favoriteCached ? null : expiresAtIso(),
    ...favoriteFlags
  }, track.externalOwnerId);
}

function kernelFavoriteFlags(
  job: KernelJobStatus,
  track: Track
): Pick<Track, "favoriteCacheRequested" | "favoriteCached"> {
  return {
    favoriteCacheRequested:
      typeof job.favorite_cache_requested === "boolean"
        ? job.favorite_cache_requested
        : track.favoriteCacheRequested,
    favoriteCached:
      typeof job.favorite_cached === "boolean" ? job.favorite_cached : track.favoriteCached
  };
}

export async function getSyncedTracks(
  trackIds: number[],
  appOwnerId = "local",
  concurrency = 4
): Promise<Array<Track | null>> {
  const results = new Array<Track | null>(trackIds.length);
  let cursor = 0;
  async function worker() {
    while (cursor < trackIds.length) {
      const index = cursor++;
      results[index] = await getSyncedTrack(trackIds[index], appOwnerId);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, concurrency), trackIds.length) }, worker)
  );
  return results;
}

function newKernelJobId(trackId: number): string {
  return `app_track_${trackId}_${Date.now()}`;
}

export function expiresAtIso(): string {
  const configured = Number(process.env.TRACK_ARTIFACT_TTL_SECONDS || 24 * 60 * 60);
  const ttlSeconds = Number.isFinite(configured) ? Math.max(300, configured) : 24 * 60 * 60;
  return new Date(Date.now() + ttlSeconds * 1000).toISOString();
}

function normalizeStrategyMode(value: unknown): StrategyMode {
  return value === "force" ? "force" : "auto";
}

function sanitizeRequired(value: unknown, message: string): string {
  const text = sanitizeText(value, 128);
  if (!text) {
    throw new Error(message);
  }
  return text;
}
