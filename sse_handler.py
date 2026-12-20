"""
Busradar DE — SSE stream handler + sidecar POST endpoints.

Owns:
* The `event_generator` async generator that powers `/api/stream/`.
* Sidecar POST handlers: `handle_viewport`, `handle_select`.
* SSE-specific helpers: format/keepalive/body-limit/origin/IP/rate-check.
* SSE-specific Pydantic models: `ViewportPayload`, `SelectPayload`.
* Fetch helpers: vehicles-for-viewport, journey-for-subscriber,
  stationboard-for-subscriber, and the selection dispatch table.

Direction: imports hafas, caches, audit, fanout. proxy.py wires routes to
the handlers here. To avoid a back-edge, `_flatten_vehicles` is imported
lazily inside `_fetch_vehicles_for_viewport`.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import random
import re
import secrets
import time
from collections.abc import AsyncGenerator, Awaitable
from dataclasses import dataclass
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    ValidationInfo,
    field_validator,
)

import busradar_config
import fanout
import steig
from audit import _audit
from caches import (
    _JOURNEY_CACHE_TTL,
    _STATIONBOARD_CACHE_TTL,
    _follow_geopos_cache,
    _follow_geopos_lock,
    _inflight,
    _inflight_follow_geopos,
    _inflight_journey,
    _inflight_stationboard,
    _inflight_trains,
    _journey_cache,
    _journey_cache_lock,
    _stationboard_cache,
    _stationboard_cache_lock,
    _train_cache,
    _train_cache_lock,
    cached_singleflight,
)
from hafas import (
    JID_PATTERN,
    lid_is_safe,
)
from tick import ClientActivity

log = logging.getLogger("busradar")


# === SSE Stream ===

ALLOWED_ORIGINS = tuple(
    o.strip()
    for o in os.environ.get(
        "BUSRADAR_ALLOWED_ORIGINS",
        "https://busradar.pihaar.de,http://localhost:8000,http://127.0.0.1:8000",
    ).split(",")
    if o.strip()
)
# `__Host-` cookie prefix enforces three browser-side invariants:
#   1. Secure attribute set (TLS only)
#   2. No Domain attribute (so no subdomain shadowing)
#   3. Path=/
# In return: a subdomain attacker (e.g. evil.pihaar.de) cannot shadow this
# cookie via Set-Cookie on the parent domain. With a single-domain deploy
# this is defense-in-depth; if a sibling subdomain is ever added it becomes
# load-bearing. The trade-off: Path=/ widens the scope so the cookie travels
# on every same-origin request (HttpOnly + SameSite=Strict keep it from
# meaningful leakage). The dev fallback (BUSRADAR_COOKIE_SECURE=0) drops the
# __Host- prefix because plain-HTTP `__Host-`-cookies are dropped by browsers.
SSE_COOKIE_PATH = "/"
SSE_COOKIE_SECURE = os.environ.get("BUSRADAR_COOKIE_SECURE", "1") != "0"
SSE_COOKIE_NAME = "__Host-busradar_sse" if SSE_COOKIE_SECURE else "busradar_sse"
# Protocol version for the SSE event contract. Bumped when an event name,
# event payload shape, or POST-endpoint contract changes incompatibly.
# The client receives this in the `subscribe` event payload and surfaces
# a terminal banner immediately on mismatch — without waiting for the
# next appVersion change (which only fires after a deploy).
SSE_PROTOCOL_VERSION = "1"

SSE_KEEPALIVE_MIN = 12.0
SSE_KEEPALIVE_MAX = 18.0
SSE_BODY_LIMIT = 1024  # POST viewport / select payloads stay small
TRAIN_TRACKING_MAX_SECONDS = 30 * 60
_TRAIN_CACHE_TTL = 9.5
# Backpressure: if a single yield batch to the client takes longer than this,
# count a slow-consumer drop. The threshold is intentionally generous because
# the wall-clock measurement conflates client TCP backpressure with event-loop
# scheduling delay (other subscribers competing for the loop). False positives
# at 10s under load were possible; raise to 20s for production headroom.
# `SLOW_CONSUMER_DROP_THRESHOLD` in fanout.py (=5) governs the consecutive
# count before disconnect.
SSE_SLOW_YIELD_THRESHOLD_S = 20.0


# Singleton wired by proxy.py during module init so this module shares the
# same `client_activity` instance the tick calibrator uses.
client_activity = ClientActivity()


def _client_ip(request: Request) -> str:
    return request.client.host if request.client else ""


def _check_origin(request: Request) -> bool:
    origin = request.headers.get("Origin")
    if not origin:
        return False
    return origin in ALLOWED_ORIGINS


class ViewportPayload(BaseModel):
    swLat: float = Field(ge=-90.0, le=90.0)
    swLon: float = Field(ge=-180.0, le=180.0)
    neLat: float = Field(ge=-90.0, le=90.0)
    neLon: float = Field(ge=-180.0, le=180.0)
    posMode: str = Field(default="CALC", pattern="^(CALC|REPORT_ONLY)$")
    # None = all configured bus sources (legacy clients). [] = all disabled.
    sources: list[str] | None = Field(default=None, max_length=32)

    @field_validator("sources")
    @classmethod
    def _clean_sources(cls, v: list[str] | None) -> list[str] | None:
        if v is None:
            return None
        cleaned: list[str] = []
        for item in v:
            if not isinstance(item, str) or not item or len(item) > 200:
                raise ValueError("invalid source id")
            if item not in cleaned:
                cleaned.append(item)
        return cleaned

    @field_validator("neLat")
    @classmethod
    def _check_lat_ordering(cls, v: float, info: ValidationInfo) -> float:
        if "swLat" in info.data and v <= info.data["swLat"]:
            raise ValueError("neLat must be greater than swLat")
        return v

    @field_validator("neLon")
    @classmethod
    def _check_lon_ordering(cls, v: float, info: ValidationInfo) -> float:
        if "swLon" in info.data and v <= info.data["swLon"]:
            raise ValueError("neLon must be greater than swLon")
        return v


def _format_sse(event: str | None, data: dict[str, Any]) -> str:
    """Serialize one SSE message. `event` may be None for default 'message',
    `data` is always JSON-encoded so the client side parses uniformly.
    Last-Event-ID is intentionally not supported — every reconnect is a
    fresh subscriber, so no id: field is emitted."""
    parts: list[str] = []
    if event:
        parts.append(f"event: {event}")
    parts.append("data: " + json.dumps(data, separators=(",", ":")))
    parts.append("")
    parts.append("")
    return "\n".join(parts)


async def _noop_async[T](value: T) -> T:
    """asyncio.gather() requires actual coroutines; this returns the constant
    value so the parallel fetch shape stays clean when no fetch is needed."""
    return value


def _format_keepalive() -> str:
    """Comment line — SSE-compliant, ignored by EventSource clients but keeps
    proxies (nginx 30s/3600s, mobile carriers) from killing the connection."""
    return ": keepalive\n\n"


_DEDUP_DISTANCE_M = 75.0
# Multi-source fetches use at least this query ring so positions of the same
# trip from different sources (e.g. schedule-only vs delayed live GPS) still
# land in the same snapshot and can be deduplicated regardless of viewport.
MIN_MULTI_SOURCE_RING_M = 15_000


def _distance_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    dlat = (lat2 - lat1) * 111_000
    dlon = (lon2 - lon1) * 111_000 * math.cos(math.radians((lat1 + lat2) / 2))
    return math.hypot(dlat, dlon)


_TRIP_DATE_RE = re.compile(r"#DA#([0-9]{4,8})#")
_TRIP_START_STOP_RE = re.compile(r"#1S#([^#]+)#")
_TRIP_START_RE = re.compile(r"#1T#([0-9]{3,6})#")
_TRIP_END_STOP_RE = re.compile(r"#LS#([^#]+)#")
_TRIP_END_RE = re.compile(r"#LT#([0-9]{3,6})#")
_TRIP_LINE_RE = re.compile(r"#ZE#([^#]+)#")


def _trip_key(vehicle: dict[str, Any]) -> tuple[str, str, str, str] | None:
    """Identify the scheduled trip from the JID's line/date/start/end fields.
    Providers use different stop IDs and positions for the same trip, so this
    key is what catches cross-source duplicates whose CALC positions diverge."""
    jid = str(vehicle.get("jid") or "")
    date = _TRIP_DATE_RE.search(jid)
    start = _TRIP_START_RE.search(jid)
    end = _TRIP_END_RE.search(jid)
    line = str(vehicle.get("line") or "").strip().casefold()
    if not line:
        match = _TRIP_LINE_RE.search(jid)
        line = match.group(1).strip().casefold() if match else ""
    if not (line and date and start and end):
        return None
    return (line, date.group(1), start.group(1), end.group(1))


@dataclass(frozen=True)
class _TrainTrip:
    line: str
    date: str
    direction: str
    lat: float
    lon: float
    start_stop: str
    start_min: int
    end_stop: str
    end_min: int
    duration: int
    stop_names: tuple[str, ...]


def _jid_minute(raw: str) -> int | None:
    if len(raw) < 3:
        return None
    offset = 0
    hhmm = raw
    if len(raw) > 4:
        offset = int(raw[:-4])
        hhmm = raw[-4:]
    hour = int(hhmm[:-2])
    minute = int(hhmm[-2:])
    if minute >= 60:
        return None
    return offset * 1440 + hour * 60 + minute


def _train_trip_info(train: dict[str, Any]) -> _TrainTrip | None:
    jid = str(train.get("jid") or "")
    line = str(train.get("line") or "").strip().casefold()
    direction = str(train.get("direction") or "").strip().casefold()
    lat = train.get("lat")
    lon = train.get("lon")
    date = _TRIP_DATE_RE.search(jid)
    start_stop = _TRIP_START_STOP_RE.search(jid)
    start_time = _TRIP_START_RE.search(jid)
    end_stop = _TRIP_END_STOP_RE.search(jid)
    end_time = _TRIP_END_RE.search(jid)
    if (
        line in ("", "?")
        or direction in ("", "?")
        or date is None
        or start_stop is None
        or start_time is None
        or end_stop is None
        or end_time is None
        or not isinstance(lat, (int, float))
        or not isinstance(lon, (int, float))
    ):
        return None
    start_min = _jid_minute(start_time.group(1))
    end_min = _jid_minute(end_time.group(1))
    if start_min is None or end_min is None:
        return None
    duration = end_min - start_min
    if duration < 0:
        duration += 1440
    end_abs = start_min + duration
    stop_names = tuple(
        str(stop.get("name") or "").strip().casefold() for stop in (train.get("stops") or [])
    )
    return _TrainTrip(
        line=line,
        date=date.group(1),
        direction=direction,
        lat=float(lat),
        lon=float(lon),
        start_stop=start_stop.group(1),
        start_min=start_min,
        end_stop=end_stop.group(1),
        end_min=end_abs,
        duration=duration,
        stop_names=stop_names,
    )


def _train_product_keys(res: dict[str, Any]) -> dict[str, str]:
    keys: dict[str, str] = {}
    for raw in res.get("jnyL", []):
        jid = raw.get("jid")
        prod_idx = raw.get("prodX")
        if isinstance(jid, str) and jid and isinstance(prod_idx, int):
            keys.setdefault(jid, str(prod_idx))
    return keys


def _train_dup_rank(train: dict[str, Any]) -> tuple[int, int]:
    label = str(train.get("lineFull") or train.get("line") or "")
    letters = sum(1 for ch in label if ch.isalpha())
    live = 1 if train.get("delay") is not None else 0
    return (letters, live)


def _dedupe_train_journeys(
    trains: list[dict[str, Any]], product_keys: dict[str, str]
) -> list[dict[str, Any]]:
    """Collapse duplicate Journey records for the same physical train:
    - exact duplicates (same date, direction, position, start/end times and
      stop-name sequence, even when stop IDs or labels differ), keeping the
      entry with the better line label and live data;
    - a partial leg Journey nested in a longer through Journey (same start or
      end stop/time) only when both share the same HAFAS product, so coupled
      portions of a Flügelung with distinct train products stay separate."""
    groups: dict[tuple[str, str, float, float], list[tuple[int, _TrainTrip, str]]] = {}
    for idx, train in enumerate(trains):
        info = _train_trip_info(train)
        if info is None:
            continue
        jid = str(train.get("jid") or "")
        key = (info.date, info.direction, info.lat, info.lon)
        groups.setdefault(key, []).append((idx, info, product_keys.get(jid, "")))
    dropped: set[int] = set()
    for members in groups.values():
        if len(members) < 2:
            continue
        exact_groups: dict[tuple[int, int, tuple[str, ...]], list[tuple[int, _TrainTrip, str]]] = {}
        for item in members:
            info = item[1]
            exact_key = (info.start_min, info.duration, info.stop_names)
            exact_groups.setdefault(exact_key, []).append(item)
        survivors: list[tuple[int, _TrainTrip, str]] = []
        for exact_members in exact_groups.values():
            if len(exact_members) == 1:
                survivors.append(exact_members[0])
                continue
            keep = max(exact_members, key=lambda item: _train_dup_rank(trains[item[0]]))
            survivors.append(keep)
            for item in exact_members:
                if item[0] != keep[0]:
                    dropped.add(item[0])
        ordered = sorted(survivors, key=lambda item: item[1].duration, reverse=True)
        kept: list[tuple[int, _TrainTrip, str]] = []
        for idx, short, short_key in ordered:
            if any(
                long_key
                and long_key == short_key
                and long.duration > short.duration
                and (
                    (long.start_stop == short.start_stop and long.start_min == short.start_min)
                    or (long.end_stop == short.end_stop and long.end_min == short.end_min)
                )
                for _, long, long_key in kept
            ):
                dropped.add(idx)
            else:
                kept.append((idx, short, short_key))
    if not dropped:
        return trains
    return [train for idx, train in enumerate(trains) if idx not in dropped]


def _has_live_data(vehicle: dict[str, Any]) -> bool:
    return vehicle.get("delay") is not None


_FEED_HEALTH_STALE_SECONDS = 10 * 60
_feed_health: dict[str, dict[str, Any]] = {}


def _planrt_timestamp(res: dict[str, Any]) -> int | None:
    raw = res.get("planrtTS")
    if raw is None:
        return None
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return None
    return value if value > 0 else None


def _record_feed_error(source: dict[str, Any]) -> None:
    """Mark a provider unreachable after an upstream error. Preserve the last
    realtime observation so the UI can still show when live data last arrived."""
    key = str(source.get("id") or "")
    if not key:
        return
    previous = _feed_health.get(key, {})
    _feed_health[key] = {
        "status": "error",
        "last_realtime": previous.get("last_realtime"),
        "checked_at": time.time(),
        "vehicles": 0,
        "live_vehicles": 0,
    }


def _record_feed_health(
    source: dict[str, Any], res: dict[str, Any], vehicles: list[dict[str, Any]]
) -> None:
    """Track whether a bus provider still delivers real-time data.

    planrtTS is the feed-wide realtime clock. A fresh timestamp means the
    provider's realtime pipeline is alive even when this viewport happens to
    contain only scheduled vehicles (or none at all); a frozen timestamp
    indicates a feed outage.
    """
    key = str(source.get("id") or "")
    if not key:
        return
    now = time.time()
    planrt = _planrt_timestamp(res)
    live = sum(1 for vehicle in vehicles if _has_live_data(vehicle))
    if live > 0:
        status = "ok"
    elif planrt is not None and now - planrt > _FEED_HEALTH_STALE_SECONDS:
        status = "stale"
    elif planrt is not None:
        status = "ok"
    elif vehicles:
        status = "no_live"
    else:
        status = "unknown"
    _feed_health[key] = {
        "status": status,
        "last_realtime": planrt,
        "checked_at": now,
        "vehicles": len(vehicles),
        "live_vehicles": live,
    }


def feed_health_snapshot() -> list[dict[str, Any]]:
    """Current per-provider health for the UI and the sources endpoint."""
    out: list[dict[str, Any]] = []
    for src in busradar_config.bus_sources():
        key = str(src.get("id") or "")
        if not key:
            continue
        obs = _feed_health.get(key)
        out.append(
            {
                "id": key,
                "label": busradar_config.source_label(src),
                "status": obs["status"] if obs else "unknown",
                "lastRealtime": obs["last_realtime"] if obs else None,
                "checkedAt": obs["checked_at"] if obs else None,
                "vehicles": obs["vehicles"] if obs else 0,
                "liveVehicles": obs["live_vehicles"] if obs else 0,
            }
        )
    return out


def _same_source(a: dict[str, Any], b: dict[str, Any]) -> bool:
    sa = str(a.get("source") or "")
    sb = str(b.get("source") or "")
    return bool(sa) and sa == sb


def _dedup_vehicles(vehicles: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Drop exact JID duplicates, identical scheduled trips from overlapping
    sources, and near-identical positions. Trip identity uses the JID's
    line/date/start/end fields; a vehicle with realtime data wins over one
    without, including when two sources emit the same JID. Vehicles from the
    same source are never merged by trip key or proximity: several buses can
    share a line, departure time, and route in one feed (e.g. school services).
    Source order is the configured priority."""
    by_jid: dict[str, int] = {}
    by_trip: dict[tuple[str, str, str, str], list[int]] = {}
    matched_sources: dict[int, set[str]] = {}
    merged: list[dict[str, Any]] = []
    for vehicle in vehicles:
        jid = vehicle.get("jid") or ""
        if jid:
            existing_index = by_jid.get(jid)
            if existing_index is not None:
                if _has_live_data(vehicle) and not _has_live_data(merged[existing_index]):
                    merged[existing_index] = vehicle
                continue
        trip = _trip_key(vehicle)
        if trip is not None:
            candidates = by_trip.setdefault(trip, [])
            source = str(vehicle.get("source") or "")
            index = next(
                (
                    i
                    for i in candidates
                    if not _same_source(merged[i], vehicle)
                    and source not in matched_sources.get(i, set())
                ),
                None,
            )
            if index is not None:
                if _has_live_data(vehicle) and not _has_live_data(merged[index]):
                    merged[index] = vehicle
                if source:
                    matched_sources.setdefault(index, set()).add(source)
                by_jid[jid] = index
                continue
            candidates.append(len(merged))
        index = len(merged)
        merged.append(vehicle)
        if jid:
            by_jid[jid] = index

    by_line: dict[str, list[dict[str, Any]]] = {}
    out: list[dict[str, Any]] = []
    for vehicle in merged:
        line = str(vehicle.get("line") or vehicle.get("lineFull") or "").strip().casefold()
        bucket = by_line.setdefault(line, [])
        lat = vehicle.get("lat")
        lon = vehicle.get("lon")
        if (
            isinstance(lat, (int, float))
            and isinstance(lon, (int, float))
            and any(
                not _same_source(vehicle, other)
                and _distance_m(lat, lon, other["lat"], other["lon"]) <= _DEDUP_DISTANCE_M
                for other in bucket
            )
        ):
            continue
        bucket.append(vehicle)
        out.append(vehicle)
    return out


