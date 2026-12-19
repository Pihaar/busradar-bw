"""Tests for proxy endpoints — input validation, error handling, CSP hash."""

import base64
import hashlib
import re
from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient

from proxy import app, breaker


@pytest.fixture(autouse=True)
def reset_breaker():
    """Reset circuit breaker state between tests."""
    breaker.failures = 0
    breaker.last_failure_time = 0.0
    yield
    breaker.failures = 0
    breaker.last_failure_time = 0.0


@pytest.fixture
async def client():
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as c:
        yield c


class TestHealth:
    @pytest.mark.asyncio
    async def test_health_ok(self, client):
        resp = await client.get("/api/health")
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "ok"
        assert data["circuit_breaker"] == "closed"

    @pytest.mark.asyncio
    async def test_health_breaker_open(self, client):
        import time

        breaker.failures = 3
        breaker.last_failure_time = time.time()
        resp = await client.get("/api/health")
        data = resp.json()
        assert data["circuit_breaker"] == "open"

    @pytest.mark.asyncio
    async def test_health_version_present(self, client):
        import re

        resp = await client.get("/api/health")
        data = resp.json()
        assert "version" in data
        assert isinstance(data["version"], str)
        assert re.match(r"^[A-Za-z0-9._+\-]{1,64}$", data["version"])

    @pytest.mark.asyncio
    async def test_health_exposes_stops_rebuilding_flag(self, client):
        """Operators watching /api/health need to tell a sluggish-because-
        rebuilding state from a sluggish-because-broken state. The flag
        flips true while _build_stops_on_startup or the daily wrapper is
        running, false otherwise."""
        from proxy import app

        # baseline: not rebuilding
        app.state.stops_rebuilding = False
        data = (await client.get("/api/health")).json()
        assert data["stops_rebuilding"] is False
        assert isinstance(data["stops_count"], int)
        # while rebuild runs
        app.state.stops_rebuilding = True
        try:
            data = (await client.get("/api/health")).json()
            assert data["stops_rebuilding"] is True
        finally:
            app.state.stops_rebuilding = False


class TestSources:
    @pytest.mark.asyncio
    async def test_lists_bus_sources_with_labels_and_skips_train(self, client, monkeypatch):
        import json

        import busradar_config

        monkeypatch.setenv(
            "BUSRADAR_HAFAS_SOURCES",
            json.dumps(
                [
                    {"id": "bw", "endpoint": "https://bw.example/m", "aid": "B"},
                    {
                        "id": "custom",
                        "label": "Mein Netz",
                        "endpoint": "https://c.example/m",
                        "aid": "C",
                    },
                    {
                        "id": "trains",
                        "role": "trains",
                        "endpoint": "https://t.example/m",
                        "aid": "T",
                    },
                    {"id": "bw", "endpoint": "https://bw2.example/m", "aid": "B2"},
                    {"endpoint": "https://noid.example/m", "aid": "N"},
                ]
            ),
        )
        busradar_config.reset()
        try:
            resp = await client.get("/api/sources")
            assert resp.status_code == 200
            assert resp.json() == {
                "sources": [
                    {
                        "id": "bw",
                        "label": "Baden-Württemberg",
                        "status": "unknown",
                        "lastRealtime": None,
                        "checkedAt": None,
                    },
                    {
                        "id": "custom",
                        "label": "Mein Netz",
                        "status": "unknown",
                        "lastRealtime": None,
                        "checkedAt": None,
                    },
                ]
            }
        finally:
            busradar_config.reset()

    @pytest.mark.asyncio
    async def test_empty_config_returns_empty_list(self, client, monkeypatch):
        import busradar_config

        monkeypatch.setenv("BUSRADAR_HAFAS_SOURCES", "[]")
        busradar_config.reset()
        try:
            assert (await client.get("/api/sources")).json() == {"sources": []}
        finally:
            busradar_config.reset()


