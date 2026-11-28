from __future__ import annotations

import asyncio
import hashlib
import hmac
from io import BytesIO
import logging
import os
import re
import shutil
import tempfile
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import urlencode, urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import Depends, FastAPI, HTTPException, Request, Response, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image
from pydantic import ValidationError

from . import __version__
from .avianvisitors import fetch_avianvisitors_catalog, install_avianvisitors_bundle
from .adapters import (AdapterError, BirdNETGoClient, BirdWeatherClient, Health, OpenRouterClient,
                       ProviderUnavailable, PublicBirdWeatherClient, SamsungFrameClient, wake_on_lan)
from .auth import api_key_prefix, generate_api_key, hash_api_key, hash_password
from .compositor import (SpeciesCount, collage_image, group_detections, journal_image,
                         latest_visitor_image, load_species_asset, species_has_asset)
from .packages import MAX_ARCHIVE_BYTES, PackageError, SAFE_ID, fetch_catalog, install_archive, install_package, install_package_url
from .schemas import (ApiKeyCreate, ApiKeyCreated, ApiKeyOut, AuthMe, BootstrapRequest, CompositionSummary,
                      Detection, DetectionCreate, JobRequest, LoginRequest, PackageInstallRequest,
                      PackageUrlInstallRequest, AvianVisitorsInstallRequest, PublicSettings, SettingsResponse, SettingsUpdate,
                      SourceTestRequest, UserCreate, UserOut)
from .storage import Store

logger = logging.getLogger("birdframe")


def data_directory() -> Path:
    # Docker sets /data explicitly.  A workspace-relative default keeps imports,
    # tests, and local development from trying to create a root-owned directory.
    return Path(os.environ.get("BIRDFRAME_DATA_DIR", "./data"))


def frontend_directory() -> Path:
    return Path(os.environ.get("BIRDFRAME_FRONTEND_DIST", "/app/frontend-dist"))


def safe_provider_endpoint(url: str) -> str:
    """Return a log-friendly provider URL without credentials or query data."""
    try:
        parsed = urlsplit(url)
        hostname = parsed.hostname
    except ValueError:
        return "configured endpoint"
    if not parsed.scheme or not hostname:
        return "configured endpoint"
    host = hostname
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    try:
        port = f":{parsed.port}" if parsed.port else ""
    except ValueError:
        port = ""
    return f"{parsed.scheme}://{host}{port}"


def safe_provider_detail(detail: object) -> str:
    """Keep provider diagnostics useful without copying URLs into activity logs."""
    text = str(detail or "no status returned")
    text = re.sub(r"https?://[^\s'\"]+", "<provider>", text)
    return text[:200]


def _settings_timezone(settings: PublicSettings) -> ZoneInfo:
    try:
        return ZoneInfo(settings.timezone)
    except (ZoneInfoNotFoundError, ValueError):
        return ZoneInfo("UTC")


def _minutes_of_day(value: str) -> int | None:
    try:
        hour, minute = value.strip().split(":", 1)
        parsed = int(hour) * 60 + int(minute)
    except (ValueError, TypeError):
        return None
    return parsed if 0 <= parsed < 24 * 60 else None


def in_quiet_hours(settings: PublicSettings, now: datetime | None = None) -> bool:
    """True when ``now`` falls inside the configured quiet hours window.

    Quiet hours are interpreted in the configured location timezone, support
    overnight ranges (start after end), and are disabled when either bound is
    empty or malformed.
    """
    start = _minutes_of_day(settings.tv_quiet_hours_start)
    end = _minutes_of_day(settings.tv_quiet_hours_end)
    if start is None or end is None or start == end:
        return False
    local = (now or datetime.now(UTC)).astimezone(_settings_timezone(settings))
    current = local.hour * 60 + local.minute
    if start < end:
        return start <= current < end
    return current >= start or current < end


def composition_summary(row: dict[str, Any]) -> CompositionSummary:
    return CompositionSummary(
        id=row["id"], revision=row["revision"], created_at=datetime.fromisoformat(row["created_at"]),
        mode=row["mode"], width=row["width"], height=row["height"], sha256=row["sha256"],
        species=row["species"], tv_confirmed=row["tv_confirmed"],
    )


def remove_paper_background(image: Image.Image, paper: str = "#f2e4c9") -> Image.Image:
    """Conservative local chroma-key fallback for images generated on a uniform cream ground."""
    image = image.convert("RGBA")
    paper = paper.lstrip("#")
    target = tuple(int(paper[index:index + 2], 16) for index in (0, 2, 4))
    pixels = image.load()
    for y in range(image.height):
        for x in range(image.width):
            red, green, blue, alpha = pixels[x, y]
            distance = abs(red - target[0]) + abs(green - target[1]) + abs(blue - target[2])
            if distance < 42:
                pixels[x, y] = (red, green, blue, 0)
            elif distance < 84:
                pixels[x, y] = (red, green, blue, int(alpha * (distance - 42) / 42))
    return image


GENERATION_PROMPTS = {
    "kachoe": ("Kachō-e woodblock", "in the style of an Edo-period Japanese kachō-e woodblock print. Render with very few marks: two to four flat color zones with sharp boundaries, confident sumi-e ink linework, and soft watercolor washes. Use an earthy restrained palette of burnt umber, ochre, indigo, vermillion, and muted greens. Keep eye, beak, and feet crisp in ink. Match diagnostic field marks and proportions of this exact species."),
    "field_guide": ("Natural-history illustration", "as a traditional field-guide plate. Use accurate proportions, diagnostic plumage and finely rendered feathers with restrained, true-to-life colors."),
    "watercolor": ("Watercolor study", "as a transparent watercolor study. Use soft layered washes within a clean silhouette, with crisp eye, beak, feet and diagnostic plumage."),
    "graphite": ("Graphite study", "as a monochrome graphite drawing. Use fine hatching and controlled tonal shading to show diagnostic markings and feather groups. Keep the cream ground clear."),
}


def style_prompt(common_name: str, scientific_name: str, pose: str, addendum: str, preset: str = "kachoe") -> str:
    _, direction = GENERATION_PROMPTS[preset]
    return f"""Generate a {pose} {common_name} ({scientific_name}) {direction}

Use one consistent warm cream aged-mulberry-paper ground filling the entire image. No branch, twig, perch, foliage, scenery, border, caption, signature, text, watermark, or shadow. The perch is implied by toe posture and never drawn. The whole bird must fit inside the frame with generous padding. Exactly two wings, two legs, one head, one beak, and one tail. For perched pose use one folded wing and visible small feet; for flight use two naturally extended wings and tucked or swept-back feet.

{addendum.strip()}""".strip()


