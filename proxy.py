"""
Busradar DE — FastAPI Backend Proxy

Proxies requests to the HAFAS mgate.exe API, adding input validation,
rate limiting, caching, and security headers.

This module orchestrates: route registration, app/lifespan setup, security
middleware, and the version/service-worker plumbing. Helpers live in:

* audit.py       — rate-limited audit logging
* hafas.py       — HAFAS endpoint client + circuit breaker
* caches.py      — single-slot + per-endpoint caches and singleflight
* sse_handler.py — SSE stream handler + sidecar POST endpoints
"""

from __future__ import annotations

import asyncio
import logging
import math
import os
import re
import shutil
import subprocess
import time
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from enum import Enum
from pathlib import Path
from typing import Any, cast

import httpx
from fastapi import FastAPI, Query, Request
from fastapi.responses import JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator
from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint

import busradar_config
import fanout
import steig
import stop_hierarchy

# Re-export submodule symbols so tests can keep using `from proxy import X`.
from audit import (  # noqa: F401
    AUDIT_LOG_MAX_KEYS,
    _audit,
    _audit_log_last,
)
from caches import (  # noqa: F401
    _JOURNEY_CACHE_TTL,
    _LINE_SEARCH_CACHE_TTL,
    _STATIONBOARD_CACHE_TTL,
    CACHE_TTL,
    STOPS_CACHE_TTL,
    _Cache,
    _inflight,
    _inflight_journey,
    _inflight_stationboard,
    _journey_cache,
    _journey_cache_lock,
    _line_search_cache,
    _stationboard_cache,
    _stationboard_cache_lock,
    cache,
    cached_singleflight,
    stops_cache,
)
from hafas import (  # noqa: F401
    AUTH_AID,
    CIRCUIT_BREAKER_COOLDOWN,
    CLIENT_ID,
    CLIENT_NAME,
    CLIENT_VERSION,
    EXT,
    HAFAS_ENDPOINT,
    JID_PATTERN,
    LID_PATTERN,
    MAX_CONSECUTIVE_FAILURES,
    UPSTREAM_TIMEOUT,
    VER,
    _build_hafas_envelope,
    _CircuitBreaker,
    _hafas_call_via_app,
    breaker,
    extract_platform,
    lid_is_safe,
)
from sse_handler import (  # noqa: F401
    ALLOWED_ORIGINS,
    SSE_BODY_LIMIT,
    SSE_COOKIE_NAME,
    SSE_COOKIE_PATH,
    SSE_COOKIE_SECURE,
    SSE_KEEPALIVE_MAX,
    SSE_KEEPALIVE_MIN,
    SSE_PROTOCOL_VERSION,
    SSE_SLOW_YIELD_THRESHOLD_S,
    SelectPayload,
    ViewportPayload,
    _check_origin,
    _client_ip,
    _dedup_vehicles,
    _err_response,
    _fetch_for_selection,
    _fetch_journey_for_subscriber,
    _fetch_stationboard_for_subscriber,
    _fetch_vehicles_for_viewport,
    _format_keepalive,
    _format_sse,
    _lookup_subscriber,
    _noop_async,
    _post_rate_check,
    _post_rate_check_ip,
    _post_rate_per_ip,
    _rate_check_request,
    _read_body_with_limit,
    client_activity,
    feed_health_snapshot,
    handle_refresh,
    handle_select,
    handle_sse_stream,
    handle_trains,
    handle_viewport,
    steig_warm_loop,
    tag_board_result,
)
from tick import (
    _SSE_PUSH_ENABLED,
    _TICK_ENABLED,
    TICK_MAX_AGE,
    TickTracker,
    sse_push_loop,
    tick_calibrator,
)

_VERSION_RE = re.compile(r"^[A-Za-z0-9._+\-]{1,64}$")
_VERSION_FILE_MAX = 256


def _sanitize_version(raw: str) -> str | None:
    """Strip + validate version string. Reject control chars, oversize, exotic alphabets."""
    v = raw.strip()
    if not v or len(v) > 64:
        return None
    return v if _VERSION_RE.match(v) else None


def _read_version() -> str:
    """Resolve app version. Prefers VERSION file (set by RPM build), falls back
    to `git describe` for local dev, "unknown" if neither yields a valid string.

    Output is regex-validated (alphanumeric + `._+-`, max 64 chars) so that any
    upstream tag content reaching `/api/health` stays a safe JSON literal."""
    here = Path(__file__).resolve().parent
    vfile = here / "VERSION"
    if vfile.exists():
        try:
            raw = vfile.read_bytes()[:_VERSION_FILE_MAX].decode("utf-8", errors="replace")
            v = _sanitize_version(raw)
            if v:
                return v
        except OSError:
            pass
    git_bin = shutil.which("git")
    if git_bin:
        try:
            # git_bin is from shutil.which (trusted PATH lookup) and every argv
            # entry is a fixed literal — no untrusted input reaches the process.
            r = subprocess.run(  # noqa: S603  # nosec B603
                [
                    git_bin,
                    "-c",
                    "core.fsmonitor=",
                    "-c",
                    "core.sshCommand=",
                    "-c",
                    "core.pager=",
                    "-c",
                    "protocol.allow=never",
                    "describe",
                    "--tags",
                    "--always",
                    "--dirty",
                ],
                cwd=here,
                capture_output=True,
                timeout=2,
                check=False,
                env={"PATH": "/usr/bin:/bin", "HOME": "/nonexistent", "LC_ALL": "C"},
            )
            if r.returncode == 0:
                raw = r.stdout.decode("utf-8", errors="replace")
                v = _sanitize_version(raw)
                if v:
                    return v
        except (subprocess.SubprocessError, OSError, ValueError):
            pass
    return "unknown"