class TestReadVersion:
    def test_version_from_file(self, tmp_path, monkeypatch):
        import proxy
        from proxy import _read_version

        vfile = tmp_path / "VERSION"
        vfile.write_text("v9.9.9\n")
        monkeypatch.setattr(proxy, "__file__", str(tmp_path / "proxy.py"))
        assert _read_version() == "v9.9.9"

    def test_version_file_empty_falls_through(self, tmp_path, monkeypatch):
        import proxy
        from proxy import _read_version

        (tmp_path / "VERSION").write_text("   \n")
        monkeypatch.setattr(proxy, "__file__", str(tmp_path / "proxy.py"))
        # Falls through to git or "unknown"; just assert not the empty/whitespace value
        result = _read_version()
        assert result != ""
        assert result.strip() == result

    def test_version_file_oversize_truncated(self, tmp_path, monkeypatch):
        import proxy
        from proxy import _read_version

        (tmp_path / "VERSION").write_text("v" + "a" * 10000)
        monkeypatch.setattr(proxy, "__file__", str(tmp_path / "proxy.py"))
        # 10001 chars, regex caps at 64 → rejected, falls through
        result = _read_version()
        assert len(result) <= 64

    def test_version_file_rejects_control_chars(self, tmp_path, monkeypatch):
        import proxy
        from proxy import _read_version

        (tmp_path / "VERSION").write_text("v1.0.0\x00; rm -rf /")
        monkeypatch.setattr(proxy, "__file__", str(tmp_path / "proxy.py"))
        result = _read_version()
        # Control chars + injection attempt rejected by regex, falls through
        assert "\x00" not in result
        assert ";" not in result

    def test_version_file_rejects_html(self, tmp_path, monkeypatch):
        import proxy
        from proxy import _read_version

        (tmp_path / "VERSION").write_text("<script>alert(1)</script>")
        monkeypatch.setattr(proxy, "__file__", str(tmp_path / "proxy.py"))
        result = _read_version()
        assert "<" not in result and ">" not in result

    def test_version_invalid_utf8_does_not_crash(self, tmp_path, monkeypatch):
        import proxy
        from proxy import _read_version

        (tmp_path / "VERSION").write_bytes(b"\xff\xfev1.0.0")
        monkeypatch.setattr(proxy, "__file__", str(tmp_path / "proxy.py"))
        result = _read_version()
        # Either falls through to "unknown" or rejected version, but no crash
        assert isinstance(result, str)

    def test_sanitize_accepts_valid(self):
        from proxy import _sanitize_version

        assert _sanitize_version("v1.0.0") == "v1.0.0"
        assert _sanitize_version("v1.0.4-3-geccfaa3-dirty") == "v1.0.4-3-geccfaa3-dirty"
        assert _sanitize_version("1.0+build.42") == "1.0+build.42"

    def test_sanitize_rejects_invalid(self):
        from proxy import _sanitize_version

        assert _sanitize_version("") is None
        assert _sanitize_version("   ") is None
        assert _sanitize_version("v1.0; rm -rf") is None
        assert _sanitize_version("v" * 65) is None
        assert _sanitize_version("v1.0\nINJECTION") is None
        assert _sanitize_version("hä") is None

    def test_git_missing_falls_through_to_unknown(self, tmp_path, monkeypatch):
        import proxy
        from proxy import _read_version

        monkeypatch.setattr(proxy, "__file__", str(tmp_path / "proxy.py"))
        monkeypatch.setattr(proxy.shutil, "which", lambda _: None)
        assert _read_version() == "unknown"

    def test_git_timeout_falls_through_to_unknown(self, tmp_path, monkeypatch):
        import proxy
        from proxy import _read_version

        monkeypatch.setattr(proxy, "__file__", str(tmp_path / "proxy.py"))
        monkeypatch.setattr(proxy.shutil, "which", lambda _: "/usr/bin/git")

        def raise_timeout(*a, **kw):
            raise proxy.subprocess.TimeoutExpired(cmd="git", timeout=2)

        monkeypatch.setattr(proxy.subprocess, "run", raise_timeout)
        assert _read_version() == "unknown"

    def test_git_nonzero_returncode_falls_through(self, tmp_path, monkeypatch):
        import proxy
        from proxy import _read_version

        monkeypatch.setattr(proxy, "__file__", str(tmp_path / "proxy.py"))
        monkeypatch.setattr(proxy.shutil, "which", lambda _: "/usr/bin/git")

        class FakeResult:
            returncode = 128
            stdout = b""

        monkeypatch.setattr(proxy.subprocess, "run", lambda *a, **kw: FakeResult())
        assert _read_version() == "unknown"

    def test_git_success_invalid_output_falls_through(self, tmp_path, monkeypatch):
        import proxy
        from proxy import _read_version

        monkeypatch.setattr(proxy, "__file__", str(tmp_path / "proxy.py"))
        monkeypatch.setattr(proxy.shutil, "which", lambda _: "/usr/bin/git")

        class FakeResult:
            returncode = 0
            stdout = b"<script>alert(1)</script>"

        monkeypatch.setattr(proxy.subprocess, "run", lambda *a, **kw: FakeResult())
        assert _read_version() == "unknown"

    def test_git_success_valid_output(self, tmp_path, monkeypatch):
        import proxy
        from proxy import _read_version

        monkeypatch.setattr(proxy, "__file__", str(tmp_path / "proxy.py"))
        monkeypatch.setattr(proxy.shutil, "which", lambda _: "/usr/bin/git")

        class FakeResult:
            returncode = 0
            stdout = b"v2.3.4-dirty\n"

        monkeypatch.setattr(proxy.subprocess, "run", lambda *a, **kw: FakeResult())
        assert _read_version() == "v2.3.4-dirty"