class BirdFrameService:
    def __init__(self, store: Store):
        self.store = store
        self.events: set[asyncio.Queue[int]] = set()
        self.render_lock = asyncio.Lock()
        self.tv_lock = asyncio.Lock()
        self.source_runtime: dict[str, object] = {
            "state": "starting",
            "last_activity_at": None,
            "last_detection_at": None,
            "reconnects": 0,
            "last_error": None,
        }

    def log(self, level: str, message: str) -> None:
        self.store.log(level, message)
        getattr(logger, level.lower(), logger.info)(message)

    def note_source_state(self, state: str, *, error: str | None = None, reconnect: bool = False) -> None:
        self.source_runtime["state"] = state
        self.source_runtime["last_error"] = error
        if reconnect:
            self.source_runtime["reconnects"] = int(self.source_runtime["reconnects"]) + 1

    def note_source_activity(self, kind: str) -> None:
        now = datetime.now(UTC).isoformat()
        self.source_runtime["last_activity_at"] = now
        self.source_runtime["last_error"] = None
        if kind in {"connected", "heartbeat"}:
            self.source_runtime["state"] = "connected"
        elif kind == "detection":
            self.source_runtime["state"] = "receiving"
            self.source_runtime["last_detection_at"] = now

    def compose(self, settings: PublicSettings):
        if settings.display_mode == "journal":
            # The journal counts a real day: everything since local midnight
            # in the configured timezone, not the configurable collage window.
            local = datetime.now(UTC).astimezone(_settings_timezone(settings))
            midnight = local.replace(hour=0, minute=0, second=0, microsecond=0).astimezone(UTC)
            detections = self.store.detections_since(midnight, min_confidence=settings.confidence_threshold)
        else:
            detections = self.store.recent_detections(settings.collage_hours, min_confidence=settings.confidence_threshold)
        grouped = group_detections(detections)
        if settings.display_mode == "latest_visitor":
            image, species = latest_visitor_image(grouped, settings, self.store.art_dir)
        elif settings.display_mode == "journal":
            image, species = journal_image(grouped, settings, self.store.art_dir)
        else:
            image, species = collage_image(grouped, settings, self.store.art_dir)
        return image, species

    async def render(self) -> dict[str, Any]:
        async with self.render_lock:
            settings = self.store.get_settings()
            image, species = self.compose(settings)
            temporary = self.store.art_dir / f"composition-{datetime.now(UTC).strftime('%Y%m%dT%H%M%S%f')}.jpg"
            image.save(temporary, "JPEG", quality=94, subsampling=0, optimize=True)
            digest = hashlib.sha256(temporary.read_bytes()).hexdigest()
            identifier = self.store.add_composition(mode=settings.display_mode, width=image.width, height=image.height,
                                                    path=temporary, sha256=digest, species=species)
            row = self.store.current_composition()
            assert row and row["id"] == identifier
            for queue in list(self.events):
                queue.put_nowait(row["revision"])
            return row

    def display_exclusion_reason(self, payload: DetectionCreate) -> str | None:
        """Explain why a detection will not trigger a display update."""
        settings = self.store.get_settings()
        if payload.confidence < settings.confidence_threshold:
            return f"confidence {payload.confidence:.3f} below threshold {settings.confidence_threshold:.3f}"
        if settings.duplicate_cooldown_minutes > 0:
            occurred = (payload.detected_at or datetime.now(UTC)).astimezone(UTC)
            since = occurred - timedelta(minutes=settings.duplicate_cooldown_minutes)
            key = payload.scientific_name.strip() or payload.common_name.strip()
            if key and self.store.has_recent_species_detection(key, since, min_confidence=settings.confidence_threshold):
                return f"duplicate cooldown ({settings.duplicate_cooldown_minutes} min)"
        return None

    def qualifies_for_display(self, payload: DetectionCreate) -> bool:
        """Return whether a detection should trigger a display update."""
        return self.display_exclusion_reason(payload) is None

    async def ingest(self, payload: DetectionCreate, *, render: bool = True) -> Detection | None:
        qualifying = self.qualifies_for_display(payload)
        result = self.store.add_detection(payload)
        if result and render and qualifying:
            await self.render()
        return result

    async def push_to_tv(self, row: dict[str, Any] | None = None) -> dict[str, object]:
        """Upload and immediately select the composition in Samsung Art Mode."""
        settings = self.store.get_settings()
        if not settings.tv_host:
            raise AdapterError("Configure a Samsung TV host first")
        row = row or self.store.current_composition() or await self.render()
        async with self.tv_lock:
            tv = SamsungFrameClient(settings.tv_host, token=self.store.secret("samsung_token"), timeout=60)
            result = await tv.upload_and_select(Path(row["path"]).read_bytes(), matte=settings.tv_matte, show=True)
            previous = self.store.record_tv_upload(row["id"], result.content_id)
            deleted_previous = False
            if previous:
                try:
                    await tv.delete_owned(previous)
                    deleted_previous = True
                except AdapterError:
                    pass
            self.log("info", f"TV updated to composition revision {row['revision']} and selected in Art Mode")
            return {"content_id": result.content_id, "previous_owned_content_id": previous,
                    "deleted_previous": deleted_previous, "revision": row["revision"]}

    async def sync_tv_if_due(self) -> None:
        """Keep the Frame on the newest composition without polling the TV UI."""
        settings = self.store.get_settings()
        if not settings.tv_auto_update_enabled or not settings.tv_host:
            return
        row = self.store.current_composition()
        if not row:
            return
        previous = self.store.latest_tv_upload()
        if previous and previous["composition_id"] == row["id"]:
            return
        if previous:
            last_push = datetime.fromisoformat(previous["created_at"])
            elapsed = (datetime.now(UTC) - last_push.astimezone(UTC)).total_seconds()
            if elapsed < settings.tv_update_minutes * 60:
                return
        if in_quiet_hours(settings):
            return
        if settings.tv_wake_enabled and settings.tv_mac:
            try:
                wake_on_lan(settings.tv_mac)
            except (OSError, ValueError) as exc:
                self.log("warning", f"TV wake failed: {exc}")
        await self.push_to_tv(row)

    async def generate_assets(self, job_id: int, request: JobRequest) -> None:
        settings = self.store.get_settings()
        secret = self.store.secret("openrouter_api_key")
        if not secret:
            self.store.update_job(job_id, status="failed", error="Configure an OpenRouter API key first")
            self.log("warning", f"Artwork generation job {job_id} needs an OpenRouter API key")
            return
        model = request.model or settings.openrouter_model
        if not model:
            self.store.update_job(job_id, status="failed", error="Choose an OpenRouter image model")
            self.log("warning", f"Artwork generation job {job_id} needs an OpenRouter image model")
            return
        self.store.update_job(job_id, status="running")
        self.log("info", f"Artwork generation job {job_id} started for {len(request.species)} species")
        client = OpenRouterClient(secret)
        generated: list[str] = []
        try:
            for entry in request.species:
                common = entry.get("common_name", "").strip()
                scientific = entry.get("scientific_name", "").strip() or common
                if not common:
                    continue
                slug = "".join(char.lower() if char.isalnum() else "-" for char in scientific).strip("-")
                target = self.store.art_dir / "species" / slug
                target.mkdir(parents=True, exist_ok=True)
                poses = ("perched", "in flight with wings spread") if request.poses == "both" else ("perched",)
                for requested_pose in poses:
                    response = await client.generate(model=model, prompt=style_prompt(common, scientific, requested_pose, settings.custom_prompt_addendum, settings.generation_prompt), size="1024x1024")
                    with Image.open(__import__("io").BytesIO(response.content)) as source:
                        asset = source.convert("RGBA")
                    if asset.getchannel("A").getextrema()[0] == 255:
                        # Generated bird images use the fixed cream ground in style_prompt;
                        # keep its chroma key independent from the user's composition color.
                        asset = remove_paper_background(asset)
                    pose_name = "flight" if requested_pose.startswith("in flight") else "perched"
                    asset.save(target / f"{pose_name}.png", "PNG", optimize=True)
                    generated.append(f"{common}:{pose_name}")
            self.store.update_job(job_id, status="completed", result={"generated": generated})
            self.log("info", f"Artwork generation job {job_id} completed: {len(generated)} assets saved")
            await self.render()
        except (AdapterError, OSError, ValueError) as exc:
            self.store.update_job(job_id, status="failed", error=str(exc))
            self.log("error", f"Artwork generation job {job_id} failed: {exc}")
        finally:
            await client.aclose()