_VERSION = _read_version()

logging.basicConfig(
    format='{"time":"%(asctime)s","level":"%(levelname)s","tag":"%(name)s","msg":"%(message)s"}',
    level=logging.INFO,
)
log = logging.getLogger("busradar")


tick_tracker = TickTracker()


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncGenerator[None, None]:
    # Init-order guard: tick.py imports fanout and calls fanout.fire_tick()
    # from tick_calibrator. If fanout's module-level state was somehow not
    # set up before that fires, fail loud rather than silently miss ticks.
    if not hasattr(fanout, "tick_condition") or not hasattr(fanout, "registry"):
        raise RuntimeError("fanout module not initialized before lifespan")
    # Single-worker assumption for the SubscriberRegistry: each uvicorn worker
    # has its own in-memory registry. With N workers the connected-clients
    # count would appear divided by N and viewport-POST cookies could route
    # to the wrong worker. The SSE migration plan documents this as the
    # explicit out-of-scope limit; revisit if multi-worker is needed.
    try:
        wc = int(os.environ.get("WEB_CONCURRENCY", "1"))
        if wc > 1:
            log.warning("WEB_CONCURRENCY=%d > 1 — connected-clients counter is per-worker only", wc)
    except (ValueError, TypeError):
        pass

    app.state.client = httpx.AsyncClient(
        timeout=UPSTREAM_TIMEOUT,
        limits=httpx.Limits(max_connections=10, max_keepalive_connections=5),
        headers={"Content-Type": "application/json", "User-Agent": "BusradarDE/1.0"},
    )
    log.info("httpx client started")

    from stops_builder import is_stops_cache_stale, load_stops_cache

    cached = load_stops_cache()
    stale = is_stops_cache_stale(cached)
    skip_rebuild = os.environ.get("BUSRADAR_SKIP_STOPS_REBUILD") == "1"
    # Initialise the rebuild-in-progress flag before any background task
    # can flip it. /api/health reads this so operators can tell whether a
    # multi-minute HAFAS-fanout rebuild is currently consuming the server.
    app.state.stops_rebuilding = False

    # All long-lived background tasks are tracked so the lifespan cancels
    # them cleanly on shutdown. Untracked tasks otherwise ran past
    # app.state.client.aclose() and logged "client closed" tracebacks.
    background_tasks: list[asyncio.Task[None]] = []

    if skip_rebuild:
        log.warning("BUSRADAR_SKIP_STOPS_REBUILD=1 set — skipping startup stops rebuild")
    if cached:
        app.state.stops_data = cached
        log.info("Stops cache loaded: %d stops (stale=%s)", cached["count"], stale)
        if stale and not skip_rebuild:
            log.info("Stops cache is stale, refreshing in background")
            background_tasks.append(asyncio.create_task(_build_stops_on_startup(app)))
    else:
        log.info("Stops cache missing or unreadable, building in background...")
        app.state.stops_data = {"stops": [], "count": 0}
        if not skip_rebuild:
            background_tasks.append(asyncio.create_task(_build_stops_on_startup(app)))

    background_tasks.append(asyncio.create_task(schedule_weekly_rebuild_wrapper(app)))

    # Keep the Steig cache warm so a multi-Steig board (Walldorf-Drehscheibe) is
    # platform-filtered immediately on open instead of after a cold backfill.
    # Gated on the same flag as the stops rebuild so tests/e2e stay HAFAS-free.
    if not skip_rebuild:
        background_tasks.append(asyncio.create_task(steig_warm_loop(app)))

    if _TICK_ENABLED:
        background_tasks.append(
            asyncio.create_task(
                tick_calibrator(
                    app,
                    breaker,
                    tick_tracker,
                    client_activity,
                    HAFAS_ENDPOINT,
                    _build_hafas_envelope,
                )
            )
        )
    if _SSE_PUSH_ENABLED:
        background_tasks.append(asyncio.create_task(sse_push_loop(client_activity, tick_tracker)))

    yield

    # Cancel in reverse creation order: push loop first (so it stops
    # broadcasting), then calibrator, then rebuild tasks. Errors are
    # logged separately from CancelledError so a real shutdown bug is
    # visible in the journal rather than swallowed. Each await is
    # timeout-bounded so a task that ignores cancel (rare, but a
    # transactional_update or slow HAFAS response can hold it) can't
    # brick uvicorn's grace-period shutdown.
    for _t in reversed(background_tasks):
        _t.cancel()
        try:
            await asyncio.wait_for(_t, timeout=5.0)
        except asyncio.CancelledError:
            pass
        except TimeoutError:
            log.warning("[lifespan] background task did not cancel within 5s")
        except Exception:
            log.exception("[lifespan] background task raised during shutdown")
    await app.state.client.aclose()
    log.info("httpx client closed")