def _filter_vehicles_to_ring(
    vehicles: list[dict[str, Any]], cx: int, cy: int, max_dist: int
) -> list[dict[str, Any]]:
    """Keep vehicles within the pre-widening viewport ring. Vehicles without
    usable coordinates are kept rather than silently dropped."""
    lat0 = cy / 1_000_000
    lon0 = cx / 1_000_000
    kept: list[dict[str, Any]] = []
    for vehicle in vehicles:
        lat = vehicle.get("lat")
        lon = vehicle.get("lon")
        if (
            isinstance(lat, (int, float))
            and isinstance(lon, (int, float))
            and _distance_m(lat0, lon0, lat, lon) > max_dist
        ):
            continue
        kept.append(vehicle)
    return kept


def _vehicle_payload(vehicles: list[dict[str, Any]]) -> dict[str, Any]:
    # Single clock read, pinned to the schedule's timezone: serverTime and
    # serverDate must carry the same instant (no midnight race), and the date
    # must match the HAFAS service-date frame regardless of host TZ.
    now = datetime.now(ZoneInfo("Europe/Berlin"))
    return {
        "vehicles": vehicles,
        "serverTime": now.strftime("%H%M%S"),
        "serverDate": now.strftime("%Y%m%d"),
        "feeds": feed_health_snapshot(),
    }


