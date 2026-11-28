export type KernelHealth = {
  status: string;
};

export type KernelJobStatus = {
  job_id: string;
  status: "queued" | "validating_profile" | "preparing_context" | "running_api_dash" | "running_browser_network" | "running_mse_sourcebuffer" | "processing_media" | "succeeded" | "failed" | "cancelled" | string;
  stage: string;
  selected_strategy: string | null;
  sanitized_error: string | null;
  /** Optional so a pre-favorite-cache kernel remains usable. */
  favorite_cache_requested?: boolean;
  favorite_cached?: boolean;
  favorite_cache_bytes?: number;
  favorite_cache_limit_bytes?: number;
  favorite_cache_max_bytes?: number;
};

export type KernelArtifact = {
  name: string;
  type: string;
  size_bytes: number;
  sha256: string;
  created_at: string;
  producer_strategy: string;
  mime_guess: string | null;
};

export type KernelArtifactList = {
  job_id: string;
  artifacts: KernelArtifact[];
};

export class KernelRequestError extends Error {
  readonly status: number | null;
  readonly retryable: boolean;

  constructor(
    message: string,
    status: number | null,
    retryable: boolean,
    public readonly submissionRejected = false,
    public readonly retryAfterSeconds?: number,
    public readonly code?: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "KernelRequestError";
    this.status = status;
    this.retryable = retryable;
  }
}

export function kernelBaseUrl(): string {
  return (process.env.KERNEL_BASE_URL || "http://localhost:8000").replace(/\/+$/, "");
}

export async function getKernelHealth(): Promise<KernelHealth> {
  const response = await fetch(`${kernelBaseUrl()}/health`, {
    cache: "no-store",
    signal: AbortSignal.timeout(kernelRequestTimeoutMs(5_000))
  });
  if (!response.ok) {
    throw new Error(`内核健康检查失败：HTTP ${response.status}`);
  }
  return response.json() as Promise<KernelHealth>;
}

export type KernelStrategyName = "api_dash" | "browser_network" | "mse_sourcebuffer" | "douyin_music";
export type KernelOutput = "raw" | "m4a" | "wav";

export type KernelDouyinItem = {
  provider: "kernel_douyin";
  profile_id: string;
  aweme_id: string;
  source_url: string;
  title: string;
  creator_name: string | null;
  duration_seconds: number | null;
  music_title: string | null;
  music_author: string | null;
  has_music_audio: boolean;
  has_video_audio: boolean;
  has_cover?: boolean;
};

export async function submitKernelAudioJob(input: {
  jobId: string;
  externalOwnerId: string;
  profileId: string;
  url: string;
  strategyMode: "auto" | "force";
  strategy?: KernelStrategyName;
  strategyOrder?: KernelStrategyName[];
  outputs?: KernelOutput[];
}): Promise<{ job_id: string; status: string; stage: string }> {
  return readKernelJson("/v1/jobs", {
    method: "POST",
    body: JSON.stringify({
      job_id: input.jobId,
      external_owner_id: input.externalOwnerId,
      profile_id: input.profileId,
      url: input.url,
      strategy_mode: input.strategyMode,
      strategy: input.strategyMode === "force" ? input.strategy : undefined,
      strategy_order: input.strategyMode === "auto" ? input.strategyOrder : undefined,
      outputs: input.outputs ?? ["m4a"]
    })
  });
}

/** Ask the kernel for public metadata of one user-supplied Douyin link. */
export async function resolveKernelDouyin(input: {
  externalOwnerId: string;
  profileId: string;
  url: string;
}): Promise<KernelDouyinItem> {
  return readKernelJson<KernelDouyinItem>("/v1/douyin/resolve", {
    method: "POST",
    // Opening the public page takes several seconds (longer on small machines, and
    // lookups queue for one browser); allow well beyond a normal kernel call.
    signal: AbortSignal.timeout(Math.max(90_000, kernelRequestTimeoutMs())),
    body: JSON.stringify({
      external_owner_id: input.externalOwnerId,
      profile_id: input.profileId,
      url: input.url
    })
  });
}

/** A Douyin cover the kernel cached while resolving the link (never a Douyin URL). */
export async function fetchKernelDouyinCover(awemeId: string, externalOwnerId: string): Promise<Response> {
  return fetch(
    `${kernelBaseUrl()}/v1/douyin/covers/${encodeURIComponent(awemeId)}?external_owner_id=${encodeURIComponent(externalOwnerId)}`,
    { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8_000) }
  );
}

export async function getKernelJob(jobId: string, externalOwnerId: string): Promise<KernelJobStatus> {
  return readKernelJson<KernelJobStatus>(
    `/v1/jobs/${encodeURIComponent(jobId)}?external_owner_id=${encodeURIComponent(externalOwnerId)}`
  );
}

export async function listKernelArtifacts(jobId: string, externalOwnerId: string): Promise<KernelArtifactList> {
  return readKernelJson<KernelArtifactList>(
    `/v1/jobs/${encodeURIComponent(jobId)}/artifacts?external_owner_id=${encodeURIComponent(externalOwnerId)}`
  );
}

export type KernelFavoriteCacheResponse = {
  job_id?: string;
  status?: string;
  favorite_cache_requested?: boolean;
  favorite_cached?: boolean;
  favorite_cache_bytes?: number;
  /** Contract name used by newer kernels. */
  favorite_cache_limit_bytes?: number;
  /** Current kernel field name; accepted for compatibility. */
  favorite_cache_max_bytes?: number;
};