async def _build_stops_on_startup(app: FastAPI) -> None:
    import time as _t

    from stops_builder import build_stops_cache

    app.state.stops_rebuilding = True
    t0 = _t.time()
    try:
        data = await build_stops_cache()
        app.state.stops_data = data
        log.info(
            "Startup stops build complete: %d stops in %.0fs",
            cast("dict[str, Any]", data).get("count", 0),
            _t.time() - t0,
        )
    except Exception as e:
        log.error("Startup stops build failed after %.0fs: %s", _t.time() - t0, e)
    finally:
        app.state.stops_rebuilding = False


async def schedule_weekly_rebuild_wrapper(app: FastAPI) -> None:
    import time as _t

    from stops_builder import build_stops_cache, next_rebuild_time

    while True:
        from datetime import datetime

        now = datetime.now()
        next_run = next_rebuild_time(now)
        wait_seconds = (next_run - now).total_seconds()
        log.info("Next stops rebuild at %s", next_run.strftime("%Y-%m-%d %H:%M"))
        await asyncio.sleep(wait_seconds)
        app.state.stops_rebuilding = True
        t0 = _t.time()
        try:
            data = await build_stops_cache()
            app.state.stops_data = data
            log.info(
                "Weekly stops rebuild complete: %d stops in %.0fs",
                cast("dict[str, Any]", data).get("count", 0),
                _t.time() - t0,
            )
        except Exception as e:
            log.error("Weekly stops rebuild failed after %.0fs: %s", _t.time() - t0, e)
        finally:
            app.state.stops_rebuilding = False


app = FastAPI(title="Busradar DE", lifespan=lifespan)


@app.exception_handler(Exception)
async def _sanitized_exception_handler(request: Request, exc: Exception) -> JSONResponse:
    """Generic catch-all. Logs the traceback server-side but never returns
    it to the client (SEC-236, no information disclosure). Validation
    errors and HTTPException still get FastAPI's normal handling — this
    only wraps unhandled exceptions from handlers."""
    log.error(
        "[handler] unhandled exception in %s %s",
        request.method,
        request.url.path,
        exc_info=exc,
    )
    return JSONResponse(status_code=500, content={"error": "internal"})


class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        response = await call_next(request)
        # nginx (the edge) is the single wire emitter of these three: it strips
        # the app's copy via proxy_hide_header and re-adds its own, so responses
        # carry exactly one of each (a duplicate "X-Frame-Options: DENY, DENY" is
        # malformed and some browsers ignore it). The app still sets them so it
        # self-protects if ever run without nginx. Service-Worker-Allowed is the
        # inverse case: app-only, because duplicating it (nginx + app) yields the
        # combined scope "/, /" that breaks Firefox service-worker registration.
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        response.headers["Permissions-Policy"] = "geolocation=(self)"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; "
            "script-src 'self' 'sha256-awVWMbWgk3dxKQpOaRlevanDj2peBlVkB83wOZKxfk4='; "
            # Explicit worker-src so the service worker registration doesn't
            # depend on the worker-src → script-src fallback. The fallback
            # *should* allow a same-origin SW (script-src has 'self'), but
            # some Firefox setups reject registration ("operation is
            # insecure") when worker-src is only inherited; being explicit
            # removes the ambiguity. 'self' = same-origin /sw.js only.
            "worker-src 'self'; "
            "style-src 'self' 'unsafe-inline'; "
            "img-src 'self' https://*.basemaps.cartocdn.com "
            "https://tile.openstreetmap.org https://*.tile.openstreetmap.org data:; "
            "connect-src 'self'; "
            "font-src 'self'; "
            "base-uri 'self'; "
            "object-src 'none'; "
            "frame-ancestors 'none'"
        )
        return response


app.add_middleware(SecurityHeadersMiddleware)


def _hafas_time_to_min(t: str) -> int:
    """Minutes-of-day for a HAFAS time. Times are normally "HHMMSS"; a day
    offset prefixes extra digits ("1HHMMSS" = next day). Mirrors the client's
    parseHafasTimeToMin so a delayed real time that crosses midnight reads as
    +N rather than being mis-parsed into a huge delay (the +66-at-midnight bug).
    """
    offset = 0
    if len(t) > 6:
        offset = int(t[: len(t) - 6])
        t = t[len(t) - 6 :]
    return (int(t[:2]) + offset * 24) * 60 + int(t[2:4])


