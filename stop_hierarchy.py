"""DHID/IFOPT-based stop hierarchy and cross-source grouping.

HAFAS sources expose different stop granularities: some return platform-level
DHIDs (`A×de:08226:4252:1:A`), others only a parent stop or source-local IDs.
Stops are grouped by physical station parent; only records for the same
platform/mode are consolidated. The returned canonical stop carries the other
source records as `alternates` so their boards remain reachable without
merging departures or dropping data.
"""

from __future__ import annotations

import math
import re
from typing import Any

_LID_META_RE = re.compile(r"@i=([^@]+)@")
_STOP_DEDUP_NEAR_M = 15.0
_STOP_DEDUP_NAME_M = 75.0
_STOP_DEDUP_EXACT_NAME_M = 250.0
_STOP_DEDUP_CELL_DEG = 0.005


def gids_from_lid(lid: str) -> list[str]:
    """Extract the comma-separated `i=` GID metadata from a HAFAS stop LID."""
    match = _LID_META_RE.search(lid or "")
    if not match:
        return []
    return [part for part in match.group(1).split(",") if part]


def parse_dhid(gids: list[str]) -> tuple[str, str, str]:
    """Return `(parent_id, platform_id, platform_label)` from A× DHID GIDs.

    DHID/IFOPT shape is `de:<region>:<local>:<area>:<mast>[:<position>]`.
    The first three components identify the station parent; `<area>:<mast>`
    identifies the concrete platform. A GID with only a parent or an area
    (no mast) is parent-level and yields no platform id/label.
    """
    parent_id = ""
    platform_id = ""
    platform = ""
    for gid in gids:
        if not gid.startswith("A×"):
            continue
        parts = gid[2:].split(":")
        if len(parts) < 3:
            continue
        if not parent_id:
            parent_id = ":".join(parts[:3])
        rest = parts[3:]
        if not platform_id and len(rest) >= 2:
            platform_id = ":".join(rest)
            platform = rest[1]
    return parent_id, platform_id, platform


def classify_mode(gids: list[str], source: str, train_source_ids: frozenset[str]) -> str:
    """Classify a stop as `sev`, `rail` or `bus` from source and GID metadata."""
    if source in train_source_ids:
        return "rail"
    if any(gid.startswith("b×DBSEV_") for gid in gids):
        return "sev"
    has_db = any(gid.startswith("b×DB_") for gid in gids)
    has_other_operator = any(
        gid.startswith("b×") and not gid.startswith("b×DB_") and not gid.startswith("b×DBSEV_")
        for gid in gids
    )
    if has_db and not has_other_operator:
        return "rail"
    return "bus"


def enrich_stop(
    stop: dict[str, Any], train_source_ids: frozenset[str] = frozenset()
) -> dict[str, Any]:
    """Return a copy of `stop` with hierarchy fields and board source added."""
    out = dict(stop)
    gids = list(out.get("gidL") or [])
    gids.extend(gids_from_lid(str(out.get("lid") or "")))
    parsed_parent, parsed_platform_id, parsed_platform = parse_dhid(gids)
    parent_id = str(out.get("parent_id") or parsed_parent)
    platform_id = str(out.get("platform_id") or parsed_platform_id)
    platform = str(out.get("platform") or parsed_platform)
    source = str(out.get("source") or "")
    mode = str(out.get("mode") or classify_mode(gids, source, train_source_ids))
    board_source = str(out.get("board_source") or "")
    if not board_source:
        board_source = min(train_source_ids) if mode == "rail" and train_source_ids else source
    out["parent_id"] = parent_id
    out["platform_id"] = platform_id
    out["platform"] = platform
    out["mode"] = mode
    out["board_source"] = board_source
    return out


def _stop_distance_m(a: dict[str, Any], b: dict[str, Any]) -> float:
    mid_lat = (float(a["lat"]) + float(b["lat"])) / 2
    dlat = (float(b["lat"]) - float(a["lat"])) * 111000
    dlon = (float(b["lon"]) - float(a["lon"])) * 111000 * math.cos(math.radians(mid_lat))
    return float(math.hypot(dlat, dlon))


