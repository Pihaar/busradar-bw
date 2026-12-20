"""Branch coverage for sse_handler.event_generator and the SSE fetch/format
helpers that the endpoint tests don't reach.

The generator is driven deterministically: `asyncio.wait_for` is monkeypatched
to a fake that consumes a scripted action list instead of ever sleeping, so
each while-loop iteration takes a chosen path (tick / keepalive / end). No real
timers, no sleeps.
"""

from __future__ import annotations

import asyncio
import json
import math
import time

import pytest
from starlette.requests import Request

import busradar_config
import fanout
import proxy
import sse_handler
from caches import _inflight


def _make_request(headers: dict | None = None) -> Request:
    hdr = [(k.lower().encode(), v.encode()) for k, v in (headers or {}).items()]
    scope = {
        "type": "http",
        "method": "GET",
        "path": "/api/stream/",
        "query_string": b"",
        "headers": hdr,
        "client": ("127.0.0.1", 1234),
        "app": proxy.app,
    }
    return Request(scope)


async def _drive(setup, actions, patches=None):
    """Run event_generator to exhaustion.

    setup(sub): configure the freshly-created subscriber.
    actions: list of zero-arg callables (sync or async). Each is consumed by
             one wait_for call. Return "timeout" to raise TimeoutError
             (keepalive path); anything else takes the tick path. When the
             list empties, wait_for raises CancelledError to end the loop.
    patches: {attr: value} monkeypatched onto sse_handler for the run.
    """
    fanout.registry = fanout.SubscriberRegistry()
    fanout.tick_condition = asyncio.Condition()
    fanout.tick_seq = 0
    fanout.tick_push_seq = 0

    saved = {}
    for k, v in (patches or {}).items():
        saved[k] = getattr(sse_handler, k)
        setattr(sse_handler, k, v)

    real_wait_for = asyncio.wait_for
    pending = list(actions)

    async def fake_wait_for(aw, timeout=None):
        # The generator passes a coroutine (tick_condition.wait_for(...)); close
        # it so we don't leak an un-awaited coroutine warning.
        if hasattr(aw, "close"):
            aw.close()
        if not pending:
            raise asyncio.CancelledError
        act = pending.pop(0)
        result = act()
        if asyncio.iscoroutine(result):
            result = await result
        if result == "timeout":
            raise TimeoutError

    asyncio.wait_for = fake_wait_for
    try:
        resp = await sse_handler.handle_sse_stream(_make_request(), "vX")
        sub = next(iter(fanout.registry._subs.values()))
        setup(sub)
        frames: list[str] = []
        it = resp.body_iterator
        while True:
            try:
                frame = await it.__anext__()
            except (StopAsyncIteration, asyncio.CancelledError):
                break
            frames.append(frame)
        return frames, sub
    finally:
        asyncio.wait_for = real_wait_for
        for k, v in saved.items():
            setattr(sse_handler, k, v)


async def _ok_vehicles(app, viewport, pos_mode):
    return {"vehicles": [{"jid": "J"}], "serverTime": "120000"}


# === Format helpers (146-152, 158, 164) ===


class TestFormatHelpers:
    def test_format_sse_with_event(self):
        out = sse_handler._format_sse("vehicles", {"a": 1})
        assert out.startswith("event: vehicles\n")
        assert 'data: {"a":1}' in out
        assert out.endswith("\n\n")

    def test_format_sse_without_event(self):
        out = sse_handler._format_sse(None, {"a": 1})
        assert not out.startswith("event:")
        assert 'data: {"a":1}' in out

    def test_format_keepalive(self):
        assert sse_handler._format_keepalive() == ": keepalive\n\n"

    @pytest.mark.asyncio
    async def test_noop_async_returns_value(self):
        assert await sse_handler._noop_async(None) is None
        assert await sse_handler._noop_async(7) == 7


# === ViewportPayload lon-ordering validator (137) ===


class TestViewportLonOrdering:
    def test_ne_lon_not_greater_than_sw_lon_raises(self):
        from pydantic import ValidationError

        with pytest.raises(ValidationError):
            # lat ordering valid, lon ordering invalid → hits _check_lon_ordering
            sse_handler.ViewportPayload(swLat=49.0, swLon=9.0, neLat=50.0, neLon=8.0)


# === event_generator paths (654-860) ===


class TestEventGeneratorSubscribeFrames:
    @pytest.mark.asyncio
    async def test_subscribe_and_connected_emitted_first(self):
        frames, _ = await _drive(lambda s: None, [])
        assert frames[0].startswith("event: subscribe\n")
        assert '"appVersion":"vX"' in frames[0]
        assert '"protocol":"1"' in frames[0]
        assert frames[1].startswith("event: connected\n")


class TestEventGeneratorKeepalive:
    @pytest.mark.asyncio
    async def test_timeout_emits_keepalive(self):
        frames, _ = await _drive(lambda s: None, [lambda: "timeout"])
        assert frames[-1] == ": keepalive\n\n"


class TestEventGeneratorForceEmit:
    """Per-sub posMode poke: force_emit wakes the loop (no tick_seq bump) and is
    consumed on that wake so it can't hot-spin. (_drive bypasses the real
    predicate, so it simulates the wake; it verifies the consume + emit that
    follow a wake.)"""

    @pytest.mark.asyncio
    async def test_force_emit_wake_emits_and_resets_flag(self):
        def setup(sub):
            sub.viewport = (49.0, 8.0, 49.6, 9.0)
            sub.force_emit = True

        frames, sub = await _drive(
            setup, [lambda: None], {"_fetch_vehicles_for_viewport": _ok_vehicles}
        )
        assert any(f.startswith("event: vehicles\n") for f in frames)
        assert sub.force_emit is False  # consumed under the lock on the wake

    @pytest.mark.asyncio
    async def test_report_only_with_force_emit_emits_via_reset_anchor(self):
        # Real posMode→REPORT_ONLY path: handle_viewport set last_emitted_tick_push_seq
        # =None + force_emit; the REPORT_ONLY gate must emit despite a non-tick-aligned wake.
        def setup(sub):
            sub.viewport = (49.0, 8.0, 49.6, 9.0)
            sub.pos_mode = "REPORT_ONLY"
            sub.last_emitted_tick_push_seq = None
            sub.force_emit = True

        frames, sub = await _drive(
            setup, [lambda: None], {"_fetch_vehicles_for_viewport": _ok_vehicles}
        )
        assert any(f.startswith("event: vehicles\n") for f in frames)
        assert sub.force_emit is False


class TestEventGeneratorTickVehicles:
    @pytest.mark.asyncio
    async def test_vehicles_emitted_on_tick(self):
        def setup(sub):
            sub.viewport = (49.0, 8.0, 49.6, 9.0)

        frames, _ = await _drive(
            setup, [lambda: None], {"_fetch_vehicles_for_viewport": _ok_vehicles}
        )
        assert any(f.startswith("event: vehicles\n") for f in frames)

    @pytest.mark.asyncio
    async def test_no_viewport_no_vehicles(self):
        # viewport None → _noop_async branch (731 else); no vehicles event.
        frames, _ = await _drive(lambda s: None, [lambda: None])
        assert not any(f.startswith("event: vehicles\n") for f in frames)

    @pytest.mark.asyncio
    async def test_vehicles_upstream_error_dict(self):
        async def err(app, vp, pm):
            return {"error": "upstream_unavailable"}

        def setup(sub):
            sub.viewport = (49.0, 8.0, 49.6, 9.0)

        frames, _ = await _drive(setup, [lambda: None], {"_fetch_vehicles_for_viewport": err})
        errs = [f for f in frames if f.startswith("event: error\n")]
        assert errs and '"reason":"upstream"' in errs[0]
        assert '"stale":true' in errs[0]

    @pytest.mark.asyncio
    async def test_vehicles_fetch_raises_emits_error(self):
        async def boom(app, vp, pm):
            raise RuntimeError("secret-detail")

        def setup(sub):
            sub.viewport = (49.0, 8.0, 49.6, 9.0)

        frames, _ = await _drive(setup, [lambda: None], {"_fetch_vehicles_for_viewport": boom})
        errs = [f for f in frames if f.startswith("event: error\n")]
        assert errs
        assert "secret-detail" not in errs[0]


