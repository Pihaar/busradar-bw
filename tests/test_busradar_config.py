"""Tests for busradar_config — env-driven CARTO key + HAFAS sources loader."""

from __future__ import annotations

import json

import busradar_config as cfg

_VALID_SOURCE = {
    "id": "bw",
    "endpoint": "https://hafas.example/bin/mgate.exe",
    "aid": "AID1",
    "client": {"type": "AND", "id": "DB-REGIO", "v": "3000000", "name": "X"},
    "ext": "DB.REGIO.1",
    "ver": "1.39",
}


def _set(monkeypatch, *, carto=None, sources=None):
    """Set (or clear) the two env vars and reset the memo so load() re-reads."""
    if carto is None:
        monkeypatch.delenv("BUSRADAR_CARTO_KEY", raising=False)
    else:
        monkeypatch.setenv("BUSRADAR_CARTO_KEY", carto)
    if sources is None:
        monkeypatch.delenv("BUSRADAR_HAFAS_SOURCES", raising=False)
    else:
        monkeypatch.setenv("BUSRADAR_HAFAS_SOURCES", sources)
    cfg.reset()


class TestSanitizeCartoKey:
    def test_keeps_key_charset(self, monkeypatch):
        _set(monkeypatch, carto="cb1_2h1v_1-abcXYZ")
        assert cfg.carto_key() == "cb1_2h1v_1-abcXYZ"

    def test_strips_out_of_charset_chars(self, monkeypatch):
        _set(monkeypatch, carto='ab"><script>c d!')
        assert cfg.carto_key() == "abscriptcd"

    def test_missing_key_is_empty(self, monkeypatch):
        _set(monkeypatch, carto=None)
        assert cfg.carto_key() == ""


class TestIsValidEndpoint:
    def test_https_with_host_ok(self):
        assert cfg.is_valid_endpoint("https://h.example/x") is True

    def test_http_rejected(self):
        assert cfg.is_valid_endpoint("http://h.example/x") is False

    def test_non_string_rejected(self):
        assert cfg.is_valid_endpoint(None) is False
        assert cfg.is_valid_endpoint(123) is False

    def test_https_without_netloc_rejected(self):
        assert cfg.is_valid_endpoint("https:///path") is False

    def test_malformed_url_valueerror_rejected(self):
        # urlparse raises ValueError on a malformed IPv6 literal → caught → False.
        assert cfg.is_valid_endpoint("https://[") is False


class TestParseSources:
    def test_empty_and_whitespace(self, monkeypatch):
        _set(monkeypatch, sources="   ")
        assert cfg.hafas_sources() == []

    def test_missing_env(self, monkeypatch):
        _set(monkeypatch, sources=None)
        assert cfg.hafas_sources() == []

    def test_invalid_json(self, monkeypatch):
        _set(monkeypatch, sources="{not json")
        assert cfg.hafas_sources() == []

    def test_json_not_a_list(self, monkeypatch):
        _set(monkeypatch, sources='{"id":"bw"}')
        assert cfg.hafas_sources() == []

    def test_non_dict_item_skipped(self, monkeypatch):
        _set(monkeypatch, sources=json.dumps(["nope", _VALID_SOURCE]))
        srcs = cfg.hafas_sources()
        assert [s["id"] for s in srcs] == ["bw"]

    def test_missing_required_field_skipped(self, monkeypatch):
        bad = {"id": "x", "endpoint": "https://h.example/m"}  # no aid
        _set(monkeypatch, sources=json.dumps([bad, _VALID_SOURCE]))
        assert [s["id"] for s in cfg.hafas_sources()] == ["bw"]

    def test_non_https_endpoint_skipped(self, monkeypatch):
        evil = {"id": "e", "endpoint": "http://169.254.169.254/", "aid": "A"}
        _set(monkeypatch, sources=json.dumps([evil, _VALID_SOURCE]))
        assert [s["id"] for s in cfg.hafas_sources()] == ["bw"]

    def test_valid_source_included(self, monkeypatch):
        _set(monkeypatch, sources=json.dumps([_VALID_SOURCE]))
        assert cfg.hafas_sources() == [_VALID_SOURCE]