def _calc_delay(stop: dict[str, Any]) -> int | None:
    for prefix in ("d", "a"):
        time_s = stop.get(f"{prefix}TimeS")
        time_r = stop.get(f"{prefix}TimeR")
        if time_s and time_r:
            try:
                plan_min = _hafas_time_to_min(time_s)
                real_min = _hafas_time_to_min(time_r)
                delay = real_min - plan_min
                # Fallback for HAFAS returning a next-day time WITHOUT the
                # offset prefix (bare "0001..."); the offset handling above
                # covers the prefixed case.
                if delay < -720:
                    delay += 1440
                elif delay > 720:
                    delay -= 1440
                return delay
            except (ValueError, IndexError):
                return None
    return None


def _flatten_vehicles(res: dict[str, Any]) -> list[dict[str, Any]]:
    common = res.get("common", {})
    prod_l = common.get("prodL", [])
    loc_l = common.get("locL", [])
    jny_l = res.get("jnyL", [])

    vehicles = []
    for j in jny_l:
        pos = j.get("pos")
        if not pos or pos.get("x") == 0 or pos.get("y") == 0:
            continue

        prod_idx = j.get("prodX", -1)
        prod = prod_l[prod_idx] if 0 <= prod_idx < len(prod_l) else {}

        stop_l = j.get("stopL", [])
        delay = None
        for s in stop_l:
            d = _calc_delay(s)
            if d is not None:
                delay = d

        next_stops = []
        for s in stop_l:
            loc_idx = s.get("locX", -1)
            loc = loc_l[loc_idx] if 0 <= loc_idx < len(loc_l) else {}
            gids = list(loc.get("gidL") or [])
            if not gids:
                gids = stop_hierarchy.gids_from_lid(str(loc.get("lid") or ""))
            platform = extract_platform(gids)
            parent_id, platform_id, parsed_platform = stop_hierarchy.parse_dhid(gids)
            if not platform:
                platform = parsed_platform
            mode = stop_hierarchy.classify_mode(gids, "", frozenset())
            next_stops.append(
                {
                    "name": loc.get("name", "?"),
                    "lid": loc.get("lid", ""),
                    "lat": loc.get("crd", {}).get("y", 0) / 1_000_000,
                    "lon": loc.get("crd", {}).get("x", 0) / 1_000_000,
                    "extId": loc.get("extId", ""),
                    "platform": platform,
                    "parent_id": parent_id,
                    "platform_id": platform_id,
                    "mode": mode,
                    "dTimeS": s.get("dTimeS"),
                    "dTimeR": s.get("dTimeR"),
                    "aTimeS": s.get("aTimeS"),
                    "aTimeR": s.get("aTimeR"),
                    "dProgType": s.get("dProgType"),
                }
            )

        vehicles.append(
            {
                "jid": j.get("jid", ""),
                "line": prod.get("nameS", prod.get("name", "?")),
                "lineFull": prod.get("name", "?"),
                "direction": j.get("dirTxt", "?"),
                "lat": pos.get("y", 0) / 1_000_000,
                "lon": pos.get("x", 0) / 1_000_000,
                "delay": delay,
                "dirGeo": j.get("dirGeo"),
                "progress": j.get("proc"),
                "stops": next_stops,
            }
        )

    return vehicles


def _parse_stop_sources(raw: str | None) -> set[str] | None:
    if raw is None:
        return None
    return {part.strip() for part in raw.split(",") if part.strip()}


def _source_bbox_area(src: dict[str, Any]) -> float:
    bbox = busradar_config.source_bbox(src)
    if bbox is None:
        return float("inf")
    return (bbox[2] - bbox[0]) * (bbox[3] - bbox[1])


def _stop_source_priority() -> dict[str, int]:
    primary = busradar_config.primary_source()
    primary_key = busradar_config.source_key(primary) if primary is not None else ""
    others = sorted(
        (s for s in busradar_config.bus_sources() if busradar_config.source_key(s) != primary_key),
        key=_source_bbox_area,
    )
    keys = [busradar_config.source_key(s) for s in others]
    if primary_key:
        keys.insert(0, primary_key)
    return {key: i for i, key in enumerate(keys)}


def _train_source_ids() -> frozenset[str]:
    return frozenset(
        busradar_config.source_key(src)
        for src in busradar_config.hafas_sources()
        if busradar_config.is_train_source(src)
    )


def _group_stops(
    stops: list[dict[str, Any]],
    allowed_sources: set[str] | None,
    allowed_modes: set[str] | None,
) -> list[dict[str, Any]]:
    return stop_hierarchy.group_stops(
        stops,
        allowed_sources=allowed_sources,
        allowed_modes=allowed_modes,
        priority=_stop_source_priority(),
        train_source_ids=_train_source_ids(),
    )


@app.get("/api/stops")
async def get_stops(
    request: Request,
    lat: float = Query(default=49.2944, ge=47.0, le=55.0),
    lon: float = Query(default=8.6434, ge=5.0, le=16.0),
    radius: int = Query(default=5000, ge=100, le=20000),
    sources: str | None = Query(default=None, max_length=500),
    modes: str | None = Query(default=None, max_length=100),
) -> dict[str, Any]:
    stops_data = request.app.state.stops_data
    all_stops = stops_data.get("stops", [])

    filtered = []
    for s in all_stops:
        dlat = (s["lat"] - lat) * 111000
        dlon = (s["lon"] - lon) * 111000 * math.cos(math.radians(lat))
        dist = math.sqrt(dlat * dlat + dlon * dlon)
        if dist <= radius:
            filtered.append(s)
    filtered = _group_stops(filtered, _parse_stop_sources(sources), _parse_stop_sources(modes))

    return {
        "stops": filtered,
        "count": len(filtered),
        "builtAt": stops_data.get("built_at"),
    }