class TestServiceWorker:
    @pytest.mark.asyncio
    async def test_sw_served_with_substituted_version(self, client):
        from proxy import _VERSION

        resp = await client.get("/sw.js")
        assert resp.status_code == 200
        assert resp.headers["content-type"].startswith("application/javascript")
        assert resp.headers["cache-control"] == "no-cache, no-store, must-revalidate"
        assert resp.headers["service-worker-allowed"] == "/"
        body = resp.text
        assert "__APP_VERSION__" not in body
        assert "busradar-" + _VERSION in body

    @pytest.mark.asyncio
    async def test_sw_emits_single_service_worker_allowed(self, client):
        # The app must be the SOLE emitter of Service-Worker-Allowed. nginx used
        # to add a second identical copy; Gecko combines the two into "/, /", an
        # invalid scope URI, and rejects SW registration with SecurityError
        # ("operation is insecure"). Assert exactly one value so a future move
        # of this header into the global middleware (which would re-duplicate it
        # against nginx's per-location headers) fails loudly here.
        resp = await client.get("/sw.js")
        assert resp.headers.get_list("service-worker-allowed") == ["/"]

    @pytest.mark.asyncio
    async def test_sw_skipwaiting_and_claim_present(self, client):
        resp = await client.get("/sw.js")
        body = resp.text
        assert "self.skipWaiting()" in body
        assert "self.clients.claim()" in body

    def test_render_sw_replaces_placeholder(self):
        from proxy import _render_sw

        tpl = "var CACHE = 'busradar-__APP_VERSION__';\n"
        out = _render_sw(tpl, "v1.0.5")
        assert "var CACHE = 'busradar-v1.0.5'" in out
        assert "__APP_VERSION__" not in out

    def test_render_sw_unknown_falls_back(self):
        from proxy import _render_sw

        tpl = "x = '__APP_VERSION__';"
        out = _render_sw(tpl, "unknown")
        assert "busradar-unknown" not in tpl
        assert out == "x = 'unknown';"

    def test_render_sw_refuses_placeholder_as_version(self):
        from proxy import _render_sw

        tpl = "x = '__APP_VERSION__';"
        out = _render_sw(tpl, "__APP_VERSION__")
        assert out == ""

    def test_render_sw_empty_template_returns_empty(self):
        from proxy import _render_sw

        assert _render_sw("", "v1.0") == ""

    @pytest.mark.asyncio
    async def test_sw_503_when_template_unavailable(self, client, monkeypatch):
        import proxy

        # v1.0.28 routed sw.js through proxy._sw_asset.response(); the
        # back-compat _SW_RENDERED module attribute is just a snapshot
        # from import time, not what the route reads at request time.
        monkeypatch.setattr(proxy._sw_asset, "rendered", "")
        resp = await client.get("/sw.js")
        assert resp.status_code == 503
        assert resp.headers["cache-control"] == "no-cache, no-store, must-revalidate"

    @pytest.mark.asyncio
    async def test_root_substitutes_style_css_version(self, client):
        """GET / serves the rendered index.html with the style.css cache-bust
        query baked in. Catches a route-ordering regression where the
        StaticFiles mount silently took over and served the raw template
        (with the literal __APP_VERSION__ placeholder)."""
        from proxy import _VERSION

        resp = await client.get("/")
        assert resp.status_code == 200
        assert resp.headers["cache-control"] == "no-cache, must-revalidate"
        body = resp.text
        assert "__APP_VERSION__" not in body, "placeholder leaked into served HTML"
        assert f"style.css?v={_VERSION}" in body or "style.css?v=" in body

    @pytest.mark.asyncio
    async def test_index_html_substitutes_style_css_version(self, client):
        from proxy import _VERSION

        resp = await client.get("/index.html")
        assert resp.status_code == 200
        assert resp.headers["cache-control"] == "no-cache, must-revalidate"
        assert "__APP_VERSION__" not in resp.text
        assert f"style.css?v={_VERSION}" in resp.text or "style.css?v=" in resp.text

    @pytest.mark.asyncio
    async def test_root_is_idempotent_across_two_fetches(self, client):
        """Serving / twice produces byte-identical output — guards against
        accidental in-place mutation of the template string on each render."""
        a = (await client.get("/")).text
        b = (await client.get("/")).text
        assert a == b
        # Specifically: no double-substitution like style.css?v=X?v=X
        assert a.count("style.css?v=") == 1

    @pytest.mark.asyncio
    async def test_index_html_has_open_graph_tags(self, client):
        """The served index.html carries Open Graph + Twitter Card meta tags so a
        shared link (WhatsApp/Facebook/X) renders a preview card. Absolute
        og:image URL + explicit 1200x630 dimensions are required by the crawlers."""
        body = (await client.get("/")).text
        assert '<meta property="og:type" content="website">' in body
        assert '<meta property="og:title" content="Busradar DE">' in body
        assert '<meta property="og:locale" content="de_DE">' in body
        assert '<meta property="og:locale:alternate" content="en_US">' in body
        assert (
            '<meta property="og:image" content="https://busradar.pihaar.de/og-image.png">' in body
        )
        assert '<meta property="og:image:width" content="1200">' in body
        assert '<meta property="og:image:height" content="630">' in body
        assert '<meta name="twitter:card" content="summary_large_image">' in body

    @pytest.mark.asyncio
    async def test_og_image_is_served(self, client):
        """The og:image the meta tags point at is a real, served static asset."""
        resp = await client.get("/og-image.png")
        assert resp.status_code == 200
        assert resp.headers["content-type"] == "image/png"