class TestEventGeneratorTrains:
    @staticmethod
    async def _ok_trains(*_args):
        return {"trains": [{"jid": "T", "line": "RE1", "lat": 49.1, "lon": 8.1}]}

    @pytest.mark.asyncio
    async def test_trains_emitted_when_enabled(self):
        def setup(sub):
            sub.viewport = (49.0, 8.0, 49.6, 9.0)
            sub.trains_until = time.monotonic() + 60

        frames, _ = await _drive(
            setup,
            [lambda: None],
            {
                "_fetch_vehicles_for_viewport": _ok_vehicles,
                "_fetch_trains_for_viewport": self._ok_trains,
            },
        )
        trains = [f for f in frames if f.startswith("event: trains\n")]
        assert len(trains) == 1
        assert '"enabled":true' in trains[0]
        assert '"jid":"T"' in trains[0]

    @pytest.mark.asyncio
    async def test_expired_gate_emits_disabled_without_fetch(self):
        called = []

        async def trains(app, vp):
            called.append(1)
            return {"trains": []}

        def setup(sub):
            sub.viewport = (49.0, 8.0, 49.6, 9.0)
            sub.trains_until = time.monotonic() - 1

        frames, _ = await _drive(
            setup,
            [lambda: None],
            {
                "_fetch_vehicles_for_viewport": _ok_vehicles,
                "_fetch_trains_for_viewport": trains,
            },
        )
        assert not called
        assert any(f.startswith("event: trains\n") and '"expired":true' in f for f in frames)

    @pytest.mark.asyncio
    async def test_train_fetch_error_emits_empty_upstream(self):
        async def trains(app, vp):
            return {"error": "upstream_error"}

        def setup(sub):
            sub.viewport = (49.0, 8.0, 49.6, 9.0)
            sub.trains_until = time.monotonic() + 60

        frames, _ = await _drive(
            setup,
            [lambda: None],
            {
                "_fetch_vehicles_for_viewport": _ok_vehicles,
                "_fetch_trains_for_viewport": trains,
            },
        )
        assert any(
            f.startswith("event: trains\n") and '"error":"upstream"' in f and '"trains":[]' in f
            for f in frames
        )

    @pytest.mark.asyncio
    async def test_train_fetch_exception_emits_empty_upstream(self):
        async def trains(app, vp):
            raise RuntimeError("boom")

        def setup(sub):
            sub.viewport = (49.0, 8.0, 49.6, 9.0)
            sub.trains_until = time.monotonic() + 60

        frames, _ = await _drive(
            setup,
            [lambda: None],
            {
                "_fetch_vehicles_for_viewport": _ok_vehicles,
                "_fetch_trains_for_viewport": trains,
            },
        )
        assert any(f.startswith("event: trains\n") and '"error":"upstream"' in f for f in frames)

    @pytest.mark.asyncio
    async def test_no_viewport_emits_enabled_empty(self):
        called = []

        async def trains(app, vp):
            called.append(1)
            return {"trains": []}

        def setup(sub):
            sub.viewport = None
            sub.trains_until = time.monotonic() + 60

        frames, _ = await _drive(setup, [lambda: None], {"_fetch_trains_for_viewport": trains})
        assert not called
        assert any(f.startswith("event: trains\n") and '"enabled":true' in f for f in frames)

    @pytest.mark.asyncio
    async def test_report_only_skip_keeps_train_fetch(self):
        def setup(sub):
            sub.viewport = (49.0, 8.0, 49.6, 9.0)
            sub.pos_mode = "REPORT_ONLY"
            sub.last_emitted_tick_push_seq = 0
            sub.trains_until = time.monotonic() + 60

        frames, _ = await _drive(
            setup,
            [lambda: None],
            {
                "_fetch_vehicles_for_viewport": _ok_vehicles,
                "_fetch_trains_for_viewport": self._ok_trains,
            },
        )
        assert any(f.startswith("event: trains\n") for f in frames)
        assert not any(f.startswith("event: vehicles\n") for f in frames)

    @pytest.mark.asyncio
    async def test_non_dict_train_result_emits_nothing(self):
        async def trains(app, vp):
            return []

        def setup(sub):
            sub.viewport = (49.0, 8.0, 49.6, 9.0)
            sub.trains_until = time.monotonic() + 60

        frames, _ = await _drive(
            setup,
            [lambda: None],
            {
                "_fetch_vehicles_for_viewport": _ok_vehicles,
                "_fetch_trains_for_viewport": trains,
            },
        )
        assert not any(f.startswith("event: trains\n") for f in frames)


class TestEventGeneratorConnectedCount:
    @pytest.mark.asyncio
    async def test_connected_re_emitted_when_count_changes_on_tick(self):
        async def add_sub():
            await fanout.registry.subscribe("10.0.0.9")

        def setup(sub):
            sub.viewport = None  # keep it simple, only count matters

        frames, _ = await _drive(setup, [add_sub], {"_fetch_vehicles_for_viewport": _ok_vehicles})
        connected = [f for f in frames if f.startswith("event: connected\n")]
        # initial connected + the change-driven one
        assert len(connected) >= 2


class TestEventGeneratorSelection:
    @pytest.mark.asyncio
    async def test_selection_journey_emits_event(self):
        async def sel(app, s):
            return ("journey", {"jid": "J", "journey": {}})

        def setup(sub):
            sub.viewport = None
            sub.selection = fanout.JourneySelection(jid="1|J|0|80|010626")

        frames, _ = await _drive(
            setup,
            [lambda: None],
            {"_fetch_vehicles_for_viewport": _ok_vehicles, "_fetch_for_selection": sel},
        )
        assert any(f.startswith("event: journey\n") for f in frames)

    @pytest.mark.asyncio
    async def test_selection_fetch_raises_emits_error(self):
        async def sel(app, s):
            raise RuntimeError("boom")

        def setup(sub):
            sub.viewport = None
            sub.selection = fanout.JourneySelection(jid="1|J|0|80|010626")

        frames, _ = await _drive(
            setup,
            [lambda: None],
            {"_fetch_vehicles_for_viewport": _ok_vehicles, "_fetch_for_selection": sel},
        )
        errs = [f for f in frames if f.startswith("event: error\n")]
        assert errs and '"selection":"journey"' in errs[0]

    @pytest.mark.asyncio
    async def test_selection_none_event_name_suppresses_emit(self):
        # _fetch_for_selection returns (None, None) → the `if event_name:` guard
        # is False, no event emitted for the selection.
        async def sel(app, s):
            return (None, None)

        def setup(sub):
            sub.viewport = None
            sub.selection = fanout.JourneySelection(jid="1|J|0|80|010626")

        frames, _ = await _drive(
            setup,
            [lambda: None],
            {"_fetch_vehicles_for_viewport": _ok_vehicles, "_fetch_for_selection": sel},
        )
        assert not any(f.startswith("event: journey\n") for f in frames)

    @pytest.mark.asyncio
    async def test_stale_selection_seq_discards_detail(self):
        # Bump selection_seq during the fetch so the staleness guard fails and
        # the detail result is discarded (788-792 false path).
        async def sel(app, s):
            sub_ref["s"].selection_seq += 1
            return ("journey", {"jid": "J", "journey": {}})

        sub_ref: dict = {}

        def setup(sub):
            sub.viewport = None
            sub.selection = fanout.JourneySelection(jid="1|J|0|80|010626")
            sub_ref["s"] = sub

        frames, _ = await _drive(
            setup,
            [lambda: None],
            {"_fetch_vehicles_for_viewport": _ok_vehicles, "_fetch_for_selection": sel},
        )
        assert not any(f.startswith("event: journey\n") for f in frames)


class TestEventGeneratorReportOnly:
    @pytest.mark.asyncio
    async def test_report_only_skips_when_tick_push_unchanged(self):
        # REPORT_ONLY + tick_push_seq NOT advanced → _report_only_should_emit
        # False → continue (skip vehicles).
        def setup(sub):
            sub.viewport = (49.0, 8.0, 49.6, 9.0)
            sub.pos_mode = "REPORT_ONLY"
            sub.last_emitted_tick_push_seq = 0  # equals current tick_push_seq → skip

        frames, _ = await _drive(
            setup, [lambda: None], {"_fetch_vehicles_for_viewport": _ok_vehicles}
        )
        assert not any(f.startswith("event: vehicles\n") for f in frames)

    @pytest.mark.asyncio
    async def test_report_only_offring_splice_runs(self):
        spliced = {"n": 0}

        async def sel(app, s):
            return ("journey", {"jid": "J", "journey": {"journey": {}}})

        async def splice(app, jid, detail_res, snap):
            spliced["n"] += 1
            return (detail_res[0], {**detail_res[1], "real": True})

        def setup(sub):
            sub.viewport = (49.0, 8.0, 49.6, 9.0)
            sub.pos_mode = "REPORT_ONLY"
            sub.selection = fanout.JourneySelection(jid="1|J|0|80|010626")
            sub.last_emitted_tick_push_seq = None  # None → always emit

        def advance():
            fanout.tick_push_seq += 1

        frames, _ = await _drive(
            setup,
            [advance],
            {
                "_fetch_vehicles_for_viewport": _ok_vehicles,
                "_fetch_for_selection": sel,
                "_real_pos_for_offring_follow": splice,
            },
        )
        assert spliced["n"] == 1
        assert any('"real":true' in f for f in frames)


class TestEventGeneratorSlowConsumer:
    @pytest.mark.asyncio
    async def test_slow_batch_increments_and_disconnects(self):
        def setup(sub):
            sub.viewport = (49.0, 8.0, 49.6, 9.0)
            sub.consecutive_drops = 4  # one more slow batch trips the disconnect

        # threshold -1 → every batch counts as slow.
        frames, sub = await _drive(
            setup,
            [lambda: None, lambda: None],  # 2nd action never consumed; loop breaks first
            {"_fetch_vehicles_for_viewport": _ok_vehicles, "SSE_SLOW_YIELD_THRESHOLD_S": -1.0},
        )
        assert sub.consecutive_drops >= 5

    @pytest.mark.asyncio
    async def test_fast_batch_resets_drops(self):
        def setup(sub):
            sub.viewport = (49.0, 8.0, 49.6, 9.0)
            sub.consecutive_drops = 3

        # Huge threshold → batch is "fast" → drops reset to 0 (820-821).
        frames, sub = await _drive(
            setup,
            [lambda: None],
            {"_fetch_vehicles_for_viewport": _ok_vehicles, "SSE_SLOW_YIELD_THRESHOLD_S": 1e9},
        )
        assert sub.consecutive_drops == 0


class TestEventGeneratorFinallyCleanup:
    @pytest.mark.asyncio
    async def test_unsubscribe_and_subscriber_left_failures_are_suppressed(self, monkeypatch):
        async def bad_unsub(cid):
            raise RuntimeError("unsub fail")

        def bad_left():
            raise RuntimeError("left fail")

        def setup(sub):
            monkeypatch.setattr(fanout.registry, "unsubscribe", bad_unsub)
            monkeypatch.setattr(sse_handler.client_activity, "subscriber_left", bad_left)

        # No action → loop ends immediately via CancelledError → finally runs
        # both failing cleanups; both are swallowed (no exception escapes).
        frames, _ = await _drive(setup, [])
        assert frames  # subscribe/connected still emitted


class TestFetchSubVehicles:
    @pytest.mark.asyncio
    async def test_returns_none_without_viewport(self, monkeypatch):
        calls = []

        async def fake(app, viewport, pos_mode, sources=None):
            calls.append((viewport, pos_mode, sources))
            return {"vehicles": []}

        monkeypatch.setattr(sse_handler, "_fetch_vehicles_for_viewport", fake)
        sub = fanout.Subscriber("c", "127.0.0.1")
        assert await sse_handler._fetch_sub_vehicles(None, sub) is None
        assert calls == []

    @pytest.mark.asyncio
    async def test_legacy_call_omits_provider_argument(self, monkeypatch):
        calls = []

        async def fake(app, viewport, pos_mode):
            calls.append((viewport, pos_mode))
            return {"vehicles": []}

        monkeypatch.setattr(sse_handler, "_fetch_vehicles_for_viewport", fake)
        sub = fanout.Subscriber(
            "c", "127.0.0.1", viewport=(49.0, 8.0, 49.5, 9.0), enabled_sources=None
        )
        assert await sse_handler._fetch_sub_vehicles(None, sub) == {"vehicles": []}
        assert calls == [((49.0, 8.0, 49.5, 9.0), "CALC")]

    @pytest.mark.asyncio
    async def test_provider_selection_is_forwarded(self, monkeypatch):
        calls = []

        async def fake(app, viewport, pos_mode, sources=None):
            calls.append((viewport, pos_mode, sources))
            return {"vehicles": []}

        monkeypatch.setattr(sse_handler, "_fetch_vehicles_for_viewport", fake)
        sub = fanout.Subscriber(
            "c",
            "127.0.0.1",
            viewport=(49.0, 8.0, 49.5, 9.0),
            enabled_sources=("rmv",),
        )
        assert await sse_handler._fetch_sub_vehicles(None, sub) == {"vehicles": []}
        assert calls == [((49.0, 8.0, 49.5, 9.0), "CALC", ("rmv",))]


