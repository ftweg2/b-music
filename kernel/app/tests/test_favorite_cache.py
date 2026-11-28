from __future__ import annotations

import asyncio
import sqlite3
from dataclasses import replace
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient

from app.artifact_manager import build_artifact_record
from app.config import get_settings
from app.db import get_connection, init_db
from app.job_manager import (
    FAVORITE_CACHE_LIMIT,
    FavoriteCacheLimitError,
    FavoriteCacheNotEligibleError,
    JobNotFoundError,
    cleanup_old_artifacts,
    create_job,
    diagnostics,
    favorite_cache_bytes,
    get_job_status,
    run_job,
    set_favorite_cache,
)
from app.main import app
from app.models import JobState
from app.profile_manager import ProfileOwnershipError, create_or_get_profile
from app.schemas import JobCreateRequest
from app.strategies.base import StrategyResult


def make_settings(tmp_path, **overrides):
    return replace(
        get_settings(),
        data_dir=tmp_path,
        db_path=tmp_path / "kernel.sqlite3",
        artifacts_dir=tmp_path / "artifacts",
        profiles_dir=tmp_path / "profiles",
        **overrides,
    )


def make_job(settings, job_id: str, owner: str) -> JobCreateRequest:
    profile = create_or_get_profile(owner, settings)
    request = JobCreateRequest(
        job_id=job_id,
        external_owner_id=owner,
        profile_id=profile["profile_id"],
        url="BV1GJ411x7h7",
        strategy_mode="force",
        strategy="api_dash",
        outputs=["m4a"],
    )
    create_job(request, settings)
    return request


