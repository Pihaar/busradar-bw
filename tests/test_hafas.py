"""Tests for hafas.py — envelope builder, circuit breaker, _hafas_call_via_app."""

from __future__ import annotations

import json
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest

import busradar_config
import hafas
from hafas import (
    CIRCUIT_BREAKER_COOLDOWN,
    JID_PATTERN,
    LID_PATTERN,
    MAX_CONSECUTIVE_FAILURES,
    _build_hafas_envelope,
    _CircuitBreaker,
    _hafas_call_via_app,
    extract_platform,
    lid_is_safe,
)


class TestLidIsSafe:
    def test_simple_valid_lid(self):
        assert lid_is_safe("A=1@L=44278341@") is True

    def test_fully_qualified_single_l_field(self):
        assert lid_is_safe("A=1@O=Walldorf@X=8@Y=49@U=80@L=4407123@i=A×de:1:2:3:B@") is True

    def test_rejects_smuggled_second_uppercase_l(self):
        assert lid_is_safe("A=1@L=6003411@L=9999@") is False

    def test_rejects_smuggled_lowercase_l(self):
        # Case-insensitive count closes the @l= bypass.
        assert lid_is_safe("A=1@L=6003411@l=9999@") is False

    def test_rejects_bad_charset(self):
        assert lid_is_safe("A=1@L=1@\n") is False


class TestExtractPlatform:
    """Characterisation + behaviour tests for the consolidated GID→Steig
    parser (formerly duplicated in stops_builder ×2 and proxy)."""

    def test_first_ax_gid_with_platform(self):
        # Common case: A× GID's 5th colon field is the Steig.
        assert extract_platform(["A×de:08226:4025:1:A", "b×BRN_301961"]) == "A"

    def test_steig_b(self):
        assert extract_platform(["b×BRN_301951", "A×de:08226:4025:1:B"]) == "B"

    def test_no_ax_gid_returns_empty(self):
        assert extract_platform(["b×BRN_301951"]) == ""

    def test_empty_gid_list(self):
        assert extract_platform([]) == ""

    def test_ax_gid_too_few_parts(self):
        # <5 colon fields → no platform.
        assert extract_platform(["A×de:08226:4025"]) == ""

    def test_ax_gid_empty_fifth_field(self):
        # 5th field present but empty → treated as no platform.
        assert extract_platform(["A×de:08226:4025:1:"]) == ""

    def test_scans_past_first_ax_without_platform(self):
        # DIVERGENCE from the old stops_builder copies, which only ever
        # looked at the FIRST A× GID and gave up. The shared helper scans
        # further A× GIDs until one carries a platform — strictly more
        # complete, never loses a platform.
        gid_l = ["A×de:08226:4025", "A×de:08226:4025:1:B"]
        assert extract_platform(gid_l) == "B"

    def test_non_ax_gids_ignored(self):
        assert extract_platform(["x×foo", "b×bar", "A×de:1:2:3:C"]) == "C"


class TestBuildEnvelope:
    def test_envelope_shape(self):
        env = _build_hafas_envelope("JourneyGeoPos", {"ring": {}})
        assert env["auth"]["aid"] == hafas.AUTH_AID
        assert env["client"]["id"] == hafas.CLIENT_ID
        assert env["ver"] == hafas.VER
        assert env["svcReqL"] == [{"meth": "JourneyGeoPos", "req": {"ring": {}}}]

    def test_explicit_source_overrides_primary(self):
        source = {
            "id": "rmv",
            "endpoint": "https://rmv.example/m",
            "aid": "R-AID",
            "client": {"type": "WEB", "id": "RMV", "name": "webapp"},
            "ext": "RMV.1",
            "ver": "1.18",
        }
        env = _build_hafas_envelope("JourneyGeoPos", {"ring": {}}, source=source)
        assert env["auth"]["aid"] == "R-AID"
        assert env["client"]["id"] == "RMV"
        assert env["ext"] == "RMV.1"
        assert env["ver"] == "1.18"

    def test_absent_ext_and_ver_are_omitted(self):
        source = {"aid": "S", "client": {"id": "ZPS-SAAR"}, "ver": "1.21"}
        env = _build_hafas_envelope("M", {}, source=source)
        assert "ext" not in env
        assert env["ver"] == "1.21"
        source = {"aid": "S", "client": {"id": "ZPS-SAAR"}}
        env = _build_hafas_envelope("M", {}, source=source)
        assert "ext" not in env and "ver" not in env