def _viewport_ring(
    viewport: tuple[float, float, float, float],
) -> tuple[int, int, int]:
    """Ring centre and radius covering the whole viewport rectangle."""
    sw_lat, sw_lon, ne_lat, ne_lon = viewport
    cx = int((sw_lon + ne_lon) / 2 * 1_000_000)
    cy = int((sw_lat + ne_lat) / 2 * 1_000_000)
    lat_span_m = (ne_lat - sw_lat) * 111_000
    lon_span_m = (ne_lon - sw_lon) * 111_000 * math.cos(math.radians((sw_lat + ne_lat) / 2))
    max_dist = int(min(80_000, math.hypot(lat_span_m / 2, lon_span_m / 2)))
    return cx, cy, max_dist


def _geopos_request(
    source: dict[str, Any], cx: int, cy: int, max_dist: int, pos_mode: str
) -> dict[str, Any]:
    # "Nur GPS" (REPORT_ONLY) uses CALC_REPORT so journeys with a report keep
    # their raw report positions while journeys without one are still returned
    # with calculated positions (rendered grey by the client) instead of being
    # omitted from the response entirely.
    train_pos_mode = "CALC_REPORT" if pos_mode == "REPORT_ONLY" else pos_mode
    return {
        "ring": {"cCrd": {"x": cx, "y": cy}, "maxDist": max_dist},
        "perSize": 120,
        "perStep": 10,
        "jnyFltrL": [
            {
                "type": "PROD",
                "mode": "INC",
                "value": busradar_config.source_bus_filter(source),
            }
        ],
        "trainPosMode": train_pos_mode,
    }


async def _fetch_source_vehicles(
    app: FastAPI,
    source: dict[str, Any],
    request: dict[str, Any],
    proxy_module: Any,
) -> tuple[dict[str, Any], dict[str, Any]]:
    return source, await proxy_module._hafas_call_via_app(
        app, "JourneyGeoPos", request, source=source
    )


def _train_request(source: dict[str, Any], cx: int, cy: int, max_dist: int) -> dict[str, Any]:
    return {
        "ring": {"cCrd": {"x": cx, "y": cy}, "maxDist": max_dist},
        "perSize": 120,
        "perStep": 10,
        "maxJny": 1000,
        "jnyFltrL": [
            {
                "type": "PROD",
                "mode": "INC",
                "value": busradar_config.source_rail_filter(source),
            }
        ],
        "trainPosMode": "CALC",
    }


async def _fetch_trains_for_viewport(
    app: FastAPI, viewport: tuple[float, float, float, float]
) -> dict[str, Any]:
    """One shared train snapshot per quantized viewport/tick. Only called when
    at least one subscriber's 30-minute train gate is active."""
    import proxy as _proxy

    source = busradar_config.train_source()
    if source is None:
        return {"error": "not_configured"}
    cx, cy, max_dist = _viewport_ring(viewport)

    async def fetch() -> dict[str, Any]:
        res = await _proxy._hafas_call_via_app(
            app, "JourneyGeoPos", _train_request(source, cx, cy, max_dist), source=source
        )
        if "error" in res:
            return {"error": res["error"]}
        source_id = str(source.get("id") or "")
        trains: list[dict[str, Any]] = []
        seen: set[str] = set()
        for train in _proxy._flatten_vehicles(res):
            jid = train.get("jid") or ""
            if jid and jid in seen:
                continue
            if jid:
                seen.add(jid)
            trains.append(train)
        trains = _dedupe_train_journeys(trains, _train_product_keys(res))
        for train in trains:
            train["source"] = source_id
            for stop in train.get("stops", []):
                stop["source"] = source_id
                stop["mode"] = "rail"
                stop["board_source"] = source_id
        return {"trains": trains}

    return await cached_singleflight(
        cache=_train_cache,
        lock=_train_cache_lock,
        inflight=_inflight_trains,
        key=fanout.quantize_bbox(viewport),
        ttl=_TRAIN_CACHE_TTL,
        evict_at=200,
        evict_keep=100,
        fetch_fn=fetch,
    )


async def _fetch_vehicles_for_viewport(
    app: FastAPI,
    viewport: tuple[float, float, float, float],
    posMode: str,
    enabled_sources: tuple[str, ...] | None = None,
) -> dict[str, Any]:
    """Fetch one HAFAS snapshot for the given viewport. Uses bbox quantization
    so subscribers within ~1.1 km share the singleflight inflight key; the key
    also contains the selected source IDs, so a client that disabled a provider
    gets its own snapshot without fetching that provider at all."""
    # Late import to keep `_flatten_vehicles` in proxy.py while avoiding the
    # proxy → sse_handler → proxy cycle at module load. Also routes the HAFAS
    # call through the proxy module so test patches on `proxy._hafas_call_via_app`
    # reach this call site.
    import proxy as _proxy

    _flatten_vehicles = _proxy._flatten_vehicles

    cx, cy, max_dist = _viewport_ring(viewport)
    view_ring_m = max_dist
    posMode = posMode if posMode in ("CALC", "REPORT_ONLY") else "CALC"

    configured = busradar_config.hafas_sources()
    sources = busradar_config.sources_for_viewport(viewport)
    if enabled_sources is not None:
        allowed = set(enabled_sources)
        # A source without an id cannot appear in the provider menu and stays
        # enabled; only explicitly listed sources are filtered.
        sources = [
            src
            for src in sources
            if not src.get("id") or busradar_config.source_key(src) in allowed
        ]
    if posMode == "REPORT_ONLY":
        # "Nur GPS" only queries report-capable sources; for those the request
        # uses CALC_REPORT, which returns report positions where available and
        # calculated positions for journeys without a report.
        sources = [src for src in sources if src.get("report_only") is not False]
    if not sources:
        return {"error": "not_configured"} if not configured else _vehicle_payload([])
    source_ids = tuple(busradar_config.source_key(src) for src in sources)
    multi_source = len(configured) > 1
    if len(sources) > 1:
        max_dist = max(max_dist, MIN_MULTI_SOURCE_RING_M)
    key: tuple[Any, ...] = ("sse", fanout.quantize_bbox(viewport), posMode)
    # Provider filtering and multi-source fetches get their own cache slot.
    # Legacy single-source calls keep the three-part key (and its tests).
    if enabled_sources is not None or multi_source:
        key += (source_ids,)
    existing = _inflight.get(key)
    if existing is not None and not existing.done():
        try:
            return await asyncio.shield(existing)
        except asyncio.CancelledError:
            # Piggybacker's own task is being cancelled — propagate. Don't
            # touch _inflight; the originator (or its own cancellation path)
            # owns cleanup.
            raise
        except Exception:
            # Originator's future errored. Don't piggyback; fall through and
            # start our own fetch under the same key. Identity-compare on
            # pop: only remove the failed future if it's still the one
            # we observed. A new coroutine could have replaced it; without
            # this guard we'd silently evict the new owner's entry.
            if _inflight.get(key) is existing:
                _inflight.pop(key, None)

    fut: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
    _inflight[key] = fut
    try:
        # Cap _inflight via simple LRU-like eviction so a viewport-spam attack
        # can't grow the dict unbounded. Pop oldest only when over cap and not
        # the entry we just inserted.
        if len(_inflight) > fanout.MAX_INFLIGHT:
            oldest = next(iter(_inflight))
            if oldest != key:
                _inflight.pop(oldest, None)
        if multi_source:
            fetched = await asyncio.gather(
                *[
                    _fetch_source_vehicles(
                        app,
                        src,
                        _geopos_request(src, cx, cy, max_dist, posMode),
                        _proxy,
                    )
                    for src in sources
                ]
            )
            vehicles: list[dict[str, Any]] = []
            errors: list[str] = []
            for src, res in fetched:
                if "error" in res:
                    errors.append(str(res["error"]))
                    _record_feed_error(src)
                    continue
                source_id = str(src.get("id") or "")
                source_vehicles = _flatten_vehicles(res)
                _record_feed_health(src, res, source_vehicles)
                for vehicle in source_vehicles:
                    vehicle["source"] = source_id
                    vehicles.append(vehicle)
            if errors and len(errors) == len(fetched):
                out = {"error": errors[0]}
            else:
                deduped = _dedup_vehicles(vehicles)
                # Trim AFTER dedup: a plan-only copy inside the viewport must
                # not survive when the live duplicate outside the old ring was
                # what won the dedup.
                if max_dist > view_ring_m:
                    deduped = _filter_vehicles_to_ring(deduped, cx, cy, view_ring_m)
                out = _vehicle_payload(deduped)
        else:
            source = sources[0]
            request = _geopos_request(source, cx, cy, max_dist, posMode)
            res = await _proxy._hafas_call_via_app(app, "JourneyGeoPos", request)
            if "error" in res:
                _record_feed_error(source)
                out = {"error": res["error"]}
            else:
                vehicles = _flatten_vehicles(res)
                _record_feed_health(source, res, vehicles)
                out = _vehicle_payload(vehicles)
        if not fut.done():
            fut.set_result(out)
        return out
    except asyncio.CancelledError:
        # Originator cancelled mid-flight. Propagate cancellation to any
        # piggyback awaiters so they don't hang.
        if not fut.done():
            fut.cancel()
        raise
    except Exception as e:
        if not fut.done():
            fut.set_exception(e)
        raise
    finally:
        # Identity-compare: only remove if `inflight[key]` is still OUR
        # future. A racing originator that won the next slot must not be
        # silently evicted.
        if _inflight.get(key) is fut:
            _inflight.pop(key, None)