@app.get("/api/search")
async def search_stops(
    request: Request,
    q: str = Query(min_length=2, max_length=100),
    lat: float = Query(default=None),
    lon: float = Query(default=None),
    sources: str | None = Query(default=None, max_length=500),
    modes: str | None = Query(default=None, max_length=100),
) -> dict[str, Any]:
    query_lower = q.lower()
    query_words = query_lower.split()
    stops_data = getattr(request.app.state, "stops_data", None) or {}
    all_stops = stops_data.get("stops", [])
    allowed_sources = _parse_stop_sources(sources)
    allowed_modes = _parse_stop_sources(modes)
    train_ids = _train_source_ids()

    # Stop-ID search: a pure-digit query (>=2 ASCII digits) is treated as an
    # extId lookup — exact matches first, then prefix matches, with NO coordinate
    # dedupe so an exact ID always surfaces even when a same-named sibling shares
    # its coordinate. Falls through to the name search when no extId matches (a
    # digit string that isn't an extId), since bus-stop names are never digits.
    q_stripped = q.strip()
    if re.fullmatch(r"[0-9]{2,}", q_stripped):
        exact = []
        prefix = []
        for s in all_stops:
            ext_id = str(s.get("extId", ""))
            if ext_id != q_stripped and not ext_id.startswith(q_stripped):
                continue
            if not stop_hierarchy.source_allowed(s, allowed_sources, train_ids):
                continue
            entry = stop_hierarchy.enrich_stop(s, train_ids)
            if not stop_hierarchy.mode_allowed(entry, allowed_modes):
                continue
            if ext_id == q_stripped:
                exact.append(entry)
            else:
                prefix.append(entry)
        id_results = exact + prefix
        if id_results:
            return {"results": id_results[:50], "count": min(len(id_results), 50)}

    results = []
    seen_coords = set()
    for s in all_stops:
        if not stop_hierarchy.source_allowed(s, allowed_sources, train_ids):
            continue
        name_lower = str(s.get("name") or "").lower()
        if not all(w in name_lower for w in query_words):
            continue
        entry = stop_hierarchy.enrich_stop(s, train_ids)
        if not stop_hierarchy.mode_allowed(entry, allowed_modes):
            continue
        coord_key = f"{entry.get('name')}|{entry['lat']}|{entry['lon']}|{entry.get('mode')}"
        if coord_key in seen_coords:
            continue
        seen_coords.add(coord_key)
        results.append(entry)
    results = _group_stops(results, allowed_sources, allowed_modes)

    if lat is not None and lon is not None:
        results.sort(
            key=lambda s: math.sqrt(
                ((s["lat"] - lat) * 111) ** 2 + ((s["lon"] - lon) * 111 * 0.65) ** 2
            )
        )

    return {"results": results[:50], "count": min(len(results), 50)}


class JourneyRequest(BaseModel):
    jid: str = Field(max_length=300)

    @field_validator("jid")
    @classmethod
    def validate_jid(cls, v: str) -> str:
        if not JID_PATTERN.match(v):
            raise ValueError("Invalid journey ID format")
        return v


@app.post("/api/journey", response_model=None)
async def get_journey(request: Request, body: JourneyRequest) -> dict[str, Any] | JSONResponse:
    # Per-IP rate-limit so the unauthenticated POST surface can't be flooded.
    # Opt-in burst 10/s per IP (canonicalized) — matches SSE sidecar gates.
    if not _rate_check_request(request, sub=None):
        return JSONResponse(
            status_code=429,
            content={"error": "rate_limit", "scope": "ip"},
            headers={"Retry-After": "1"},
        )
    res = await _fetch_journey_for_subscriber(request.app, body.jid)

    if "error" in res:
        # Opaque client-facing reason — same shape as the SSE path. Internal
        # taxonomy (`upstream_unavailable`, `upstream_timeout`, etc.) stays in
        # logs but never reaches the wire.
        return JSONResponse(status_code=502, content={"error": "upstream"})

    return res


class BoardType(str, Enum):
    DEP = "DEP"
    ARR = "ARR"


class StationBoardRequest(BaseModel):
    lid: str = Field(max_length=200)
    type: BoardType = BoardType.DEP
    # Window must match the SSE-side StationSelection constraint (60..1440,
    # multiples of 60) so the two interfaces can't pollute their shared
    # _stationboard_cache with keys the other side will never reuse.
    dur: int = Field(default=60, ge=60, le=1440)
    source: str | None = Field(default=None, max_length=64)
    # extra="ignore" is Pydantic's default: a stale client still sending the
    # removed auto_expand/min_results/ext_id fields is accepted, the extras
    # ignored — no 422 during a rolling deploy.

    @field_validator("dur")
    @classmethod
    def _dur_must_be_multiple_of_60(cls, v: int) -> int:
        if v % 60 != 0:
            raise ValueError("dur must be a multiple of 60")
        return v

    @field_validator("lid")
    @classmethod
    def validate_lid(cls, v: str) -> str:
        if not lid_is_safe(v):
            raise ValueError("Invalid location ID format")
        return v


