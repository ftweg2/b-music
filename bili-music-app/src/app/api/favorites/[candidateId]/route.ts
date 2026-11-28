import { apiEndpoint, apiOptions, positiveId as apiPositiveId } from "@/lib/api";
import { NextResponse } from "next/server";

import { currentAppOwnerId } from "@/lib/appOwner";
import { deleteFavoriteVideo, getCandidateById, getTrackByCandidateId, updateTrack } from "@/lib/db";
import { requestKernelFavoriteCache } from "@/lib/kernelClient";
import { expiresAtIso } from "@/lib/tracks";

export const runtime = "nodejs";

type Params = {
  params: Promise<{ candidateId: string }>;
};

async function deleteHandler(_request: Request, { params }: Params) {
  const { candidateId } = await params;
  const ownerId = await currentAppOwnerId();
  const candidate = getCandidateById(apiPositiveId(candidateId));
  const track = candidate ? getTrackByCandidateId(candidate.id, ownerId) : null;

  if (track && (track.favoriteCacheRequested || track.favoriteCached)) {
    if (track.kernelJobId) {
      const release = await requestKernelFavoriteCache(track.kernelJobId, track.kernelOwnerId, false);
      // Keep the favorite when the kernel still protects the artifacts. Deleting
      // metadata now would leave an unreachable permanent cache entry.
      if (release.supported && (!release.ok || release.requested || release.cached)) {
        return NextResponse.json(
          {
            error: release.ok
              ? "内核尚未解除收藏缓存，请稍后重试"
              : release.message || "暂时无法解除内核收藏缓存，请稍后重试",
            code: "FAVORITE_CACHE_UNPIN_FAILED",
            retryable: release.ok ? true : release.retryable
          },
          {
            status: release.ok || release.retryable ? 503 : 502,
            headers: release.ok || release.retryable ? { "retry-after": "3" } : undefined
          }
        );
      }
    }
    updateTrack(track.id, {
      favoriteCacheRequested: false,
      favoriteCached: false,
      // Back to the normal App TTL once the kernel pin is gone.
      expiresAt: track.status === "ready" ? expiresAtIso() : track.expiresAt
    }, ownerId);
  }

  const deleted = deleteFavoriteVideo(apiPositiveId(candidateId), ownerId);
  return NextResponse.json({ deleted });
}

export const DELETE = apiEndpoint("DELETE", deleteHandler);
export const OPTIONS = apiOptions(["DELETE"]);