def _lookup_subscriber(request: Request) -> tuple[fanout.Subscriber | None, str | None]:
    """Common subscriber-lookup for the sidecar POST endpoints.

    Returns (sub, error_code) where error_code is one of:
      None — sub is valid
      'missing_cookie' — no cookie at all → 401
      'unknown_connection' — cookie present but subscriber gone → 409
      'origin_mismatch' — Origin header check failed → 403
    """
    if not _check_origin(request):
        _audit(
            "origin-mismatch",
            _client_ip(request),
            origin=request.headers.get("Origin", "<missing>"),
        )
        return None, "origin_mismatch"
    cid = request.cookies.get(SSE_COOKIE_NAME)
    if not cid:
        return None, "missing_cookie"
    sub = fanout.registry.get(cid)
    if sub is None:
        _audit("invalid-cookie", _client_ip(request))
        return None, "unknown_connection"
    return sub, None


def _err_response(code: str) -> JSONResponse:
    status = {
        "origin_mismatch": 403,
        "missing_cookie": 401,
        "unknown_connection": 409,
        "body_too_large": 413,
    }.get(code, 400)
    return JSONResponse(status_code=status, content={"error": code})


# Token-bucket for /api/stream POST endpoints. Two-layer protection:
# - per-Subscriber: 5/s refill, burst 15. Stops a single connection from
#   spamming its own session. This is the layer that 429'd normal map
#   panning (old burst 3 / 1-per-s → the 4th quick pan got a 429); at
#   burst 15 / 5-per-s it comfortably clears the ~4 POSTs/s ceiling the
#   250ms viewport debounce allows while still capping a spam loop.
# - per-IP: 6/s refill, burst 40. Closes the cookie-rotation bypass (one
#   IP, up to MAX_SUBSCRIBERS_PER_IP=20 subscribers, each with its own
#   per-sub bucket). This bucket is shared across /viewport, /select,
#   /journey and /stationboard, so it also caps HAFAS-costly stationboard
#   POST-spam — hence kept tighter than the per-sub layer. Burst 40
#   absorbs the auto-expand cascade (up to ~24 /stationboard POSTs in a
#   couple seconds) plus concurrent panning.
#
# Upstream (HAFAS) vehicle-fanout cost is separately bounded by the GLOBAL
# fire_tick token bucket (2/s) + singleflight, so accepted viewport POSTs
# can't amplify to HAFAS regardless of these limits.
_post_rate_per_ip: dict[str, tuple[float, float]] = {}  # ip → (tokens, last_refill)
# Env override (BUSRADAR_POST_RATE_BURST) is for the E2E suite, which
# replays ~20 pages from the same 127.0.0.1 in two minutes.
_POST_RATE_PER_IP_BURST = float(os.environ.get("BUSRADAR_POST_RATE_BURST", "40"))
_POST_RATE_PER_IP_REFILL = 6.0  # tokens/s
_POST_RATE_SUB_BURST = 15.0
_POST_RATE_SUB_REFILL = 5.0  # tokens/s
_POST_RATE_PER_IP_MAX_KEYS = 4096


def _post_rate_check(sub: fanout.Subscriber) -> bool:
    """Returns True if a POST is allowed. State is per-Subscriber so two
    different IPs / cookies have independent buckets."""
    now = time.monotonic()
    tokens = min(
        _POST_RATE_SUB_BURST,
        sub.post_rate_tokens + (now - sub.post_rate_last_refill) * _POST_RATE_SUB_REFILL,
    )
    sub.post_rate_last_refill = now
    if tokens >= 1.0:
        sub.post_rate_tokens = tokens - 1.0
        return True
    sub.post_rate_tokens = tokens
    return False


def _post_rate_check_ip(ip: str) -> bool:
    """Returns True if a POST from this IP is allowed under the per-IP cap.
    Defends against cookie-rotation attacks where one IP holds 20 subscribers
    and would otherwise get 60 POSTs/s (3 × 20 burst) across them.

    `ip` should already be canonicalized (IPv4 stays, IPv6 collapses to /64)
    so an attacker with a routed /64 sees one bucket, not 2^64."""
    if not ip:
        # Empty IP means request.client was None (unix socket, misconfigured
        # trusted-proxy header stripping). Deny by default — allowing was
        # an amplification loophole: an attacker who could route through
        # such a proxy would collapse to a single unrated bucket and bypass
        # the per-IP cap entirely (white-hat PIV finding).
        return False
    now = time.monotonic()
    # Eviction first — if we're at the keyspace cap, drop the oldest entry
    # BEFORE inserting the new one. The previous shape ran eviction only in
    # the accept branch, so an attacker who rotates IPs through the deny
    # path could grow the dict past the cap.
    if len(_post_rate_per_ip) >= _POST_RATE_PER_IP_MAX_KEYS and ip not in _post_rate_per_ip:
        try:
            oldest = next(iter(_post_rate_per_ip))
            _post_rate_per_ip.pop(oldest, None)
        except StopIteration:
            pass
    bucket = _post_rate_per_ip.get(ip)
    if bucket is None:
        tokens, last_refill = _POST_RATE_PER_IP_BURST, now
    else:
        tokens, last_refill = bucket
    tokens = min(_POST_RATE_PER_IP_BURST, tokens + (now - last_refill) * _POST_RATE_PER_IP_REFILL)
    if tokens >= 1.0:
        _post_rate_per_ip[ip] = (tokens - 1.0, now)
        return True
    _post_rate_per_ip[ip] = (tokens, now)
    return False


def _rate_check_request(request: Request, sub: fanout.Subscriber | None = None) -> bool:
    """Combined per-IP + per-subscriber rate-check for a POST. The IP is
    canonicalized so an IPv6 attacker with a routed /64 doesn't get 2^64
    fresh buckets. When `sub` is None (legacy unauth endpoints) only the
    per-IP gate runs."""
    ip = fanout.canonicalize_ip(_client_ip(request))
    if not _post_rate_check_ip(ip):
        _maybe_log_post_reject("ip", ip)
        return False
    if sub is not None and not _post_rate_check(sub):
        _maybe_log_post_reject("sub", ip)
        return False
    return True


# SEC-215: surface a sustained POST rate-limit hit (probable scraping/DoS
# probe) to the journal. Rate-limited to 1/min per scope+ip-hash so a spam
# client can't turn the log line itself into a secondary flood-DoS, and the
# key dict is FIFO-bounded so IP-rotation can't grow it unbounded. IP is
# hashed (DPP-254), never logged raw. This is the SOFT per-request limiter;
# the HARD connection-exhaustion vector is logged separately by
# fanout._maybe_log_cap_reject.
_post_reject_log_last: dict[str, float] = {}
_POST_REJECT_LOG_RATE = 60.0  # seconds between logs per scope+ip-hash
_POST_REJECT_LOG_MAX_KEYS = 4096


def _maybe_log_post_reject(scope: str, ip: str) -> None:
    import hashlib

    now = time.monotonic()
    ip_hash = hashlib.sha256(ip.encode()).hexdigest()[:8] if ip else "noip"
    key = f"{scope}:{ip_hash}"
    last = _post_reject_log_last.get(key, 0.0)
    if now - last < _POST_REJECT_LOG_RATE:
        return
    # Evict oldest before inserting a new key so IP/scope rotation through the
    # deny path can't grow the dict past the cap (mirrors _post_rate_per_ip).
    if len(_post_reject_log_last) >= _POST_REJECT_LOG_MAX_KEYS and key not in _post_reject_log_last:
        _post_reject_log_last.pop(next(iter(_post_reject_log_last)), None)
    _post_reject_log_last[key] = now
    log.warning("[sse] post-rate-reject scope=%s ip_hash=%s", scope, ip_hash)


async def _read_body_with_limit(request: Request, limit: int) -> bytes | None:
    """Read body up to `limit` bytes. Returns None if Content-Length advertises
    more than the limit (pre-read rejection) OR if the streamed body exceeds
    the limit. Avoids buffering an attacker-supplied gigabyte payload."""
    cl = request.headers.get("content-length")
    if cl is not None:
        try:
            if int(cl) > limit:
                return None
        except ValueError:
            return None
    buf = bytearray()
    async for chunk in request.stream():
        buf.extend(chunk)
        if len(buf) > limit:
            return None
    return bytes(buf)