class TestConfigDriven:
    """The HAFAS connection values are now sourced from busradar_config (env),
    exposed lazily via hafas.__getattr__. These cover the config-driven paths."""

    def test_getattr_unknown_attr_raises(self):
        with pytest.raises(AttributeError):
            _ = hafas.NOT_A_REAL_ATTR

    def test_getattr_empty_when_no_source(self, monkeypatch):
        monkeypatch.setenv("BUSRADAR_HAFAS_SOURCES", "[]")
        busradar_config.reset()
        assert hafas.AUTH_AID == ""
        assert hafas.HAFAS_ENDPOINT == ""

    def test_getattr_non_dict_client_yields_empty(self, monkeypatch):
        src = {"id": "bw", "endpoint": "https://h.example/m", "aid": "A", "client": "oops"}
        monkeypatch.setenv("BUSRADAR_HAFAS_SOURCES", json.dumps([src]))
        busradar_config.reset()
        # client is a string, not a dict → the traversal bottoms out at "".
        assert hafas.CLIENT_ID == ""

    def test_build_envelope_no_source_defaults(self, monkeypatch):
        monkeypatch.setenv("BUSRADAR_HAFAS_SOURCES", "[]")
        busradar_config.reset()
        env = _build_hafas_envelope("M", {"x": 1})
        assert env["auth"]["aid"] == ""
        assert env["client"] == {"type": "AND", "id": "", "v": "", "name": ""}
        assert "ext" not in env and "ver" not in env

    @pytest.mark.asyncio
    async def test_hafas_call_not_configured(self, monkeypatch):
        monkeypatch.setenv("BUSRADAR_HAFAS_SOURCES", "[]")
        busradar_config.reset()
        hafas.breaker.failures = 0
        hafas.breaker.last_failure_time = 0.0
        res = await _hafas_call_via_app(MagicMock(), "JourneyGeoPos", {"ring": {}})
        assert res == {"error": "not_configured", "detail": "No HAFAS source configured"}


class TestPatterns:
    def test_jid_accepts_hash_structured(self):
        assert JID_PATTERN.match("2|#VN#1#ST#1782426904#PI#0#ZB#Bus  721#")

    def test_jid_rejects_unicode_digit(self):
        # Arabic-Indic digit must not match [0-9].
        assert JID_PATTERN.match("٠123") is None

    def test_jid_rejects_trailing_newline(self):
        assert JID_PATTERN.match("A=1@L=6003411@\n") is None

    def test_lid_accepts_qualified(self):
        assert LID_PATTERN.match(
            "A=1@O=Wiesloch-Walldorf Bahnhof@X=8664801@Y=49291306@U=80@L=44278341@"
        )

    def test_lid_rejects_leading_junk(self):
        assert LID_PATTERN.match("XA=1@L=1@") is None


class TestCircuitBreaker:
    def test_starts_closed(self):
        b = _CircuitBreaker()
        assert b.is_open is False

    def test_opens_at_threshold(self, caplog):
        b = _CircuitBreaker()
        with caplog.at_level("WARNING", logger="busradar"):
            for _ in range(MAX_CONSECUTIVE_FAILURES):
                b.record_failure()
        assert b.is_open is True
        assert any("OPEN" in r.message for r in caplog.records)

    def test_below_threshold_stays_closed(self):
        b = _CircuitBreaker()
        for _ in range(MAX_CONSECUTIVE_FAILURES - 1):
            b.record_failure()
        assert b.is_open is False

    def test_reopens_only_within_cooldown(self, monkeypatch):
        b = _CircuitBreaker()
        for _ in range(MAX_CONSECUTIVE_FAILURES):
            b.record_failure()
        # Cooldown elapsed → is_open flips back to False even with failures set.
        b.last_failure_time = 0.0
        monkeypatch.setattr(hafas.time, "time", lambda: CIRCUIT_BREAKER_COOLDOWN + 1)
        assert b.is_open is False

    def test_record_success_below_threshold_no_log(self, caplog):
        b = _CircuitBreaker()
        b.failures = 1
        with caplog.at_level("INFO", logger="busradar"):
            b.record_success()
        assert b.failures == 0
        assert not any("CLOSED" in r.message for r in caplog.records)

    def test_record_success_after_open_logs_closed(self, caplog):
        b = _CircuitBreaker()
        b.failures = MAX_CONSECUTIVE_FAILURES
        with caplog.at_level("INFO", logger="busradar"):
            b.record_success()
        assert b.failures == 0
        assert any("CLOSED" in r.message for r in caplog.records)