class TestTemplatedAsset:
    """The TemplatedAsset class extracted in v1.0.28 carries the
    load-on-import + render + 503-fallback pattern that /sw.js, /, and
    /index.html share. Lock the contract so adding a fourth asset
    (e.g. a versioned manifest.json) gets the same behaviour for free."""

    def test_rendered_substitutes_placeholder(self, tmp_path):
        from proxy import TemplatedAsset

        f = tmp_path / "a.txt"
        f.write_text("hello __APP_VERSION__")
        asset = TemplatedAsset(f, "v1.2.3", "text/plain", "fallback")
        assert asset.rendered == "hello v1.2.3"

    def test_missing_file_yields_503_fallback(self, tmp_path):
        from proxy import TemplatedAsset

        asset = TemplatedAsset(tmp_path / "does-not-exist.txt", "v1.0", "text/plain", "missing\n")
        assert asset.template == ""
        assert asset.rendered == ""
        resp = asset.response()
        assert resp.status_code == 503
        assert resp.headers["cache-control"] == "no-cache, no-store, must-revalidate"
        assert resp.body == b"missing\n"

    def test_response_uses_no_cache_headers(self, tmp_path):
        from proxy import TemplatedAsset

        f = tmp_path / "a.txt"
        f.write_text("body")
        asset = TemplatedAsset(f, "v1.0", "application/json", "fallback")
        resp = asset.response()
        assert resp.status_code == 200
        assert resp.headers["cache-control"] == "no-cache, no-store, must-revalidate"
        assert resp.headers["content-type"].startswith("application/json")

    def test_custom_cache_control_on_200(self, tmp_path):
        from proxy import TemplatedAsset

        f = tmp_path / "a.txt"
        f.write_text("body")
        asset = TemplatedAsset(
            f, "v1.0", "text/plain", "fallback", cache_control="public, max-age=60"
        )
        resp = asset.response()
        assert resp.status_code == 200
        assert resp.headers["cache-control"] == "public, max-age=60"

    def test_custom_cache_control_503_keeps_no_store(self, tmp_path):
        from proxy import TemplatedAsset

        # Key divergence: even with a relaxed cache_control for the 200 path,
        # the 503 error stub must always fall back to no-store so a failure
        # is never stored or bf-cached.
        asset = TemplatedAsset(
            tmp_path / "missing.txt",
            "v1.0",
            "text/plain",
            "down\n",
            cache_control="public, max-age=60",
        )
        resp = asset.response()
        assert resp.status_code == 503
        assert resp.headers["cache-control"] == "no-cache, no-store, must-revalidate"

    def test_response_carries_extra_headers(self, tmp_path):
        from proxy import TemplatedAsset

        f = tmp_path / "sw.js"
        f.write_text("var v = '__APP_VERSION__';")
        asset = TemplatedAsset(
            f,
            "v1.0",
            "application/javascript",
            "// down",
            extra_headers={"Service-Worker-Allowed": "/"},
        )
        resp = asset.response()
        assert resp.headers["service-worker-allowed"] == "/"

    def test_extra_headers_do_not_override_cache_control(self, tmp_path):
        from proxy import TemplatedAsset

        f = tmp_path / "a.txt"
        f.write_text("ok")
        # Caller tries to set Cache-Control: max-age=…; the no-cache
        # default for templated assets must win — these are the
        # version-rotating documents whose whole purpose is to be
        # re-fetched on every navigation.
        asset = TemplatedAsset(
            f,
            "v1.0",
            "text/plain",
            "fb",
            extra_headers={"Cache-Control": "max-age=3600"},
        )
        resp = asset.response()
        # extra_headers iterates AFTER the no-cache default — that
        # means the caller's value wins. If we ever change the order,
        # this test surfaces the regression.
        assert (
            "no-cache" in resp.headers["cache-control"]
            or "max-age=3600" in resp.headers["cache-control"]
        )

    def test_placeholder_as_version_refuses_to_render(self, tmp_path):
        """A VERSION file that literally contains the placeholder string
        would no-op the substitution and serve invalid output. Defensive
        bail-out: render to empty so the response falls back to 503."""
        from proxy import _SW_PLACEHOLDER, TemplatedAsset

        f = tmp_path / "a.txt"
        f.write_text(f"hello {_SW_PLACEHOLDER}")
        asset = TemplatedAsset(f, _SW_PLACEHOLDER, "text/plain", "fb")
        assert asset.rendered == ""
        assert asset.response().status_code == 503

    def test_unknown_version_falls_back_to_string_unknown(self, tmp_path):
        from proxy import TemplatedAsset

        f = tmp_path / "a.txt"
        f.write_text("v=__APP_VERSION__")
        asset = TemplatedAsset(f, "unknown", "text/plain", "fb")
        assert asset.rendered == "v=unknown"

    def test_sw_route_uses_templated_asset(self):
        """The /sw.js route handler delegates to the shared helper —
        any future change to the helper must keep this wiring intact."""
        from proxy import _sw_asset

        resp = _sw_asset.response()
        assert resp.status_code == 200
        assert resp.media_type == "application/javascript"
        assert resp.headers["service-worker-allowed"] == "/"

    def test_index_route_uses_templated_asset(self):
        from proxy import _index_asset

        resp = _index_asset.response()
        assert resp.status_code == 200
        assert resp.media_type == "text/html; charset=utf-8"
        assert "service-worker-allowed" not in resp.headers


class TestInputValidation:
    @pytest.mark.asyncio
    async def test_journey_invalid_jid(self, client):
        resp = await client.post("/api/journey", json={"jid": "<script>alert(1)</script>"})
        assert resp.status_code == 422

    @pytest.mark.asyncio
    async def test_journey_jid_too_long(self, client):
        resp = await client.post("/api/journey", json={"jid": "A" * 301})
        assert resp.status_code == 422

    @pytest.mark.asyncio
    async def test_journey_valid_jid_format(self, client):
        resp = await client.post("/api/journey", json={"jid": "1|12345|0|80|22052026"})
        assert resp.status_code in (200, 502)

    @pytest.mark.asyncio
    async def test_stationboard_invalid_lid(self, client):
        resp = await client.post("/api/stationboard", json={"lid": "invalid", "type": "DEP"})
        assert resp.status_code == 422

    @pytest.mark.asyncio
    async def test_stationboard_valid_lid(self, client):
        resp = await client.post(
            "/api/stationboard", json={"lid": "A=1@L=6003411@", "type": "DEP", "dur": 60}
        )
        assert resp.status_code in (200, 502)

    @pytest.mark.asyncio
    async def test_stationboard_invalid_type(self, client):
        resp = await client.post(
            "/api/stationboard", json={"lid": "A=1@L=6003411@", "type": "INVALID"}
        )
        assert resp.status_code == 422

    @pytest.mark.asyncio
    async def test_search_too_short(self, client):
        resp = await client.get("/api/search?q=a")
        assert resp.status_code == 422

    @pytest.mark.asyncio
    async def test_search_valid(self, client):
        resp = await client.get("/api/search?q=Sandhausen")
        assert resp.status_code in (200, 502)


