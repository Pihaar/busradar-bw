"""Tests for DHID/IFOPT stop hierarchy and cross-source grouping."""

from __future__ import annotations

import stop_hierarchy as sh


def _stop(
    lid: str,
    name: str,
    lat: float,
    lon: float,
    source: str,
    **extra: object,
) -> dict[str, object]:
    out: dict[str, object] = {
        "lid": lid,
        "extId": extra.pop("extId", lid),
        "name": name,
        "lat": lat,
        "lon": lon,
        "source": source,
    }
    out.update(extra)
    return out


def _lid(meta: str) -> str:
    return f"A=1@O=X@L=1@i={meta}@"


class TestDhidParsing:
    def test_gids_from_lid(self) -> None:
        assert sh.gids_from_lid("A=1@L=1@") == []
        assert sh.gids_from_lid(_lid("A×de:08226:4252:1:A,b×BRN_1")) == [
            "A×de:08226:4252:1:A",
            "b×BRN_1",
        ]

    def test_parse_dhid_branches(self) -> None:
        assert sh.parse_dhid([]) == ("", "", "")
        assert sh.parse_dhid(["b×BRN_1"]) == ("", "", "")
        assert sh.parse_dhid(["A×a:b"]) == ("", "", "")
        assert sh.parse_dhid(["A×de:08226:4025"]) == ("de:08226:4025", "", "")
        assert sh.parse_dhid(["A×de:08226:4252:1"]) == ("de:08226:4252", "", "")
        assert sh.parse_dhid(["A×de:08226:4252:1:A"]) == (
            "de:08226:4252",
            "1:A",
            "A",
        )
        assert sh.parse_dhid(["A×de:08226:4252", "A×de:08226:4252:1:A"]) == (
            "de:08226:4252",
            "1:A",
            "A",
        )
        assert sh.parse_dhid(["A×de:08226:4252:1:A", "A×de:99999:1:2:B"]) == (
            "de:08226:4252",
            "1:A",
            "A",
        )

    def test_classify_mode(self) -> None:
        assert sh.classify_mode([], "bw", frozenset()) == "bus"
        assert sh.classify_mode(["b×DB_123"], "bw", frozenset()) == "rail"
        assert sh.classify_mode(["b×DB_123", "b×BRN_1"], "bw", frozenset()) == "bus"
        assert sh.classify_mode(["b×DBSEV_1", "b×DB_2"], "bw", frozenset()) == "sev"
        assert sh.classify_mode([], "trains", frozenset({"trains"})) == "rail"
        assert sh.classify_mode(["b×DBSEV_1"], "trains", frozenset({"trains"})) == "rail"

    def test_enrich_stop(self) -> None:
        raw = _stop(
            _lid("A×de:08226:4252:1:A,b×BRN_1"),
            "Wiesloch-Walldorf Bahnhof",
            49.29,
            8.66,
            "bw",
            platform="",
        )
        out = sh.enrich_stop(raw)
        assert out["parent_id"] == "de:08226:4252"
        assert out["platform_id"] == "1:A"
        assert out["platform"] == "A"
        assert out["mode"] == "bus"
        assert out["board_source"] == "bw"

        rail = _stop(
            _lid("A×de:08226:1892:4:2,b×DB_800564802"),
            "St. Ilgen-Sandhausen Bahnhof",
            49.34,
            8.66,
            "bw",
        )
        out_rail = sh.enrich_stop(rail, frozenset({"trains"}))
        assert out_rail["mode"] == "rail"
        assert out_rail["board_source"] == "trains"
        # Without a configured train source the rail stop keeps its own source.
        assert sh.enrich_stop(rail)["board_source"] == "bw"

        provided = _stop(
            "A=1@L=9@",
            "Custom",
            49.0,
            8.0,
            "rmv",
            parent_id="de:1:2",
            platform_id="3:4",
            platform="4",
            mode="sev",
            board_source="rmv",
            gidL=["b×BRN_1"],
        )
        out_provided = sh.enrich_stop(provided)
        assert out_provided["parent_id"] == "de:1:2"
        assert out_provided["platform_id"] == "3:4"
        assert out_provided["platform"] == "4"
        assert out_provided["mode"] == "sev"
        assert out_provided["board_source"] == "rmv"