@app.post("/api/stationboard", response_model=None)
async def get_stationboard(
    request: Request, body: StationBoardRequest
) -> dict[str, Any] | JSONResponse:
    if not _rate_check_request(request, sub=None):
        return JSONResponse(
            status_code=429,
            content={"error": "rate_limit", "scope": "ip"},
            headers={"Retry-After": "1"},
        )

    res = await _fetch_stationboard_for_subscriber(
        request.app, body.lid, body.type.value, body.dur, body.source
    )

    if "error" in res:
        return JSONResponse(status_code=502, content={"error": "upstream"})

    # Tag Steig-family DEP boards so the client's FIRST (REST) render is already
    # platform-filtered when the cache is warm — no waiting for an SSE tick.
    # Applied on both the cache-hit and fresh paths; a shallow copy, the cached
    # `res` stays untagged. Ordinary stops are returned unchanged.
    return tag_board_result(request.app, body.lid, body.type.value, res)


@app.get("/api/sources")
async def sources() -> dict[str, Any]:
    """Bus providers shown in the client's provider submenu.

    The train source is intentionally absent: it is controlled by the separate
    train-tracking toggle. Neither AIDs nor endpoints are exposed.
    """
    seen: set[str] = set()
    health = {item["id"]: item for item in feed_health_snapshot()}
    out: list[dict[str, Any]] = []
    for src in busradar_config.bus_sources():
        key = str(src.get("id") or "")
        # Without an id there is no stable client-side key; such a source stays
        # always enabled and is not shown in the menu.
        if not key or key in seen:
            continue
        seen.add(key)
        entry: dict[str, Any] = {
            "id": key,
            "label": busradar_config.source_label(src),
        }
        observed = health.get(
            key,
            {"status": "unknown", "lastRealtime": None, "checkedAt": None},
        )
        entry.update(
            {
                "status": observed["status"],
                "lastRealtime": observed["lastRealtime"],
                "checkedAt": observed["checkedAt"],
            }
        )
        out.append(entry)
    return {"sources": out}


@app.get("/api/health")
async def health(request: Request) -> dict[str, Any]:
    ts = tick_tracker.last_tick_ts
    mono_now = time.monotonic()
    result = {
        "status": "ok",
        "version": _VERSION,
        "circuit_breaker": "open" if breaker.is_open else "closed",
        "failures": breaker.failures,
        # True while either the startup or the weekly Sunday 3am stops-cache
        # rebuild is running. The rebuild fans out hundreds of HAFAS
        # calls (~600 grid points + per-stop platform discovery) and
        # takes a few minutes; surfacing it here lets operators tell
        # "live data slow because rebuild in progress" apart from
        # "live data slow because something is wrong".
        "stops_rebuilding": bool(getattr(request.app.state, "stops_rebuilding", False)),
        "stops_count": (getattr(request.app.state, "stops_data", None) or {}).get("count", 0),
        # Whether any HAFAS source is configured (env / EnvironmentFile). False
        # means vehicle data is disabled (fail-closed) — lets operators tell a
        # missing /etc/busradar/busradar.env apart from an upstream outage. Only
        # the count is exposed, never the AID/endpoint.
        "hafas_configured": bool(busradar_config.primary_source()),
        "hafas_sources": len(busradar_config.hafas_sources()),
        # Per-Steig-family resolution stats: a family stuck at resolved==0 while
        # total grows, or a climbing last_resolved_age, warns that the HAFAS
        # JourneyDetails Steig field silently broke.
        "steig": steig.health_snapshot(),
    }
    if _TICK_ENABLED:
        tick_age = (mono_now - ts) if ts else None
        result["tick_known"] = tick_age is not None and tick_age < TICK_MAX_AGE
        result["tick_age_s"] = round(tick_age, 1) if tick_age is not None else None
        result["calibrator_mode"] = "active" if client_activity.is_active() else "idle"
    return result