async def source_worker(service: BirdFrameService, stop: asyncio.Event) -> None:
    """Conservative source worker; all ingest paths still share deduplication and rendering."""
    cursor: str | None = None
    last_source = ""
    birdnet_retry_seconds = 5

    async def wait_for_birdnet_settings_change(initial: PublicSettings) -> str:
        """Watch source settings while the long-lived SSE read waits for events."""
        while not stop.is_set():
            try:
                await asyncio.wait_for(stop.wait(), timeout=5)
                return "stopping"
            except asyncio.TimeoutError:
                pass
            current = service.store.get_settings()
            if current.detection_source != "birdnet_go":
                return "detection source changed"
            if current.birdnet_go_url != initial.birdnet_go_url:
                return "BirdNET-Go address changed"
        return "stopping"

    async def pause(seconds: int) -> None:
        """Wait for a source poll interval without allowing its timeout to kill the worker."""
        try:
            await asyncio.wait_for(stop.wait(), timeout=seconds)
        except asyncio.TimeoutError:
            pass

    while not stop.is_set():
        try:
            settings = service.store.get_settings()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            detail = safe_provider_detail(exc)
            service.note_source_state("retrying", error=f"{type(exc).__name__}: {detail}")
            service.log("error", f"Detection source settings read failed; retrying: {type(exc).__name__}: {detail}")
            logger.exception("Detection source settings read failed; retrying")
            await pause(5)
            continue
        source_changed = settings.detection_source != last_source
        if source_changed:
            cursor, last_source = None, settings.detection_source
        try:
            if settings.detection_source == "birdweather":
                token = service.store.secret("birdweather_token")
                if token:
                    client = BirdWeatherClient(token)
                    result = await client.poll(cursor=cursor, limit=100)
                    cursor = result.cursor
                    changed = qualifying = False
                    for item in result.detections:
                        payload = DetectionCreate(
                            common_name=item.common_name, scientific_name=item.scientific_name or "",
                            species_code=item.species_code or "", confidence=item.confidence or 0,
                            detected_at=item.occurred_at, source_type="birdweather", source_event_id=item.external_id,
                        )
                        qualifying = qualifying or service.qualifies_for_display(payload)
                        created = await service.ingest(payload, render=False)
                        changed = changed or created is not None
                    await client.aclose()
                    if changed and qualifying:
                        await service.render()
                        service.log("info", "Imported new detections from private BirdWeather station")
                await pause(settings.birdweather_poll_seconds)
            elif settings.detection_source == "birdweather_public":
                if settings.birdweather_public_station_id:
                    client = PublicBirdWeatherClient(settings.birdweather_public_station_id)
                    seeding = cursor is None
                    result = await client.history() if seeding else await client.poll(limit=100)
                    changed = qualifying = False
                    for item in result.detections:
                        payload = DetectionCreate(
                            common_name=item.common_name, scientific_name=item.scientific_name or "",
                            species_code=item.species_code or "", confidence=item.confidence or 0,
                            detected_at=item.occurred_at, source_type="birdweather_public", source_event_id=item.external_id,
                        )
                        qualifying = qualifying or service.qualifies_for_display(payload)
                        created = await service.ingest(payload, render=False)
                        changed = changed or created is not None
                    await client.aclose()
                    if changed and qualifying:
                        await service.render()
                        activity = "Seeded the previous 24 hours" if seeding else "Imported new detections"
                        service.log("info", f"{activity} from public BirdWeather station {settings.birdweather_public_station_id}")
                    elif seeding:
                        service.log("info", f"Public BirdWeather station {settings.birdweather_public_station_id} returned no detections in the last 24 hours")
                    cursor = "live"
                await pause(settings.birdweather_poll_seconds)
            else:
                # Keep one long-lived SSE connection. BirdNET-Go limits the
                # number of connected clients, so reconnecting on an idle
                # timeout can fill its client slots with stale connections.
                if source_changed:
                    service.log("info", f"BirdNET-Go API integration selected: {safe_provider_endpoint(settings.birdnet_go_url)}")
                service.note_source_state("connecting", reconnect=not source_changed)
                client = BirdNETGoClient(settings.birdnet_go_url, on_activity=service.note_source_activity)
                stream = client.detections()
                next_event: asyncio.Task[Detection] | None = None
                settings_watch = asyncio.create_task(wait_for_birdnet_settings_change(settings))
                try:
                    while not stop.is_set():
                        next_event = asyncio.create_task(anext(stream))
                        done, _ = await asyncio.wait((next_event, settings_watch), return_when=asyncio.FIRST_COMPLETED)
                        if settings_watch in done:
                            reason = settings_watch.result()
                            if reason != "stopping":
                                service.log("info", f"BirdNET-Go API stream closing: {reason}")
                            next_event.cancel()
                            with suppress(asyncio.CancelledError, AdapterError, OSError):
                                await next_event
                            break
                        try:
                            item = next_event.result()
                        except StopAsyncIteration:
                            service.log("warning", "BirdNET-Go API stream ended; reconnecting")
                            break
                        payload = DetectionCreate(
                            common_name=item.common_name, scientific_name=item.scientific_name or "",
                            species_code=item.species_code or "", confidence=item.confidence or 0,
                            detected_at=item.occurred_at, source_type="birdnet_go", source_event_id=item.external_id,
                        )
                        exclusion_reason = service.display_exclusion_reason(payload)
                        created = await service.ingest(payload, render=False)
                        confidence = payload.confidence
                        if created is None:
                            service.log("warning", f"BirdNET-Go detection ignored as a duplicate: {item.common_name} ({item.external_id})")
                        elif exclusion_reason:
                            service.log("info", f"BirdNET-Go detection stored but excluded from display: {item.common_name} ({exclusion_reason})")
                        else:
                            service.log("info", f"BirdNET-Go detection accepted for display: {item.common_name} ({confidence:.3f})")
                            try:
                                await service.render()
                            except asyncio.CancelledError:
                                raise
                            except Exception as exc:
                                detail = safe_provider_detail(exc)
                                service.log("error", f"BirdNET-Go artwork update failed after {item.common_name}: {type(exc).__name__}: {detail}")
                                logger.exception("BirdNET-Go artwork update failed after %s", item.common_name)
                        next_event = None
                finally:
                    settings_watch.cancel()
                    with suppress(asyncio.CancelledError):
                        await settings_watch
                    if next_event is not None and not next_event.done():
                        next_event.cancel()
                        with suppress(asyncio.CancelledError, AdapterError, OSError):
                            await next_event
                    await stream.aclose()
                    await client.aclose()
                birdnet_retry_seconds = 5
                await pause(1)
        except (AdapterError, OSError, asyncio.TimeoutError) as exc:
            source_name = "BirdNET-Go API" if settings.detection_source == "birdnet_go" else "Detection source"
            detail = safe_provider_detail(exc)
            suffix = f": {detail}" if detail else ""
            service.note_source_state("retrying", error=f"{type(exc).__name__}{suffix}")
            service.log("warning", f"{source_name} temporarily unavailable: {type(exc).__name__}{suffix}")
            await pause(birdnet_retry_seconds if settings.detection_source == "birdnet_go" else 5)
            if settings.detection_source == "birdnet_go":
                birdnet_retry_seconds = min(60, birdnet_retry_seconds * 2)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            source_name = "BirdNET-Go API" if settings.detection_source == "birdnet_go" else "Detection source"
            detail = safe_provider_detail(exc)
            service.note_source_state("retrying", error=f"{type(exc).__name__}: {detail}")
            service.log("error", f"{source_name} worker failed; restarting: {type(exc).__name__}: {detail}")
            logger.exception("%s worker failed; restarting", source_name)
            await pause(birdnet_retry_seconds if settings.detection_source == "birdnet_go" else 5)
            if settings.detection_source == "birdnet_go":
                birdnet_retry_seconds = min(60, birdnet_retry_seconds * 2)