class TestFallbackAndFilters:
    def test_fallback_stops_match(self) -> None:
        a = {"name": "Sandhausen, Waldstraße", "lat": 49.341, "lon": 8.648, "mode": "bus"}
        near = {"name": "Sandhausen Waldstraße", "lat": 49.34105, "lon": 8.648, "mode": "bus"}
        name_only = {"name": "Sandhausen Waldstraße", "lat": 49.3412, "lon": 8.648, "mode": "bus"}
        other_name = {"name": "Sandhausen Hauptstraße", "lat": 49.3412, "lon": 8.648, "mode": "bus"}
        far = {"name": "Sandhausen Waldstraße", "lat": 49.35, "lon": 8.648, "mode": "bus"}
        rail = {"name": "Sandhausen Waldstraße", "lat": 49.341, "lon": 8.648, "mode": "rail"}
        assert sh.fallback_stops_match(a, near)
        assert sh.fallback_stops_match(a, name_only)
        assert not sh.fallback_stops_match(a, other_name)
        assert not sh.fallback_stops_match(a, far)
        assert not sh.fallback_stops_match(a, rail)
        assert sh.fallback_stops_match(a, rail, allow_cross_mode=True)
        # Token normalization branches also used by fallback matching.
        assert sh._stop_names_match("Steig A Rathaus", "Rathaus")
        assert sh._stop_names_match("Sandhausen", "Sandhausen Waldstraße")
        assert sh._stop_names_match("Sandhausen Waldstraße", "Sandhausen")
        assert sh._stop_names_match("Heidelberg Hauptbahnhof", "Heidelberg Bahnhof")
        assert sh._stop_names_match("Heidelberg Hbf", "Heidelberg Bahnhof")
        assert sh._stop_names_match(
            "eins zwei drei vier fünf sechs sieben",
            "eins zwei drei vier fünf sechs acht",
        )
        assert not sh._stop_names_match("", "Rathaus")
        assert not sh._stop_names_match("Rathaus", "Bus")

    def test_token_normalization_and_fuzzy_abbreviations(self) -> None:
        assert sh._stop_name_tokens("Hauptstr.") == {"hauptstrasse"}
        assert sh._stop_name_tokens("Str.") == {"strasse"}
        assert sh._stop_name_tokens("Bahnhofstr") == {"bahnhofstrasse"}
        assert sh._normalize_stop_token("hbf") == "bahnhof"
        assert sh._tokens_match("gleich", "gleich")
        assert sh._tokens_match("her", "herrmann")
        assert sh._tokens_match("frhf", "friedhof")
        assert sh._tokens_match("friedhof", "frhf")
        assert not sh._tokens_match("ab", "abc")
        assert not sh._tokens_match("xyz", "abc")
        assert not sh._tokens_match("her", "xyz")
        # Candidate already used in the larger set is skipped.
        assert not sh._token_sets_match({"her", "herr"}, {"herrmann", "xyz"})

    def test_reported_duplicate_pairs_match(self) -> None:
        pairs = [
            (
                "Sandhausen Herrmann-Löns-Weg/Friedhof",
                49.341853,
                8.644549,
                "Sandhausen, Her.-Löns-Weg/Frhf",
                49.341691,
                8.644351,
            ),
            (
                "Sandhausen Stranggasse",
                49.345574,
                8.650014,
                "Sandhausen, Stranggasse",
                49.347183,
                8.649466,
            ),
            (
                "St. Ilgen Theodor-Heuss-Straße",
                49.339003,
                8.673898,
                "St. Ilgen, Theodor-Heuss-Str.",
                49.338859,
                8.673692,
            ),
        ]
        for i, (bw_name, bw_lat, bw_lon, rmv_name, rmv_lat, rmv_lon) in enumerate(pairs):
            bw = _stop(
                _lid(f"A×de:08226:{3490 + i},b×BRN_{i}"),
                bw_name,
                bw_lat,
                bw_lon,
                "bw",
            )
            rmv = _stop(f"rmv-{i}", rmv_name, rmv_lat, rmv_lon, "rmv")
            assert sh.fallback_stops_match(bw, rmv), (bw_name, rmv_name)
            out = sh.group_stops([bw, rmv], priority={"bw": 0, "rmv": 1})
            assert len(out) == 1
            assert out[0]["source"] == "bw"
            assert [a["source"] for a in out[0].get("alternates", [])] == ["rmv"]

    def test_exact_name_distance_and_similar_name_distance_bounds(self) -> None:
        exact_near = {
            "name": "Sandhausen Stranggasse",
            "lat": 49.345574,
            "lon": 8.650014,
            "mode": "bus",
        }
        exact_183 = {
            "name": "Sandhausen, Stranggasse",
            "lat": 49.347183,
            "lon": 8.649466,
            "mode": "bus",
        }
        exact_far = {
            "name": "Sandhausen Stranggasse",
            "lat": 49.3484,
            "lon": 8.650014,
            "mode": "bus",
        }
        assert sh.fallback_stops_match(exact_near, exact_183)
        assert not sh.fallback_stops_match(exact_near, exact_far)
        sim_near = {
            "name": "Sandhausen Herrmann-Löns-Weg/Friedhof",
            "lat": 49.341853,
            "lon": 8.644549,
            "mode": "bus",
        }
        sim_183 = {
            "name": "Sandhausen, Her.-Löns-Weg/Frhf",
            "lat": 49.3435,
            "lon": 8.644549,
            "mode": "bus",
        }
        assert not sh.fallback_stops_match(sim_near, sim_183)
        no_name = {"name": "", "lat": 49.341853, "lon": 8.644549, "mode": "bus"}
        other = {"name": "Rathaus", "lat": 49.342, "lon": 8.644549, "mode": "bus"}
        assert not sh.fallback_stops_match(no_name, other)
        assert not sh._stop_names_match("Rathaus Sandhausen", "Rathaus Heidelberg")

    def test_source_and_mode_allowed(self) -> None:
        assert sh.source_allowed({"source": "bw"}, None)
        assert sh.source_allowed({}, {"bw"})
        assert sh.source_allowed({"source": "bw"}, {"bw"})
        assert not sh.source_allowed({"source": "rmv"}, {"bw"})
        assert sh.source_allowed({"source": "trains"}, {"bw"}, frozenset({"trains"}))
        assert not sh.source_allowed({"source": "rmv"}, {"bw"}, frozenset({"trains"}))
        assert sh.mode_allowed({"mode": "rail"}, None)
        assert sh.mode_allowed({"mode": "rail"}, {"rail"})
        assert not sh.mode_allowed({"mode": "rail"}, {"bus"})
        assert sh.mode_allowed({}, {"bus"})