def _lid_coords(lid: str) -> tuple[float, float] | None:
    """Extract (lat, lon) from a HAFAS LID's X=/Y= fields, if present."""
    mx = re.search(r"(?:^|@)X=(-?[0-9]+)", lid)
    my = re.search(r"(?:^|@)Y=(-?[0-9]+)", lid)
    if not mx or not my:
        return None
    lon = int(mx.group(1)) / 1_000_000
    lat = int(my.group(1)) / 1_000_000
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        return None
    return lat, lon


def _sources_for_lid(lid: str) -> list[dict[str, Any]]:
    """Sources whose coverage contains the LID, or all sources when the LID
    carries no usable coordinates."""
    sources = busradar_config.hafas_sources()
    coords = _lid_coords(lid)
    if coords is None:
        return sources
    lat, lon = coords
    matched = busradar_config.all_sources_for_viewport((lat, lon, lat, lon))
    return matched or sources


async def _fetch_journey_for_subscriber(app: FastAPI, jid: str) -> dict[str, Any]:
    """Shared HAFAS journey fetch with cache. Singleflight collapses concurrent
    fetches for the same jid across subscribers onto a single upstream call."""
    # Resolve `_hafas_call_via_app` via the proxy module so that tests
    # patching `proxy._hafas_call_via_app` reach this call site too.
    import proxy as _proxy

    sources = busradar_config.hafas_sources()
    if len(sources) <= 1:

        async def fetch_fn() -> dict[str, Any]:
            return await _proxy._hafas_call_via_app(
                app, "JourneyDetails", {"jid": jid, "getPolyline": True}
            )
    else:

        async def fetch_fn() -> dict[str, Any]:
            last: dict[str, Any] | None = None
            for src in sources:
                res = await _proxy._hafas_call_via_app(
                    app, "JourneyDetails", {"jid": jid, "getPolyline": True}, source=src
                )
                if "error" not in res:
                    return res
                last = res
            return last or {"error": "not_configured"}

    return await cached_singleflight(
        cache=_journey_cache,
        lock=_journey_cache_lock,
        inflight=_inflight_journey,
        key=jid,
        ttl=_JOURNEY_CACHE_TTL,
        evict_at=200,
        evict_keep=100,
        fetch_fn=fetch_fn,
    )


async def _fetch_sub_vehicles(app: FastAPI, sub: fanout.Subscriber) -> dict[str, Any] | None:
    """Call the viewport fetch with the subscriber's provider selection.

    The three-argument call is kept for subscribers that never sent a provider
    list, preserving the legacy fetch path and its tests.
    """
    if sub.viewport is None:
        return None
    if sub.enabled_sources is None:
        return await _fetch_vehicles_for_viewport(app, sub.viewport, sub.pos_mode)
    return await _fetch_vehicles_for_viewport(app, sub.viewport, sub.pos_mode, sub.enabled_sources)


def _stationboard_filter(src: dict[str, Any]) -> str:
    if busradar_config.is_train_source(src):
        return busradar_config.source_rail_filter(src)
    return busradar_config.source_bus_filter(src)


async def _fetch_stationboard_for_subscriber(
    app: FastAPI,
    lid: str,
    board_type: str = "DEP",
    dur: int = 60,
    source_id: str | None = None,
) -> dict[str, Any]:
    """Shared HAFAS stationboard fetch with cache. Singleflight by
    (lid, board_type, dur, source) so concurrent subscribers for the same stop
    and side share whenever they want the same window. Without `source_id` the
    LID coordinates narrow the candidate set and a non-empty board wins; with
    `source_id` the selected provider handles the board directly."""
    import proxy as _proxy

    cache_key: tuple[Any, ...] = (lid, board_type, dur, source_id or "")
    multi_source = len(busradar_config.hafas_sources()) > 1
    selected: dict[str, Any] | None = None
    if source_id is not None:
        selected = next(
            (
                src
                for src in busradar_config.hafas_sources()
                if busradar_config.source_key(src) == source_id
            ),
            None,
        )
        if selected is None:
            return {"error": "not_configured"}

    if selected is not None:

        async def fetch_fn() -> dict[str, Any]:
            return await _proxy._hafas_call_via_app(
                app,
                "StationBoard",
                {
                    "stbLoc": {"lid": lid},
                    "type": board_type,
                    "dur": dur,
                    "jnyFltrL": [
                        {"type": "PROD", "mode": "INC", "value": _stationboard_filter(selected)}
                    ],
                },
                source=selected,
            )
    elif not multi_source:

        async def fetch_fn() -> dict[str, Any]:
            return await _proxy._hafas_call_via_app(
                app,
                "StationBoard",
                {
                    "stbLoc": {"lid": lid},
                    "type": board_type,
                    "dur": dur,
                    "jnyFltrL": [{"type": "PROD", "mode": "INC", "value": "32"}],
                },
            )
    else:

        async def fetch_fn() -> dict[str, Any]:
            first_empty: dict[str, Any] | None = None
            last: dict[str, Any] | None = None
            for src in _sources_for_lid(lid):
                res = await _proxy._hafas_call_via_app(
                    app,
                    "StationBoard",
                    {
                        "stbLoc": {"lid": lid},
                        "type": board_type,
                        "dur": dur,
                        "jnyFltrL": [
                            {"type": "PROD", "mode": "INC", "value": _stationboard_filter(src)}
                        ],
                    },
                    source=src,
                )
                if "error" in res:
                    last = res
                    continue
                if res.get("jnyL"):
                    return res
                if first_empty is None:
                    first_empty = res
            return first_empty or last or {"error": "not_configured"}

    return await cached_singleflight(
        cache=_stationboard_cache,
        lock=_stationboard_cache_lock,
        inflight=_inflight_stationboard,
        key=cache_key,
        ttl=_STATIONBOARD_CACHE_TTL,
        evict_at=500,
        evict_keep=250,
        fetch_fn=fetch_fn,
    )


class TrainsPayload(BaseModel):
    """Opt-in/opt-out for the 30-minute train layer."""

    model_config = ConfigDict(extra="forbid")
    enabled: bool
    # Remaining seconds after a page reload. The server clamps this to the
    # 30-minute cap; None means a fresh full slot.
    remaining: int | None = Field(default=None, ge=1, le=TRAIN_TRACKING_MAX_SECONDS)


class SelectPayload(BaseModel):
    """Client tells the server which journey or stationboard the subscriber
    currently wants pushed on every tick. The `selection` is a discriminated
    union over `fanout.Selection`, or `null` to clear.

    Wire format:
        {"selection": {"kind": "journey", "jid": "..."}}
        {"selection": {"kind": "stationboard", "lid": "A=1@L=..."}}
        {"selection": null}
    """

    model_config = ConfigDict(extra="forbid")
    selection: fanout.Selection | None = None

    @field_validator("selection")
    @classmethod
    def validate_selection(cls, v: fanout.Selection | None) -> fanout.Selection | None:
        if v is None:
            return None
        if isinstance(v, fanout.JourneySelection) and not JID_PATTERN.match(v.jid):
            raise ValueError("invalid jid")
        if isinstance(v, fanout.StationSelection) and not lid_is_safe(v.lid):
            raise ValueError("invalid lid")
        return v


# Selection→fetcher dispatch table. Single source of truth for adding new
# selection types — register here + add the Pydantic model in fanout.py and
# the SSE loop picks it up via type(sel).
async def _fetch_for_selection(
    app: FastAPI, sel: fanout.Selection
) -> tuple[str | None, dict[str, Any] | None]:
    """Run the right HAFAS fetch for `sel` and return (event_name, payload).
    On upstream error returns ("error", {...}) so the caller can emit a
    sanitized error event without leaking taxonomy."""
    if isinstance(sel, fanout.JourneySelection):
        result = await _fetch_journey_for_subscriber(app, sel.jid)
        if "error" in result:
            return ("error", {"reason": "upstream", "selection": "journey"})
        return ("journey", {"jid": sel.jid, "journey": result})
    if isinstance(sel, fanout.StationSelection):
        if sel.source is None:
            result = await _fetch_stationboard_for_subscriber(app, sel.lid, sel.board_type, sel.dur)
        else:
            result = await _fetch_stationboard_for_subscriber(
                app, sel.lid, sel.board_type, sel.dur, sel.source
            )
        if "error" in result:
            return ("error", {"reason": "upstream", "selection": "stationboard"})
        payload: dict[str, Any] = {
            "lid": sel.lid,
            "boardType": sel.board_type,
            "stationboard": tag_board_result(app, sel.lid, sel.board_type, result),
        }
        if sel.source is not None:
            payload["source"] = sel.source
        return ("stationboard", payload)
    return (None, None)


# Background Steig-backfill tasks; kept referenced so they aren't GC'd
# mid-flight, discarded on completion.
_backfill_tasks: set[asyncio.Task[None]] = set()


def _schedule_steig_backfill(app: FastAPI, unresolved: list[str], service_date: str) -> None:
    async def _fetch(jid: str) -> dict[str, Any]:
        return await _fetch_journey_for_subscriber(app, jid)

    task = asyncio.create_task(steig.backfill(unresolved, service_date, _fetch))
    _backfill_tasks.add(task)
    task.add_done_callback(_backfill_tasks.discard)