@app.get("/api/line_search", response_model=None)
async def line_search(
    request: Request,
    q: str = Query(min_length=1, max_length=10),
) -> dict[str, Any] | JSONResponse:
    """Search for active bus lines across all configured sources."""
    if not _rate_check_request(request, sub=None):
        return JSONResponse(
            status_code=429,
            content={"error": "rate_limit", "scope": "ip"},
            headers={"Retry-After": "1"},
        )
    q_lower = q.strip().lower()
    sources = busradar_config.bus_sources()
    primary = busradar_config.primary_source()
    multi_source = len(sources) > 1
    cache_key = (
        "multi:" + ",".join(str(s.get("id") or "") for s in sources) if multi_source else "bw"
    )
    now = time.time()
    cached = _line_search_cache.get(cache_key)
    if cached and (now - cached[0]) < _LINE_SEARCH_CACHE_TTL:
        all_vehicles = cached[1]
    else:
        if multi_source:
            entries = []
            for src in sources:
                req = _line_search_request(src)
                if req is None and src is primary:
                    req = _legacy_line_search_request(src)
                if req is not None:
                    entries.append((src, req))
            results = await asyncio.gather(
                *[
                    _hafas_call_via_app(request.app, "JourneyGeoPos", req, source=src)
                    for src, req in entries
                ]
            )
            vehicles: list[dict[str, Any]] = []
            errors: list[dict[str, Any]] = []
            for (src, _req), res in zip(entries, results, strict=True):
                if "error" in res:
                    errors.append(res)
                    continue
                source_id = str(src.get("id") or "")
                for vehicle in _flatten_vehicles(res):
                    vehicle["source"] = source_id
                    vehicles.append(vehicle)
            if errors and len(errors) == len(results):
                return JSONResponse(status_code=502, content={"error": "upstream"})
            all_vehicles = _dedup_vehicles(vehicles)
        else:
            single_src = sources[0] if sources else None
            single_req = _line_search_request(single_src) if single_src is not None else None
            if single_req is None:
                single_req = _legacy_line_search_request(single_src)
            res = await _hafas_call_via_app(request.app, "JourneyGeoPos", single_req)
            if "error" in res:
                return JSONResponse(status_code=502, content={"error": "upstream"})
            all_vehicles = _flatten_vehicles(res)
        _line_search_cache[cache_key] = (now, all_vehicles)

    matches = []
    seen_jids = set()
    for v in all_vehicles:
        if v["jid"] in seen_jids:
            continue
        line_lower = v["line"].lower()
        if line_lower == q_lower or line_lower.startswith(q_lower):
            matches.append(v)
            seen_jids.add(v["jid"])

    return {"vehicles": matches, "count": len(matches)}


def _legacy_line_search_request(source: dict[str, Any] | None) -> dict[str, Any]:
    return {
        "ring": {"cCrd": {"x": 9_000_000, "y": 48_800_000}, "maxDist": 200_000},
        "perSize": 120,
        "perStep": 10,
        "jnyFltrL": [
            {
                "type": "PROD",
                "mode": "INC",
                "value": busradar_config.source_bus_filter(source or {}),
            }
        ],
        "trainPosMode": "CALC",
    }


def _line_search_request(source: dict[str, Any]) -> dict[str, Any] | None:
    bbox = busradar_config.source_bbox(source)
    if bbox is None:
        return None
    south, west, north, east = bbox
    return {
        "rect": {
            "llCrd": {"x": round(west * 1_000_000), "y": round(south * 1_000_000)},
            "urCrd": {"x": round(east * 1_000_000), "y": round(north * 1_000_000)},
        },
        "perSize": 120,
        "perStep": 10,
        # RMV returns >1000 journeys with this cap; DB-regio endpoints cap at
        # 1000 themselves. If a DB source ever exceeds 1000 active buses, this
        # needs a tiled second query.
        "maxJny": 5000,
        "jnyFltrL": [
            {
                "type": "PROD",
                "mode": "INC",
                "value": busradar_config.source_bus_filter(source),
            }
        ],
        "trainPosMode": "CALC",
    }


# --- Templated static assets ---
# /sw.js and / (index.html) both want the same trick: load a file at
# import time, substitute `__APP_VERSION__` for the deploy version,
# serve the result with no-cache headers, and fall back to a 503 stub
# when the template is unreadable. TemplatedAsset captures that
# pattern so a fourth route (e.g. a versioned manifest.json) is one
# instance, not another copy-pasted route handler.
_SW_PLACEHOLDER = "__APP_VERSION__"


class TemplatedAsset:
    """Hand-served static file with `__APP_VERSION__` substituted at
    import time. Stores the rendered body + the metadata needed to
    answer requests (media type, fallback stub for the 503 path,
    extra response headers like Service-Worker-Allowed).

    The class deliberately doesn't read the file or do the substitution
    lazily — both happen once at construction so request-time work is
    just two attribute reads and a Response constructor. Edit-in-place
    deploys still need a process restart to pick up template changes,
    which matches the existing deploy model (RPM + transactional-update
    + reboot)."""

    def __init__(
        self,
        path: Path,
        version: str,
        media_type: str,
        fallback_body: str,
        extra_headers: dict[str, str] | None = None,
        cache_control: str = "no-cache, no-store, must-revalidate",
        extra_subs: dict[str, str] | None = None,
    ):
        self.path = path
        self.media_type = media_type
        self.fallback_body = fallback_body
        self.extra_headers = extra_headers or {}
        self.cache_control = cache_control
        try:
            self.template = path.read_text(encoding="utf-8")
        except OSError as e:
            log.error("[startup] failed to read %s: %s", path, e)
            self.template = ""
        subs = {_SW_PLACEHOLDER: version or "unknown"}
        if extra_subs:
            subs.update(extra_subs)
        self.rendered = _render_template(self.template, subs)
        if self.template and not self.rendered:
            log.warning("[startup] %s template loaded but render produced empty body", path.name)

    def response(self) -> Response:
        no_cache = "no-cache, no-store, must-revalidate"
        if not self.rendered:
            # A degraded error stub must never be stored or bf-cached: it would
            # pin the failure into the browser. The 200 path may relax caching
            # (see self.cache_control) but the 503 fallback always stays no-store.
            return Response(
                self.fallback_body,
                media_type=self.media_type,
                status_code=503,
                headers={"Cache-Control": no_cache},
            )
        headers = {"Cache-Control": self.cache_control}
        headers.update(self.extra_headers)
        return Response(self.rendered, media_type=self.media_type, headers=headers)