# === _fetch_vehicles_for_viewport (180-255) ===


class TestFetchVehiclesForViewport:
    @pytest.fixture(autouse=True)
    def _clear(self):
        _inflight.clear()
        yield
        _inflight.clear()

    @pytest.mark.asyncio
    async def test_happy_path(self, monkeypatch):
        async def fake(app, method, req):
            assert method == "JourneyGeoPos"
            return {"jnyL": []}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda res: [{"jid": "X"}])
        out = await sse_handler._fetch_vehicles_for_viewport(None, (49.0, 8.0, 49.6, 9.0), "CALC")
        assert out["vehicles"] == [{"jid": "X"}]
        assert "serverTime" in out
        # serverDate rides along in the same tick (YYYYMMDD), for the client's
        # sD-frame "now" math across local midnight.
        assert "serverDate" in out
        assert len(out["serverDate"]) == 8 and out["serverDate"].isdigit()

    @pytest.mark.asyncio
    async def test_ring_radius_covers_viewport_diagonal(self, monkeypatch):
        seen = {}

        async def fake(app, method, req):
            seen.update(req)
            return {"jnyL": []}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda res: [])
        vp = (49.0, 8.0, 49.1, 8.1)
        await sse_handler._fetch_vehicles_for_viewport(None, vp, "CALC")
        lat_span = 0.1 * 111_000
        lon_span = 0.1 * 111_000 * math.cos(math.radians(49.05))
        expected = int(min(80_000, math.hypot(lat_span / 2, lon_span / 2)))
        assert seen["ring"]["maxDist"] == expected
        assert expected > int(max(lat_span, lon_span) / 2)

    @pytest.mark.asyncio
    async def test_upstream_error(self, monkeypatch):
        async def fake(app, method, req):
            return {"error": "upstream_unavailable"}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        out = await sse_handler._fetch_vehicles_for_viewport(None, (49.0, 8.0, 49.6, 9.0), "CALC")
        assert out == {"error": "upstream_unavailable"}

    @pytest.mark.asyncio
    async def test_invalid_posmode_coerced_to_calc(self, monkeypatch):
        seen = {}

        async def fake(app, method, req):
            seen["mode"] = req["trainPosMode"]
            return {"jnyL": []}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda res: [])
        await sse_handler._fetch_vehicles_for_viewport(None, (49.0, 8.0, 49.6, 9.0), "BOGUS")
        assert seen["mode"] == "CALC"

    @pytest.mark.asyncio
    async def test_report_only_requests_calc_report_mode(self, monkeypatch):
        seen = {}

        async def fake(app, method, req):
            seen["mode"] = req["trainPosMode"]
            return {"jnyL": []}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda res: [])
        await sse_handler._fetch_vehicles_for_viewport(None, (49.0, 8.0, 49.6, 9.0), "REPORT_ONLY")
        assert seen["mode"] == "CALC_REPORT"

    @pytest.mark.asyncio
    async def test_singleflight_collapses_concurrent(self, monkeypatch):
        calls = {"n": 0}

        async def fake(app, method, req):
            calls["n"] += 1
            await asyncio.sleep(0.02)
            return {"jnyL": []}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda res: [])
        vp = (49.0, 8.0, 49.6, 9.0)
        outs = await asyncio.gather(
            *[sse_handler._fetch_vehicles_for_viewport(None, vp, "CALC") for _ in range(4)]
        )
        assert calls["n"] == 1
        assert all(o == outs[0] for o in outs)

    @pytest.mark.asyncio
    async def test_piggyback_on_originator_error_retries(self, monkeypatch):
        # Originator's future errors → piggybacker falls through and runs its
        # own fetch (210-217).
        state = {"n": 0}

        async def fake(app, method, req):
            state["n"] += 1
            await asyncio.sleep(0.02)
            if state["n"] == 1:
                raise RuntimeError("first fails")
            return {"jnyL": []}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda res: [])
        vp = (49.0, 8.0, 49.6, 9.0)
        results = await asyncio.gather(
            *[sse_handler._fetch_vehicles_for_viewport(None, vp, "CALC") for _ in range(3)],
            return_exceptions=True,
        )
        # At least one succeeded via the retry fallthrough.
        assert any(isinstance(r, dict) and "vehicles" in r for r in results)

    @pytest.mark.asyncio
    async def test_originator_cancelled_propagates_to_piggyback(self, monkeypatch):
        async def slow(app, method, req):
            await asyncio.sleep(10)
            return {"jnyL": []}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", slow)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda res: [])
        vp = (49.0, 8.0, 49.6, 9.0)
        originator = asyncio.create_task(sse_handler._fetch_vehicles_for_viewport(None, vp, "CALC"))
        await asyncio.sleep(0.02)
        piggy = asyncio.create_task(sse_handler._fetch_vehicles_for_viewport(None, vp, "CALC"))
        await asyncio.sleep(0.02)
        originator.cancel()
        try:
            await asyncio.wait_for(piggy, timeout=2.0)
        except (asyncio.CancelledError, Exception):
            pass
        # originator itself observes cancellation
        with pytest.raises(asyncio.CancelledError):
            await originator

    @pytest.mark.asyncio
    async def test_inflight_eviction_over_cap(self, monkeypatch):
        # Fill _inflight beyond MAX_INFLIGHT with dummy done futures, then a
        # real call must evict the oldest (225-228).
        async def fake(app, method, req):
            return {"jnyL": []}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda res: [])
        loop = asyncio.get_running_loop()
        for i in range(fanout.MAX_INFLIGHT + 5):
            f = loop.create_future()
            f.set_result({"x": i})
            _inflight[("filler", i)] = f
        first_key = next(iter(_inflight))
        await sse_handler._fetch_vehicles_for_viewport(None, (49.0, 8.0, 49.6, 9.0), "CALC")
        assert first_key not in _inflight


# === _fetch_for_selection (491-504) ===


class TestFetchForSelection:
    @pytest.mark.asyncio
    async def test_journey_ok(self, monkeypatch):
        async def fake(app, jid):
            return {"journey": {"jid": jid}}

        monkeypatch.setattr(sse_handler, "_fetch_journey_for_subscriber", fake)
        name, payload = await sse_handler._fetch_for_selection(
            None, fanout.JourneySelection(jid="J")
        )
        assert name == "journey"
        assert payload["jid"] == "J"

    @pytest.mark.asyncio
    async def test_journey_error(self, monkeypatch):
        async def fake(app, jid):
            return {"error": "upstream"}

        monkeypatch.setattr(sse_handler, "_fetch_journey_for_subscriber", fake)
        name, payload = await sse_handler._fetch_for_selection(
            None, fanout.JourneySelection(jid="J")
        )
        assert name == "error"
        assert payload == {"reason": "upstream", "selection": "journey"}

    @pytest.mark.asyncio
    async def test_stationboard_ok(self, monkeypatch):
        async def fake(app, lid, board_type, dur):
            return {"jnyL": []}

        monkeypatch.setattr(sse_handler, "_fetch_stationboard_for_subscriber", fake)
        name, payload = await sse_handler._fetch_for_selection(
            None, fanout.StationSelection(lid="A=1@L=1@")
        )
        assert name == "stationboard"
        assert payload["boardType"] == "DEP"
        assert "source" not in payload

    @pytest.mark.asyncio
    async def test_stationboard_with_source(self, monkeypatch):
        seen = {}

        async def fake(app, lid, board_type, dur, source_id=None):
            seen["source"] = source_id
            return {"jnyL": []}

        monkeypatch.setattr(sse_handler, "_fetch_stationboard_for_subscriber", fake)
        name, payload = await sse_handler._fetch_for_selection(
            None, fanout.StationSelection(lid="A=1@L=1@", source="rmv")
        )
        assert name == "stationboard"
        assert seen["source"] == "rmv"
        assert payload["source"] == "rmv"

    @pytest.mark.asyncio
    async def test_stationboard_error(self, monkeypatch):
        async def fake(app, lid, board_type, dur):
            return {"error": "upstream"}

        monkeypatch.setattr(sse_handler, "_fetch_stationboard_for_subscriber", fake)
        name, payload = await sse_handler._fetch_for_selection(
            None, fanout.StationSelection(lid="A=1@L=1@")
        )
        assert name == "error"
        assert payload == {"reason": "upstream", "selection": "stationboard"}

    @pytest.mark.asyncio
    async def test_unknown_selection_type_returns_none(self):
        class Other:
            pass

        name, payload = await sse_handler._fetch_for_selection(None, Other())
        assert name is None
        assert payload is None


# === _read_body_with_limit (391->397, 395-396, 401) ===


class TestReadBodyWithLimit:
    def _req(self, chunks, content_length=None):
        headers = {}
        if content_length is not None:
            headers["content-length"] = content_length

        class _Req:
            def __init__(self):
                self.headers = headers

            async def stream(self):
                for c in chunks:
                    yield c

        return _Req()

    @pytest.mark.asyncio
    async def test_no_content_length_reads_body(self):
        req = self._req([b"ab", b"cd"])
        out = await sse_handler._read_body_with_limit(req, 100)
        assert out == b"abcd"

    @pytest.mark.asyncio
    async def test_content_length_over_limit_rejected(self):
        req = self._req([b"x"], content_length="5000")
        assert await sse_handler._read_body_with_limit(req, 100) is None

    @pytest.mark.asyncio
    async def test_non_integer_content_length_rejected(self):
        req = self._req([b"x"], content_length="not-a-number")
        assert await sse_handler._read_body_with_limit(req, 100) is None

    @pytest.mark.asyncio
    async def test_streamed_body_over_limit_rejected(self):
        req = self._req([b"a" * 60, b"b" * 60])  # 120 > 100, no CL
        assert await sse_handler._read_body_with_limit(req, 100) is None