def tag_board_result(
    app: FastAPI, lid: str, board_type: str, result: dict[str, Any]
) -> dict[str, Any]:
    """Return the board enriched with a per-row `platforms` array (Steig extId
    or null, aligned to jnyL) when it is a DEP board of a configured Steig
    family; otherwise the board unchanged. Shared by the SSE push AND the REST
    /api/stationboard initial-load path, so the FIRST render is already
    Steig-filtered (no ~tick delay) whenever the cache is warm. Tags ride in a
    shallow copy — the shared 10s board cache is never mutated. Unresolved jids
    schedule a non-blocking background backfill; those rows fail open (shown on
    both Steige) until a warm cycle / next push resolves them."""
    if board_type != "DEP":
        return result
    ext_id = steig.extid_from_lid(lid)
    if ext_id is None or steig.family_for(ext_id) is None:
        return result
    service_date = datetime.now(ZoneInfo("Europe/Berlin")).strftime("%Y%m%d")
    platforms, unresolved = steig.tag_board(result, ext_id, service_date)
    if unresolved:
        _schedule_steig_backfill(app, unresolved, service_date)
    return {**result, "platforms": platforms}


_STEIG_WARM_INTERVAL_S = 600.0  # keep the Steig cache warm well within the 6h TTL


async def _warm_steig_families(app: FastAPI) -> None:
    """Resolve each configured Steig family's current DEP-board journeys into
    the Steig cache, so an opened board is tagged immediately (from a warm
    cache) instead of failing open until backfill. One board fetch + a bounded
    JD backfill per family; almost all JDs are cache hits after the first cycle.
    dur=1440 matches the client's initial REST fetch window."""
    service_date = datetime.now(ZoneInfo("Europe/Berlin")).strftime("%Y%m%d")

    async def _fetch(jid: str) -> dict[str, Any]:
        return await _fetch_journey_for_subscriber(app, jid)

    for fam in steig.families():
        ext_id = next(iter(fam))
        board = await _fetch_stationboard_for_subscriber(app, f"A=1@L={ext_id}@", "DEP", 1440)
        if "error" in board:
            continue
        jids = [
            j["jid"] for j in board.get("jnyL", []) if isinstance(j.get("jid"), str) and j["jid"]
        ]
        if jids:
            await steig.backfill(jids, service_date, _fetch)


async def steig_warm_loop(app: FastAPI) -> None:
    """Warm the Steig cache at startup and every _STEIG_WARM_INTERVAL_S so the
    filter engages on the first board open instead of after a cold backfill."""
    while True:
        try:
            await _warm_steig_families(app)
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("[steig] warm cycle failed")
        await asyncio.sleep(_STEIG_WARM_INTERVAL_S)


_FOLLOW_RING_M = 3000  # ring radius for the REPORT_ONLY off-ring follow lookup
_FOLLOW_QUANTIZE = 5000  # ~0.005 deg grid for the follow-lookup cache key
_FOLLOW_GEOPOS_TTL = 8.0  # short TTL: real GPS updates ~30s; caps re-fetch + dedups followers


async def _real_pos_for_offring_follow(
    app: FastAPI,
    jid: str,
    detail_res: tuple[str, dict[str, Any]],
    snap: object,
) -> tuple[str, dict[str, Any]]:
    """REPORT_ONLY follow: JourneyDetails only returns an INTERPOLATED position.
    When the followed bus is OUTSIDE the viewport ring (so its real GPS position
    isn't in `snap`, the viewport vehicles payload), do one small REPORT_ONLY
    JourneyGeoPos centered on the interpolated position and splice the bus's
    REAL position into the journey payload, so the client's follow-pan chases
    the real bus off-screen instead of the interpolated estimate.

    The lookup goes through `cached_singleflight` keyed on the QUANTIZED ring
    center, so concurrent followers of nearby off-ring buses collapse onto one
    upstream call and re-fetch is capped by the short TTL — the follow path must
    not escape the dedup the viewport/journey paths rely on.

    Returns detail_res unchanged (NO position splice) when the bus is already in
    `snap` (real position already delivered via vehicles), when there is no
    interpolated center to search around (journey ended / not started), or when
    the GeoPos lookup fails / the bus currently reports no GPS position. Never
    mutates the shared/cached journey dict — the real position is spliced into a
    shallow copy."""
    vehicles = snap.get("vehicles", []) if isinstance(snap, dict) else []
    if any(v.get("jid") == jid for v in vehicles):
        return detail_res  # in-ring: the real position already reached the client

    result = detail_res[1].get("journey") or {}
    jny = result.get("journey") or {}
    pos = jny.get("pos") or {}
    cx, cy = pos.get("x"), pos.get("y")
    if not cx or not cy:
        return detail_res  # no interpolated center (journey ended / not started)

    # Query the deterministic cell center so the cached result is valid for any
    # follower whose interpolated position quantizes to the same cell.
    qx = round(cx / _FOLLOW_QUANTIZE) * _FOLLOW_QUANTIZE
    qy = round(cy / _FOLLOW_QUANTIZE) * _FOLLOW_QUANTIZE

    import proxy as _proxy

    async def _fetch() -> dict[str, Any]:
        return await _proxy._hafas_call_via_app(
            app,
            "JourneyGeoPos",
            {
                "ring": {"cCrd": {"x": qx, "y": qy}, "maxDist": _FOLLOW_RING_M},
                "perSize": 120,
                "perStep": 10,
                "jnyFltrL": [{"type": "PROD", "mode": "INC", "value": "32"}],
                "trainPosMode": "REPORT_ONLY",
            },
        )

    try:
        geo = await cached_singleflight(
            cache=_follow_geopos_cache,
            lock=_follow_geopos_lock,
            inflight=_inflight_follow_geopos,
            key=(qx, qy),
            ttl=_FOLLOW_GEOPOS_TTL,
            evict_at=200,
            evict_keep=100,
            fetch_fn=_fetch,
        )
    except Exception:
        return detail_res
    if not isinstance(geo, dict) or "error" in geo:
        return detail_res

    match = next((j for j in geo.get("jnyL", []) if j.get("jid") == jid), None)
    real = match.get("pos") if match else None
    if not real or not real.get("x") or not real.get("y"):
        return detail_res  # bus reports no GPS right now → keep the interpolated pos

    new_jny = dict(jny)
    new_jny["pos"] = {"x": real["x"], "y": real["y"]}
    new_result = dict(result)
    new_result["journey"] = new_jny
    return ("journey", {**detail_res[1], "journey": new_result})


def _report_only_should_emit(now_tick_push: int, last: int | None) -> bool:
    """REPORT_ONLY emit gate. Emit only when a tick-aligned push has happened
    since this subscriber's last emit (`now_tick_push != last`), or on the very
    first push for the subscriber (`last is None`). A non-tick-aligned push
    (CALC intra-cycle fire) or a viewport-POST wake (fire_tick) leaves
    `tick_push_seq` unchanged → `now == last` → skip. Extracted so the gate
    decision is unit-tested directly rather than mirrored in a test."""
    return last is None or now_tick_push != last