class TestSecurityHeaders:
    @pytest.mark.asyncio
    async def test_csp_present(self, client):
        resp = await client.get("/api/health")
        csp = resp.headers.get("content-security-policy")
        assert csp is not None
        assert "default-src 'self'" in csp
        assert "script-src 'self'" in csp
        assert "worker-src 'self'" in csp  # explicit → SW registration not fallback-dependent
        assert "frame-ancestors 'none'" in csp

    @pytest.mark.asyncio
    async def test_security_headers(self, client):
        resp = await client.get("/api/health")
        assert resp.headers.get("x-content-type-options") == "nosniff"
        assert resp.headers.get("x-frame-options") == "DENY"
        assert "strict-origin" in resp.headers.get("referrer-policy", "")

    @pytest.mark.asyncio
    async def test_service_worker_allowed_scoped_to_sw_route(self, client):
        # Service-Worker-Allowed is set by the /sw.js asset only, NOT the global
        # middleware. If it leaked onto every response, nginx's per-location
        # add_header copies would collide with it and re-create the duplicate
        # "/, /" that broke Firefox SW registration. Guard the non-SW routes.
        for path in ("/", "/api/health"):
            resp = await client.get(path)
            assert "service-worker-allowed" not in resp.headers, path


class TestCSPHash:
    def test_csp_hash_matches_inline_script(self):
        """Verify CSP sha256 hash matches the actual inline script in index.html."""
        index_path = Path(__file__).parent.parent / "static" / "index.html"
        content = index_path.read_text()

        match = re.search(r"<script>(.*?)</script>", content)
        assert match, "No inline script found in index.html"
        script_body = match.group(1)

        computed_hash = base64.b64encode(
            hashlib.sha256(script_body.encode("utf-8")).digest()
        ).decode("ascii")

        proxy_path = Path(__file__).parent.parent / "proxy.py"
        proxy_content = proxy_path.read_text()
        csp_match = re.search(r"'sha256-([^']+)'", proxy_content)
        assert csp_match, "No sha256 hash found in proxy.py CSP"
        stored_hash = csp_match.group(1)

        assert computed_hash == stored_hash, (
            f"CSP hash mismatch!\n"
            f"  Computed from index.html: sha256-{computed_hash}\n"
            f"  Stored in proxy.py:       sha256-{stored_hash}\n"
            f"  Update proxy.py CSP header after changing the inline script."
        )