async def tv_sync_worker(service: BirdFrameService, stop: asyncio.Event) -> None:
    """Select a newly rendered composition once the configured update cadence permits it."""
    while not stop.is_set():
        try:
            await service.sync_tv_if_due()
        except (AdapterError, OSError, ProviderUnavailable) as exc:
            service.log("warning", f"Automatic TV update deferred: {type(exc).__name__}")
        try:
            await asyncio.wait_for(stop.wait(), timeout=30)
        except asyncio.TimeoutError:
            pass


async def cleanup_worker(service: BirdFrameService, stop: asyncio.Event) -> None:
    """Run retention cleanup at startup and then daily.

    Keeps one composition per day for the last year and logs for 30 days, so a
    long-running installation does not accumulate unbounded history files.
    """
    def run() -> None:
        result = service.store.cleanup()
        if any(result.values()):
            service.log("info", f"Cleanup removed {result['compositions']} old composition records, "
                                f"{result['files']} composition files, and {result['logs']} log entries")

    run()
    while not stop.is_set():
        try:
            await asyncio.wait_for(stop.wait(), timeout=24 * 60 * 60)
        except asyncio.TimeoutError:
            pass
        if not stop.is_set():
            run()


def create_app(data_dir: Path | None = None) -> FastAPI:
    store = Store(data_dir or data_directory())
    service = BirdFrameService(store)
    stop_sources = asyncio.Event()

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        if not store.current_composition():
            await service.render()
        worker = asyncio.create_task(source_worker(service, stop_sources))
        tv_worker = asyncio.create_task(tv_sync_worker(service, stop_sources))
        cleanup = asyncio.create_task(cleanup_worker(service, stop_sources))
        try:
            yield
        finally:
            stop_sources.set()
            worker.cancel()
            tv_worker.cancel()
            cleanup.cancel()
            await asyncio.gather(worker, tv_worker, cleanup, return_exceptions=True)

    app = FastAPI(title="BirdFrame", version=__version__, lifespan=lifespan)
    app.state.store = store
    app.state.service = service
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

    auth_free_prefixes = (
        "/api/v1/health",
        "/api/v1/auth/bootstrap",
        "/api/v1/auth/login",
        "/api/v1/display",
        "/api/v1/birds/image.png",
    )

    @app.middleware("http")
    async def require_api_key(request: Request, call_next):
        """Require a valid API key for the management API.

        The health probe, login/bootstrap flows, and read-only display/image
        endpoints stay reachable without a key.
        """
        path = request.url.path
        if path.startswith("/api/v1") and not path.startswith(auth_free_prefixes):
            authorization = request.headers.get("Authorization", "")
            key = authorization.removeprefix("Bearer ").strip() if authorization.startswith("Bearer ") else ""
            if not key:
                return JSONResponse(status_code=status.HTTP_401_UNAUTHORIZED, content={"detail": "API key is required"})
            user = store.user_for_api_key(hash_api_key(key))
            if user is None:
                return JSONResponse(status_code=status.HTTP_401_UNAUTHORIZED, content={"detail": "Invalid API key"})
            request.state.user = user
            store.touch_api_key_usage(hash_api_key(key))
        return await call_next(request)

    def display_guard(request: Request) -> None:
        settings = store.get_settings()
        if not settings.display_api_enabled:
            raise HTTPException(status_code=404, detail="Display API is disabled")
        if settings.display_api_require_token:
            expected = store.secret("display_api_token") or ""
            header_token = request.headers.get("Authorization", "").removeprefix("Bearer ").strip()
            query_token = request.query_params.get("token", "")
            # Accept either the header or the query token, so clients that
            # cannot set headers (e.g. <img> tags) still work even when the
            # browser sends an unrelated BirdFrame API key as Bearer.
            def matches(candidate: str) -> bool:
                return bool(candidate) and hmac.compare_digest(candidate, expected)
            if not matches(header_token) and not matches(query_token):
                raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Display token is required")

    @app.get("/api/v1/health")
    async def health() -> dict[str, object]:
        current = store.current_composition()
        return {
            "status": "ok",
            "version": __version__,
            "composition_revision": current["revision"] if current else None,
            "needs_setup": store.needs_setup(),
            "needs_admin": store.user_count() == 0,
            "source": service.source_runtime,
        }

    @app.post("/api/v1/auth/bootstrap")
    async def bootstrap(payload: BootstrapRequest) -> dict[str, object]:
        """Create the first user; the first account is always the admin."""
        if store.user_count() > 0:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="An admin user already exists")
        user = store.create_user(payload.username, hash_password(payload.password), is_admin=True)
        key = generate_api_key()
        store.create_api_key(user["id"], "Admin bootstrap", hash_api_key(key), api_key_prefix(key))
        service.log("info", f"Created initial admin user {payload.username}")
        return {"username": user["username"], "is_admin": True, "api_key": key}

    @app.post("/api/v1/auth/login")
    async def login(payload: LoginRequest) -> dict[str, object]:
        user = store.verify_login(payload.username, payload.password)
        if user is None:
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid username or password")
        key = generate_api_key()
        store.create_api_key(user["id"], "Web login", hash_api_key(key), api_key_prefix(key))
        return {"username": user["username"], "is_admin": user["is_admin"], "api_key": key}

    @app.post("/api/v1/auth/logout")
    async def logout(request: Request) -> dict[str, bool]:
        authorization = request.headers.get("Authorization", "")
        key = authorization.removeprefix("Bearer ").strip() if authorization.startswith("Bearer ") else ""
        if key:
            store.revoke_api_key_by_hash(hash_api_key(key))
        return {"ok": True}

    @app.get("/api/v1/auth/me", response_model=AuthMe)
    async def auth_me(request: Request) -> AuthMe:
        user = request.state.user
        return AuthMe(username=user["username"], is_admin=user["is_admin"])

    @app.get("/api/v1/auth/api-keys", response_model=list[ApiKeyOut])
    async def list_api_keys(request: Request) -> list[dict[str, object]]:
        return store.list_api_keys(request.state.user["id"])

    @app.post("/api/v1/auth/api-keys", response_model=ApiKeyCreated, status_code=201)
    async def create_api_key(request: Request, payload: ApiKeyCreate) -> dict[str, object]:
        user = request.state.user
        key = generate_api_key()
        row = store.create_api_key(user["id"], payload.name, hash_api_key(key), api_key_prefix(key))
        return {**row, "key": key}

    @app.delete("/api/v1/auth/api-keys/{key_id}", status_code=status.HTTP_204_NO_CONTENT)
    async def revoke_api_key(request: Request, key_id: int) -> Response:
        if not store.revoke_api_key(request.state.user["id"], key_id):
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="API key not found")
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    @app.get("/api/v1/users", response_model=list[UserOut])
    async def list_users(request: Request) -> list[dict[str, object]]:
        if not request.state.user["is_admin"]:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Admin access required")
        return store.list_users()

    @app.post("/api/v1/users", response_model=UserOut, status_code=201)
    async def create_user(request: Request, payload: UserCreate) -> dict[str, object]:
        if not request.state.user["is_admin"]:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Admin access required")
        try:
            return store.create_user(payload.username, hash_password(payload.password), is_admin=payload.is_admin)
        except ValueError as exc:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc

    @app.get("/api/v1/settings", response_model=SettingsResponse)
    async def get_settings() -> SettingsResponse:
        return store.get_settings()

    @app.put("/api/v1/settings", response_model=SettingsResponse)
    async def put_settings(payload: SettingsUpdate) -> SettingsResponse:
        try:
            result = store.save_settings(payload)
        except ValidationError as exc:
            raise HTTPException(status_code=422, detail=exc.errors()[0]["msg"]) from exc
        service.log("info", f"Settings saved; active source is {result.detection_source}")
        await service.render()
        return result

    @app.get("/api/v1/detections", response_model=list[Detection])
    async def detections(hours: int = 24) -> list[Detection]:
        return store.recent_detections(max(1, min(hours, 8760)), limit=5000)

    @app.get("/api/v1/birds/recent")
    async def recent_birds(request: Request) -> list[dict[str, object]]:
        """One artwork-ready entry per species seen in the last 24 hours."""
        base = str(request.base_url).rstrip("/")
        settings = store.get_settings()
        return [
            {
                "common_name": item.common_name,
                "scientific_name": item.scientific_name,
                "count": item.count,
                "confidence": item.confidence,
                "latest_at": item.latest_at,
                "has_artwork": species_has_asset(store.art_dir, item, settings.pack_selection, settings.asset_variant),
                "image_url": f"{base}/api/v1/birds/image.png?" + urlencode({
                    "common_name": item.common_name,
                    "scientific_name": item.scientific_name,
                    "revision": item.latest_at,
                }),
            }
            for item in group_detections(store.recent_detections(24, limit=5000, min_confidence=settings.confidence_threshold))
        ]

    @app.get("/api/v1/birds/observed")
    def observed_birds() -> list[dict[str, object]]:
        settings = store.get_settings()
        return [{
            "common_name": item.common_name,
            "scientific_name": item.scientific_name,
            "detections": item.count,
            "has_artwork": species_has_asset(store.art_dir, item, settings.pack_selection, settings.asset_variant),
        } for item in store.observed_species(settings.confidence_threshold)]

    @app.get("/api/v1/birds/image.png")
    async def bird_image(common_name: str, scientific_name: str = "") -> Response:
        if not common_name.strip() or len(common_name) > 250 or len(scientific_name) > 250:
            raise HTTPException(status_code=422, detail="Invalid bird name")
        settings = store.get_settings()
        asset = load_species_asset(store.art_dir, SpeciesCount(
            common_name=common_name, scientific_name=scientific_name, count=1,
            confidence=1, latest_at="",
        ), "perched", settings.palette, settings.pack_selection, settings.asset_variant)
        asset.thumbnail((480, 480), Image.Resampling.LANCZOS)
        output = BytesIO()
        asset.save(output, "PNG", optimize=True)
        return Response(content=output.getvalue(), media_type="image/png", headers={"Cache-Control": "no-cache"})

    @app.post("/api/v1/art/preview")
    async def preview_artwork(payload: SettingsUpdate) -> Response:
        allowed = {"display_mode", "collage_style", "collage_hours", "collage_density",
                   "paper_tone", "font_tone", "palette", "asset_pack_id", "asset_pack_ids",
                   "asset_variant", "language", "labels_enabled", "legend_script_size",
                   "collage_handwritten_names_enabled"}
        saved = store.get_settings().model_dump()
        saved.update(payload.model_dump(exclude_unset=True, include=allowed))
        settings = PublicSettings.model_validate(saved)
        async with service.render_lock:
            image, _ = await asyncio.to_thread(service.compose, settings)
        image.thumbnail((1280, 720), Image.Resampling.LANCZOS)
        output = BytesIO()
        image.save(output, "JPEG", quality=90)
        return Response(output.getvalue(), media_type="image/jpeg", headers={"Cache-Control": "no-store"})

    @app.delete("/api/v1/art/packs/{package_id}", status_code=204)
    async def delete_artwork_pack(package_id: str, request: Request) -> Response:
        if not request.state.user["is_admin"]:
            raise HTTPException(status_code=403, detail="Only an administrator can remove artwork packs")
        if not SAFE_ID.fullmatch(package_id):
            raise HTTPException(status_code=404, detail="Artwork pack not found")
        pack = store.art_dir / "packages" / package_id
        async with service.render_lock:
            if pack.is_symlink() or not pack.is_dir():
                raise HTTPException(status_code=404, detail="Artwork pack not found")
            shutil.rmtree(pack)
            settings = store.get_settings()
            selection = settings.pack_selection
            if isinstance(selection, list) and package_id in selection:
                remaining = [name for name in selection if name != package_id]
                store.save_settings(SettingsUpdate(asset_pack_ids=remaining))
            elif selection == package_id:
                store.save_settings(SettingsUpdate(asset_pack_ids=[]))
        await service.render()
        return Response(status_code=204)

    @app.get("/api/v1/art/packs")
    async def artwork_packs() -> list[dict[str, object]]:
        """List source-seeded and locally-installed compatible artwork packs."""
        root = store.art_dir / "packages"
        if not root.exists():
            return []
        result: list[dict[str, object]] = []
        for package in sorted(item for item in root.iterdir() if item.is_dir()):
            illustration = next((path for path in (package / "illustrations", package / "assets" / "illustrations", package / "avian" / "assets" / "illustrations") if path.is_dir()), None)
            sketches = next((path for path in (package / "sketches", package / "assets" / "sketches", package / "avian" / "assets" / "sketches") if path.is_dir()), None)
            native = package / "assets" / "species"
            if illustration or sketches or native.is_dir():
                result.append({
                    "id": package.name,
                    "illustrations": (len(list(illustration.glob("*.png"))) if illustration else 0)
                                     + len(list(native.glob("*/*.png"))),
                    "sketches": len(list(sketches.glob("*.png"))) if sketches else 0,
                })
        return result

    @app.post("/api/v1/detections", response_model=Detection, status_code=201)
    async def create_detection(payload: DetectionCreate) -> Detection:
        result = await service.ingest(payload)
        if result is None:
            raise HTTPException(status_code=409, detail="Duplicate source event")
        return result

    @app.post("/api/v1/compositions/rebuild", response_model=CompositionSummary)
    async def rebuild_composition() -> CompositionSummary:
        return composition_summary(await service.render())

    @app.get("/api/v1/compositions/current", response_model=CompositionSummary)
    async def current_composition() -> CompositionSummary:
        row = store.current_composition()
        if not row:
            row = await service.render()
        return composition_summary(row)

    @app.get("/api/v1/display/current.jpg", dependencies=[Depends(display_guard)])
    async def display_jpeg(request: Request) -> Response:
        row = store.current_composition() or await service.render()
        path = Path(row["path"])
        etag = f'"{row["sha256"]}"'
        if request.headers.get("if-none-match") == etag:
            return Response(status_code=status.HTTP_304_NOT_MODIFIED, headers={"ETag": etag, "X-BirdFrame-Revision": str(row["revision"])})
        return FileResponse(path, media_type="image/jpeg", headers={
            "ETag": etag, "X-BirdFrame-Revision": str(row["revision"]),
            "Cache-Control": "no-cache, must-revalidate",
        })

    @app.get("/api/v1/display/current.json", dependencies=[Depends(display_guard)])
    async def display_json(request: Request) -> dict[str, object]:
        row = store.current_composition() or await service.render()
        base = str(request.base_url).rstrip("/")
        # The display endpoint remains stable for TVs and other integrations,
        # while the revision query gives browsers a new cache key after rebuilds.
        return composition_summary(row).model_dump(mode="json") | {"image_url": f"{base}/api/v1/display/current.jpg?revision={row['revision']}"}

    @app.get("/api/v1/display/events", dependencies=[Depends(display_guard)])
    async def display_events() -> StreamingResponse:
        queue: asyncio.Queue[int] = asyncio.Queue()
        service.events.add(queue)
        async def stream() -> AsyncIterator[str]:
            try:
                current = store.current_composition()
                if current:
                    yield f"event: composition\ndata: {{\"revision\":{current['revision']}}}\n\n"
                while True:
                    revision = await queue.get()
                    yield f"event: composition\ndata: {{\"revision\":{revision}}}\n\n"
            finally:
                service.events.discard(queue)
        return StreamingResponse(stream(), media_type="text/event-stream", headers={"Cache-Control": "no-cache"})

    @app.get("/api/v1/jobs")
    async def jobs() -> list[dict[str, object]]:
        return store.jobs()

    @app.get("/api/v1/logs")
    async def logs(limit: int = 100, offset: int | None = None) -> list[dict[str, object]] | dict[str, object]:
        page_size = max(1, min(limit, 100))
        page_offset = max(0, offset or 0)
        items, total = store.logs(page_size, page_offset)
        # Keep the original list response for small integrations that already
        # consume /logs. The new web pane requests offset=0 and receives page
        # metadata for navigation.
        if offset is None:
            return items
        return {"items": items, "total": total, "limit": page_size, "offset": page_offset}

    @app.post("/api/v1/sources/test")
    async def test_source(payload: SourceTestRequest) -> dict[str, object]:
        try:
            if payload.source == "birdweather":
                token = payload.token or store.secret("birdweather_token")
                if not token:
                    raise HTTPException(status_code=400, detail="Enter a BirdWeather station token")
                client = BirdWeatherClient(token)
            elif payload.source == "birdweather_public":
                station_id = payload.station_id or store.get_settings().birdweather_public_station_id
                if not station_id:
                    raise HTTPException(status_code=400, detail="Enter a public BirdWeather station ID")
                client = PublicBirdWeatherClient(station_id)
            else:
                settings = store.get_settings()
                endpoint = payload.url or settings.birdnet_go_url
                service.log("info", f"BirdNET-Go API connection test started: {safe_provider_endpoint(endpoint)}")
                client = BirdNETGoClient(endpoint)
            health = await client.health()
            if health.available and payload.source == "birdnet_go":
                stream_health = await client.stream_health()
                if not stream_health.available:
                    health = stream_health
                else:
                    health = Health(True, f"{health.detail or 'active'}; {stream_health.detail}")
            await client.aclose()
            if payload.source == "birdnet_go":
                level = "info" if health.available else "warning"
                outcome = "succeeded" if health.available else "failed"
                detail = safe_provider_detail(health.detail)
                service.log(level, f"BirdNET-Go API connection test {outcome}: {detail}")
            return {"available": health.available, "detail": health.detail}
        except AdapterError as exc:
            if payload.source == "birdnet_go":
                service.log("error", f"BirdNET-Go API connection test failed: {safe_provider_detail(exc)}")
            return {"available": False, "detail": str(exc)}

    @app.get("/api/v1/art/occurrences")
    async def occurrences() -> list[dict[str, object]]:
        settings = store.get_settings()
        # BirdWeather history is the zero-extra-dependency provider.  Scores are
        # intentionally labelled frequency rather than ecological probability.
        items = group_detections(store.recent_detections(24 * 365, limit=5000, min_confidence=settings.confidence_threshold))
        maximum = max((item.count for item in items), default=1)
        return [{"common_name": item.common_name, "scientific_name": item.scientific_name,
                 "score": item.count / maximum, "score_label": "station_frequency", "detections": item.count,
                 "has_artwork": species_has_asset(store.art_dir, item, settings.pack_selection, settings.asset_variant)}
                for item in items if item.count / maximum >= settings.occurrence_threshold][:settings.occurrence_max_species]

    @app.get("/api/v1/art/packages/catalog")
    async def package_catalog() -> list[dict[str, object]]:
        url = store.get_settings().package_catalog_url
        if not url:
            return []
        try:
            return await fetch_catalog(url)
        except PackageError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @app.get("/api/v1/art/avianvisitors/catalog")
    async def avianvisitors_catalog() -> list[dict[str, object]]:
        try:
            entries = await fetch_avianvisitors_catalog()
        except PackageError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        return [{
            "id": item["id"],
            "target_id": item["target_id"],
            "version": item["version"],
            "name": item["name"],
            "description": item["description"],
            "creator": item["creator"],
            "source": item["source"],
            "coverage": item["coverage"]["label"],
            "style": item["style"]["name"],
            "species_count": item["species_count"] or None,
            "license": item["license"],
        } for item in entries]

    @app.post("/api/v1/art/avianvisitors/install", status_code=202)
    async def avianvisitors_install(payload: AvianVisitorsInstallRequest) -> dict[str, int]:
        job_id = store.create_job("package_avianvisitors_install", {"bundle_id": payload.id})
        async def install() -> None:
            store.update_job(job_id, status="running")
            service.log("info", f"AvianVisitors bundle install job {job_id} started: {payload.id}")
            last_report = 0.0
            def report(fraction: float, phase: str) -> None:
                nonlocal last_report
                now = time.monotonic()
                if fraction < 1.0 and now - last_report < 0.5:
                    return
                last_report = now
                store.update_job(job_id, status="running", result={"phase": phase, "progress": round(fraction, 3)})
            try:
                result = await install_avianvisitors_bundle(payload.id, store.art_dir / "packages", progress=report)
                store.update_job(job_id, status="completed", result={**result, "phase": "done", "progress": 1.0})
                service.log("info", f"AvianVisitors bundle install job {job_id} completed: {payload.id}")
                await service.render()
            except (PackageError, OSError) as exc:
                store.update_job(job_id, status="failed", error=str(exc))
                service.log("error", f"AvianVisitors bundle install job {job_id} failed: {exc}")
        asyncio.create_task(install())
        return {"id": job_id}

    @app.post("/api/v1/art/packages/install", status_code=202)
    async def package_install(payload: PackageInstallRequest) -> dict[str, int]:
        url = store.get_settings().package_catalog_url
        if not url:
            raise HTTPException(status_code=400, detail="Configure an artwork package catalog URL first")
        try:
            entries = await fetch_catalog(url)
        except PackageError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        entry = next((item for item in entries if item["id"] == payload.package_id), None)
        if not entry:
            raise HTTPException(status_code=404, detail="Package was not found in the configured catalog")
        job_id = store.create_job("package_install", {"package_id": payload.package_id})
        async def install() -> None:
            store.update_job(job_id, status="running")
            service.log("info", f"Package install job {job_id} started: {payload.package_id}")
            last_report = 0.0
            def report(fraction: float, phase: str) -> None:
                nonlocal last_report
                now = time.monotonic()
                if fraction < 1.0 and now - last_report < 0.5:
                    return
                last_report = now
                store.update_job(job_id, status="running", result={"phase": phase, "progress": round(fraction, 3)})
            try:
                result = await install_package(entry, store.art_dir / "packages", progress=report)
                store.update_job(job_id, status="completed", result={**result, "phase": "done", "progress": 1.0})
                service.log("info", f"Package install job {job_id} completed: {payload.package_id}")
                await service.render()
            except PackageError as exc:
                store.update_job(job_id, status="failed", error=str(exc))
                service.log("error", f"Package install job {job_id} failed: {exc}")
        asyncio.create_task(install())
        return {"id": job_id}

    @app.post("/api/v1/art/packages/upload", status_code=202)
    async def package_upload(request: Request) -> dict[str, int]:
        """Queue a local ZIP package for safe installation.

        The browser sends the ZIP as the raw request body. This avoids requiring
        a multipart parser in the small Docker image.
        """
        filename = Path(request.headers.get("x-birdframe-filename", "package.zip")).name
        package_id = Path(filename).stem.lower()
        if not filename.lower().endswith(".zip") or not SAFE_ID.fullmatch(package_id):
            raise HTTPException(status_code=422, detail="ZIP filename must become a safe package id")
        temporary = Path(tempfile.mkdtemp(prefix="birdframe-upload-"))
        archive = temporary / "package.zip"
        content_length = request.headers.get("content-length")
        if content_length and content_length.isdigit() and int(content_length) > MAX_ARCHIVE_BYTES:
            shutil.rmtree(temporary, ignore_errors=True)
            raise HTTPException(status_code=413, detail="Package archive exceeds the 1 GB limit")
        body = await request.body()
        written = len(body)
        try:
            with archive.open("wb") as output:
                if written > MAX_ARCHIVE_BYTES:
                    raise HTTPException(status_code=413, detail="Package archive exceeds the 1 GB limit")
                output.write(body)
        except HTTPException:
            shutil.rmtree(temporary, ignore_errors=True)
            raise
        job_id = store.create_job("package_upload", {"package_id": package_id, "filename": filename})
        async def install() -> None:
            store.update_job(job_id, status="running")
            service.log("info", f"Package upload install job {job_id} started: {package_id}")
            last_report = 0.0
            def report(fraction: float, phase: str) -> None:
                nonlocal last_report
                now = time.monotonic()
                if fraction < 1.0 and now - last_report < 0.5:
                    return
                last_report = now
                store.update_job(job_id, status="running", result={"phase": phase, "progress": round(fraction, 3)})
            try:
                result = install_archive(archive, package_id, store.art_dir / "packages", progress=report)
                store.update_job(job_id, status="completed", result={**result, "phase": "done", "progress": 1.0})
                service.log("info", f"Package upload install job {job_id} completed: {package_id}")
                await service.render()
            except (PackageError, OSError) as exc:
                store.update_job(job_id, status="failed", error=str(exc))
                service.log("error", f"Package upload install job {job_id} failed: {exc}")
            finally:
                shutil.rmtree(temporary, ignore_errors=True)
        asyncio.create_task(install())
        return {"id": job_id}

    @app.post("/api/v1/art/packages/install-url", status_code=202)
    async def package_install_url(payload: PackageUrlInstallRequest) -> dict[str, int]:
        """Queue installation from a direct HTTPS ZIP URL."""
        from urllib.parse import urlparse
        parsed = urlparse(payload.url)
        package_id = payload.package_id or Path(parsed.path).stem.lower()
        if parsed.scheme != "https" or not parsed.netloc or not SAFE_ID.fullmatch(package_id):
            raise HTTPException(status_code=422, detail="Use an HTTPS ZIP URL and a safe package id")
        job_id = store.create_job("package_url_install", {"package_id": package_id, "url": payload.url})
        async def install() -> None:
            store.update_job(job_id, status="running")
            service.log("info", f"Package URL install job {job_id} started: {package_id}")
            last_report = 0.0
            def report(fraction: float, phase: str) -> None:
                nonlocal last_report
                now = time.monotonic()
                if fraction < 1.0 and now - last_report < 0.5:
                    return
                last_report = now
                store.update_job(job_id, status="running", result={"phase": phase, "progress": round(fraction, 3)})
            try:
                result = await install_package_url(payload.url, package_id, store.art_dir / "packages", progress=report)
                store.update_job(job_id, status="completed", result={**result, "phase": "done", "progress": 1.0})
                service.log("info", f"Package URL install job {job_id} completed: {package_id}")
                await service.render()
            except (PackageError, OSError) as exc:
                store.update_job(job_id, status="failed", error=str(exc))
                service.log("error", f"Package URL install job {job_id} failed: {exc}")
        asyncio.create_task(install())
        return {"id": job_id}

    @app.get("/api/v1/art/prompts")
    def generation_prompts() -> list[dict[str, str]]:
        return [{"id": key, "name": name, "direction": direction}
                for key, (name, direction) in GENERATION_PROMPTS.items()]

    @app.post("/api/v1/art/generate", status_code=202)
    async def generate_art(payload: JobRequest) -> dict[str, int]:
        job_id = store.create_job("art_generation", payload.model_dump())
        asyncio.create_task(service.generate_assets(job_id, payload))
        return {"id": job_id}

    @app.get("/api/v1/openrouter/models")
    async def openrouter_models() -> list[dict[str, object]]:
        key = store.secret("openrouter_api_key")
        if not key:
            raise HTTPException(status_code=400, detail="Configure an OpenRouter API key first")
        client = OpenRouterClient(key)
        try:
            return [{"id": item.id, "name": item.name, "description": item.description,
                     "pricing": item.pricing, "supported_parameters": item.supported_parameters} for item in await client.image_models()]
        finally:
            await client.aclose()

    @app.post("/api/v1/tv/push", status_code=202)
    async def push_tv() -> dict[str, int]:
        """Queue a TV push as a background job so the web UI never blocks on it."""
        settings = store.get_settings()
        if not settings.tv_host:
            raise HTTPException(status_code=400, detail="Configure a Samsung TV host first")
        row = store.current_composition() or await service.render()
        job_id = store.create_job("tv_push", {"revision": row["revision"]})

        async def run_push() -> None:
            store.update_job(job_id, status="running")
            service.log("info", f"TV push job {job_id} started for revision {row['revision']}")
            try:
                result = await service.push_to_tv(row)
                store.update_job(job_id, status="completed", result=result)
                service.log("info", f"TV push job {job_id} completed for revision {row['revision']}")
            except Exception as exc:
                store.update_job(job_id, status="failed", error=str(exc))
                service.log("error", f"TV push job {job_id} failed: {exc}")

        asyncio.create_task(run_push())
        return {"id": job_id}

    static = frontend_directory()
    if static.exists():
        app.mount("/assets", StaticFiles(directory=static / "assets"), name="assets")
        @app.get("/{path:path}", include_in_schema=False)
        async def frontend(path: str) -> Response:
            target = static / path
            if path and target.is_file():
                return FileResponse(target)
            return FileResponse(static / "index.html")
    else:
        @app.get("/", include_in_schema=False)
        async def placeholder() -> JSONResponse:
            return JSONResponse({"name": "BirdFrame", "message": "Frontend build is not present yet", "docs": "/docs"})
    return app


app = create_app()