def _mock_app(resp=None, exc=None):
    app = MagicMock()
    client = AsyncMock()
    if exc is not None:
        client.post.side_effect = exc
    else:
        client.post.return_value = resp
    app.state.client = client
    return app


def _resp(json_body):
    r = MagicMock()
    r.raise_for_status = MagicMock()
    r.json.return_value = json_body
    return r


class TestSourceBreakers:
    def setup_method(self):
        hafas._source_breakers.clear()

    def teardown_method(self):
        hafas._source_breakers.clear()

    def test_none_and_unconfigured_use_global_breaker(self):
        assert hafas._breaker_for(None) is hafas.breaker
        assert hafas._breaker_for({}) is hafas.breaker

    def test_primary_source_uses_global_breaker(self):
        primary = busradar_config.primary_source()
        assert hafas._breaker_for(primary) is hafas.breaker

    def test_other_source_gets_own_stable_breaker(self):
        source = {"id": "rmv", "endpoint": "https://rmv.example/m"}
        first = hafas._breaker_for(source)
        assert first is not hafas.breaker
        assert hafas._breaker_for(source) is first
        other = hafas._breaker_for({"id": "saar", "endpoint": "https://saar.example/m"})
        assert other is not first

    @pytest.mark.asyncio
    async def test_explicit_source_uses_source_envelope_and_breaker(self):
        source = {
            "id": "rmv",
            "endpoint": "https://rmv.example/m",
            "aid": "R-AID",
            "client": {"type": "WEB", "id": "RMV", "name": "webapp"},
            "ext": "RMV.1",
            "ver": "1.18",
        }
        body = {"err": "OK", "svcResL": [{"err": "OK", "res": {"jnyL": [1]}}]}
        app = _mock_app(_resp(body))
        out = await _hafas_call_via_app(app, "JourneyGeoPos", {}, source=source)
        assert out == {"jnyL": [1]}
        sent = app.state.client.post.call_args
        assert sent.args[0] == "https://rmv.example/m"
        assert sent.kwargs["json"]["auth"]["aid"] == "R-AID"
        assert sent.kwargs["json"]["ext"] == "RMV.1"

    @pytest.mark.asyncio
    async def test_source_failure_does_not_trip_global_breaker(self):
        source = {"id": "rmv", "endpoint": "https://rmv.example/m", "aid": "R"}
        app = _mock_app(exc=httpx.TimeoutException("slow"))
        out = await _hafas_call_via_app(app, "JourneyGeoPos", {}, source=source)
        assert out["error"] == "upstream_timeout"
        assert hafas.breaker.failures == 0
        assert hafas._breaker_for(source).failures == 1