def _render_template(template: str, subs: dict[str, str]) -> str:
    """Substitute one or more `__PLACEHOLDER__` tokens in a template string.
    If the version token would resolve to the literal placeholder (a
    misconfigured VERSION file), refuse and return "" so no invalid body is
    served. A missing value substitutes as empty."""
    if not template:
        return ""
    if subs.get(_SW_PLACEHOLDER) == _SW_PLACEHOLDER:
        # Defensive: a VERSION file that literally contains the placeholder
        # would no-op the substitution and serve invalid output.
        log.error("[startup] _VERSION equals the placeholder; refusing to render")
        return ""
    out = template
    for token, value in subs.items():
        out = out.replace(token, value if value is not None else "")
    return out


def _render_template_version(template: str, version: str) -> str:
    """Back-compat single-token renderer (version only). Falls back to
    "unknown" when version is missing so a misconfigured deploy still
    yields parseable output (the cache simply won't rotate)."""
    return _render_template(template, {_SW_PLACEHOLDER: version or "unknown"})


# Historical name kept as an alias — the existing test surface imports
# `_render_sw` and a churn-only rename gains nothing.
_render_sw = _render_template_version


_STATIC_DIR = Path(__file__).resolve().parent / "static"

_sw_asset = TemplatedAsset(
    path=_STATIC_DIR / "sw.js",
    version=_VERSION,
    media_type="application/javascript",
    fallback_body="// service worker unavailable\n",
    extra_headers={"Service-Worker-Allowed": "/"},
)

_index_asset = TemplatedAsset(
    path=_STATIC_DIR / "index.html",
    version=_VERSION,
    media_type="text/html; charset=utf-8",
    fallback_body="<!doctype html><meta charset=utf-8><title>busradar</title>service unavailable\n",
    # The app shell carries no PII/secrets, so it is intentionally
    # storable-at-rest to unblock the browser back/forward cache. Dropping
    # only no-store (not no-cache) still forces revalidation on every
    # navigation. sw.js keeps the no-store default so a stale worker can
    # never be bf-cached.
    cache_control="no-cache, must-revalidate",
    # The CARTO Basemaps key is injected into a <meta> tag (not an inline
    # script → CSP hash unaffected) and read by the client at runtime to
    # build the tile URLs. Sourced from the env at startup; "" when unset
    # (map falls back / shows the watermark but still works).
    extra_subs={"__CARTO_KEY__": busradar_config.carto_key()},
)

if _VERSION == "unknown":
    log.warning("[startup] _VERSION is 'unknown'; SW cache name will not rotate on deploy")

# Back-compat aliases so existing tests / external callers reading
# _SW_TEMPLATE / _SW_RENDERED / _INDEX_TEMPLATE / _INDEX_RENDERED at
# module load keep working. New code should reach through the asset
# objects directly.
_SW_PATH = _sw_asset.path
_SW_TEMPLATE = _sw_asset.template
_SW_RENDERED = _sw_asset.rendered
_INDEX_PATH = _index_asset.path
_INDEX_TEMPLATE = _index_asset.template
_INDEX_RENDERED = _index_asset.rendered


@app.get("/api/stream/")
async def sse_stream(request: Request) -> Response:
    return await handle_sse_stream(request, _VERSION)


@app.post("/api/stream/viewport")
async def stream_viewport(request: Request) -> JSONResponse:
    return await handle_viewport(request)


@app.post("/api/stream/select")
async def stream_select(request: Request) -> JSONResponse:
    return await handle_select(request)


@app.post("/api/stream/refresh")
async def stream_refresh(request: Request) -> JSONResponse:
    return await handle_refresh(request)


@app.post("/api/stream/trains")
async def stream_trains(request: Request) -> JSONResponse:
    return await handle_trains(request)


@app.get("/sw.js")
async def serve_sw() -> Response:
    return _sw_asset.response()


@app.get("/")
async def serve_root() -> Response:
    return _index_asset.response()


@app.get("/index.html")
async def serve_index() -> Response:
    return _index_asset.response()


# html=False — the explicit @app.get("/") and @app.get("/index.html") routes
# above own the index template (with __APP_VERSION__ substituted into the
# style.css URL). Leaving html=True here would let StaticFiles fall back to
# serving the raw template (placeholder intact) on any quirk that bypassed
# the explicit routes, silently breaking the cache-bust mechanism.
app.mount("/", StaticFiles(directory="static", html=False), name="static")