# === _post_rate_check_ip eviction (356-360) ===


class TestPostRateCheckIpEviction:
    def test_eviction_when_keyspace_full(self, monkeypatch):
        sse_handler._post_rate_per_ip.clear()
        monkeypatch.setattr(sse_handler, "_POST_RATE_PER_IP_MAX_KEYS", 3)
        # Fill to cap with distinct IPs.
        for i in range(3):
            assert sse_handler._post_rate_check_ip(f"10.0.0.{i}") is True
        first = next(iter(sse_handler._post_rate_per_ip))
        # A new IP at cap triggers eviction of the oldest before insert.
        assert sse_handler._post_rate_check_ip("10.0.0.99") is True
        assert first not in sse_handler._post_rate_per_ip
        assert len(sse_handler._post_rate_per_ip) <= 3
        sse_handler._post_rate_per_ip.clear()

    def test_existing_ip_depletes_to_deny(self, monkeypatch):
        # Drain a single IP's bucket to hit the deny branch (371-372).
        sse_handler._post_rate_per_ip.clear()
        allowed = 0
        for _ in range(int(sse_handler._POST_RATE_PER_IP_BURST) + 5):
            if sse_handler._post_rate_check_ip("10.1.1.1"):
                allowed += 1
        assert allowed == int(sse_handler._POST_RATE_PER_IP_BURST)
        assert sse_handler._post_rate_check_ip("10.1.1.1") is False
        sse_handler._post_rate_per_ip.clear()


# === handle_select generic exception (956-957) ===


class TestHandleSelectGenericException:
    @pytest.mark.asyncio
    async def test_non_validation_exception_returns_422(self, monkeypatch):
        import fanout as _f

        reg = _f.SubscriberRegistry()
        monkeypatch.setattr(_f, "registry", reg)
        sub = await reg.subscribe("127.0.0.1")
        sse_handler._post_rate_per_ip.clear()

        def boom(raw):
            raise ValueError("not a ValidationError")

        monkeypatch.setattr(sse_handler.SelectPayload, "model_validate_json", boom)

        headers = {
            "Origin": "http://localhost:8000",
            "Content-Type": "application/json",
            "Cookie": f"__Host-busradar_sse={sub.connection_id}",
        }
        from httpx import ASGITransport, AsyncClient

        transport = ASGITransport(app=proxy.app)
        async with AsyncClient(transport=transport, base_url="http://localhost:8000") as c:
            resp = await c.post(
                "/api/stream/select",
                content='{"selection":null}',
                headers=headers,
            )
        assert resp.status_code == 422
        assert resp.json()["error"] == "invalid_payload"
        sse_handler._post_rate_per_ip.clear()


class TestDedupVehicles:
    def test_same_source_simultaneous_trips_are_kept(self):
        def jid(serial):
            return (
                f"2|#VN#1#ST#1#PI#0#ZI#{serial}#TA#0#DA#151226#1S#4407120#1T#1310#"
                "LS#4407146#LT#1320#PU#80#RT#1#CA#Bus#ZE#720#ZB#Bus  720#"
            )

        vehicles = [
            {
                "jid": jid(i),
                "line": "720",
                "direction": "St. Leon-Rot Reilinger Straße",
                "lat": 49.3,
                "lon": 8.6,
                "delay": None,
                "source": "bw",
            }
            for i in range(5)
        ]
        assert len(sse_handler._dedup_vehicles(vehicles)) == 5

    def test_same_source_close_same_line_is_not_dropped(self):
        vehicles = [
            {
                "jid": f"J{i}",
                "line": "720",
                "direction": "X",
                "lat": 49.3,
                "lon": 8.6,
                "source": "bw",
            }
            for i in range(2)
        ]
        assert len(sse_handler._dedup_vehicles(vehicles)) == 2

    def test_distance_m(self):
        assert sse_handler._distance_m(49.0, 8.0, 49.0, 8.0) == 0
        assert 110 < sse_handler._distance_m(49.0, 8.0, 49.001, 8.0) < 112

    def test_exact_jid_duplicate_kept_once(self):
        vehicles = [
            {"jid": "A", "line": "1", "direction": "X", "lat": 49.0, "lon": 8.0},
            {"jid": "A", "line": "1", "direction": "X", "lat": 49.1, "lon": 8.1},
        ]
        assert sse_handler._dedup_vehicles(vehicles) == [vehicles[0]]

    def test_exact_jid_duplicate_prefers_live_data(self):
        dry = {
            "jid": "A",
            "line": "1",
            "direction": "X",
            "lat": 49.0,
            "lon": 8.0,
            "delay": None,
            "source": "rmv",
        }
        live = dict(dry, lat=49.1, lon=8.1, delay=5, source="bw")
        assert sse_handler._dedup_vehicles([dry, live]) == [live]
        assert sse_handler._dedup_vehicles([live, dry]) == [live]

    def test_near_duplicate_without_jid_dropped(self):
        vehicles = [
            {"lineFull": "Bus 1", "direction": "X", "lat": 49.0, "lon": 8.0},
            {"lineFull": "Bus 1", "direction": "X", "lat": 49.0001, "lon": 8.0001},
        ]
        assert sse_handler._dedup_vehicles(vehicles) == [vehicles[0]]

    def test_far_or_different_line_kept_and_close_same_line_dropped(self):
        vehicles = [
            {"lineFull": "Bus 1", "direction": "X", "lat": 49.0, "lon": 8.0},
            {"lineFull": "Bus 1", "direction": "X", "lat": 49.1, "lon": 8.1},
            {"lineFull": "Bus 2", "direction": "X", "lat": 49.0, "lon": 8.0},
            {"lineFull": "Bus 1", "direction": "Y", "lat": 49.0001, "lon": 8.0001},
        ]
        out = sse_handler._dedup_vehicles(vehicles)
        assert out == [vehicles[0], vehicles[1], vehicles[2]]

    def test_missing_or_non_numeric_coordinates_kept(self):
        vehicles = [
            {"lineFull": "Bus 1", "direction": "X"},
            {"lineFull": "Bus 1", "direction": "X", "lat": "49", "lon": "8"},
        ]
        assert len(sse_handler._dedup_vehicles(vehicles)) == 2

    @staticmethod
    def _jid(line, date, start, end, serial="1"):
        return (
            f"2|#VN#1#ST#1#PI#0#ZI#{serial}#TA#1#DA#{date}#1S#1#1T#{start}#"
            f"LS#2#LT#{end}#PU#80#RT#1#CA#Bus#ZE#{line}#ZB#Bus  {line}#"
        )

    def test_trip_key_uses_jid_fields_and_line_fallback(self):
        vehicle = {
            "jid": self._jid("721", "51126", "2157", "2225"),
            "line": "721",
        }
        assert sse_handler._trip_key(vehicle) == ("721", "51126", "2157", "2225")
        vehicle["line"] = ""
        assert sse_handler._trip_key(vehicle) == ("721", "51126", "2157", "2225")
        assert sse_handler._trip_key({"jid": "plain", "line": "721"}) is None

    def test_same_trip_far_apart_merges_and_prefers_live_data(self):
        vehicles = [
            {
                "jid": self._jid("721", "51126", "2157", "2225", "111"),
                "line": "721",
                "direction": "Walldorf, Sambugaweg",
                "lat": 49.303433,
                "lon": 8.647668,
                "delay": None,
                "source": "rmv",
            },
            {
                "jid": self._jid("721", "51126", "2157", "2225", "222"),
                "line": "721",
                "direction": "Walldorf Sambugaweg",
                "lat": 49.324549,
                "lon": 8.645043,
                "delay": 10,
                "source": "bw",
            },
        ]
        out = sse_handler._dedup_vehicles(vehicles)
        assert len(out) == 1
        assert out[0]["source"] == "bw"
        assert out[0]["delay"] == 10

    def test_same_trip_without_source_still_merges(self):
        vehicles = [
            {
                "jid": self._jid("721", "51126", "2157", "2225", "111"),
                "line": "721",
                "lat": 49.3,
                "lon": 8.6,
            },
            {
                "jid": self._jid("721", "51126", "2157", "2225", "222"),
                "line": "721",
                "lat": 49.4,
                "lon": 8.6,
            },
        ]
        assert len(sse_handler._dedup_vehicles(vehicles)) == 1

    def test_same_trip_keeps_first_when_both_live_or_both_dry(self):
        live_a = {
            "jid": self._jid("721", "51126", "2157", "2225", "111"),
            "line": "721",
            "lat": 49.3,
            "lon": 8.6,
            "delay": 0,
            "source": "bw",
        }
        live_b = dict(
            live_a,
            jid=self._jid("721", "51126", "2157", "2225", "222"),
            lat=49.4,
            delay=5,
            source="rmv",
        )
        assert sse_handler._dedup_vehicles([live_a, live_b])[0]["source"] == "bw"
        dry_b = dict(live_b, delay=None)
        dry_a = dict(live_a, delay=None)
        assert sse_handler._dedup_vehicles([dry_a, dry_b])[0]["source"] == "bw"

    def test_different_trip_fields_do_not_merge(self):
        a = {
            "jid": self._jid("721", "51126", "2157", "2225"),
            "line": "721",
            "lat": 49.3,
            "lon": 8.6,
        }
        b = {
            "jid": self._jid("721", "51126", "2257", "2325"),
            "line": "721",
            "lat": 49.4,
            "lon": 8.6,
        }
        c = {
            "jid": self._jid("721", "51127", "2157", "2225"),
            "line": "721",
            "lat": 49.5,
            "lon": 8.6,
        }
        assert len(sse_handler._dedup_vehicles([a, b, c])) == 3


class TestFilterVehiclesToRing:
    def test_keeps_inside_and_coordinate_free_drops_outside(self):
        cx, cy = 8_310_000, 49_510_000
        inside = {"jid": "in", "lat": 49.511, "lon": 8.31}
        outside = {"jid": "out", "lat": 49.56, "lon": 8.31}
        no_lat = {"jid": "nl", "lon": 8.31}
        no_lon = {"jid": "no", "lat": 49.511}
        string_coord = {"jid": "str", "lat": "49.56", "lon": "8.31"}
        out = sse_handler._filter_vehicles_to_ring(
            [inside, outside, no_lat, no_lon, string_coord], cx, cy, 1500
        )
        assert out == [inside, no_lat, no_lon, string_coord]