export type KernelFavoriteCacheAttempt =
  | { supported: false; enabled: boolean }
  | {
      supported: true;
      ok: true;
      enabled: boolean;
      requested: boolean;
      cached: boolean;
      bytes: number | null;
      limitBytes: number | null;
    }
  | {
      supported: true;
      ok: false;
      enabled: boolean;
      reason: "limit" | "not_eligible" | "error";
      retryable: boolean;
      message: string;
      bytes: number | null;
      limitBytes: number | null;
    };

/**
 * Ask the kernel to protect (or release) a job's artifacts for a favorite.
 *
 * A kernel without this endpoint answers 404/405; that is reported as
 * `supported: false` so favorites and normal playback keep working.
 */
export async function requestKernelFavoriteCache(
  jobId: string,
  externalOwnerId: string,
  enabled: boolean
): Promise<KernelFavoriteCacheAttempt> {
  try {
    const payload = await readKernelJson<KernelFavoriteCacheResponse>(
      `/v1/jobs/${encodeURIComponent(jobId)}/favorite-cache`,
      {
        method: "POST",
        body: JSON.stringify({ external_owner_id: externalOwnerId, enabled })
      }
    );
    return {
      supported: true,
      ok: true,
      enabled,
      requested: payload.favorite_cache_requested === true,
      cached: payload.favorite_cached === true,
      bytes: numericOrNull(payload.favorite_cache_bytes),
      limitBytes: numericOrNull(payload.favorite_cache_limit_bytes ?? payload.favorite_cache_max_bytes)
    };
  } catch (error) {
    if (!(error instanceof KernelRequestError)) {
      return {
        supported: true,
        ok: false,
        enabled,
        reason: "error",
        retryable: true,
        message: error instanceof Error ? error.message : "内核请求失败",
        bytes: null,
        limitBytes: null
      };
    }
    if (error.status === 404 || error.status === 405) {
      return { supported: false, enabled };
    }
    const code =
      error.code ||
      (typeof error.details?.code === "string" ? error.details.code : undefined);
    return {
      supported: true,
      ok: false,
      enabled,
      reason: code === "FAVORITE_CACHE_LIMIT" ? "limit" : code === "FAVORITE_CACHE_NOT_ELIGIBLE" ? "not_eligible" : "error",
      retryable: error.retryable,
      message: error.message,
      bytes: numericOrNull(error.details?.used_bytes),
      limitBytes: numericOrNull(error.details?.max_bytes)
    };
  }
}

function numericOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function kernelArtifactUrl(jobId: string, artifactName: string, externalOwnerId: string): string {
  return `${kernelBaseUrl()}/v1/jobs/${encodeURIComponent(jobId)}/artifacts/${encodeURIComponent(artifactName)}?external_owner_id=${encodeURIComponent(externalOwnerId)}`;
}

export async function readKernelJson<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${kernelBaseUrl()}${path}`, {
      ...init,
      cache: "no-store",
      signal: init?.signal || AbortSignal.timeout(kernelRequestTimeoutMs()),
      headers: {
        "content-type": "application/json",
        ...(init?.headers || {})
      }
    });
  } catch (error) {
    throw new KernelRequestError(
      `暂时无法连接音频内核：${error instanceof Error ? error.message : "network error"}`,
      null,
      true,
      false,
      undefined,
      error instanceof Error && error.name === "TimeoutError" ? "KERNEL_REQUEST_TIMEOUT" : undefined
    );
  }
  const payload = (await response.json().catch(() => ({}))) as {
    detail?: unknown;
    error?: string;
    code?: string;
  };
  if (!response.ok) {
    const detailObject =
      payload.detail && typeof payload.detail === "object" && !Array.isArray(payload.detail)
        ? (payload.detail as Record<string, unknown>)
        : null;
    const message =
      (typeof payload.detail === "string" ? payload.detail : undefined) ||
      (detailObject && typeof detailObject.message === "string" ? detailObject.message : undefined) ||
      (typeof payload.error === "string" ? payload.error : undefined) ||
      `内核请求失败：HTTP ${response.status}`;
    const headerCode = response.headers.get("x-error-code") || response.headers.get("x-kernel-error-code") || "";
    const bodyCode =
      (detailObject && typeof detailObject.code === "string" ? detailObject.code : undefined) ||
      (typeof payload.code === "string" ? payload.code : undefined) ||
      headerCode;
    throw new KernelRequestError(
      message,
      response.status,
      response.headers.get("x-error-retryable") === "false" ? false : response.status === 408 || response.status === 429 || response.status >= 500 || Number(response.headers.get("retry-after")) > 0,
      response.headers.get("x-kernel-job-accepted") === "false",
      Number(response.headers.get("retry-after")) > 0 ? Number(response.headers.get("retry-after")) : undefined,
      /^[A-Z][A-Z0-9_]{0,63}$/.test(bodyCode) ? bodyCode : undefined,
      detailObject ?? undefined
    );
  }
  return payload as T;
}

function kernelRequestTimeoutMs(fallback = 15_000): number {
  const configured = Number(process.env.KERNEL_REQUEST_TIMEOUT_MS || fallback);
  if (!Number.isFinite(configured)) {
    return fallback;
  }
  return Math.max(1_000, Math.min(120_000, configured));
}