async def handle_sse_stream(request: Request, app_version: str) -> Response:
    """SSE endpoint handler. Subscribers receive `vehicles` events whenever a
    HAFAS tick is detected, plus `connected` count updates and `:keepalive`
    comments. State changes (viewport, selection) come in via the sidecar
    POST endpoints, identified by an HttpOnly cookie set on this first
    GET response. Connection-id is never written to JS or to access_log.
    Last-Event-ID is deliberately ignored — every reconnect is a fresh
    subscriber with a fresh state. The browser auto-reconnects on drop."""

    # Cross-origin embeds (<img src>, <link rel=preload>, no-cors fetch) can
    # otherwise open a connection-slot from a victim's IP without the
    # attacker being able to read the body. SameSite=Strict doesn't help
    # here because we're SETTING the cookie on this response, not reading
    # one. Browsers send Sec-Fetch-Site on every request; legitimate
    # same-origin SSE has `same-origin`, attacker iframes have `cross-site`.
    fetch_site = request.headers.get("Sec-Fetch-Site")
    if fetch_site is not None and fetch_site not in ("same-origin", "none"):
        # `none` covers direct navigation / curl. `same-origin` is the
        # browser case. Anything else (cross-site, cross-origin, same-site)
        # is rejected; legitimate clients don't hit this branch.
        _audit("cross-origin-stream", _client_ip(request), fetch_site=fetch_site)
        return JSONResponse(status_code=403, content={"error": "cross_origin"})

    # Defense-in-depth: if Origin is present, it MUST be in the allow-list.
    # Missing Origin is OK (curl, direct nav, browsers omit it for top-level
    # GETs without referrer policy). This catches header-stripping intermediaries
    # that drop Sec-Fetch-Site but preserve Origin.
    origin = request.headers.get("Origin")
    if origin is not None and origin not in ALLOWED_ORIGINS:
        _audit("origin-mismatch", _client_ip(request), origin=origin)
        return JSONResponse(status_code=403, content={"error": "origin_mismatch"})

    ip = _client_ip(request)
    try:
        sub = await fanout.registry.subscribe(ip)
    except fanout.CapExceeded as e:
        retry_after = secrets.randbelow(61) + 30  # 30-90s jitter
        return JSONResponse(
            status_code=429,
            content={
                "error": "rate_limit",
                "scope": e.scope,
                "limit": e.limit,
                "retryAfter": retry_after,
            },
            headers={"Retry-After": str(retry_after)},
        )
    # Tick calibrator drops to IDLE_CALIB_INTERVAL=30min when no client
    # activity is recorded. Mark this subscriber as active so the
    # calibrator keeps probing at the 5min rate — and crucially, keep
    # marking it active as long as the SSE stream is open, not just
    # while ticks are being detected (HAFAS sometimes goes minutes
    # without position changes; without this, the calibrator went idle
    # and stopped probing entirely, freezing the live view).
    client_activity.subscriber_joined()

    async def event_generator() -> AsyncGenerator[str, None]:
        try:
            # First event: client knows the stream is live + the app version
            # + the SSE protocol version (incremented on incompatible changes).
            yield _format_sse(
                "subscribe",
                {
                    "tickSeq": fanout.tick_seq,
                    "appVersion": app_version,
                    "protocol": SSE_PROTOCOL_VERSION,
                },
            )
            # Emit current connected count up front so the UI doesn't wait
            # up to 30s (one HAFAS tick) before showing it.
            yield _format_sse("connected", {"count": len(fanout.registry)})

            local_seq = fanout.tick_seq
            last_connected_count = len(fanout.registry)

            while True:
                # Wait either for a new tick or, in absence of one, for a
                # randomized keepalive interval. asyncio.wait_for raises
                # TimeoutError, which is the keepalive signal.
                keepalive = random.uniform(SSE_KEEPALIVE_MIN, SSE_KEEPALIVE_MAX)
                try:
                    async with fanout.tick_condition:
                        await asyncio.wait_for(
                            # B023: the lambda is consumed synchronously inside this
                            # iteration (before local_seq is reassigned below), so it
                            # captures the current value — no deferred-closure bug.
                            # `or sub.force_emit` lets a per-sub posMode poke wake
                            # this loop without a global tick_seq bump.
                            fanout.tick_condition.wait_for(
                                lambda: fanout.tick_seq > local_seq or sub.force_emit  # noqa: B023
                            ),
                            timeout=keepalive,
                        )
                        # Consume the per-sub wake UNDER the lock and BEFORE any
                        # continue/await/yield below, so a REPORT_ONLY-gate skip or
                        # an emit can't leave force_emit=True and hot-spin the loop,
                        # and a poke landing here isn't lost. On a force_emit-only
                        # wake tick_seq is unchanged, so this assignment is a no-op
                        # and the next real tick still wakes us. TimeoutError skips
                        # this (force_emit survives → next wait_for emits).
                        local_seq = fanout.tick_seq
                        sub.force_emit = False
                    # Keep calibrator in ACTIVE_CALIB_INTERVAL (5min) mode.
                    client_activity.touch()
                except TimeoutError:
                    yield _format_keepalive()
                    continue

                # Connected-count is emitted on EVERY tick wake (~10s),
                # before the REPORT_ONLY skip below — otherwise in "Nur GPS"
                # mode the counter only refreshed on the 1-in-3 emitted tick
                # (~30s lag when someone joins/leaves). It's a tiny event and
                # only fires when the count actually changed.
                count = len(fanout.registry)
                if count != last_connected_count:
                    last_connected_count = count
                    yield _format_sse("connected", {"count": count})

                # REPORT_ONLY: emit only on a push that sse_push_loop aligned
                # to the HAFAS GPS tick. Real GPS refreshes every ~30 s, so a
                # 10 s push that isn't tick-aligned would re-send an identical
                # payload and spend HAFAS budget on nothing. Anchored to
                # fanout.tick_push_seq (bumped only by a tick-aligned
                # fire_push_tick, NOT by handle_viewport's fire_tick) — so the
                # emit lands right after the upstream refresh and other users'
                # viewport POSTs don't shift this sub's cadence.
                # last_emitted_tick_push_seq starts as None so the first tick
                # after subscribe (or after a posMode toggle) always emits.
                vehicles_due = True
                if sub.pos_mode == "REPORT_ONLY":
                    now_tick_push = fanout.tick_push_seq
                    if not _report_only_should_emit(now_tick_push, sub.last_emitted_tick_push_seq):
                        vehicles_due = False
                    else:
                        sub.last_emitted_tick_push_seq = now_tick_push
                    if not vehicles_due and sub.trains_until is None:
                        continue

                now_mono = time.monotonic()
                trains_due = sub.trains_until is not None and now_mono < sub.trains_until
                trains_expired = sub.trains_until is not None and not trains_due
                if trains_expired:
                    sub.trains_until = None

                # New tick. Fetch vehicles + detail (if a selection is set)
                # in parallel so per-tick wall-clock is max(latencies), not
                # sum. asyncio.gather with return_exceptions keeps a detail
                # fetch failure from killing the vehicles emit and vice versa.
                sel = sub.selection
                sel_seq_at_start = sub.selection_seq

                tasks: list[Awaitable[Any]] = []
                tasks.append(
                    _fetch_sub_vehicles(request.app, sub)
                    if vehicles_due and sub.viewport
                    else _noop_async(None)
                )
                tasks.append(
                    _fetch_for_selection(request.app, sel)
                    if vehicles_due and sel is not None
                    else _noop_async(None)
                )
                tasks.append(
                    _fetch_trains_for_viewport(request.app, sub.viewport)
                    if trains_due and sub.viewport
                    else _noop_async(None)
                )

                results = await asyncio.gather(*tasks, return_exceptions=True)
                snap, detail_res, train_res = results[0], results[1], results[2]

                # In REPORT_ONLY, splice the followed bus's REAL GPS position
                # into the journey payload when it is off the viewport ring
                # (one extra GeoPos, only in that case), so follow-bus tracks
                # the real position off-screen instead of the interpolated one.
                # Done here, BEFORE yield_start, so this upstream await isn't
                # charged to the slow-consumer backpressure window; the
                # selection-seq guard below then re-checks after the await.
                if (
                    sub.pos_mode == "REPORT_ONLY"
                    and isinstance(sel, fanout.JourneySelection)
                    and isinstance(detail_res, tuple)
                    and detail_res[0] == "journey"
                ):
                    detail_res = await _real_pos_for_offring_follow(
                        request.app, sel.jid, detail_res, snap
                    )

                # Wall-clock from here on measures the time the framework
                # spent flushing yields to the client. A blocked socket-send
                # under TCP zero-window pressure inflates this; ≥5 consecutive
                # slow batches kicks the subscriber off so the task can't be
                # pinned forever by a misbehaving consumer.
                yield_start = time.monotonic()

                # Emit vehicles first (the map updates fastest).
                if vehicles_due and sub.viewport:
                    if isinstance(snap, Exception):
                        yield _format_sse(
                            "error",
                            {"reason": "upstream", "stale": True},
                        )
                    elif isinstance(snap, dict) and "error" in snap:
                        # Map all HAFAS-bucketed error codes to one opaque
                        # client-facing reason (SEC-236: don't leak internal
                        # state taxonomy via differential responses).
                        yield _format_sse(
                            "error",
                            {"reason": "upstream", "stale": True},
                        )
                    elif isinstance(snap, dict):
                        yield _format_sse("vehicles", snap)

                if trains_due or trains_expired:
                    remaining = max(0, int(sub.trains_until - now_mono)) if sub.trains_until else 0
                    if trains_expired:
                        yield _format_sse(
                            "trains",
                            {"enabled": False, "expired": True, "remaining": 0, "trains": []},
                        )
                    elif isinstance(train_res, Exception) or (
                        isinstance(train_res, dict) and "error" in train_res
                    ):
                        yield _format_sse(
                            "trains",
                            {
                                "enabled": True,
                                "remaining": remaining,
                                "trains": [],
                                "error": "upstream",
                            },
                        )
                    elif train_res is None:
                        yield _format_sse(
                            "trains",
                            {"enabled": True, "remaining": remaining, "trains": []},
                        )
                    elif isinstance(train_res, dict):
                        yield _format_sse(
                            "trains",
                            {
                                "enabled": True,
                                "remaining": remaining,
                                "trains": train_res.get("trains", []),
                            },
                        )

                # Detail-panel push. Selection-seq guard discards stale fetch
                # results for a selection the user has already swapped away
                # from. Dispatch happens via _fetch_for_selection() which
                # returns (event_name, payload) or ("error", ...).
                if (
                    sel is not None
                    and sub.selection_seq == sel_seq_at_start
                    and sub.selection == sel
                ):
                    if isinstance(detail_res, Exception):
                        yield _format_sse(
                            "error", {"reason": "upstream", "selection": sel.event_name()}
                        )
                    elif isinstance(detail_res, tuple):
                        event_name, payload = detail_res
                        if event_name:
                            yield _format_sse(event_name, payload)

                # Always emit `connected` after a tick (coalesces with any
                # add/remove that happened during this loop iteration).
                # NOTE: the primary connected-count emit now happens before
                # the REPORT_ONLY skip above (so the counter isn't 30s-laggy
                # in "Nur GPS"). This second check catches a count change
                # that occurred between that emit and the end of this
                # (non-skipped) iteration — cheap and only fires on change.
                count = len(fanout.registry)
                if count != last_connected_count:
                    last_connected_count = count
                    yield _format_sse("connected", {"count": count})

                # Slow-consumer backpressure detection. If the batch of yields
                # above took longer than the threshold, the client TCP buffer
                # was likely full; count a drop. Resets on every successful
                # fast batch so transient blips don't accumulate.
                if (time.monotonic() - yield_start) > SSE_SLOW_YIELD_THRESHOLD_S:
                    sub.consecutive_drops += 1
                else:
                    sub.consecutive_drops = 0

                if fanout.should_disconnect_slow_consumer(sub):
                    _audit("slow-consumer-disconnect", sub.ip, drops=sub.consecutive_drops)
                    break
        finally:
            # AsyncExitStack-style cleanup, but each step suppressed so a
            # later step still runs if an earlier one raises.
            try:
                await fanout.registry.unsubscribe(sub.connection_id)
            except Exception:
                log.exception("[sse] unsubscribe failed for cid")
            try:
                client_activity.subscriber_left()
            except Exception:
                log.exception("[sse] subscriber_left failed for cid")
            # Cookie cleared via headers on the StreamingResponse; the cookie
            # is path-scoped so the browser keeps it only for /api/stream/*
            # POSTs anyway. Task cancel happens at the StreamingResponse level
            # when the client disconnects (CancelledError propagates here).

    response = StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-store, must-revalidate",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )
    response.set_cookie(
        SSE_COOKIE_NAME,
        sub.connection_id,
        max_age=7200,
        httponly=True,
        secure=SSE_COOKIE_SECURE,
        samesite="strict",
        path=SSE_COOKIE_PATH,
    )
    return response