def _normalize_stop_token(tok: str) -> str:
    if tok in ("hauptbahnhof", "hbf"):
        return "bahnhof"
    if tok == "str":
        return "strasse"
    if len(tok) > 3 and tok.endswith("str"):
        return tok[:-3] + "strasse"
    return tok


def _stop_name_tokens(name: str) -> set[str]:
    normalized = str(name or "").lower().replace("ß", "ss")
    normalized = re.sub(r"\([^)]*\)", " ", normalized)
    normalized = re.sub(r"[^0-9a-zäöü]+", " ", normalized)
    tokens = set()
    for tok in normalized.split():
        tok = _normalize_stop_token(tok)
        if len(tok) > 1 and tok not in ("steig", "bus", "bf"):
            tokens.add(tok)
    return tokens


def _tokens_match(a: str, b: str) -> bool:
    """Match tokens including common abbreviations (Her./Herrmann, Frhf/Friedhof)."""
    if a == b:
        return True
    if len(a) > len(b):
        a, b = b, a
    if len(a) < 3:
        return False
    if b.startswith(a):
        return True
    it = iter(b)
    return all(ch in it for ch in a)


def _token_sets_match(ta: set[str], tb: set[str]) -> bool:
    if not ta or not tb:
        return False
    if len(ta) > len(tb):
        ta, tb = tb, ta
    used: set[str] = set()
    matched = 0
    for tok in sorted(ta):
        for cand in sorted(tb):
            if cand in used:
                continue
            if _tokens_match(tok, cand):
                used.add(cand)
                matched += 1
                break
    if matched == len(ta):
        return True
    union = len(ta) + len(tb) - matched
    return matched * 4 >= union * 3


def _stop_names_match(a: str, b: str) -> bool:
    return _token_sets_match(_stop_name_tokens(a), _stop_name_tokens(b))


def fallback_stops_match(
    a: dict[str, Any], b: dict[str, Any], *, allow_cross_mode: bool = False
) -> bool:
    """Geometry/name fallback for sources that do not expose matching DHIDs."""
    if not allow_cross_mode and str(a.get("mode") or "bus") != str(b.get("mode") or "bus"):
        return False
    distance = _stop_distance_m(a, b)
    if distance <= _STOP_DEDUP_NEAR_M:
        return True
    if distance > _STOP_DEDUP_EXACT_NAME_M:
        return False
    ta = _stop_name_tokens(str(a.get("name") or ""))
    tb = _stop_name_tokens(str(b.get("name") or ""))
    if not ta or not tb:
        return False
    if ta == tb:
        return True
    if distance <= _STOP_DEDUP_NAME_M:
        return _token_sets_match(ta, tb)
    return False


def source_allowed(
    stop: dict[str, Any],
    allowed: set[str] | None,
    train_source_ids: frozenset[str] = frozenset(),
) -> bool:
    if allowed is None:
        return True
    source = stop.get("source")
    if source and str(source) in train_source_ids:
        return True
    return not source or str(source) in allowed


def mode_allowed(stop: dict[str, Any], allowed: set[str] | None) -> bool:
    return allowed is None or str(stop.get("mode") or "bus") in allowed


def _cell(stop: dict[str, Any]) -> tuple[int, int]:
    return (
        int(float(stop["lat"]) / _STOP_DEDUP_CELL_DEG),
        int(float(stop["lon"]) / _STOP_DEDUP_CELL_DEG),
    )


def _clean_alternate(stop: dict[str, Any]) -> dict[str, Any]:
    alt = dict(stop)
    alt.pop("alternates", None)
    return alt


def _finalize_stop(canonical: dict[str, Any], alternates: list[dict[str, Any]]) -> dict[str, Any]:
    out = dict(canonical)
    if alternates:
        out["alternates"] = [_clean_alternate(a) for a in alternates]
    else:
        out.pop("alternates", None)
    return out