class TestFeedHealth:
    @pytest.fixture(autouse=True)
    def _clear(self):
        sse_handler._feed_health.clear()
        yield
        sse_handler._feed_health.clear()

    def test_planrt_timestamp_parsing(self):
        assert sse_handler._planrt_timestamp({}) is None
        assert sse_handler._planrt_timestamp({"planrtTS": "bad"}) is None
        assert sse_handler._planrt_timestamp({"planrtTS": 0}) is None
        assert sse_handler._planrt_timestamp({"planrtTS": "123"}) == 123
        assert sse_handler._planrt_timestamp({"planrtTS": 456}) == 456

    def test_record_health_statuses(self, monkeypatch):
        monkeypatch.setattr(sse_handler.time, "time", lambda: 10_000.0)
        source = {"id": "bw", "label": "BW"}

        sse_handler._record_feed_health(source, {"planrtTS": 9_900}, [{"delay": 0}])
        assert sse_handler._feed_health["bw"]["status"] == "ok"

        sse_handler._record_feed_health(source, {"planrtTS": 1}, [{"delay": None}])
        assert sse_handler._feed_health["bw"]["status"] == "stale"

        sse_handler._record_feed_health(source, {"planrtTS": 9_900}, [{"delay": None}])
        assert sse_handler._feed_health["bw"]["status"] == "ok"

        sse_handler._record_feed_health(source, {"planrtTS": 9_900}, [])
        assert sse_handler._feed_health["bw"]["status"] == "ok"

        sse_handler._record_feed_health(source, {}, [{"delay": None}])
        assert sse_handler._feed_health["bw"]["status"] == "no_live"

        sse_handler._record_feed_health(source, {}, [])
        assert sse_handler._feed_health["bw"]["status"] == "unknown"

        sse_handler._record_feed_health({"endpoint": "https://x"}, {}, [])
        assert "https://x" not in sse_handler._feed_health

    def test_record_feed_error_preserves_last_realtime(self, monkeypatch):
        monkeypatch.setattr(sse_handler.time, "time", lambda: 10_000.0)
        source = {"id": "bw", "label": "BW"}
        sse_handler._record_feed_health(source, {"planrtTS": 9_900}, [{"delay": 0}])
        sse_handler._record_feed_error(source)
        obs = sse_handler._feed_health["bw"]
        assert obs["status"] == "error"
        assert obs["last_realtime"] == 9_900
        assert obs["checked_at"] == 10_000.0
        assert obs["vehicles"] == 0
        assert obs["live_vehicles"] == 0
        sse_handler._record_feed_error({"endpoint": "https://x"})
        assert "https://x" not in sse_handler._feed_health

    def test_snapshot_uses_config_order_and_labels(self, monkeypatch):
        monkeypatch.setattr(
            busradar_config,
            "bus_sources",
            lambda: [
                {"id": "bw", "label": "BW"},
                {"id": "rmv", "label": "RMV"},
            ],
        )
        sse_handler._feed_health["bw"] = {
            "status": "stale",
            "last_realtime": 100,
            "checked_at": 200,
            "vehicles": 5,
            "live_vehicles": 0,
        }
        snap = sse_handler.feed_health_snapshot()
        assert [item["id"] for item in snap] == ["bw", "rmv"]
        assert snap[0]["status"] == "stale"
        assert snap[0]["label"] == "BW"
        assert snap[1] == {
            "id": "rmv",
            "label": "RMV",
            "status": "unknown",
            "lastRealtime": None,
            "checkedAt": None,
            "vehicles": 0,
            "liveVehicles": 0,
        }


class TestTrainFetch:
    @pytest.fixture(autouse=True)
    def _clear(self):
        from caches import _inflight_trains, _train_cache

        _train_cache.clear()
        _inflight_trains.clear()
        yield
        _train_cache.clear()
        _inflight_trains.clear()

    def _configure(self, monkeypatch, *, with_train=True):
        sources = [
            {"id": "bw", "endpoint": "https://bw.example/m", "aid": "B"},
        ]
        if with_train:
            sources.append(
                {
                    "id": "trains",
                    "role": "trains",
                    "endpoint": "https://trains.example/m",
                    "aid": "T",
                    "products": {"rail": 31},
                }
            )
        monkeypatch.setenv("BUSRADAR_HAFAS_SOURCES", json.dumps(sources))
        busradar_config.reset()

    def test_train_request_uses_rail_filter(self):
        request = sse_handler._train_request(
            {"id": "trains", "products": {"rail": [1, 2, 4]}}, 8000000, 49000000, 5000
        )
        assert request["jnyFltrL"][0]["value"] == "7"
        assert request["trainPosMode"] == "CALC"
        assert request["maxJny"] == 1000

    def _train(
        self,
        *,
        line="S3",
        line_full=None,
        date="201226",
        start_stop="8000191",
        start_time="1721",
        end_stop="8000376",
        end_time="1909",
        direction="Germersheim",
        lat=49.46,
        lon=8.50,
        delay=None,
        stops=None,
    ):
        self._zi = getattr(self, "_zi", 0) + 1
        jid = (
            f"2|#VN#1#ST#1797622026#PI#0#ZI#{self._zi}#TA#0#DA#{date}#"
            f"1S#{start_stop}#1T#{start_time}#LS#{end_stop}#LT#{end_time}#"
            f"PU#80#RT#3#CA#DBS#ZE#{line}#ZB#      {line}#"
            f"PC#4#FR#{start_stop}#FT#{start_time}#TO#{end_stop}#TT#{end_time}#"
        )
        return {
            "jid": jid,
            "line": line,
            "lineFull": line if line_full is None else line_full,
            "direction": direction,
            "lat": lat,
            "lon": lon,
            "delay": delay,
            "stops": ([{"name": start_stop}, {"name": end_stop}] if stops is None else stops),
        }

    def _dedupe(self, trains, products=None):
        keys = {t["jid"]: f"{t.get('line')}|default" for t in trains}
        if products:
            keys.update(products)
        return sse_handler._dedupe_train_journeys(trains, keys)

    def test_jid_minute_parses_times_and_day_offsets(self):
        assert sse_handler._jid_minute("642") == 6 * 60 + 42
        assert sse_handler._jid_minute("1721") == 17 * 60 + 21
        assert sse_handler._jid_minute("10034") == 1440 + 34
        assert sse_handler._jid_minute("12") is None
        assert sse_handler._jid_minute("1760") is None

    def test_train_product_keys_maps_jid_to_prod_index(self):
        assert sse_handler._train_product_keys({}) == {}
        res = {
            "jnyL": [
                {"jid": "J1", "prodX": 0},
                {"jid": "", "prodX": 1},
                {"jid": "J2", "prodX": "bad"},
                {"jid": "J3", "prodX": 2},
                {"jid": "J1", "prodX": 3},
            ]
        }
        assert sse_handler._train_product_keys(res) == {"J1": "0", "J3": "2"}

    def test_dedupes_partial_prefix_same_product(self):
        short = self._train(end_stop="8000376", end_time="1909")
        long = self._train(end_stop="8000191", end_time="1950")
        assert self._dedupe([short, long]) == [long]

    def test_dedupes_partial_suffix_same_product_non_loop(self):
        long = self._train(
            start_stop="8011201", start_time="1736", end_stop="8010004", end_time="1858"
        )
        short = self._train(
            start_stop="8098160", start_time="1804", end_stop="8010004", end_time="1858"
        )
        assert self._dedupe([short, long]) == [long]

    def test_dedupes_wrapped_midnight_duration(self):
        short = self._train(start_time="2317", end_stop="8000376", end_time="0020")
        long = self._train(start_time="2317", end_stop="8000191", end_time="0050")
        assert self._dedupe([short, long]) == [long]

    def test_exact_duplicate_prefers_live_data_and_keeps_line_metadata(self):
        stops = [{"name": "Uelzen"}, {"name": "Hamburg Hbf"}]
        real = self._train(
            line="RE3",
            start_stop="4913168",
            end_stop="4313150",
            start_time="1800",
            end_time="1905",
            stops=stops,
        )
        live = self._train(
            line="RE3",
            start_stop="8000168",
            end_stop="8002549",
            start_time="1800",
            end_time="1905",
            delay=0,
            stops=stops,
        )
        assert self._dedupe([real, live]) == [live]

    def test_exact_duplicate_prefers_alpha_line_label(self):
        stops = [{"name": "Essen(Ruhr) Hbf"}, {"name": "München Hbf"}]
        uuu = self._train(
            line="2821",
            start_time="1551",
            end_time="2107",
            delay=14,
            stops=stops,
        )
        ice = self._train(
            line="ICE 725",
            start_time="1551",
            end_time="2107",
            delay=14,
            stops=stops,
        )
        assert self._dedupe([uuu, ice]) == [ice]

    def test_exact_timing_with_different_stop_names_is_kept(self):
        a = self._train(
            line="2821",
            start_time="1551",
            end_time="2107",
            stops=[{"name": "A"}, {"name": "B"}],
        )
        b = self._train(
            line="2821",
            start_time="1551",
            end_time="2107",
            stops=[{"name": "A"}, {"name": "C"}],
        )
        assert self._dedupe([a, b]) == [a, b]

    def test_keeps_nested_legs_with_distinct_products(self):
        long = self._train(
            start_stop="8006486",
            start_time="1702",
            end_stop="8000080",
            end_time="1852",
            direction="Dortmund",
        )
        short = self._train(
            start_stop="4985407",
            start_time="1718",
            end_stop="8000080",
            end_time="1852",
            direction="Dortmund",
        )
        products = {long["jid"]: "re57|175", short["jid"]: "re57|176"}
        assert self._dedupe([short, long], products=products) == [short, long]

    def test_keeps_nested_legs_without_product_key(self):
        short = self._train(end_stop="8000376", end_time="1909")
        long = self._train(end_stop="8000191", end_time="1950")
        products = {short["jid"]: "", long["jid"]: ""}
        assert self._dedupe([short, long], products=products) == [short, long]

    def test_keeps_distinct_trains_even_at_same_position(self):
        short = self._train()
        long = self._train(end_stop="8000191", end_time="1950")
        variants = [
            [short, self._train(end_stop="8000191", end_time="1950", direction="Karlsruhe Hbf")],
            [short, self._train(end_stop="8000191", end_time="1950", line="S33")],
            [short, self._train(end_stop="8000191", end_time="1950", lat=49.461)],
            [short, self._train(end_stop="8000191", end_time="1950", date="211226")],
            [short, self._train(end_stop="8000191", end_time="1950", start_time="1722")],
            [
                short,
                self._train(
                    start_stop="8000376", start_time="1721", end_stop="8000376", end_time="1910"
                ),
            ],
            [
                short,
                self._train(
                    start_stop="8000376", start_time="1600", end_stop="8000191", end_time="1950"
                ),
            ],
        ]
        for pair in variants:
            assert self._dedupe(pair) == pair
        # Same interval (equal duration) is also left alone.
        equal = [long, self._train(end_stop="8000376", end_time="1950")]
        assert self._dedupe(equal) == equal
        # A closed-loop train with overlapping but non-nested endpoints stays.
        disjoint = [
            short,
            self._train(start_time="1600", end_time="1700", end_stop="8000191"),
        ]
        assert self._dedupe(disjoint) == disjoint

    def test_invalid_trip_metadata_is_kept(self):
        base = self._train()
        invalid = [
            {**base, "line": ""},
            {**base, "line": "?"},
            {**base, "direction": ""},
            {**base, "direction": "?"},
            {**base, "lat": None},
            {**base, "lon": "8.5"},
            {**base, "jid": "plain"},
            {**base, "jid": base["jid"].replace("#DA#201226#", "#DA#")},
            {**base, "jid": base["jid"].replace("#1S#8000191#", "")},
            {**base, "jid": base["jid"].replace("#1T#1721#", "#1T#")},
            {**base, "jid": base["jid"].replace("#LS#8000376#", "")},
            {**base, "jid": base["jid"].replace("#LT#1909#", "#LT#")},
            {**base, "jid": base["jid"].replace("#1T#1721#", "#1T#1760#")},
            {**base, "jid": base["jid"].replace("#LT#1909#", "#LT#1960#")},
        ]
        for train in invalid:
            assert sse_handler._train_trip_info(train) is None
        long = self._train(end_stop="8000191", end_time="1950")
        assert self._dedupe([invalid[0], base, long]) == [
            invalid[0],
            long,
        ]

    def test_single_valid_journey_is_kept(self):
        long = self._train(end_stop="8000191", end_time="1950")
        assert self._dedupe([long]) == [long]

    @pytest.mark.asyncio
    async def test_fetch_dedupes_partial_and_round_trip(self, monkeypatch):
        self._configure(monkeypatch)
        short = self._train(end_stop="8000376", end_time="1909")
        long = self._train(end_stop="8000191", end_time="1950")

        async def fake(app, method, req, source=None):
            return {"jnyL": [{**short, "prodX": 0}, {**long, "prodX": 0}]}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda res: res["jnyL"])
        out = await sse_handler._fetch_trains_for_viewport(None, (49.0, 8.0, 49.5, 9.0))
        assert [t["jid"] for t in out["trains"]] == [long["jid"]]
        assert out["trains"][0]["source"] == "trains"

    @pytest.mark.asyncio
    async def test_no_train_source_returns_not_configured(self, monkeypatch):
        self._configure(monkeypatch, with_train=False)
        out = await sse_handler._fetch_trains_for_viewport(None, (49.0, 8.0, 49.5, 9.0))
        assert out == {"error": "not_configured"}

    @pytest.mark.asyncio
    async def test_fetch_tags_dedups_and_caches(self, monkeypatch):
        self._configure(monkeypatch)
        calls = []

        async def fake(app, method, req, source=None):
            calls.append((method, source["id"], req))
            return {
                "jnyL": [
                    {"jid": "T1", "line": "RE1", "lat": 49.0, "lon": 8.0, "stops": [{}]},
                    {"jid": "T1", "line": "RE1", "lat": 49.1, "lon": 8.1},
                    {"jid": "T2", "line": "RB2", "lat": 49.2, "lon": 8.2},
                    {"line": "RE3", "lat": 49.3, "lon": 8.3},
                ]
            }

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda res: res["jnyL"])
        out = await sse_handler._fetch_trains_for_viewport(None, (49.0, 8.0, 49.5, 9.0))
        assert [t.get("jid") for t in out["trains"]] == ["T1", "T2", None]
        assert all(t["source"] == "trains" for t in out["trains"])
        stop = out["trains"][0]["stops"][0]
        assert stop == {
            "source": "trains",
            "mode": "rail",
            "board_source": "trains",
        }
        assert calls[0][0] == "JourneyGeoPos"
        assert calls[0][1] == "trains"
        # Cache: a second call within the TTL must not hit HAFAS again.
        await sse_handler._fetch_trains_for_viewport(None, (49.0, 8.0, 49.5, 9.0))
        assert len(calls) == 1

    @pytest.mark.asyncio
    async def test_fetch_error_is_propagated(self, monkeypatch):
        self._configure(monkeypatch)

        async def fake(app, method, req, source=None):
            return {"error": "upstream_error"}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        out = await sse_handler._fetch_trains_for_viewport(None, (49.0, 8.0, 49.5, 9.0))
        assert out == {"error": "upstream_error"}