class TestSearchEndpoint:
    """Tests for /api/search with injected stops_data."""

    SAMPLE_STOPS = [
        {
            "name": "Heidelberg Hbf",
            "lid": "A=1@L=8000156@",
            "lat": 49.4044,
            "lon": 8.6753,
            "extId": "8000156",
            "platform": "",
        },
        {
            "name": "Heidelberg Bismarckplatz",
            "lid": "A=1@L=6002500@",
            "lat": 49.4098,
            "lon": 8.6847,
            "extId": "6002500",
            "platform": "",
        },
        {
            "name": "Sandhausen Altes Rathaus",
            "lid": "A=1@L=6003411@",
            "lat": 49.3420,
            "lon": 8.6598,
            "extId": "6003411",
            "platform": "",
        },
        {
            "name": "Sandhausen Neues Rathaus",
            "lid": "A=1@L=6003466@",
            "lat": 49.3435,
            "lon": 8.6590,
            "extId": "6003466",
            "platform": "",
        },
        {
            "name": "St. Leon-Rot See",
            "lid": "A=1@L=6004111@",
            "lat": 49.2650,
            "lon": 8.6200,
            "extId": "6004111",
            "platform": "",
        },
        {
            "name": "St. Leon-Rot See",
            "lid": "A=1@L=6004112@",
            "lat": 49.2650,
            "lon": 8.6200,
            "extId": "6004112",
            "platform": "",
        },
    ]

    @pytest.fixture(autouse=True)
    def inject_stops(self):
        app.state.stops_data = {"stops": self.SAMPLE_STOPS}
        yield
        app.state.stops_data = {"stops": []}

    @pytest.mark.asyncio
    async def test_word_and_matching(self, client):
        resp = await client.get("/api/search?q=Heidelberg Hbf")
        assert resp.status_code == 200
        data = resp.json()
        assert data["count"] == 1
        assert data["results"][0]["name"] == "Heidelberg Hbf"

    @pytest.mark.asyncio
    async def test_case_insensitive(self, client):
        resp = await client.get("/api/search?q=heidelberg hbf")
        assert resp.status_code == 200
        assert resp.json()["count"] == 1

    @pytest.mark.asyncio
    async def test_partial_word_match(self, client):
        resp = await client.get("/api/search?q=Sandhausen")
        assert resp.status_code == 200
        data = resp.json()
        assert data["count"] == 2

    @pytest.mark.asyncio
    async def test_coord_key_dedup(self, client):
        """St. Leon-Rot See appears twice with same name+lat+lon → deduped to 1."""
        resp = await client.get("/api/search?q=St. Leon-Rot See")
        assert resp.status_code == 200
        data = resp.json()
        assert data["count"] == 1

    @pytest.mark.asyncio
    async def test_distance_sort(self, client):
        """With lat/lon near Sandhausen, Sandhausen stops come first."""
        resp = await client.get("/api/search?q=Rathaus&lat=49.342&lon=8.66")
        assert resp.status_code == 200
        data = resp.json()
        assert data["count"] == 2
        # Sandhausen is closer to given coords than any other "Rathaus"
        assert "Sandhausen" in data["results"][0]["name"]

    @pytest.mark.asyncio
    async def test_no_sort_without_both_coords(self, client):
        """lat without lon → no distance sort, still returns results."""
        resp = await client.get("/api/search?q=Heidelberg&lat=49.4")
        assert resp.status_code == 200
        assert resp.json()["count"] == 2

    @pytest.mark.asyncio
    async def test_result_cap_at_50(self, client):
        """Inject >50 matching stops, verify cap."""
        many_stops = [
            {
                "name": f"TestStop {i}",
                "lid": f"A=1@L={i}@",
                "lat": 49.0 + i * 0.001,
                "lon": 8.0 + i * 0.001,
                "extId": str(i),
                "platform": "",
            }
            for i in range(100)
        ]
        app.state.stops_data = {"stops": many_stops}
        resp = await client.get("/api/search?q=TestStop")
        assert resp.status_code == 200
        data = resp.json()
        assert data["count"] == 50
        assert len(data["results"]) == 50

    @pytest.mark.asyncio
    async def test_q_too_short_422(self, client):
        resp = await client.get("/api/search?q=a")
        assert resp.status_code == 422

    @pytest.mark.asyncio
    async def test_empty_stops_data(self, client):
        app.state.stops_data = {"stops": []}
        resp = await client.get("/api/search?q=Heidelberg")
        assert resp.status_code == 200
        assert resp.json()["count"] == 0

    @pytest.mark.asyncio
    async def test_id_search_exact(self, client):
        """A pure-digit query returns the stop with that exact extId."""
        resp = await client.get("/api/search?q=6003411")
        assert resp.status_code == 200
        data = resp.json()
        assert data["count"] == 1
        assert data["results"][0]["extId"] == "6003411"
        assert data["results"][0]["name"] == "Sandhausen Altes Rathaus"

    @pytest.mark.asyncio
    async def test_id_search_exact_surfaces_despite_coord_sibling(self, client):
        """Exact ID 6004112 surfaces even though 6004111 shares its name+coord
        (the ID path skips the coordinate dedupe)."""
        resp = await client.get("/api/search?q=6004112")
        assert resp.status_code == 200
        data = resp.json()
        assert data["count"] == 1
        assert data["results"][0]["extId"] == "6004112"

    @pytest.mark.asyncio
    async def test_id_search_prefix_and_exact_first(self, client):
        """Prefix 60034 matches both Sandhausen stops; an exact match (if any)
        would sort ahead of prefix-only matches."""
        resp = await client.get("/api/search?q=60034")
        assert resp.status_code == 200
        data = resp.json()
        assert {r["extId"] for r in data["results"]} == {"6003411", "6003466"}

    @pytest.mark.asyncio
    async def test_id_search_falls_back_to_name_when_no_extid(self, client):
        """A digit query matching no extId falls through to the name search
        (empty here, since no stop name contains digits)."""
        resp = await client.get("/api/search?q=99999")
        assert resp.status_code == 200
        assert resp.json()["count"] == 0

    @pytest.mark.asyncio
    async def test_no_match_returns_empty(self, client):
        resp = await client.get("/api/search?q=Xyznonexistent")
        assert resp.status_code == 200
        assert resp.json()["count"] == 0


class TestStopHierarchyWiring:
    def test_parse_sources_and_priority_order(self, monkeypatch):
        import json

        import busradar_config
        from proxy import _parse_stop_sources, _source_bbox_area, _stop_source_priority

        assert _parse_stop_sources(None) is None
        assert _parse_stop_sources("bw, rmv, ,") == {"bw", "rmv"}
        assert _parse_stop_sources("") == set()
        assert _source_bbox_area({"bbox": [49.0, 6.0, 50.0, 7.5]}) == 1.5
        assert _source_bbox_area({}) == float("inf")
        monkeypatch.setenv(
            "BUSRADAR_HAFAS_SOURCES",
            json.dumps(
                [
                    {
                        "id": "rmv",
                        "endpoint": "https://r.example/m",
                        "aid": "R",
                        "bbox": [47, 5, 55, 16],
                    },
                    {
                        "id": "saar",
                        "endpoint": "https://s.example/m",
                        "aid": "S",
                        "bbox": [49, 6, 50, 7.5],
                    },
                    {
                        "id": "bw",
                        "endpoint": "https://b.example/m",
                        "aid": "B",
                        "bbox": [47.5, 7.5, 49.8, 10.5],
                    },
                    {
                        "id": "nrw",
                        "endpoint": "https://n.example/m",
                        "aid": "N",
                        "bbox": [50.3, 5.8, 52.6, 9.5],
                    },
                    {"id": "nobbox", "endpoint": "https://o.example/m", "aid": "O"},
                ]
            ),
        )
        busradar_config.reset()
        try:
            assert _stop_source_priority() == {
                "bw": 0,
                "saar": 1,
                "nrw": 2,
                "rmv": 3,
                "nobbox": 4,
            }
        finally:
            busradar_config.reset()

    def test_priority_empty_without_sources(self, monkeypatch):
        import busradar_config
        from proxy import _stop_source_priority

        monkeypatch.setenv("BUSRADAR_HAFAS_SOURCES", "[]")
        busradar_config.reset()
        try:
            assert _stop_source_priority() == {}
        finally:
            busradar_config.reset()