class TestGroupStops:
    def test_empty_and_filters(self) -> None:
        assert sh.group_stops([]) == []
        bw = _stop("bw1", "Halt", 49.34, 8.66, "bw")
        assert sh.group_stops([bw], allowed_sources={"rmv"}) == []
        assert sh.group_stops([bw], allowed_modes={"rail"}) == []
        out = sh.group_stops([bw])
        assert len(out) == 1
        assert out[0]["lid"] == "bw1"
        assert "alternates" not in out[0]
        # Existing alternates on input are not echoed when there is no group.
        raw_alt = dict(bw, alternates=[{"lid": "x"}])
        out_alt = sh.group_stops([raw_alt])
        assert "alternates" not in out_alt[0]

    def test_platform_children_and_hidden_alternates(self) -> None:
        bw_a = _stop(
            _lid("A×de:08226:4252:1:A,b×BRN_1"),
            "Wiesloch-Walldorf Bahnhof",
            49.29131,
            8.66482,
            "bw",
            extId="44278341",
        )
        bw_w2 = _stop(
            _lid("A×de:08226:4252:30:West2,b×BRN_2"),
            "Wiesloch-Walldorf Bahnhof",
            49.29119,
            8.66379,
            "bw",
            extId="44278343",
        )
        saar_dup = _stop(
            _lid("A×de:08226:4252:1:A,b×BRN_9"),
            "Wiesloch-Walldorf Bahnhof",
            49.29131,
            8.66482,
            "saar",
            extId="dup",
        )
        rmv_parent = _stop(
            "A=1@L=9304252@",
            "Wiesloch-Walldorf, Bf",
            49.29106,
            8.6643,
            "rmv",
            extId="9304252",
        )
        out = sh.group_stops(
            [rmv_parent, saar_dup, bw_a, bw_w2],
            priority={"bw": 0, "saar": 1, "rmv": 2},
        )
        by_lid = {s["lid"]: s for s in out}
        assert set(by_lid) == {bw_a["lid"], bw_w2["lid"]}
        for canonical in by_lid.values():
            assert canonical["parent_id"] == "de:08226:4252"
            alt_lids = {a["lid"] for a in canonical["alternates"]}
            assert alt_lids == {saar_dup["lid"], rmv_parent["lid"]}
            assert all("alternates" not in a for a in canonical["alternates"])
        assert by_lid[bw_a["lid"]]["platform"] == "A"
        assert by_lid[bw_a["lid"]]["platform_id"] == "1:A"
        assert by_lid[bw_w2["lid"]]["platform"] == "West2"

    def test_platform_children_without_alternates(self) -> None:
        bw_a = _stop(
            _lid("A×de:08226:4252:1:A,b×BRN_1"),
            "Halt",
            49.29131,
            8.66482,
            "bw",
        )
        out = sh.group_stops([bw_a])
        assert len(out) == 1
        assert "alternates" not in out[0]

    def test_parentless_winning_source_keeps_directional_stops(self) -> None:
        bw1 = _stop("bw1", "Walldorf Rennbahnstraße", 49.30641, 8.64213, "bw")
        bw2 = _stop("bw2", "Walldorf Rennbahnstraße", 49.30632, 8.64211, "bw")
        rmv = _stop("rmv1", "Walldorf, Rennbahnstraße", 49.30637, 8.64204, "rmv")
        out = sh.group_stops(
            [rmv, bw1, bw2],
            priority={"bw": 0, "rmv": 1},
        )
        assert [s["lid"] for s in out] == ["bw1", "bw2"]
        assert out[0]["alternates"][0]["lid"] == "rmv1"
        assert out[1]["alternates"][0]["lid"] == "rmv1"

    def test_different_dhid_parents_do_not_merge(self) -> None:
        a = _stop(_lid("A×de:08226:1:1:A,b×BRN_1"), "Halt", 49.34, 8.66, "bw")
        b = _stop(_lid("A×de:08226:2:1:A,b×BRN_2"), "Halt", 49.34, 8.66001, "rmv")
        out = sh.group_stops([a, b], priority={"bw": 0, "rmv": 1})
        assert [s["lid"] for s in out] == [a["lid"], b["lid"]]

    def test_parentless_attaches_to_nearest_group(self) -> None:
        g1 = _stop(_lid("A×de:08226:10:1:A,b×BRN_1"), "Halt", 49.34, 8.66, "bw")
        g2 = _stop(_lid("A×de:08226:11:1:A,b×BRN_2"), "Halt", 49.34, 8.6609, "bw")
        orphan = _stop("orphan", "Halt", 49.34, 8.6602, "rmv")
        out = sh.group_stops([g1, g2, orphan], priority={"bw": 0, "rmv": 1})
        assert len(out) == 2
        by_parent = {s["parent_id"]: s for s in out}
        assert by_parent["de:08226:10"]["alternates"][0]["lid"] == "orphan"
        assert "alternates" not in by_parent["de:08226:11"]

    def test_modes_filter_and_board_source(self) -> None:
        bus = _stop(
            _lid("A×de:08221:1160:1:D,b×BRN_1"),
            "Heidelberg Hauptbahnhof",
            49.40492,
            8.6758,
            "bw",
            extId="bus",
        )
        rail = _stop(
            _lid("A×de:08221:1160:4:5,b×DB_800015605"),
            "Heidelberg Hauptbahnhof",
            49.40382,
            8.67472,
            "bw",
            extId="rail",
        )
        sev = _stop(
            _lid("A×de:08221:1160:93:1,b×DBSEV_6036002"),
            "Heidelberg Hauptbahnhof",
            49.40502,
            8.67976,
            "bw",
            extId="sev",
        )
        train_only = sh.group_stops(
            [bus, rail, sev],
            allowed_modes={"rail"},
            train_source_ids=frozenset({"trains"}),
        )
        assert [s["extId"] for s in train_only] == ["rail"]
        assert train_only[0]["mode"] == "rail"
        assert train_only[0]["board_source"] == "trains"
        bus_sev = sh.group_stops([bus, rail, sev], allowed_modes={"bus", "sev"})
        assert {s["extId"] for s in bus_sev} == {"bus", "sev"}
        assert {s["mode"] for s in bus_sev} == {"bus", "sev"}

    def test_train_source_without_metadata_is_rail(self) -> None:
        t = _stop("A=1@L=1@", "Bahnhof", 49.0, 8.0, "trains")
        out = sh.group_stops([t], train_source_ids=frozenset({"trains"}))
        assert out[0]["mode"] == "rail"
        assert out[0]["board_source"] == "trains"

    def test_train_source_ignores_provider_source_filter(self) -> None:
        t = _stop("A=1@L=1@", "Berlin Hauptbahnhof", 52.52, 13.36, "trains")
        out = sh.group_stops(
            [t],
            allowed_sources={"bw", "rmv"},
            allowed_modes={"rail"},
            train_source_ids=frozenset({"trains"}),
        )
        assert [s["lid"] for s in out] == ["A=1@L=1@"]
        assert out[0]["mode"] == "rail"
        assert out[0]["board_source"] == "trains"

    def test_parentless_bus_attaches_to_station_with_rail_platforms(self) -> None:
        rail = _stop(
            _lid("A×de:08221:1160:4:5,b×DB_800015605"),
            "Heidelberg Hauptbahnhof",
            49.4038,
            8.6747,
            "bw",
        )
        rmv = _stop(
            "A=1@L=3030051@",
            "Heidelberg Bahnhof",
            49.40394,
            8.67481,
            "rmv",
        )
        out = sh.group_stops([rail, rmv], priority={"bw": 0, "rmv": 1})
        assert [s["lid"] for s in out] == [rail["lid"]]
        assert out[0]["alternates"][0]["lid"] == rmv["lid"]
        # With rail hidden, the hidden platform still anchors the station so a
        # parentless bus stop attaches as alternate to the remaining bus platform.
        bus = _stop(
            _lid("A×de:08221:1160:1:D,b×BRN_1"),
            "Heidelberg Hauptbahnhof",
            49.40492,
            8.6758,
            "bw",
        )
        bus_out = sh.group_stops(
            [rail, bus, rmv],
            allowed_modes={"bus"},
            priority={"bw": 0, "rmv": 1},
        )
        assert [s["lid"] for s in bus_out] == [bus["lid"]]
        assert bus_out[0]["alternates"][0]["lid"] == rmv["lid"]