class TestMultiSourceViewport:
    @pytest.fixture(autouse=True)
    def _clear(self):
        _inflight.clear()
        yield
        _inflight.clear()

    def _configure(self, monkeypatch, sources):
        monkeypatch.setenv("BUSRADAR_HAFAS_SOURCES", json.dumps(sources))
        busradar_config.reset()

    def _sources(self):
        return [
            {
                "id": "bw",
                "endpoint": "https://bw.example/m",
                "aid": "B",
                "client": {"type": "AND", "id": "DB-REGIO"},
                "products": {"bus": 32},
                "bbox": [49.0, 7.0, 50.5, 9.0],
            },
            {
                "id": "rmv",
                "endpoint": "https://rmv.example/m",
                "aid": "R",
                "client": {"type": "WEB", "id": "RMV"},
                "ext": "RMV.1",
                "ver": "1.18",
                "products": {"bus": [64, 128]},
                "bbox": [49.4, 7.4, 50.2, 8.6],
                "report_only": False,
            },
        ]

    @pytest.mark.asyncio
    async def test_merges_tags_dedups_and_uses_source_requests(self, monkeypatch):
        self._configure(monkeypatch, self._sources())
        calls = []

        async def fake(app, method, req, source=None):
            calls.append((source["id"], req))
            if source["id"] == "bw":
                return {
                    "jnyL": [
                        {
                            "jid": "A",
                            "line": "1",
                            "lineFull": "Bus 1",
                            "direction": "X",
                            "lat": 49.5,
                            "lon": 8.0,
                        },
                        {
                            "jid": "B",
                            "line": "2",
                            "lineFull": "Bus 2",
                            "direction": "Y",
                            "lat": 49.6,
                            "lon": 8.1,
                        },
                    ]
                }
            return {
                "jnyL": [
                    {
                        "jid": "C",
                        "line": "1",
                        "lineFull": "Bus 1",
                        "direction": "X",
                        "lat": 49.5001,
                        "lon": 8.0001,
                    },
                    {
                        "jid": "D",
                        "line": "3",
                        "lineFull": "Bus 3",
                        "direction": "Z",
                        "lat": 49.7,
                        "lon": 8.2,
                    },
                ]
            }

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda res: res["jnyL"])
        out = await sse_handler._fetch_vehicles_for_viewport(None, (49.5, 7.5, 50.0, 8.5), "CALC")
        assert [v["jid"] for v in out["vehicles"]] == ["A", "B", "D"]
        assert [v["source"] for v in out["vehicles"]] == ["bw", "bw", "rmv"]
        requests = dict(calls)
        assert requests["bw"]["jnyFltrL"][0]["value"] == "32"
        assert requests["bw"]["trainPosMode"] == "CALC"
        assert requests["rmv"]["jnyFltrL"][0]["value"] == "192"
        assert requests["rmv"]["trainPosMode"] == "CALC"

    @staticmethod
    def _trip_jid(serial):
        return (
            f"2|#VN#1#ST#1#PI#0#ZI#{serial}#TA#1#DA#191226#1S#9301228#1T#1135#"
            "LS#9304039#LT#1225#PU#80#RT#1#CA#Bus#ZE#721#ZB#Bus  721#"
        )

    @pytest.mark.asyncio
    async def test_small_viewport_uses_min_ring_and_trims_after_dedup(self, monkeypatch):
        self._configure(monkeypatch, self._sources())
        rings = {}

        async def fake(app, method, req, source=None):
            rings[source["id"]] = req["ring"]["maxDist"]
            if source["id"] == "bw":
                # Live copy 5.5 km away — outside the ~1.3 km viewport ring,
                # inside the 15 km multi-source dedup ring.
                return {
                    "jnyL": [
                        {
                            "jid": self._trip_jid(111),
                            "line": "721",
                            "direction": "X",
                            "lat": 49.56,
                            "lon": 8.31,
                            "delay": 17,
                        }
                    ]
                }
            return {
                "jnyL": [
                    {
                        "jid": self._trip_jid(222),
                        "line": "721",
                        "direction": "X",
                        "lat": 49.51,
                        "lon": 8.31,
                        "delay": None,
                    }
                ]
            }

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda res: res["jnyL"])
        out = await sse_handler._fetch_vehicles_for_viewport(
            None, (49.50, 8.30, 49.52, 8.32), "CALC"
        )
        assert rings == {"bw": 15000, "rmv": 15000}
        # Dedup picked the live BW copy (outside the visible ring), then trim
        # dropped it; the RMV plan copy inside the viewport must not survive.
        assert out["vehicles"] == []

    @pytest.mark.asyncio
    async def test_live_copy_inside_viewport_wins_and_survives_trim(self, monkeypatch):
        self._configure(monkeypatch, self._sources())

        async def fake(app, method, req, source=None):
            if source["id"] == "bw":
                return {
                    "jnyL": [
                        {
                            "jid": self._trip_jid(111),
                            "line": "721",
                            "direction": "X",
                            "lat": 49.51,
                            "lon": 8.31,
                            "delay": 17,
                        }
                    ]
                }
            return {
                "jnyL": [
                    {
                        "jid": self._trip_jid(222),
                        "line": "721",
                        "direction": "X",
                        "lat": 49.56,
                        "lon": 8.31,
                        "delay": None,
                    }
                ]
            }

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda res: res["jnyL"])
        out = await sse_handler._fetch_vehicles_for_viewport(
            None, (49.50, 8.30, 49.52, 8.32), "CALC"
        )
        assert [v["source"] for v in out["vehicles"]] == ["bw"]
        assert out["vehicles"][0]["delay"] == 17

    @pytest.mark.asyncio
    async def test_enabled_sources_limit_the_fetch(self, monkeypatch):
        self._configure(monkeypatch, self._sources())
        calls = []

        async def fake(app, method, req, source=None):
            calls.append(source["id"])
            return {"jnyL": [{"jid": source["id"], "line": "1", "direction": "X"}]}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda res: res["jnyL"])
        out = await sse_handler._fetch_vehicles_for_viewport(
            None, (49.5, 7.5, 50.0, 8.5), "CALC", ("rmv",)
        )
        assert calls == ["rmv"]
        assert [v["source"] for v in out["vehicles"]] == ["rmv"]

    @pytest.mark.asyncio
    async def test_empty_enabled_sources_returns_empty_without_fetch(self, monkeypatch):
        self._configure(monkeypatch, self._sources())

        async def fake(app, method, req, source=None):
            raise AssertionError("must not fetch")

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        out = await sse_handler._fetch_vehicles_for_viewport(
            None, (49.5, 7.5, 50.0, 8.5), "CALC", ()
        )
        assert out["vehicles"] == []

    @pytest.mark.asyncio
    async def test_id_less_source_stays_enabled_when_filtering(self, monkeypatch):
        self._configure(
            monkeypatch,
            [
                {
                    "id": "bw",
                    "endpoint": "https://bw.example/m",
                    "aid": "B",
                    "bbox": [49.0, 7.0, 50.5, 9.0],
                },
                {
                    "endpoint": "https://noid.example/m",
                    "aid": "N",
                    "bbox": [49.0, 7.0, 50.5, 9.0],
                },
            ],
        )
        calls = []

        async def fake(app, method, req, source=None):
            calls.append(source.get("id") or source.get("endpoint"))
            return {"jnyL": [{"jid": "X", "line": "1", "direction": "X"}]}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda res: res["jnyL"])
        out = await sse_handler._fetch_vehicles_for_viewport(
            None, (49.5, 7.5, 50.0, 8.5), "CALC", ("rmv",)
        )
        assert calls == ["https://noid.example/m"]
        assert out["vehicles"][0]["source"] == ""

    @pytest.mark.asyncio
    async def test_report_only_skips_calc_only_sources(self, monkeypatch):
        self._configure(monkeypatch, self._sources())
        calls = []
        requests = {}

        async def fake(app, method, req, source=None):
            calls.append(source["id"])
            requests[source["id"]] = req
            return {
                "jnyL": [
                    {
                        "jid": source["id"],
                        "line": source["id"],
                        "direction": "X",
                        "lat": 49.5,
                        "lon": 8.0,
                    }
                ]
            }

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda res: res["jnyL"])
        out = await sse_handler._fetch_vehicles_for_viewport(
            None, (49.5, 7.5, 50.0, 8.5), "REPORT_ONLY"
        )
        assert calls == ["bw"]
        assert requests["bw"]["trainPosMode"] == "CALC_REPORT"
        assert [v["source"] for v in out["vehicles"]] == ["bw"]

    @pytest.mark.asyncio
    async def test_one_source_failure_keeps_other_source(self, monkeypatch):
        self._configure(monkeypatch, self._sources())

        async def fake(app, method, req, source=None):
            if source["id"] == "rmv":
                return {"error": "upstream_error"}
            return {"jnyL": [{"jid": "A", "line": "1", "direction": "X"}]}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda res: res["jnyL"])
        out = await sse_handler._fetch_vehicles_for_viewport(None, (49.5, 7.5, 50.0, 8.5), "CALC")
        assert [v["jid"] for v in out["vehicles"]] == ["A"]
        assert "error" not in out

    @pytest.mark.asyncio
    async def test_all_sources_failing_returns_error(self, monkeypatch):
        self._configure(monkeypatch, self._sources())

        async def fake(app, method, req, source=None):
            return {"error": f"down-{source['id']}"}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        out = await sse_handler._fetch_vehicles_for_viewport(None, (49.5, 7.5, 50.0, 8.5), "CALC")
        assert out == {"error": "down-bw"}

    @pytest.mark.asyncio
    async def test_empty_source_id_tagged_as_empty(self, monkeypatch):
        self._configure(
            monkeypatch,
            [
                {
                    "id": "bw",
                    "endpoint": "https://bw.example/m",
                    "aid": "B",
                    "bbox": [49.0, 7.0, 50.5, 9.0],
                },
                {
                    "id": "",
                    "endpoint": "https://x.example/m",
                    "aid": "X",
                    "bbox": [49.0, 7.0, 50.5, 9.0],
                },
            ],
        )

        async def fake(app, method, req, source=None):
            return {
                "jnyL": [
                    {
                        "jid": source.get("endpoint"),
                        "line": "1" if source.get("id") else "2",
                        "direction": "X",
                        "lat": 49.5,
                        "lon": 8.0,
                    }
                ]
            }

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda res: res["jnyL"])
        out = await sse_handler._fetch_vehicles_for_viewport(None, (49.5, 7.5, 50.0, 8.5), "CALC")
        assert any(v["source"] == "" for v in out["vehicles"])

    @pytest.mark.asyncio
    async def test_report_only_with_only_calc_source_returns_empty(self, monkeypatch):
        self._configure(monkeypatch, [self._sources()[1]])
        called = []

        async def fake(*args, **kwargs):
            called.append(1)
            return {}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        out = await sse_handler._fetch_vehicles_for_viewport(
            None, (49.5, 7.5, 50.0, 8.5), "REPORT_ONLY"
        )
        assert out["vehicles"] == []
        assert not called

    @pytest.mark.asyncio
    async def test_viewport_outside_all_bboxes_returns_empty(self, monkeypatch):
        self._configure(monkeypatch, [self._sources()[1]])
        called = []

        async def fake(*args, **kwargs):
            called.append(1)
            return {}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        out = await sse_handler._fetch_vehicles_for_viewport(None, (52.0, 8.0, 52.5, 9.0), "CALC")
        assert out["vehicles"] == []
        assert not called

    @pytest.mark.asyncio
    async def test_no_configured_sources_returns_not_configured(self, monkeypatch):
        self._configure(monkeypatch, [])
        out = await sse_handler._fetch_vehicles_for_viewport(None, (49.0, 8.0, 49.5, 9.0), "CALC")
        assert out == {"error": "not_configured"}