async def handle_viewport(request: Request) -> JSONResponse:
    """Update the viewport the subscriber's next tick should fetch."""
    raw = await _read_body_with_limit(request, SSE_BODY_LIMIT)
    if raw is None:
        _audit("body-too-large", _client_ip(request))
        return _err_response("body_too_large")

    sub, err = _lookup_subscriber(request)
    if err or sub is None:
        # sub is non-None whenever err is None; the extra check narrows for mypy.
        return _err_response(err or "unknown_connection")

    if not _rate_check_request(request, sub):
        return JSONResponse(
            status_code=429,
            content={"error": "rate_limit", "scope": "subscriber"},
            headers={"Retry-After": "1"},
        )

    try:
        payload = ViewportPayload.model_validate_json(raw)
    except Exception:
        return JSONResponse(status_code=422, content={"error": "invalid_payload"})

    new_bbox = (payload.swLat, payload.swLon, payload.neLat, payload.neLon)
    new_quantized = fanout.quantize_bbox(new_bbox)
    bbox_changed = sub.last_viewport_bbox != new_quantized
    posmode_changed = sub.pos_mode != payload.posMode
    if payload.sources is None:
        new_sources: tuple[str, ...] | None = None
    else:
        allowed = {busradar_config.source_key(src) for src in busradar_config.bus_sources()}
        new_sources = tuple(sorted({src for src in payload.sources if src in allowed}))
    sources_changed = sub.enabled_sources != new_sources
    sub.viewport = new_bbox
    if bbox_changed or posmode_changed or sources_changed:
        # Reset the REPORT_ONLY skip anchor so this explicit user action
        # (pan/zoom, mode switch, or provider toggle) emits on the very next
        # wake instead of waiting for the next tick-aligned push.
        # last_emitted_tick_push_seq is anchored to the global tick_push_seq,
        # which fire_tick() below does NOT bump — so without this reset a pan in
        # REPORT_ONLY woke the loop but the skip gate (no tick_push_seq advance)
        # suppressed the emit, and the new viewport's buses only appeared on the
        # next tick-aligned push. None means "next wake always emits", then it
        # re-anchors.
        sub.last_emitted_tick_push_seq = None
    sub.pos_mode = payload.posMode
    sub.enabled_sources = new_sources
    sub.last_viewport_bbox = new_quantized

    # Probe the viewport-cardinality inflection point. One-shot warning when
    # the registry holds enough distinct quantized bboxes that singleflight
    # cache collapsing stops being effective.
    fanout.registry.maybe_warn_viewport_inflection()

    # Wake the subscriber(s) that need fresh data. Two independent, throttled
    # paths so one user's actions can't flood HAFAS:
    #   - bbox change → global fire_tick (globally rate-limited): wakes every sub
    #     to refetch its own viewport, shared via singleflight per quantized bbox.
    #   - posMode/provider change → per-sub poke: wakes ONLY this sub for an
    #     immediate new-selection emit instead of waiting up to one push (≤10s).
    #     NOT a global fire_tick — that would amplify one UI action to all subs
    #     (white-hat finding). poke sets sub.force_emit + a per-sub-throttled,
    #     globally rate-limited notify; if throttled, force_emit still makes the
    #     next push emit. sub.pos_mode / sub.enabled_sources / sub.viewport /
    #     last_emitted_tick_push_seq=None are already set above, so poke is pure
    #     signaling and the loop fetches the new selection.
    # Independent ifs (not elif): if both changed, force_emit guarantees the emit
    # even when the global fire_tick bucket is empty. A single wake consumes both.
    if posmode_changed or sources_changed:
        await fanout.poke(sub)
    if bbox_changed:
        await fanout.fire_tick()
    return JSONResponse(content={"ok": True})


async def handle_select(request: Request) -> JSONResponse:
    """Tag a subscriber with a current journey or stationboard. The SSE loop
    then ships journey/stationboard events on every tick alongside vehicles
    until the subscriber selects 'none' or disconnects."""
    raw = await _read_body_with_limit(request, SSE_BODY_LIMIT)
    if raw is None:
        _audit("body-too-large", _client_ip(request))
        return _err_response("body_too_large")

    sub, err = _lookup_subscriber(request)
    if err or sub is None:
        # sub is non-None whenever err is None; the extra check narrows for mypy.
        return _err_response(err or "unknown_connection")

    if not _rate_check_request(request, sub):
        return JSONResponse(
            status_code=429,
            content={"error": "rate_limit", "scope": "subscriber"},
            headers={"Retry-After": "1"},
        )

    try:
        payload = SelectPayload.model_validate_json(raw)
    except ValidationError as e:
        # Audit-tag by inspecting Pydantic's structured error locations.
        loc_fields = {str(loc) for err_dict in e.errors() for loc in err_dict.get("loc", ())}
        # Discriminated-union failure paths surface their tag in the loc.
        if any("journey" in loc or "jid" in loc for loc in loc_fields):
            _audit("invalid-jid", _client_ip(request))
        elif any("stationboard" in loc or "lid" in loc for loc in loc_fields):
            _audit("invalid-lid", _client_ip(request))
        return JSONResponse(status_code=422, content={"error": "invalid_payload"})
    except Exception:
        return JSONResponse(status_code=422, content={"error": "invalid_payload"})

    new_selection = payload.selection  # already a JourneySelection / StationSelection / None

    # Fast-path: identical re-selection (e.g. user clicked the same bus again)
    # changes nothing. Skip the seq bump so the SSE loop's staleness guard
    # doesn't discard the next tick's in-flight fetch.
    if sub.selection == new_selection:
        return JSONResponse(content={"ok": True})

    sub.selection = new_selection
    # Monotonic counter the SSE loop checks against to discard fetch results
    # that complete after the user has swapped selection. Simple += is safe
    # because there is no `await` between read and write in this handler.
    sub.selection_seq += 1
    # No fire_tick() — it's a global broadcast for one user's panel-toggle.
    # The next natural HAFAS tick (≤30s) ships the selection; the client's
    # one-off fetch on panel-open covers the immediate-feedback case.
    return JSONResponse(content={"ok": True})


async def handle_refresh(request: Request) -> JSONResponse:
    """Wake this subscriber's SSE loop to fetch fresh data for its current
    viewport. Per-subscriber poke only (no global fire_tick), so a client
    returning from a suspended tab cannot amplify upstream requests."""
    raw = await _read_body_with_limit(request, SSE_BODY_LIMIT)
    if raw is None:
        _audit("body-too-large", _client_ip(request))
        return _err_response("body_too_large")

    sub, err = _lookup_subscriber(request)
    if err or sub is None:
        return _err_response(err or "unknown_connection")

    if not _rate_check_request(request, sub):
        return JSONResponse(
            status_code=429,
            content={"error": "rate_limit", "scope": "subscriber"},
            headers={"Retry-After": "1"},
        )

    # Reset the REPORT_ONLY skip anchor so the woken loop emits immediately
    # instead of waiting for the next tick-aligned push.
    sub.last_emitted_tick_push_seq = None
    await fanout.poke(sub)
    return JSONResponse(content={"ok": True})


async def handle_trains(request: Request) -> JSONResponse:
    """Enable/disable the opt-in train layer. The server owns the 30-minute
    deadline; a repeated enable does not extend an already-running slot."""
    raw = await _read_body_with_limit(request, SSE_BODY_LIMIT)
    if raw is None:
        _audit("body-too-large", _client_ip(request))
        return _err_response("body_too_large")

    sub, err = _lookup_subscriber(request)
    if err or sub is None:
        return _err_response(err or "unknown_connection")

    if not _rate_check_request(request, sub):
        return JSONResponse(
            status_code=429,
            content={"error": "rate_limit", "scope": "subscriber"},
            headers={"Retry-After": "1"},
        )

    try:
        payload = TrainsPayload.model_validate_json(raw)
    except Exception:
        return JSONResponse(status_code=422, content={"error": "invalid_payload"})

    now = time.monotonic()
    if payload.enabled:
        if sub.trains_until is None or sub.trains_until <= now:
            requested = (
                payload.remaining if payload.remaining is not None else TRAIN_TRACKING_MAX_SECONDS
            )
            sub.trains_until = now + min(TRAIN_TRACKING_MAX_SECONDS, requested)
        remaining = max(0, int(sub.trains_until - now))
        await fanout.poke(sub)
    else:
        sub.trains_until = None
        remaining = 0

    return JSONResponse(content={"ok": True, "enabled": payload.enabled, "remaining": remaining})