def add_artifact(settings, job_id: str, size_bytes: int, name: str = "audio.m4a") -> None:
    target = settings.artifacts_dir / job_id
    target.mkdir(parents=True, exist_ok=True)
    path = target / name
    path.write_bytes(b"a" * size_bytes)
    record = build_artifact_record(path, "m4a", "test")
    with get_connection(settings) as conn:
        conn.execute(
            """
            INSERT OR REPLACE INTO artifacts (
                job_id, name, path, type, size_bytes, sha256, created_at,
                producer_strategy, mime_guess
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                job_id,
                record.name,
                str(path),
                record.type,
                record.size_bytes,
                record.sha256,
                record.created_at,
                record.producer_strategy,
                record.mime_guess,
            ),
        )


def mark_succeeded(settings, job_id: str, finished_at: str | None = None) -> None:
    finished_at = finished_at or datetime.now(UTC).isoformat()
    with get_connection(settings) as conn:
        conn.execute(
            "UPDATE jobs SET status=?, stage=?, finished_at=?, updated_at=? WHERE job_id=?",
            (JobState.SUCCEEDED, JobState.SUCCEEDED, finished_at, finished_at, job_id),
        )


def insert_succeeded_job(settings, job_id: str, owner: str, size_bytes: int) -> None:
    make_job(settings, job_id, owner)
    add_artifact(settings, job_id, size_bytes)
    mark_succeeded(settings, job_id)


def test_favorite_cache_is_owner_isolated(tmp_path) -> None:
    settings = make_settings(tmp_path)
    init_db(settings)
    insert_succeeded_job(settings, "job_owned", "owner", 16)
    insert_succeeded_job(settings, "job_other", "other", 16)

    with pytest.raises(ProfileOwnershipError):
        set_favorite_cache("job_owned", "other", True, settings)

    status = get_job_status("job_owned", settings)
    assert status["favorite_cache_requested"] is False
    assert status["favorite_cached"] is False
    assert favorite_cache_bytes(settings) == 0

    set_favorite_cache("job_owned", "owner", True, settings)
    with pytest.raises(ProfileOwnershipError):
        set_favorite_cache("job_owned", "other", False, settings)
    assert get_job_status("job_owned", settings)["favorite_cached"] is True


def test_init_db_migrates_legacy_jobs_table_without_data_loss(tmp_path) -> None:
    settings = make_settings(tmp_path)
    settings.ensure_dirs()
    legacy = sqlite3.connect(settings.db_path)
    legacy.executescript(
        """
        CREATE TABLE jobs (
            job_id TEXT PRIMARY KEY,
            external_owner_id TEXT NOT NULL,
            profile_id TEXT NOT NULL,
            url TEXT NOT NULL,
            strategy_mode TEXT NOT NULL,
            strategy TEXT,
            strategy_order_json TEXT,
            outputs_json TEXT NOT NULL,
            status TEXT NOT NULL,
            stage TEXT NOT NULL,
            selected_strategy TEXT,
            sanitized_error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            started_at TEXT,
            finished_at TEXT,
            cancel_requested INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO jobs (
            job_id, external_owner_id, profile_id, url, strategy_mode, outputs_json,
            status, stage, created_at, updated_at
        ) VALUES (
            'job_legacy', 'owner', 'p_legacy000000', 'BV1GJ411x7h7', 'auto', '["m4a"]',
            'succeeded', 'succeeded', '2020-01-01T00:00:00+00:00', '2020-01-01T00:00:00+00:00'
        );
        """
    )
    legacy.commit()
    legacy.close()

    init_db(settings)

    with get_connection(settings) as conn:
        columns = {row["name"] for row in conn.execute("PRAGMA table_info(jobs)")}
        row = conn.execute(
            "SELECT favorite_cache_requested, favorite_cached FROM jobs WHERE job_id='job_legacy'"
        ).fetchone()
    assert {"favorite_cache_requested", "favorite_cached"} <= columns
    assert row["favorite_cache_requested"] == 0
    assert row["favorite_cached"] == 0

    insert_succeeded_job(settings, "job_persisted", "owner2", 24)
    set_favorite_cache("job_persisted", "owner2", True, settings)

    # Re-opening the database must show the persisted favorite state.
    reopened = make_settings(tmp_path)
    status = get_job_status("job_persisted", reopened)
    assert status["favorite_cache_requested"] is True
    assert status["favorite_cached"] is True
    assert favorite_cache_bytes(reopened) == 24


def test_succeeded_job_pin_unpin_through_api(tmp_path, monkeypatch) -> None:
    settings = make_settings(tmp_path)
    init_db(settings)
    insert_succeeded_job(settings, "job_api", "owner", 100)
    monkeypatch.setattr("app.job_manager.get_settings", lambda: settings)
    client = TestClient(app)
    url = "/v1/jobs/job_api/favorite-cache"

    enabled = client.post(url, json={"external_owner_id": "owner", "enabled": True})
    assert enabled.status_code == 200
    body = enabled.json()
    assert body["job_id"] == "job_api"
    assert body["favorite_cache_requested"] is True
    assert body["favorite_cached"] is True
    assert body["favorite_cache_bytes"] == 100
    assert body["favorite_cache_max_bytes"] == settings.favorite_cache_max_bytes

    status = client.get("/v1/jobs/job_api", params={"external_owner_id": "owner"})
    assert status.status_code == 200
    assert status.json()["favorite_cache_requested"] is True
    assert status.json()["favorite_cached"] is True
    assert status.json()["favorite_cache_bytes"] == 100

    stats = diagnostics(settings)
    assert stats["favorite_cache_bytes"] == 100
    assert stats["favorite_cache_jobs"] == 1
    assert stats["favorite_cache_max_bytes"] == settings.favorite_cache_max_bytes

    disabled = client.post(url, json={"external_owner_id": "owner", "enabled": False})
    assert disabled.status_code == 200
    assert disabled.json()["favorite_cache_requested"] is False
    assert disabled.json()["favorite_cached"] is False
    assert disabled.json()["favorite_cache_bytes"] == 0
    assert favorite_cache_bytes(settings) == 0


def test_cleanup_skips_cached_jobs_and_resumes_after_unpin(tmp_path) -> None:
    settings = make_settings(tmp_path)
    init_db(settings)
    make_job(settings, "job_cleanup", "owner")
    add_artifact(settings, "job_cleanup", 64)
    old = (datetime.now(UTC) - timedelta(days=30)).isoformat()
    mark_succeeded(settings, "job_cleanup", finished_at=old)
    target = settings.artifacts_dir / "job_cleanup"

    set_favorite_cache("job_cleanup", "owner", True, settings)
    cleanup_old_artifacts(settings, retention_hours=1)
    assert target.is_dir()
    with get_connection(settings) as conn:
        rows = conn.execute(
            "SELECT COUNT(*) AS count FROM artifacts WHERE job_id='job_cleanup'"
        ).fetchone()
    assert rows["count"] == 1

    set_favorite_cache("job_cleanup", "owner", False, settings)
    removed = cleanup_old_artifacts(settings, retention_hours=1)
    assert removed["artifact_jobs_removed"] == 1
    assert not target.exists()
    with get_connection(settings) as conn:
        rows = conn.execute(
            "SELECT COUNT(*) AS count FROM artifacts WHERE job_id='job_cleanup'"
        ).fetchone()
    assert rows["count"] == 0


def test_favorite_cache_limit_is_enforced_atomically(tmp_path) -> None:
    settings = make_settings(tmp_path, favorite_cache_max_bytes=50)
    init_db(settings)
    insert_succeeded_job(settings, "job_first", "owner-a", 40)
    insert_succeeded_job(settings, "job_second", "owner-b", 40)

    set_favorite_cache("job_first", "owner-a", True, settings)
    # Re-enabling an already pinned job must be idempotent, not double-counted.
    repeated = set_favorite_cache("job_first", "owner-a", True, settings)
    assert repeated["favorite_cached"] is True
    assert repeated["favorite_cache_bytes"] == 40
    with pytest.raises(FavoriteCacheLimitError) as failure:
        set_favorite_cache("job_second", "owner-b", True, settings)
    assert failure.value.used_bytes == 40
    assert failure.value.job_bytes == 40
    assert failure.value.max_bytes == 50
    assert failure.value.code == FAVORITE_CACHE_LIMIT

    second = get_job_status("job_second", settings)
    assert second["favorite_cache_requested"] is False
    assert second["favorite_cached"] is False
    assert favorite_cache_bytes(settings) == 40


def test_api_reports_identifiable_limit_error(tmp_path, monkeypatch) -> None:
    settings = make_settings(tmp_path, favorite_cache_max_bytes=10)
    init_db(settings)
    insert_succeeded_job(settings, "job_fits", "owner-a", 8)
    insert_succeeded_job(settings, "job_overflow", "owner-b", 8)
    set_favorite_cache("job_fits", "owner-a", True, settings)
    monkeypatch.setattr("app.job_manager.get_settings", lambda: settings)
    client = TestClient(app)

    response = client.post(
        "/v1/jobs/job_overflow/favorite-cache",
        json={"external_owner_id": "owner-b", "enabled": True},
    )

    assert response.status_code == 409
    assert response.headers["x-kernel-error-code"] == FAVORITE_CACHE_LIMIT
    assert response.json()["detail"]["code"] == FAVORITE_CACHE_LIMIT
    assert response.json()["detail"]["max_bytes"] == 10
    assert get_job_status("job_overflow", settings)["favorite_cached"] is False


def test_in_progress_request_pins_after_successful_extraction(tmp_path, monkeypatch) -> None:
    settings = make_settings(tmp_path)
    init_db(settings)
    request = make_job(settings, "job_auto_pin", "owner")
    pending = set_favorite_cache(request.job_id, "owner", True, settings)
    assert pending["favorite_cache_requested"] is True
    assert pending["favorite_cached"] is False

    class SuccessfulStrategy:
        def supports(self, _context) -> bool:
            return True

        async def run(self, context) -> StrategyResult:
            raw = context.job_dir / "raw.m4s"
            raw.write_bytes(b"raw-audio")
            return StrategyResult.succeeded(
                reason="extracted", selected_media={}, raw_artifacts=[raw], timings={}
            )

    def fake_finish(context, _result, producer, _settings):
        path = context.job_dir / "audio.m4a"
        path.write_bytes(b"x" * 32)
        return [build_artifact_record(path, "m4a", producer)]

    monkeypatch.setattr(
        "app.job_manager.strategy_registry", lambda: {"api_dash": SuccessfulStrategy()}
    )
    monkeypatch.setattr("app.job_manager._process_successful_result", fake_finish)

    asyncio.run(run_job(request.job_id, settings))

    status = get_job_status(request.job_id, settings)
    assert status["status"] == JobState.SUCCEEDED
    assert status["favorite_cache_requested"] is True
    assert status["favorite_cached"] is True
    assert favorite_cache_bytes(settings) == 32


def test_over_limit_extraction_stays_succeeded_without_pin(tmp_path, monkeypatch) -> None:
    settings = make_settings(tmp_path, favorite_cache_max_bytes=4)
    init_db(settings)
    request = make_job(settings, "job_auto_overflow", "owner")
    set_favorite_cache(request.job_id, "owner", True, settings)

    class SuccessfulStrategy:
        def supports(self, _context) -> bool:
            return True

        async def run(self, context) -> StrategyResult:
            raw = context.job_dir / "raw.m4s"
            raw.write_bytes(b"raw-audio")
            return StrategyResult.succeeded(
                reason="extracted", selected_media={}, raw_artifacts=[raw], timings={}
            )

    def fake_finish(context, _result, producer, _settings):
        path = context.job_dir / "audio.m4a"
        path.write_bytes(b"x" * 32)
        return [build_artifact_record(path, "m4a", producer)]

    monkeypatch.setattr(
        "app.job_manager.strategy_registry", lambda: {"api_dash": SuccessfulStrategy()}
    )
    monkeypatch.setattr("app.job_manager._process_successful_result", fake_finish)

    asyncio.run(run_job(request.job_id, settings))

    status = get_job_status(request.job_id, settings)
    assert status["status"] == JobState.SUCCEEDED
    assert status["favorite_cache_requested"] is True
    assert status["favorite_cached"] is False
    assert favorite_cache_bytes(settings) == 0


def test_failed_or_missing_jobs_cannot_be_favorite_cached(tmp_path) -> None:
    settings = make_settings(tmp_path)
    init_db(settings)
    make_job(settings, "job_failed", "owner")
    with get_connection(settings) as conn:
        conn.execute(
            "UPDATE jobs SET status=?, stage=? WHERE job_id=?",
            (JobState.FAILED, JobState.FAILED, "job_failed"),
        )

    with pytest.raises(FavoriteCacheNotEligibleError):
        set_favorite_cache("job_failed", "owner", True, settings)
    with pytest.raises(JobNotFoundError):
        set_favorite_cache("job_missing", "owner", True, settings)