class TestMultiSourceSelection:
    @pytest.fixture(autouse=True)
    def _clear(self):
        from caches import (
            _inflight_journey,
            _inflight_stationboard,
            _journey_cache,
            _stationboard_cache,
        )

        _journey_cache.clear()
        _stationboard_cache.clear()
        _inflight_journey.clear()
        _inflight_stationboard.clear()
        yield
        _journey_cache.clear()
        _stationboard_cache.clear()
        _inflight_journey.clear()
        _inflight_stationboard.clear()

    def _configure(self, monkeypatch, sources):
        monkeypatch.setenv("BUSRADAR_HAFAS_SOURCES", json.dumps(sources))
        busradar_config.reset()

    def _sources(self):
        return [
            {
                "id": "bw",
                "endpoint": "https://bw.example/m",
                "aid": "B",
                "bbox": [47.5, 7.5, 49.65, 10.1],
                "products": {"bus": 32},
            },
            {
                "id": "rmv",
                "endpoint": "https://rmv.example/m",
                "aid": "R",
                "bbox": [49.3, 7.5, 51.6, 10.0],
                "products": {"bus": [64, 128]},
                "report_only": False,
            },
        ]

    def test_lid_coords(self):
        lid = "A=1@O=Frankfurt@X=8627883@Y=50113469@U=80@L=3000129@"
        assert sse_handler._lid_coords(lid) == (50.113469, 8.627883)
        assert sse_handler._lid_coords("A=1@O=Frankfurt@Y=50113469@") is None
        assert sse_handler._lid_coords("A=1@O=Frankfurt@X=8627883@") is None
        assert sse_handler._lid_coords("A=1@L=3000129@") is None
        assert sse_handler._lid_coords("A=1@X=8@Y=100000000@") is None
        assert sse_handler._lid_coords("A=1@X=200000000@Y=50@") is None

    def test_sources_for_lid_routes_and_falls_back(self, monkeypatch):
        self._configure(monkeypatch, self._sources())
        fh = "A=1@O=Frankfurt@X=8627883@Y=50113469@L=3000129@"
        assert [s["id"] for s in sse_handler._sources_for_lid(fh)] == ["rmv"]
        hd = "A=1@O=Heidelberg@X=8680000@Y=49410000@L=1@"
        assert [s["id"] for s in sse_handler._sources_for_lid(hd)] == ["bw", "rmv"]
        assert [s["id"] for s in sse_handler._sources_for_lid("A=1@L=1@")] == ["bw", "rmv"]
        # Coordinates outside every bbox fall back to all configured sources.
        assert [s["id"] for s in sse_handler._sources_for_lid("A=1@X=12000000@Y=48000000@")] == [
            "bw",
            "rmv",
        ]

    @pytest.mark.asyncio
    async def test_journey_tries_sources_until_success(self, monkeypatch):
        self._configure(monkeypatch, self._sources())
        calls = []

        async def fake(app, method, req, source=None):
            calls.append(source["id"])
            if source["id"] == "bw":
                return {"error": "upstream_error"}
            return {"journey": {"jid": "J"}}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        out = await sse_handler._fetch_journey_for_subscriber(None, "J1")
        assert out == {"journey": {"jid": "J"}}
        assert calls == ["bw", "rmv"]

    @pytest.mark.asyncio
    async def test_journey_all_sources_failing_returns_last_error(self, monkeypatch):
        self._configure(monkeypatch, self._sources())
        calls = []

        async def fake(app, method, req, source=None):
            calls.append(source["id"])
            return {"error": f"down-{source['id']}"}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        out = await sse_handler._fetch_journey_for_subscriber(None, "J2")
        assert out == {"error": "down-rmv"}
        assert calls == ["bw", "rmv"]

    @pytest.mark.asyncio
    async def test_stationboard_uses_lid_coordinates(self, monkeypatch):
        self._configure(monkeypatch, self._sources())
        calls = []

        async def fake(app, method, req, source=None):
            calls.append((source["id"], req["jnyFltrL"][0]["value"]))
            return {"jnyL": [{"x": 1}]}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        lid = "A=1@O=Frankfurt@X=8627883@Y=50113469@L=3000129@"
        out = await sse_handler._fetch_stationboard_for_subscriber(None, lid)
        assert out == {"jnyL": [{"x": 1}]}
        assert calls == [("rmv", "192")]

    @pytest.mark.asyncio
    async def test_stationboard_nonempty_wins_after_empty(self, monkeypatch):
        self._configure(monkeypatch, self._sources())
        calls = []

        async def fake(app, method, req, source=None):
            calls.append(source["id"])
            if source["id"] == "bw":
                return {"jnyL": []}
            return {"jnyL": [{"x": 1}]}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        out = await sse_handler._fetch_stationboard_for_subscriber(None, "A=1@L=1@")
        assert out == {"jnyL": [{"x": 1}]}
        assert calls == ["bw", "rmv"]

    @pytest.mark.asyncio
    async def test_stationboard_all_empty_returns_first(self, monkeypatch):
        self._configure(monkeypatch, self._sources())
        calls = []

        async def fake(app, method, req, source=None):
            calls.append(source["id"])
            return {"jnyL": [], "source": source["id"]}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        out = await sse_handler._fetch_stationboard_for_subscriber(None, "A=1@L=2@")
        assert out["source"] == "bw"
        assert calls == ["bw", "rmv"]

    @pytest.mark.asyncio
    async def test_stationboard_all_errors_returns_last(self, monkeypatch):
        self._configure(monkeypatch, self._sources())
        calls = []

        async def fake(app, method, req, source=None):
            calls.append(source["id"])
            return {"error": f"down-{source['id']}"}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        out = await sse_handler._fetch_stationboard_for_subscriber(None, "A=1@L=3@")
        assert out == {"error": "down-rmv"}
        assert calls == ["bw", "rmv"]

    @pytest.mark.asyncio
    async def test_stationboard_explicit_source_routes_only_there(self, monkeypatch):
        self._configure(monkeypatch, self._sources())
        calls = []

        async def fake(app, method, req, source=None):
            calls.append((source["id"], req["jnyFltrL"][0]["value"]))
            return {"jnyL": [{"x": source["id"]}]}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        lid = "A=1@O=Frankfurt@X=8627883@Y=50113469@L=3000129@"
        out = await sse_handler._fetch_stationboard_for_subscriber(None, lid, source_id="bw")
        assert out == {"jnyL": [{"x": "bw"}]}
        assert calls == [("bw", "32")]

    @pytest.mark.asyncio
    async def test_stationboard_explicit_unknown_source_errors(self, monkeypatch):
        self._configure(monkeypatch, self._sources())
        out = await sse_handler._fetch_stationboard_for_subscriber(
            None, "A=1@L=1@", source_id="missing"
        )
        assert out == {"error": "not_configured"}

    def test_stationboard_filter_train_vs_bus(self):
        assert sse_handler._stationboard_filter({"id": "bw", "products": {"bus": 32}}) == "32"
        assert (
            sse_handler._stationboard_filter(
                {"id": "trains", "role": "trains", "products": {"rail": 31}}
            )
            == "31"
        )


