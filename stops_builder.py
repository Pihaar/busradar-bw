"""
Busradar DE — Stops Cache Builder

Builds the stops cache by querying HAFAS LocGeoPos on a grid: the primary
source at 5 km, additional configured sources at 10 km. Platforms are
discovered via StationBoard (dur=1440) for the primary source. Runs once at
startup (if cache is stale) and weekly on Sunday at 3:00.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import math
import os
import time
from collections.abc import Awaitable
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, TypeVar, cast

import httpx

import busradar_config
import stop_hierarchy
from hafas import _build_hafas_envelope, extract_platform

_T = TypeVar("_T")

CACHE_FILE = (
    Path(os.environ.get("BUSRADAR_STATE_DIR", str(Path(__file__).parent))) / "stops_cache.json"
)
HAFAS_CONCURRENCY = 5

# Coverage area derived from actual bus positions (JourneyGeoPos maxDist=200km)
# Bounding box: Lat 47.54-49.62, Lon 7.58-10.07
# Grid with 5km steps covers this efficiently
GRID_LAT_MIN = 47.50
GRID_LAT_MAX = 49.65
GRID_LON_MIN = 7.55
GRID_LON_MAX = 10.10
GRID_STEP_KM = 5
EXTRA_GRID_STEP_KM = 10
RAIL_GRID_STEP_KM = 20
MAX_EXTRA_GRID_POINTS = 4000
REBUILD_WEEKDAY = 6  # Sunday (datetime.weekday: Monday=0)
REBUILD_HOUR = 3

LOG = logging.getLogger("stops_builder")


async def _hafas_call(
    client: httpx.AsyncClient,
    method: str,
    req: dict[str, Any],
    source: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    src = source if source is not None else busradar_config.primary_source()
    if src is None or not busradar_config.is_valid_endpoint(src.get("endpoint")):
        return None
    payload = _build_hafas_envelope(method, req, source=src)
    try:
        resp = await client.post(src["endpoint"], json=payload)
        resp.raise_for_status()
        data = resp.json()
        if data.get("err") != "OK":
            return None
        svc = data.get("svcResL", [{}])[0]
        if svc.get("err") != "OK":
            return None
        return cast("dict[str, Any]", svc.get("res", {}))
    except Exception as e:
        LOG.warning("HAFAS call failed: %s", e)
        return None


async def _fetch_stops_in_radius(
    client: httpx.AsyncClient,
    lat: float,
    lon: float,
    radius: int,
    source: dict[str, Any] | None = None,
    loc_filter: str | None = None,
) -> list[dict[str, Any]]:
    req = {
        "ring": {
            "cCrd": {"x": round(lon * 1_000_000), "y": round(lat * 1_000_000)},
            "maxDist": radius,
        },
        "getPOIs": False,
        "getStops": True,
    }
    if loc_filter is not None:
        req["locFltrL"] = [{"type": "PROD", "mode": "INC", "value": loc_filter}]
    res = (
        await _hafas_call(client, "LocGeoPos", req)
        if source is None
        else await _hafas_call(client, "LocGeoPos", req, source=source)
    )
    if not res:
        return []
    return cast("list[dict[str, Any]]", res.get("locL", []))


async def _discover_platforms(
    client: httpx.AsyncClient,
    lid: str,
    source: dict[str, Any] | None = None,
    product_filter: str = "32",
) -> list[dict[str, Any]]:
    platforms = []
    seen = set()

    for board_type in ("DEP", "ARR"):
        req = {
            "stbLoc": {"lid": lid},
            "type": board_type,
            "dur": 1440,
            "jnyFltrL": [{"type": "PROD", "mode": "INC", "value": product_filter}],
        }
        res = (
            await _hafas_call(client, "StationBoard", req)
            if source is None
            else await _hafas_call(client, "StationBoard", req, source=source)
        )
        if not res:
            continue

        loc_l = res.get("common", {}).get("locL", [])
        jny_l = res.get("jnyL", [])

        used_indices = set()
        for jny in jny_l:
            stb = jny.get("stbStop", {})
            if "locX" in stb:
                used_indices.add(stb["locX"])

        for idx in used_indices:
            if idx < 0 or idx >= len(loc_l):
                continue
            loc = loc_l[idx]
            ext_id = loc.get("extId", "")
            if ext_id in seen:
                continue
            seen.add(ext_id)

            crd = loc.get("crd", {})
            if crd.get("x", 0) == 0 or crd.get("y", 0) == 0:
                continue

            gid_l = _loc_gids(loc)
            has_physical = any(g.startswith("b×") for g in gid_l)
            if not has_physical:
                continue

            platform = extract_platform(gid_l)

            platforms.append(
                {
                    "name": loc.get("name", "?"),
                    "lid": loc.get("lid", ""),
                    "lat": crd.get("y", 0) / 1_000_000,
                    "lon": crd.get("x", 0) / 1_000_000,
                    "extId": ext_id,
                    "platform": platform,
                }
            )

    return platforms


def _dist_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    dlat = (lat2 - lat1) * 111000
    dlon = (lon2 - lon1) * 111000 * math.cos(math.radians(lat1))
    return math.sqrt(dlat * dlat + dlon * dlon)


def _loc_gids(loc: dict[str, Any]) -> list[str]:
    gids = list(loc.get("gidL") or [])
    if not gids:
        gids = stop_hierarchy.gids_from_lid(str(loc.get("lid") or ""))
    return gids


def _parse_stop(loc: dict[str, Any], require_physical: bool = True) -> dict[str, Any] | None:
    crd = loc.get("crd", {})
    if crd.get("x", 0) == 0 or crd.get("y", 0) == 0:
        return None
    gid_l = _loc_gids(loc)
    if require_physical:
        if not any(g.startswith("b×") for g in gid_l):
            return None
    elif loc.get("type") != "S":
        return None
    platform = extract_platform(gid_l)
    return {
        "name": loc.get("name", "?"),
        "lid": loc.get("lid", ""),
        "lat": crd.get("y", 0) / 1_000_000,
        "lon": crd.get("x", 0) / 1_000_000,
        "extId": loc.get("extId", ""),
        "platform": platform,
    }


def _source_id(source: dict[str, Any]) -> str:
    return str(source.get("id") or source.get("endpoint") or "")


def _stops_content_hash(stops: list[Any]) -> str:
    """Order-independent hash of the stop records. Only actual stop changes
    alter this value; build time, timestamps and list order do not."""
    canonical = sorted(
        json.dumps(stop, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
        for stop in stops
    )
    return hashlib.sha256("\n".join(canonical).encode("utf-8")).hexdigest()


def _built_at_after_rebuild(
    previous: dict[str, Any] | None, content_hash: str, now_iso: str
) -> str:
    """Keep the previous built_at when the stop content is unchanged. Caches
    written before content_hash existed are compared via their stored stops."""
    if previous is None:
        return now_iso
    prev_hash = previous.get("content_hash")
    prev_built = previous.get("built_at")
    if not isinstance(prev_hash, str):
        prev_stops = previous.get("stops")
        if isinstance(prev_stops, list):
            prev_hash = _stops_content_hash(prev_stops)
    if isinstance(prev_built, str) and prev_built and prev_hash == content_hash:
        return prev_built
    return now_iso


def _grid_points(
    bbox: tuple[float, float, float, float], step_km: float
) -> list[tuple[float, float]]:
    """Grid points covering a (south, west, north, east) bbox. Oversized
    boxes are coarsened so a misconfigured coverage area cannot explode the
    weekly HAFAS call count."""
    south, west, north, east = bbox
    step_deg = step_km / 111.0
    lat_count = int(max(0.0, north - south) / step_deg) + 1
    lon_count = int(max(0.0, east - west) / step_deg) + 1
    if lat_count * lon_count > MAX_EXTRA_GRID_POINTS:
        step_deg *= math.sqrt((lat_count * lon_count) / MAX_EXTRA_GRID_POINTS)
    points: list[tuple[float, float]] = []
    lat = south
    while lat <= north + 1e-9:
        lon = west
        while lon <= east + 1e-9:
            points.append((lat, lon))
            lon += step_deg
        lat += step_deg
    return points


async def build_stops_cache() -> dict[str, Any] | None:
    LOG.info("Building stops cache (concurrency=%d)...", HAFAS_CONCURRENCY)
    start = time.time()

    sources = busradar_config.hafas_sources()
    primary = busradar_config.primary_source()
    primary_id = _source_id(primary) if primary is not None else ""
    extra_sources: list[tuple[dict[str, Any], tuple[float, float, float, float]]] = []
    rail_sources: list[dict[str, Any]] = []
    for src in sources:
        if busradar_config.is_train_source(src):
            rail_sources.append(src)
            continue
        if src is primary or _source_id(src) == primary_id:
            continue
        bbox = busradar_config.source_bbox(src)
        if bbox is not None:
            extra_sources.append((src, bbox))

    async with httpx.AsyncClient(
        timeout=30.0,
        limits=httpx.Limits(
            max_connections=HAFAS_CONCURRENCY, max_keepalive_connections=HAFAS_CONCURRENCY
        ),
        headers={"Content-Type": "application/json", "User-Agent": "BusradarDE-StopsBuilder/1.0"},
    ) as client:
        sem = asyncio.Semaphore(HAFAS_CONCURRENCY)

        async def _bounded(coro: Awaitable[_T]) -> _T:
            async with sem:
                return await coro

        all_stops: dict[str, dict[str, Any]] = {}

        # --- Stage 1: Grid scan (primary source) ---
        step_deg = GRID_STEP_KM / 111.0
        grid_points: list[tuple[float, float]] = []
        lat = GRID_LAT_MIN
        while lat <= GRID_LAT_MAX:
            lon = GRID_LON_MIN
            while lon <= GRID_LON_MAX:
                grid_points.append((lat, lon))
                lon += step_deg
            lat += step_deg

        results = await asyncio.gather(
            *[
                _bounded(_fetch_stops_in_radius(client, la, lo, int(GRID_STEP_KM * 1000)))
                for la, lo in grid_points
            ],
            return_exceptions=True,
        )
        errors1 = 0
        for r in results:
            if isinstance(r, Exception):
                errors1 += 1
                continue
            for loc in cast("list[dict[str, Any]]", r):
                stop = _parse_stop(loc)
                if stop and stop["extId"] not in all_stops:
                    stop["source"] = primary_id
                    all_stops[stop["extId"]] = stop

        LOG.info(
            "Grid: %d stops, %d errors from %d calls in %.0fs",
            len(all_stops),
            errors1,
            len(grid_points),
            time.time() - start,
        )

        # --- Stage 1b: Grid scan (additional sources, coarser) ---
        for src, bbox in extra_sources:
            sid = _source_id(src)
            points = _grid_points(bbox, EXTRA_GRID_STEP_KM)
            extra_results = await asyncio.gather(
                *[
                    _bounded(
                        _fetch_stops_in_radius(
                            client, la, lo, int(EXTRA_GRID_STEP_KM * 1000), source=src
                        )
                    )
                    for la, lo in points
                ],
                return_exceptions=True,
            )
            for r in extra_results:
                if isinstance(r, Exception):
                    continue
                for loc in cast("list[dict[str, Any]]", r):
                    stop = _parse_stop(loc, require_physical=False)
                    if not stop:
                        continue
                    stop["source"] = sid
                    key = f"{sid}:{stop['extId']}"
                    if key not in all_stops:
                        all_stops[key] = stop
            LOG.info(
                "Extra source %s: %d grid points, %d errors",
                sid or "?",
                len(points),
                sum(1 for r in extra_results if isinstance(r, Exception)),
            )

        # --- Stage 1c: Rail grid scan (train sources, rail product filter) ---
        for src in rail_sources:
            sid = _source_id(src)
            bbox = busradar_config.source_bbox(src)
            if bbox is None:
                continue
            points = _grid_points(bbox, RAIL_GRID_STEP_KM)
            rail_results = await asyncio.gather(
                *[
                    _bounded(
                        _fetch_stops_in_radius(
                            client,
                            la,
                            lo,
                            int(RAIL_GRID_STEP_KM * 1000),
                            source=src,
                            loc_filter=busradar_config.source_rail_filter(src),
                        )
                    )
                    for la, lo in points
                ],
                return_exceptions=True,
            )
            rail_errors = 0
            for r in rail_results:
                if isinstance(r, Exception):
                    rail_errors += 1
                    continue
                for loc in cast("list[dict[str, Any]]", r):
                    stop = _parse_stop(loc, require_physical=False)
                    if not stop or not stop["extId"]:
                        continue
                    stop["source"] = sid
                    if stop["extId"] not in all_stops:
                        all_stops[stop["extId"]] = stop
            LOG.info(
                "Rail source %s: %d grid points, %d errors",
                sid or "?",
                len(points),
                rail_errors,
            )

        # --- Stage 2: Platform discovery (primary + rail sources) ---
        rail_ids = {_source_id(src) for src in rail_sources}
        rail_source_cfg = {_source_id(src): src for src in rail_sources}
        discover_stops = [
            s
            for s in all_stops.values()
            if s.get("source") == primary_id or s.get("source") in rail_ids
        ]
        done = [0]

        async def _platforms_task(stop: dict[str, Any]) -> None:
            sid = str(stop.get("source") or primary_id)
            if sid in rail_ids:
                src_cfg = rail_source_cfg[sid]
                sub_stops = await _bounded(
                    _discover_platforms(
                        client,
                        stop["lid"],
                        source=src_cfg,
                        product_filter=busradar_config.source_rail_filter(src_cfg),
                    )
                )
            else:
                sub_stops = await _bounded(_discover_platforms(client, stop["lid"]))
            for sub in sub_stops:
                if sub["extId"] not in all_stops:
                    sub["source"] = sid
                    all_stops[sub["extId"]] = sub
            done[0] += 1  # safe: single-threaded asyncio, no await between check and assign
            if done[0] % 500 == 0:
                LOG.info("  Platforms: %d/%d", done[0], len(discover_stops))

        results2 = await asyncio.gather(
            *[_platforms_task(s) for s in discover_stops],
            return_exceptions=True,
        )
        errors2 = sum(1 for r in results2 if isinstance(r, Exception))
        LOG.info(
            "Platforms done: %d processed, %d errors in %.0fs",
            len(discover_stops),
            errors2,
            time.time() - start,
        )

        # --- Stage 3: Redundancy filter (primary source only) ---
        primary_stops = {
            key: stop for key, stop in all_stops.items() if stop.get("source") == primary_id
        }
        redundant = await _find_redundant_stops_parallel(client, sem, primary_stops)
        for ext_id in redundant:
            all_stops.pop(ext_id, None)
        LOG.info("Removed %d redundant collection stops", len(redundant))

        # --- Error threshold check ---
        # Extra-source failures must not discard the primary cache: a single
        # sick provider would otherwise take the whole map's stops down.
        total_calls = len(grid_points) + len(discover_stops)
        total_errors = errors1 + errors2
        if total_calls > 0 and total_errors / total_calls > 0.10:
            LOG.error(
                "Build aborted: %.1f%% error rate (%d/%d). Cache NOT written.",
                total_errors / total_calls * 100,
                total_errors,
                total_calls,
            )
            return None

        final_stops = list(all_stops.values())
        content_hash = _stops_content_hash(final_stops)
        now_iso = datetime.now().isoformat()
        built_at = _built_at_after_rebuild(load_stops_cache(), content_hash, now_iso)

        cache_data = {
            "stops": final_stops,
            "count": len(final_stops),
            "built_at": built_at,
            "checked_at": now_iso,
            "content_hash": content_hash,
            "build_time_sec": round(time.time() - start, 1),
        }

        CACHE_FILE.with_suffix(".tmp").write_text(
            json.dumps(cache_data, ensure_ascii=False), encoding="utf-8"
        )
        CACHE_FILE.with_suffix(".tmp").rename(CACHE_FILE)
        LOG.info(
            "Stops cache built: %d stops in %.1fs, saved to %s",
            len(final_stops),
            time.time() - start,
            CACHE_FILE,
        )

    return cache_data


async def _find_redundant_stops_parallel(
    client: httpx.AsyncClient, sem: asyncio.Semaphore, all_stops: dict[str, dict[str, Any]]
) -> set[str]:
    """Parallel version of redundancy check."""
    stops_list = list(all_stops.values())
    platform_stops = [s for s in stops_list if s["platform"]]
    no_platform = [s for s in stops_list if not s["platform"]]

    candidates = []
    for s in no_platform:
        nearby_plats = []
        for p in platform_stops:
            if _dist_m(s["lat"], s["lon"], p["lat"], p["lon"]) > 300:
                continue
            if (
                s["name"] in p["name"]
                or p["name"].split(" (")[0] in s["name"]
                or p["name"] in s["name"]
            ):
                nearby_plats.append(p)
        if nearby_plats:
            candidates.append((s, nearby_plats))

    LOG.info("Checking %d redundant stop candidates...", len(candidates))
    redundant: set[str] = set()

    async def _check_redundant(s: dict[str, Any], plats: list[dict[str, Any]]) -> None:
        async with sem:
            lid = f"A=1@L={s['extId']}@"
            req = {
                "stbLoc": {"lid": lid},
                "type": "DEP",
                "dur": 1440,
                "jnyFltrL": [{"type": "PROD", "mode": "INC", "value": "32"}],
            }
            res = await _hafas_call(client, "StationBoard", req)
            if not res:
                return

            jny_l = res.get("jnyL", [])
            loc_l = res.get("common", {}).get("locL", [])
            prod_l = res.get("common", {}).get("prodL", [])
            plat_ext_ids = {p["extId"] for p in plats}

            own_lines = set()
            plat_lines = set()
            for jny in jny_l:
                stb = jny.get("stbStop", {})
                loc_idx = stb.get("locX", -1)
                dep_ext = ""
                if 0 <= loc_idx < len(loc_l):
                    dep_ext = loc_l[loc_idx].get("extId", "")
                prod = prod_l[jny.get("prodX", 0)] if 0 <= jny.get("prodX", 0) < len(prod_l) else {}
                line = prod.get("nameS", prod.get("name", ""))
                if dep_ext == s["extId"]:
                    own_lines.add(line)
                elif dep_ext in plat_ext_ids:
                    plat_lines.add(line)

            if not (own_lines - plat_lines):
                redundant.add(s["extId"])
            return

    await asyncio.gather(
        *[_check_redundant(s, plats) for s, plats in candidates],
        return_exceptions=True,
    )
    return redundant


def load_stops_cache() -> dict[str, Any] | None:
    """Load whatever stops cache exists. The "stale after the rebuild tick"
    cutoff that used to live here forced a synchronous-feeling startup
    rebuild every time the server restarted after the tick — which fans out
    hundreds of queued HAFAS coroutines through `build_stops_cache` and
    starves the event loop for several seconds, making /api/health and the
    SSE handshake time out. Serving the last cached stops while the
    background refresh runs is strictly better than serving nothing; the
    weekly Sunday 3am scheduler still keeps the file fresh on
    long-running deploys. Callers that want to know whether a refresh is
    due call is_stops_cache_stale(cached) on the SAME dict so the read-twice
    TOCTOU window between load + staleness check disappears."""
    if not CACHE_FILE.exists():
        return None
    try:
        return cast("dict[str, Any]", json.loads(CACHE_FILE.read_text(encoding="utf-8")))
    except Exception as e:
        LOG.warning("stops_cache.json unreadable, treating as missing: %s", e)
        return None


def next_rebuild_time(now: datetime) -> datetime:
    """Next weekly rebuild tick (Sunday 03:00) strictly after `now`."""
    days_ahead = (REBUILD_WEEKDAY - now.weekday()) % 7
    candidate = (now + timedelta(days=days_ahead)).replace(
        hour=REBUILD_HOUR, minute=0, second=0, microsecond=0
    )
    if candidate <= now:
        candidate += timedelta(days=7)
    return candidate


def _last_rebuild_tick(now: datetime) -> datetime:
    """Most recent weekly rebuild tick at or before `now`."""
    days_back = (now.weekday() - REBUILD_WEEKDAY) % 7
    candidate = now.replace(hour=REBUILD_HOUR, minute=0, second=0, microsecond=0) - timedelta(
        days=days_back
    )
    if candidate > now:
        candidate -= timedelta(days=7)
    return candidate


def is_stops_cache_stale(cached: dict[str, Any] | None = None) -> bool:
    """True iff the cache was built before the most recent weekly Sunday 3am
    tick (or is missing entirely). Pass the dict returned by
    load_stops_cache() to avoid a second file read (and the TOCTOU window
    where the weekly rebuild could swap the file between the two reads)."""
    if cached is None:
        if not CACHE_FILE.exists():
            return True
        try:
            cached = json.loads(CACHE_FILE.read_text(encoding="utf-8"))
        except Exception:
            return True
    try:
        stamp = cached.get("checked_at") or cached.get("built_at", "2000-01-01")
        checked_at = datetime.fromisoformat(stamp)
        now = datetime.now()
        return checked_at < _last_rebuild_tick(now)
    except Exception:
        return True


async def schedule_weekly_rebuild() -> None:
    while True:
        now = datetime.now()
        next_run = next_rebuild_time(now)
        wait_seconds = (next_run - now).total_seconds()
        LOG.info(
            "Next stops cache rebuild at %s (in %.0f min)",
            next_run.strftime("%Y-%m-%d %H:%M"),
            wait_seconds / 60,
        )
        await asyncio.sleep(wait_seconds)
        try:
            await build_stops_cache()
        except Exception as e:
            LOG.error("Stops cache rebuild failed: %s", e)


if __name__ == "__main__":  # pragma: no cover  # CLI entrypoint, not exercised by tests
    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s"
    )
    asyncio.run(build_stops_cache())