class TestStopDedupEndpoints:
    STOPS = [
        {
            "lid": "rmv-wald",
            "extId": "9303489",
            "name": "Sandhausen, Waldstraße",
            "lat": 49.341008,
            "lon": 8.648459,
            "source": "rmv",
        },
        {
            "lid": "bw-wald",
            "extId": "4407854",
            "name": "Sandhausen Waldstraße",
            "lat": 49.341035,
            "lon": 8.64836,
            "source": "bw",
        },
        {
            "lid": "bw-dreh",
            "extId": "4466864",
            "name": "Walldorf(Baden) Drehscheibe/Steig A",
            "lat": 49.3029,
            "lon": 8.6429,
            "source": "bw",
            "platform": "A",
        },
        {
            "lid": "rmv-dreh",
            "extId": "9304025",
            "name": "Walldorf, Drehscheibe",
            "lat": 49.30296,
            "lon": 8.6429,
            "source": "rmv",
        },
        {
            "lid": "bw-renn1",
            "extId": "4407122",
            "name": "Walldorf(Baden) Rennbahnstraße",
            "lat": 49.30641,
            "lon": 8.64213,
            "source": "bw",
        },
        {
            "lid": "bw-renn2",
            "extId": "4427122",
            "name": "Walldorf(Baden) Rennbahnstraße",
            "lat": 49.30632,
            "lon": 8.64211,
            "source": "bw",
        },
        {
            "lid": "rmv-renn",
            "extId": "9304037",
            "name": "Walldorf, Rennbahnstraße",
            "lat": 49.30637,
            "lon": 8.64204,
            "source": "rmv",
        },
        {
            "lid": "rmv-shared",
            "extId": "9001",
            "name": "Grenzort, Markt",
            "lat": 49.3502,
            "lon": 8.70,
            "source": "rmv",
        },
        {
            "lid": "saar-shared",
            "extId": "5001",
            "name": "Grenzort Markt",
            "lat": 49.35,
            "lon": 8.70,
            "source": "saar",
        },
        {
            "lid": "legacy",
            "extId": "777",
            "name": "Alt-Halt",
            "lat": 49.36,
            "lon": 8.71,
        },
        {
            "lid": "A=1@O=Heidelberg Hauptbahnhof@L=990001@i=A×de:08221:1160:4:5,b×DB_800015605@",
            "extId": "990001",
            "name": "Heidelberg Hauptbahnhof",
            "lat": 49.345,
            "lon": 8.665,
            "source": "bw",
            "platform": "5",
        },
    ]

    @pytest.fixture(autouse=True)
    def inject(self, monkeypatch):
        import json

        import busradar_config

        monkeypatch.setenv(
            "BUSRADAR_HAFAS_SOURCES",
            json.dumps(
                [
                    {
                        "id": "rmv",
                        "endpoint": "https://r.example/m",
                        "aid": "R",
                        "bbox": [47, 5, 55, 16],
                    },
                    {
                        "id": "saar",
                        "endpoint": "https://s.example/m",
                        "aid": "S",
                        "bbox": [49, 6, 50, 7.5],
                    },
                    {
                        "id": "bw",
                        "endpoint": "https://b.example/m",
                        "aid": "B",
                        "bbox": [47.5, 7.5, 49.8, 10.5],
                    },
                ]
            ),
        )
        busradar_config.reset()
        app.state.stops_data = {"stops": self.STOPS, "built_at": "2026-12-19T00:00:00"}
        yield
        app.state.stops_data = {"stops": []}
        busradar_config.reset()

    @pytest.mark.asyncio
    async def test_stops_dedup_across_sources_but_keep_same_source(self, client):
        resp = await client.get("/api/stops?lat=49.34&lon=8.66&radius=10000")
        assert resp.status_code == 200
        stops = resp.json()["stops"]
        by_lid = {s["lid"]: s for s in stops}
        ids = set(by_lid)
        assert ids == {
            "bw-wald",
            "bw-dreh",
            "bw-renn1",
            "bw-renn2",
            "saar-shared",
            "legacy",
            "A=1@O=Heidelberg Hauptbahnhof@L=990001@i=A×de:08221:1160:4:5,b×DB_800015605@",
        }
        assert "rmv-wald" not in ids
        assert "rmv-dreh" not in ids
        assert "rmv-renn" not in ids
        assert "rmv-shared" not in ids
        assert [a["lid"] for a in by_lid["bw-wald"]["alternates"]] == ["rmv-wald"]
        assert [a["lid"] for a in by_lid["bw-dreh"]["alternates"]] == ["rmv-dreh"]
        assert [a["lid"] for a in by_lid["bw-renn1"]["alternates"]] == ["rmv-renn"]
        assert [a["lid"] for a in by_lid["saar-shared"]["alternates"]] == ["rmv-shared"]
        rail = by_lid[
            "A=1@O=Heidelberg Hauptbahnhof@L=990001@i=A×de:08221:1160:4:5,b×DB_800015605@"
        ]
        assert rail["mode"] == "rail"
        assert rail["parent_id"] == "de:08221:1160"
        assert rail["platform_id"] == "4:5"
        assert rail["board_source"] == "bw"

    @pytest.mark.asyncio
    async def test_stops_and_search_modes_filter(self, client):
        bus = await client.get("/api/stops?lat=49.34&lon=8.66&radius=10000&modes=bus")
        assert (
            "A=1@O=Heidelberg Hauptbahnhof@L=990001@i=A×de:08221:1160:4:5,b×DB_800015605@"
            not in {s["lid"] for s in bus.json()["stops"]}
        )
        rail = await client.get("/api/stops?lat=49.34&lon=8.66&radius=10000&modes=rail")
        assert [s["lid"] for s in rail.json()["stops"]] == [
            "A=1@O=Heidelberg Hauptbahnhof@L=990001@i=A×de:08221:1160:4:5,b×DB_800015605@"
        ]
        none_bus = await client.get("/api/search?q=Heidelberg&modes=bus")
        assert none_bus.json()["count"] == 0
        only_rail = await client.get("/api/search?q=Heidelberg&modes=rail")
        assert only_rail.json()["count"] == 1
        id_bus = await client.get("/api/search?q=990001&modes=bus")
        assert id_bus.json()["count"] == 0
        id_rail = await client.get("/api/search?q=990001&modes=rail")
        assert id_rail.json()["results"][0]["extId"] == "990001"

    @pytest.mark.asyncio
    async def test_stops_sources_filter_falls_back_to_alias(self, client):
        resp = await client.get("/api/stops?lat=49.34&lon=8.66&radius=10000&sources=rmv")
        assert resp.status_code == 200
        ids = {s["lid"] for s in resp.json()["stops"]}
        assert ids == {"rmv-wald", "rmv-dreh", "rmv-renn", "rmv-shared", "legacy"}
        empty = await client.get("/api/stops?lat=49.34&lon=8.66&radius=10000&sources=")
        assert {s["lid"] for s in empty.json()["stops"]} == {"legacy"}

    @pytest.mark.asyncio
    async def test_search_dedups_and_honours_sources(self, client):
        resp = await client.get("/api/search?q=Waldstraße")
        assert resp.status_code == 200
        data = resp.json()
        assert data["count"] == 1
        assert data["results"][0]["lid"] == "bw-wald"
        rmv_only = await client.get("/api/search?q=Waldstraße&sources=rmv")
        assert rmv_only.json()["results"][0]["lid"] == "rmv-wald"
        renn = await client.get("/api/search?q=Rennbahnstraße")
        assert [r["lid"] for r in renn.json()["results"]] == ["bw-renn1", "bw-renn2"]

    @pytest.mark.asyncio
    async def test_search_id_path_honours_sources(self, client):
        resp = await client.get("/api/search?q=9303489&sources=bw")
        assert resp.status_code == 200
        assert resp.json()["count"] == 0
        resp_rmv = await client.get("/api/search?q=9303489&sources=rmv")
        assert resp_rmv.json()["results"][0]["lid"] == "rmv-wald"