class TestHafasCallViaApp:
    def setup_method(self):
        # Reset the module-level breaker before each case.
        hafas.breaker.failures = 0
        hafas.breaker.last_failure_time = 0.0

    def teardown_method(self):
        hafas.breaker.failures = 0
        hafas.breaker.last_failure_time = 0.0

    @pytest.mark.asyncio
    async def test_breaker_open_short_circuits(self, monkeypatch):
        hafas.breaker.failures = MAX_CONSECUTIVE_FAILURES
        monkeypatch.setattr(hafas.time, "time", lambda: 0.0)
        hafas.breaker.last_failure_time = 0.0
        app = _mock_app()
        out = await _hafas_call_via_app(app, "JourneyGeoPos", {})
        assert out["error"] == "upstream_unavailable"
        app.state.client.post.assert_not_called()

    @pytest.mark.asyncio
    async def test_success_returns_res(self):
        body = {"err": "OK", "svcResL": [{"err": "OK", "res": {"jnyL": [1, 2]}}]}
        app = _mock_app(_resp(body))
        out = await _hafas_call_via_app(app, "JourneyGeoPos", {})
        assert out == {"jnyL": [1, 2]}
        assert hafas.breaker.failures == 0

    @pytest.mark.asyncio
    async def test_success_missing_res_returns_empty_dict(self):
        body = {"err": "OK", "svcResL": [{"err": "OK"}]}
        app = _mock_app(_resp(body))
        out = await _hafas_call_via_app(app, "JourneyGeoPos", {})
        assert out == {}

    @pytest.mark.asyncio
    async def test_api_error_does_not_trip_breaker(self, caplog):
        body = {"err": "FAIL"}
        app = _mock_app(_resp(body))
        hafas.breaker.failures = 2
        with caplog.at_level("WARNING", logger="busradar"):
            out = await _hafas_call_via_app(app, "JourneyGeoPos", {})
        assert out["error"] == "upstream_error"
        # record_success() resets the failure streak.
        assert hafas.breaker.failures == 0
        assert any("api_error" in r.message for r in caplog.records)

    @pytest.mark.asyncio
    async def test_svc_error_does_not_trip_breaker(self, caplog):
        body = {"err": "OK", "svcResL": [{"err": "FAIL"}]}
        app = _mock_app(_resp(body))
        hafas.breaker.failures = 1
        with caplog.at_level("WARNING", logger="busradar"):
            out = await _hafas_call_via_app(app, "JourneyGeoPos", {})
        assert out["error"] == "upstream_error"
        assert hafas.breaker.failures == 0
        assert any("svc_error" in r.message for r in caplog.records)

    @pytest.mark.asyncio
    async def test_timeout_trips_breaker(self, caplog):
        app = _mock_app(exc=httpx.TimeoutException("slow"))
        with caplog.at_level("WARNING", logger="busradar"):
            out = await _hafas_call_via_app(app, "JourneyGeoPos", {})
        assert out["error"] == "upstream_timeout"
        assert hafas.breaker.failures == 1
        assert any("timeout" in r.message for r in caplog.records)

    @pytest.mark.asyncio
    async def test_http_error_trips_breaker(self, caplog):
        app = _mock_app(exc=httpx.HTTPError("boom"))
        with caplog.at_level("ERROR", logger="busradar"):
            out = await _hafas_call_via_app(app, "JourneyGeoPos", {})
        assert out["error"] == "upstream_error"
        assert hafas.breaker.failures == 1
        assert any("http_error" in r.message for r in caplog.records)

    @pytest.mark.asyncio
    async def test_raise_for_status_httpstatuserror_trips_breaker(self):
        # raise_for_status raising an HTTPStatusError (subclass of HTTPError)
        # is caught by the httpx.HTTPError branch.
        r = MagicMock()
        r.raise_for_status.side_effect = httpx.HTTPStatusError(
            "500", request=MagicMock(), response=MagicMock()
        )
        app = _mock_app(r)
        out = await _hafas_call_via_app(app, "JourneyGeoPos", {})
        assert out["error"] == "upstream_error"
        assert hafas.breaker.failures == 1

    @pytest.mark.asyncio
    async def test_pool_timeout_does_not_trip_breaker(self, caplog):
        # PoolTimeout is a LOCAL capacity signal (all pooled connections busy),
        # a subclass of TimeoutException. Its handler must precede the generic
        # timeout branch and return pool_exhausted WITHOUT touching the breaker,
        # so transient local contention can't cause a global outage.
        app = _mock_app(exc=httpx.PoolTimeout("pool"))
        with caplog.at_level("WARNING", logger="busradar"):
            out = await _hafas_call_via_app(app, "JourneyGeoPos", {})
        assert out["error"] == "pool_exhausted"
        assert hafas.breaker.failures == 0
        assert any("pool_exhausted" in r.message for r in caplog.records)

    @pytest.mark.asyncio
    async def test_unexpected_exception_does_not_trip_breaker(self, caplog):
        # A non-httpx exception (e.g. JSON decode / internal bug) → internal_error,
        # breaker untouched.
        r = MagicMock()
        r.raise_for_status = MagicMock()
        r.json.side_effect = ValueError("bad json")
        app = _mock_app(r)
        with caplog.at_level("ERROR", logger="busradar"):
            out = await _hafas_call_via_app(app, "JourneyGeoPos", {})
        assert out["error"] == "internal_error"
        assert hafas.breaker.failures == 0
        assert any("unexpected_error" in r.message for r in caplog.records)