class TestPrimarySource:
    def test_none_when_empty(self, monkeypatch):
        _set(monkeypatch, sources="[]")
        assert cfg.primary_source() is None

    def test_prefers_bw_id(self, monkeypatch):
        other = {"id": "nrw", "endpoint": "https://h.example/n", "aid": "N"}
        _set(monkeypatch, sources=json.dumps([other, _VALID_SOURCE]))
        assert cfg.primary_source()["id"] == "bw"

    def test_falls_back_to_first_when_no_bw(self, monkeypatch):
        a = {"id": "nrw", "endpoint": "https://h.example/n", "aid": "N"}
        b = {"id": "rlp", "endpoint": "https://h.example/r", "aid": "R"}
        _set(monkeypatch, sources=json.dumps([a, b]))
        assert cfg.primary_source()["id"] == "nrw"


class TestSourceHelpers:
    def test_bbox_valid_list(self):
        assert cfg.source_bbox({"bbox": [47.5, 7.5, 49.7, 10.1]}) == (47.5, 7.5, 49.7, 10.1)

    def test_bbox_valid_tuple_with_strings(self):
        assert cfg.source_bbox({"bbox": ("47.5", "7.5", "49.7", "10.1")}) == (
            47.5,
            7.5,
            49.7,
            10.1,
        )

    def test_bbox_missing_or_wrong_shape(self):
        assert cfg.source_bbox({}) is None
        assert cfg.source_bbox({"bbox": [1, 2, 3]}) is None
        assert cfg.source_bbox({"bbox": "1,2,3,4"}) is None

    def test_bbox_non_numeric(self):
        assert cfg.source_bbox({"bbox": [1, None, 3, 4]}) is None
        assert cfg.source_bbox({"bbox": ["x", 2, 3, 4]}) is None

    def test_bbox_inverted_or_out_of_range(self):
        assert cfg.source_bbox({"bbox": [50, 8, 49, 9]}) is None
        assert cfg.source_bbox({"bbox": [49, 9, 50, 8]}) is None
        assert cfg.source_bbox({"bbox": [-91, 8, 49, 9]}) is None
        assert cfg.source_bbox({"bbox": [49, 8, 91, 9]}) is None
        assert cfg.source_bbox({"bbox": [49, -181, 50, 9]}) is None
        assert cfg.source_bbox({"bbox": [49, 8, 50, 181]}) is None

    def test_bbox_intersects(self):
        a = (47.5, 7.0, 50.0, 10.0)
        assert cfg.bbox_intersects(a, (49.0, 8.0, 51.0, 11.0)) is True
        assert cfg.bbox_intersects(a, (50.0, 10.0, 51.0, 11.0)) is True
        assert cfg.bbox_intersects(a, (50.1, 10.1, 51.0, 11.0)) is False
        assert cfg.bbox_intersects(a, (46.0, 6.0, 47.0, 7.0)) is False

    def test_sources_for_viewport_wildcard_and_bbox(self, monkeypatch):
        wildcard = {"id": "bw", "endpoint": "https://h.example/b", "aid": "B"}
        bboxed = {
            "id": "rmv",
            "endpoint": "https://h.example/r",
            "aid": "R",
            "bbox": [49.0, 7.0, 51.0, 10.0],
        }
        _set(monkeypatch, sources=json.dumps([wildcard, bboxed]))
        assert [s["id"] for s in cfg.sources_for_viewport((49.6, 8.0, 50.0, 9.0))] == [
            "bw",
            "rmv",
        ]
        assert [s["id"] for s in cfg.sources_for_viewport((52.0, 8.0, 52.5, 9.0))] == ["bw"]

    def test_sources_for_viewport_no_match(self, monkeypatch):
        only = {
            "id": "rmv",
            "endpoint": "https://h.example/r",
            "aid": "R",
            "bbox": [49.0, 7.0, 51.0, 10.0],
        }
        _set(monkeypatch, sources=json.dumps([only]))
        assert cfg.sources_for_viewport((52.0, 8.0, 52.5, 9.0)) == []

    def test_sources_for_viewport_empty_config(self, monkeypatch):
        _set(monkeypatch, sources="[]")
        assert cfg.sources_for_viewport((49.0, 8.0, 49.5, 9.0)) == []

    def test_bus_filter(self):
        assert cfg.source_bus_filter({"products": {"bus": 64}}) == "64"
        assert cfg.source_bus_filter({"products": {"bus": [64, 128]}}) == "192"
        assert cfg.source_bus_filter({"products": {"bus": True}}) == "32"
        assert cfg.source_bus_filter({"products": {"bus": 0}}) == "32"
        assert cfg.source_bus_filter({"products": {"bus": [64, "128"]}}) == "32"
        assert cfg.source_bus_filter({"products": {"bus": []}}) == "32"
        assert cfg.source_bus_filter({"products": "nope"}) == "32"
        assert cfg.source_bus_filter({}) == "32"
        assert cfg.source_rail_filter({"products": {"rail": [1, 2, 4]}}) == "7"
        assert cfg.source_rail_filter({}) == "31"

    def test_train_and_bus_sources(self, monkeypatch):
        bus = {"id": "bw", "endpoint": "https://h.example/b", "aid": "B"}
        train = {
            "id": "trains",
            "role": "trains",
            "endpoint": "https://h.example/t",
            "aid": "T",
            "products": {"rail": 31},
        }
        _set(monkeypatch, sources=json.dumps([bus, train]))
        assert cfg.is_train_source(train) is True
        assert cfg.is_train_source(bus) is False
        assert cfg.train_source() == train
        assert [s["id"] for s in cfg.bus_sources()] == ["bw"]
        assert [s["id"] for s in cfg.sources_for_viewport((49.0, 8.0, 49.5, 9.0))] == ["bw"]
        assert [s["id"] for s in cfg.all_sources_for_viewport((49.0, 8.0, 49.5, 9.0))] == [
            "bw",
            "trains",
        ]

    def test_train_source_absent(self, monkeypatch):
        _set(monkeypatch, sources=json.dumps([_VALID_SOURCE]))
        assert cfg.train_source() is None

    def test_source_key_and_label(self):
        assert cfg.source_key({"id": "bw", "endpoint": "https://h.example/b"}) == "bw"
        assert cfg.source_key({"endpoint": "https://h.example/b"}) == "https://h.example/b"
        assert cfg.source_label({"id": "bw"}) == "Baden-Württemberg"
        assert cfg.source_label({"id": "nrw"}) == "Nordrhein-Westfalen"
        assert cfg.source_label({"id": "custom"}) == "CUSTOM"
        assert cfg.source_label({"id": "custom", "label": "  Mein Netz  "}) == "Mein Netz"
        assert cfg.source_label({"id": "custom", "label": "   "}) == "CUSTOM"
        assert cfg.source_label({}) == "Quelle"


class TestLoadMemoization:
    def test_memoized_until_reset(self, monkeypatch):
        _set(monkeypatch, carto="first")
        assert cfg.carto_key() == "first"
        # Change env WITHOUT reset → memoized value persists.
        monkeypatch.setenv("BUSRADAR_CARTO_KEY", "second")
        assert cfg.carto_key() == "first"
        cfg.reset()
        assert cfg.carto_key() == "second"

    def test_empty_sources_logs_warning(self, monkeypatch, caplog):
        import logging

        _set(monkeypatch, sources="[]")
        with caplog.at_level(logging.WARNING, logger="busradar"):
            cfg.load()
        assert any("no usable HAFAS sources" in r.message for r in caplog.records)