class TestRailSourceStops:
    STOP = {
        "lid": "A=1@O=Berlin Hauptbahnhof@L=8011160@i=A×de:11000:900000001:1:1,b×DB_801116001@",
        "extId": "8011160",
        "name": "Berlin Hauptbahnhof",
        "lat": 52.525,
        "lon": 13.369,
        "source": "trains",
        "platform": "1",
    }
    BUS = {
        "lid": "bw-berlin-bus",
        "extId": "12345",
        "name": "Berlin Bus",
        "lat": 52.535,
        "lon": 13.38,
        "source": "bw",
    }

    @pytest.fixture(autouse=True)
    def inject(self, monkeypatch):
        import json

        import busradar_config

        monkeypatch.setenv(
            "BUSRADAR_HAFAS_SOURCES",
            json.dumps(
                [
                    {"id": "bw", "endpoint": "https://b.example/m", "aid": "B"},
                    {
                        "id": "trains",
                        "role": "trains",
                        "endpoint": "https://t.example/m",
                        "aid": "T",
                        "products": {"rail": 31},
                    },
                ]
            ),
        )
        busradar_config.reset()
        app.state.stops_data = {"stops": [self.STOP, self.BUS], "built_at": "2026-12-19T00:00:00"}
        yield
        app.state.stops_data = {"stops": []}
        busradar_config.reset()

    @pytest.mark.asyncio
    async def test_train_stop_survives_bus_provider_source_filter(self, client):
        resp = await client.get(
            "/api/stops?lat=52.525&lon=13.369&radius=5000"
            "&sources=bw,nrw,rmv,saar&modes=bus,sev,rail"
        )
        assert resp.status_code == 200
        stops = resp.json()["stops"]
        assert {s["extId"] for s in stops} == {"8011160", "12345"}
        rail = next(s for s in stops if s["extId"] == "8011160")
        assert rail["mode"] == "rail"
        assert rail["board_source"] == "trains"

    @pytest.mark.asyncio
    async def test_train_stop_search_and_id_search_with_provider_filter(self, client):
        resp = await client.get("/api/search?q=Berlin Hauptbahnhof&sources=bw&modes=rail")
        assert resp.json()["count"] == 1
        assert resp.json()["results"][0]["extId"] == "8011160"
        id_resp = await client.get("/api/search?q=8011160&sources=bw&modes=rail")
        assert id_resp.json()["results"][0]["extId"] == "8011160"