# === _fetch_vehicles_for_viewport defensive fut/inflight arcs ===


def _vp_key(vp, pos_mode="CALC"):
    return ("sse", fanout.quantize_bbox(vp), pos_mode)


class TestFetchVehiclesDefensiveArcs:
    @pytest.fixture(autouse=True)
    def _clear(self):
        _inflight.clear()
        yield
        _inflight.clear()

    @pytest.mark.asyncio
    async def test_fut_already_done_on_success_no_double_set(self, monkeypatch):
        # Our own future is cancelled mid-await → `if not fut.done()` is False
        # (237->239): set_result skipped, out still returned.
        vp = (49.0, 8.0, 49.6, 9.0)

        async def fake(app, method, req):
            _inflight[_vp_key(vp)].cancel()
            return {"jnyL": []}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda r: [])
        out = await sse_handler._fetch_vehicles_for_viewport(None, vp, "CALC")
        assert "vehicles" in out

    @pytest.mark.asyncio
    async def test_fut_done_on_exception_no_double_set(self, monkeypatch):
        # fut cancelled, then hafas raises → `if not fut.done()` False (247->249).
        vp = (49.0, 8.0, 49.6, 9.0)

        async def fake(app, method, req):
            _inflight[_vp_key(vp)].cancel()
            raise RuntimeError("boom")

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        with pytest.raises(RuntimeError):
            await sse_handler._fetch_vehicles_for_viewport(None, vp, "CALC")

    @pytest.mark.asyncio
    async def test_fut_done_on_cancellation_no_double_cancel(self, monkeypatch):
        # fut cancelled, then hafas raises CancelledError → `if not fut.done()`
        # False in the CancelledError arm (243->245).
        vp = (49.0, 8.0, 49.6, 9.0)

        async def fake(app, method, req):
            _inflight[_vp_key(vp)].cancel()
            raise asyncio.CancelledError

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        with pytest.raises(asyncio.CancelledError):
            await sse_handler._fetch_vehicles_for_viewport(None, vp, "CALC")

    @pytest.mark.asyncio
    async def test_piggyback_pop_after_originator_error(self, monkeypatch):
        # existing (not-done) future in _inflight fails while we shield it →
        # except-arm pops it because identity still matches (216-217).
        vp = (49.0, 8.0, 49.6, 9.0)
        loop = asyncio.get_running_loop()
        existing = loop.create_future()
        _inflight[_vp_key(vp)] = existing

        async def resolver():
            await asyncio.sleep(0.01)
            existing.set_exception(RuntimeError("orig failed"))

        async def fake(app, method, req):
            return {"jnyL": []}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda r: [])
        task = asyncio.create_task(resolver())
        out = await sse_handler._fetch_vehicles_for_viewport(None, vp, "CALC")
        await task
        assert "vehicles" in out

    @pytest.mark.asyncio
    async def test_eviction_oldest_equals_key_is_not_popped(self, monkeypatch):
        # Our key is the oldest entry AND we're over cap → the `if oldest != key`
        # guard (227->229) is False, so we do NOT evict our own just-registered
        # slot; the call proceeds normally.
        vp = (49.0, 8.0, 49.6, 9.0)
        loop = asyncio.get_running_loop()
        k = _vp_key(vp)
        done = loop.create_future()
        done.set_result({"x": 0})
        _inflight[k] = done  # first (oldest) AND done → piggyback skipped, overwritten
        for i in range(fanout.MAX_INFLIGHT + 3):
            f = loop.create_future()
            f.set_result({"y": i})
            _inflight[("other", i)] = f
        assert next(iter(_inflight)) == k  # our key is oldest

        async def fake(app, method, req):
            return {"jnyL": []}

        monkeypatch.setattr(proxy, "_hafas_call_via_app", fake)
        monkeypatch.setattr(proxy, "_flatten_vehicles", lambda r: [])
        out = await sse_handler._fetch_vehicles_for_viewport(None, vp, "CALC")
        assert "vehicles" in out


# === _post_rate_check_ip StopIteration guard (360-361) ===


class TestPostRateCheckIpStopIteration:
    def test_empty_dict_at_zero_cap_hits_stopiteration_guard(self, monkeypatch):
        sse_handler._post_rate_per_ip.clear()
        # MAX_KEYS=0 → `len >= 0` True and ip absent → enter eviction with an
        # empty dict → next(iter({})) raises StopIteration → swallowed (360-361).
        monkeypatch.setattr(sse_handler, "_POST_RATE_PER_IP_MAX_KEYS", 0)
        assert sse_handler._post_rate_check_ip("10.0.0.1") is True
        sse_handler._post_rate_per_ip.clear()


# === event_generator residual arcs (781->788, 797->809, 811-812) ===


class TestEventGeneratorResidualArcs:
    @pytest.mark.asyncio
    async def test_snap_none_skips_vehicles_emit(self):
        # snap is None (fetch returned None) with viewport set → none of the
        # isinstance branches match (781->788): no vehicles event.
        async def veh_none(app, vp, pm):
            return None

        def setup(sub):
            sub.viewport = (49.0, 8.0, 49.6, 9.0)

        frames, _ = await _drive(setup, [lambda: None], {"_fetch_vehicles_for_viewport": veh_none})
        assert not any(f.startswith("event: vehicles\n") for f in frames)

    @pytest.mark.asyncio
    async def test_detail_not_tuple_skips_detail_emit(self):
        # selection set + guard passes, but detail_res is None (not Exception,
        # not tuple) → 797->809: neither detail branch emits.
        async def veh_ok(app, vp, pm):
            return {"vehicles": [], "serverTime": "1"}

        async def sel_none(app, sel):
            return None

        def setup(sub):
            sub.viewport = (49.0, 8.0, 49.6, 9.0)
            sub.selection = fanout.JourneySelection(jid="1|J|0|80|010626")

        frames, _ = await _drive(
            setup,
            [lambda: None],
            {"_fetch_vehicles_for_viewport": veh_ok, "_fetch_for_selection": sel_none},
        )
        assert not any(f.startswith("event: journey\n") for f in frames)

    @pytest.mark.asyncio
    async def test_count_change_during_selection_emits_second_connected(self):
        # A subscriber joins during the selection fetch so the count differs at
        # the end-of-iteration re-check (810-812) → a 2nd connected frame.
        async def veh_ok(app, vp, pm):
            return {"vehicles": [], "serverTime": "1"}

        async def sel_add(app, sel):
            await fanout.registry.subscribe("10.0.0.5")
            return ("journey", {"jid": "J", "journey": {}})

        def setup(sub):
            sub.viewport = None
            sub.selection = fanout.JourneySelection(jid="1|J|0|80|010626")

        frames, _ = await _drive(
            setup,
            [lambda: None],
            {"_fetch_vehicles_for_viewport": veh_ok, "_fetch_for_selection": sel_add},
        )
        connected = [f for f in frames if f.startswith("event: connected\n")]
        assert len(connected) >= 2
        assert '"count":2' in connected[-1]