def group_stops(
    stops: list[dict[str, Any]],
    *,
    allowed_sources: set[str] | None = None,
    allowed_modes: set[str] | None = None,
    priority: dict[str, int] | None = None,
    train_source_ids: frozenset[str] = frozenset(),
) -> list[dict[str, Any]]:
    """Group stops by DHID parent and return canonical display markers.

    Different platforms/modes stay separate. Platform-less source records are
    not markers when a group has platform children; they remain attached as
    `alternates` so their source board stays reachable.
    """
    train_source_ids = train_source_ids or frozenset()
    priority = priority or {}
    enriched: list[tuple[int, dict[str, Any]]] = []
    for idx, raw in enumerate(stops):
        if not source_allowed(raw, allowed_sources, train_source_ids):
            continue
        entry = enrich_stop(raw, train_source_ids)
        enriched.append((idx, entry))
    if not enriched:
        return []

    def order_key(pair: tuple[int, dict[str, Any]]) -> tuple[int, int]:
        idx, entry = pair
        return priority.get(str(entry.get("source") or ""), len(priority)), idx

    enriched.sort(key=order_key)

    # Pass 1: explicit DHID parents form station groups directly.
    groups: list[dict[str, Any]] = []
    parent_groups: dict[str, dict[str, Any]] = {}
    for _, entry in enriched:
        parent_id = str(entry.get("parent_id") or "")
        if not parent_id:
            continue
        grp = parent_groups.get(parent_id)
        if grp is None:
            grp = {"parent_id": parent_id, "entries": []}
            parent_groups[parent_id] = grp
            groups.append(grp)
        grp["entries"].append(entry)

    # Spatial index of explicit entries for attaching parent-less records.
    grid: dict[tuple[int, int], list[tuple[dict[str, Any], dict[str, Any]]]] = {}
    for grp in groups:
        for entry in grp["entries"]:
            grid.setdefault(_cell(entry), []).append((entry, grp))

    # Pass 2: parent-less entries attach to a matching group (fallback
    # geometry/name) or form their own group.
    for _, entry in enriched:
        if entry.get("parent_id"):
            continue
        lat = float(entry["lat"])
        lon = float(entry["lon"])
        c_lat = int(lat / _STOP_DEDUP_CELL_DEG)
        c_lon = int(lon / _STOP_DEDUP_CELL_DEG)
        match_grp: dict[str, Any] | None = None
        best_dist = float("inf")
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                for other, grp in grid.get((c_lat + dy, c_lon + dx), ()):
                    if fallback_stops_match(entry, other, allow_cross_mode=bool(grp["parent_id"])):
                        dist = _stop_distance_m(entry, other)
                        if dist < best_dist:
                            best_dist = dist
                            match_grp = grp
        if match_grp is None:
            match_grp = {"parent_id": "", "entries": []}
            groups.append(match_grp)
        match_grp["entries"].append(entry)
        grid.setdefault((c_lat, c_lon), []).append((entry, match_grp))

    result: list[dict[str, Any]] = []
    for grp in groups:
        entries = [e for e in grp["entries"] if mode_allowed(e, allowed_modes)]
        if not entries:
            continue
        platform_entries = [e for e in entries if e.get("platform_id")]
        if platform_entries:
            canonical_by_key: dict[tuple[str, str, str], dict[str, Any]] = {}
            canonical_order: list[tuple[str, str, str]] = []
            duplicate_entries: list[dict[str, Any]] = []
            for entry in platform_entries:
                key = (
                    str(entry.get("parent_id") or ""),
                    str(entry.get("platform_id") or ""),
                    str(entry.get("mode") or "bus"),
                )
                if key in canonical_by_key:
                    duplicate_entries.append(entry)
                else:
                    canonical_by_key[key] = entry
                    canonical_order.append(key)
            hidden = [e for e in entries if not e.get("platform_id")] + duplicate_entries
            for key in canonical_order:
                canonical = canonical_by_key[key]
                result.append(_finalize_stop(canonical, hidden))
        else:
            win_source = str(entries[0].get("source") or "")
            shown = [e for e in entries if str(e.get("source") or "") == win_source]
            hidden = [e for e in entries if str(e.get("source") or "") != win_source]
            result.extend(_finalize_stop(canonical, hidden) for canonical in shown)
    return result
