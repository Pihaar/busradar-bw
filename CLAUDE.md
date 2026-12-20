# Busradar DE — Live-Bustracker für Busse und Züge in Deutschland

## Projektziel

Ersatz für die eingestellte Android-App "DB Busradar Baden-Württemberg" (de.hafas.android.rvsbusradar).
Eine Webseite (HTML+JS) die Live-Buspositionen auf einer OpenStreetMap-Karte anzeigt.

**Primärer Fokus:**
- Linie 725 (Ortsbus Sandhausen, 69207)
- Linie 719 (St. Leon-Rot)
- Zentrum: 49.3420088, 8.6597789 (Sandhausen)

**Betreiber:** BRN (Busverkehr Rhein-Neckar), eine DB Regio Bus Tochter.
Sandhausen liegt im VRN-Gebiet (Verkehrsverbund Rhein-Neckar).

---

## API-Details (HAFAS mgate.exe)

### Endpunkt

```
POST https://db-regio.hafas.de/bin/mgate.exe
Content-Type: application/json
```

Der Server läuft auf AWS: `db-regio-fleet-prod-application-1444017465.eu-central-1.elb.amazonaws.com`

### Authentifizierung

```json
{
  "auth": {"type": "AID", "aid": "YOUR_AID"},
  "client": {"type": "AND", "id": "DB-REGIO", "v": "3000000", "name": "DB Busradar BW"},
  "ext": "DB.REGIO.1",
  "ver": "1.39",
  "lang": "de"
}
```

**WICHTIG:** KEINE Checksum/mic/mac URL-Parameter senden! Der Server akzeptiert Requests
ohne diese Parameter problemlos. MIT falschen Parametern antwortet er mit HTTP 401.
Die alte App ist genau daran gescheitert — der Checksum-Salt wurde serverseitig geändert.

### Methode: JourneyGeoPos (Live-Fahrzeugpositionen)

```json
{
  "auth": {"type": "AID", "aid": "YOUR_AID"},
  "client": {"type": "AND", "id": "DB-REGIO", "v": "3000000", "name": "DB Busradar BW"},
  "ext": "DB.REGIO.1",
  "ver": "1.39",
  "lang": "de",
  "svcReqL": [{
    "meth": "JourneyGeoPos",
    "req": {
      "ring": {
        "cCrd": {"x": 8660000, "y": 49342000},
        "maxDist": 15000
      },
      "perSize": 120,
      "perStep": 10,
      "jnyFltrL": [{"type": "PROD", "mode": "INC", "value": "127"}],
      "trainPosMode": "CALC"
    }
  }]
}
```

**Parameter:**
- `ring.cCrd.x` — Längengrad × 1.000.000 (z.B. 8.66 → 8660000)
- `ring.cCrd.y` — Breitengrad × 1.000.000 (z.B. 49.342 → 49342000)
- `ring.maxDist` — Radius in Metern (max ~80.000)
- `perSize` — Zeitfenster in Sekunden (wie weit in die Zukunft interpolieren)
- `perStep` — Schrittweite der Interpolation in Sekunden
- `jnyFltrL` — Produktfilter (127 = alle Produkte, 32 = nur Busse)
- `trainPosMode` — "CALC" = interpolierte Positionen

### Response-Struktur

```json
{
  "ver": "1.39",
  "err": "OK",
  "svcResL": [{
    "meth": "JourneyGeoPos",
    "err": "OK",
    "res": {
      "common": {
        "prodL": [...],   // Produktliste (Linien-Infos)
        "locL": [...]     // Haltestellenliste
      },
      "jnyL": [...]       // Fahrzeuge/Journeys
    }
  }]
}
```

**Journey-Objekt (jnyL[]):**
```json
{
  "jid": "1|12345|0|80|15052026",  // Journey-ID (Beispiel; das reale db-regio-jid ist hash-strukturiert mit '#'-Separatoren)
  "date": "20260515",
  "prodX": 0,           // Index in prodL → Linienname
  "dirTxt": "St. Ilgen, Bf West",  // Fahrtziel
  "pos": {"x": 8660000, "y": 49342000},  // Aktuelle GPS-Position
  "proc": 45,           // Fortschritt der Fahrt (0-100%)
  "stopL": [...]        // Nächste Halte mit Soll/Ist-Zeiten
}
```

**Stop-Objekt (stopL[]):**
```json
{
  "locX": 0,            // Index in locL → Haltestellenname
  "dTimeS": "134500",   // Soll-Abfahrt (HHMMSS)
  "dTimeR": "134800",   // Ist-Abfahrt (HHMMSS) → Delay = +3 min
  "aTimeS": "134400",   // Soll-Ankunft
  "aTimeR": "134700"    // Ist-Ankunft
}
```

**Delay berechnen:** `dTimeR - dTimeS` (in Minuten). Wenn nur dTimeS vorhanden → keine Echtzeit.

### Weitere nützliche HAFAS-Methoden

**ServerInfo** (Server-Status prüfen):
```json
{"meth": "ServerInfo", "req": {"getServerDateTime": true}}
```
→ Gibt Fahrplandaten-Zeitraum (fpB/fpE) und Server-Zeit zurück.

**LocSearch** (Haltestellensuche):
```json
{"meth": "LocSearch", "req": {"input": {"loc": {"name": "Sandhausen"}, "field": "S"}}}
```

**StationBoard** (Abfahrtstafel):
```json
{"meth": "StationBoard", "req": {"stbLoc": {"lid": "A=1@L=6003411@"}, "type": "DEP", "dur": 60}}
```

### Produktfilter (jnyFltrL value)

| Bit | Produkt |
|-----|---------|
| 1   | ICE/Fernverkehr |
| 2   | IC/EC |
| 4   | RE/RB |
| 8   | S-Bahn |
| 16  | U-Bahn/Stadtbahn |
| 32  | Bus |
| 64  | Fähre |
| 127 | Alle |

Für nur Busse: `"value": "32"`

### Rate-Limits & Best Practices

- Kein bekanntes Rate-Limit, aber moderat anfragen (alle 10-30 Sekunden reicht)
- Keine Checksum-Parameter in der URL senden
- Kein User-Agent-Filter bekannt
- CORS: Der Endpunkt sendet KEINE CORS-Header → Direkter Fetch aus dem Browser schlägt fehl!
  **Lösung:** Entweder ein kleiner Proxy (Node.js/Python), oder eine Browser-Extension,
  oder ein CORS-Proxy verwenden.

---

## Tile-Server (Karten-Kacheln)

Die Original-App nutzte eigene HAFAS-Kacheln:
```
http://gis-de.haf.as/hafas-tiles/v1/happ_pt/1/$(z)/$(x)/$(y).png
```
Dieser Server ist noch aktiv (HTTP 200), aber nicht nötig — wir nutzen OpenStreetMap.

---

## Alternative Datenquellen (Vergleich)

| Quelle | GPS-Positionen | Delays | Linie 725 RT | Latenz |
|--------|---------------|--------|-------------|--------|
| **HAFAS mgate** | JA | JA (Soll/Ist) | **JA** | ~80ms |
| EFA-BW (efa-bw.de) | Nein | Teilweise | **NEIN** | ~3700ms |
| GTFS.de (DELFI) | Nein | Teilweise | Unklar | 50MB Download |
| MobiData BW | Nein | Über TRIAS (auth) | Nein | N/A |

**HAFAS ist die einzige Quelle mit Live-GPS für BRN-Busse.**

### EFA-BW (für Ergänzungen nutzbar)

```
GET https://www.efa-bw.de/nvbw/XML_DM_REQUEST?outputFormat=JSON&type_dm=stop&name_dm=6003411&mode=direct&useRealtime=1&limit=10
```
- Stop-IDs für Sandhausen: 6003411 (Altes Rathaus), 6003466 (Neues Rathaus)
- Hat Echtzeit für manche Linien (722: ja, 725: nein!)
- Kein CORS-Problem (sendet Access-Control-Allow-Origin)

---

## Warum die Original-App nicht mehr funktioniert

1. **Google Maps API Key deaktiviert** (seit Jahren → weiße Karte)
2. **HAFAS Checksum-Salt geändert** (kürzlich → keine Busse mehr)
   - Die App sendet `?checksum=X&mic=Y&mac=Z` in der URL
   - Server antwortet mit HTTP 401 bei ungültiger Signatur
   - Ohne diese Parameter funktioniert die API einwandfrei

App-Details:
- Package: `de.hafas.android.rvsbusradar`
- Version: 3.1.0 (Build 10), November 2022
- Neuere Version 3.3.0 (Dez 2024) war auf APKCombo, aber auch nicht mehr funktional
- Entwickler: HaCon Ingenieurgesellschaft mbH (jetzt Siemens Mobility)
- Min SDK: Android 6.0
- Aus dem Play Store entfernt (aber Seite existiert noch)

---

## Rechtliche Einschätzung

### Zusammenfassung
Grauzone. Kein explizites Nutzungsrecht, aber auch kein Verbot. Für privaten Gebrauch
praktisch risikolos.

### Details

**HaCon (Siemens Mobility):**
- Technologie-Lieferant, nicht Dateneigentümer
- Keine öffentliche API-Policy, keine ToS für HAFAS-Endpunkte
- Keine explizite Erlaubnis oder Verbot
- Website: https://www.hacon.de/

**Dateneigentümer:** DB Regio Bus Baden-Württemberg (Südwestbus)
- Impressum: Südwestbus, Gutschstraße 4, 76137 Karlsruhe
- Web: https://www.dbregiobus-bawue.de/
- Mail: busbw@deutschebahn.com

**Community-Nutzung (seit 2017, nie abgemahnt):**
- hafas-client: 1000+ Stars auf GitHub
- transport-apis: Dokumentiert Endpunkte maschinenlesbar
- bahn.expert: Nutzt HAFAS seit Jahren öffentlich
- Öffi, Transportr: Populäre Android-Apps mit HAFAS

**Endpunkt-Eigenschaften:**
- Kein Passwort/API-Key erforderlich (AID ist öffentlich)
- Kein Rate-Limiting
- Kein IP-Blocking
- Funktioniert ohne Checksum-Parameter (bewusst offen?)

**EU-Regulierung:**
- EU 2017/1926: Verkehrsunternehmen müssen Daten bereitstellen
- PBefG §3a: Bereitstellungspflicht für Fahrplandaten in DE
- Aber: Fokus auf Fahrplan über nationale Zugangspunkte, nicht zwingend GPS-Positionen

**Empfehlung:**
- Privater Gebrauch: Kein Risiko
- Öffentliche Webseite (nicht-kommerziell): Geringes Risiko
- Kommerzielle Nutzung: Vereinbarung mit DB Regio Bus empfohlen

---

## Technische Architektur (umgesetzt)

Realisiert als vollständige Web-App, aber mit FastAPI + Server-Sent Events statt
Flask/Polling und ohne Docker. Aktuelle Dateiliste und Endpunkte stehen im README.

- **Backend:** `proxy.py` (FastAPI + uvicorn + httpx) baut die HAFAS-Payloads
  selbst und liefert die Antworten cached, tick-aware und per Singleflight aus;
  ergänzt um `fanout.py` (Subscriber-Registry), `tick.py` (HAFAS-Tick-Erkennung),
  `sse_handler.py` (SSE-Stream) und `stops_builder.py` (Stops-Cache der konfigurierten Quellen).
- **Frontend:** Vanilla JS + Leaflet + OSM als PWA (Service Worker + Manifest).
  Kein Polling: der Server pusht Vehicles/journey/stationboard über eine
  persistente SSE-Connection, Viewport- und Auswahlwechsel fließen als kleine
  POSTs zurück.
- **CORS:** Der HAFAS-Endpunkt sendet keine CORS-Header, daher der eigene Proxy
  (direkter Browser-Fetch scheitert).
- **SSE-Pull/Resume:** `POST /api/stream/refresh` setzt den REPORT_ONLY-Anker zurück und
  weckt per `fanout.poke(sub)` nur diesen Subscriber (kein globales `fire_tick`), der
  SSE-Loop holt den aktuellen Viewport sofort. Der Client sendet den Pull bei längerer
  Unsichtbarkeit, veralteter `lastUpdate` (Ticker/Visible) sowie `online`, führt einen
  5-s-Watchdog und fällt sonst auf `_forceReconnect` zurück. Gepufferte alte
  `vehicles`-Frames werden anhand des `serverTime`-Rückstands verworfen und zählen nicht
  als frisch; `busradarDump.sse.pullPending` zeigt einen offenen Pull-Watchdog.

### Multi-Source (`BUSRADAR_HAFAS_SOURCES`)

`BUSRADAR_HAFAS_SOURCES` ist ein JSON-Array. Jede Quelle trägt `id`, `endpoint`, `aid`,
`client`, optional `ext`/`ver`, `bbox` als `[south, west, north, east]`, `products.bus`
(int oder Bitmasken-Liste) und `report_only`. Ein Viewport fragt alle Quellen mit
überschneidender `bbox` parallel ab; Treffer werden mit `source` getaggt und dedupliziert.
Die `bbox` muss die **echte Datenabdeckung** beschreiben, nicht nur den offiziellen Verbundraum
(RMV liefert z. B. bis Basel/Konstanz und Ulm). Der HAFAS-Ring nutzt die halbe Viewport-Diagonale,
damit auch die Karten-Ecken abgedeckt sind.

- **BW/NRW:** Bus-Maske `32`, `REPORT_ONLY` liefert rohe GPS-Positionen. Im Client-Modus
  „Nur GPS“ (`posMode: REPORT_ONLY`) fragt der Server mit `trainPosMode: CALC_REPORT`: Fahrten
  mit Report liefern rohe Report-Positionen, Fahrten ohne Report berechnete Fahrplanpositionen
  (der Client zeigt sie wegen `delay: null` grau). RMV/Saar werden im Modus „Nur GPS“ weiterhin
  übersprungen.
- **RMV:** Bus-Maske `192` (64+128), **Saar:** Bus-Maske `128`; beide liefern nur mit
  `CALC` Positionen (`CALC_REPORT` entspricht dort `CALC`).
- **Auswahl:** `JourneyDetails` probiert die Quellen bis zum ersten Erfolg;
  `StationBoard` nutzt die im Request mitgegebene `source` direkt (inkl.
  Zugquelle mit Rail-Filter 31). Ohne `source` routet der Legacy-Pfad über die
  `X=`/`Y=`-Koordinaten der LID und nimmt das erste nicht-leere Board.
- **Stops:** Der Stops-Cache scannt die Primärquelle wie bisher (5-km-Grid) und die
  Zusatzquellen mit einem 10-km-Grid. Deren `LocGeoPos` liefert `gidL: null`, wird also
  ohne `b×`-Pflicht geparst. `/api/stops` und `/api/search` führen `source` mit. Der
  Server-Rebuild ersetzt `stops_cache.json` vollständig; `/api/stops` liefert `builtAt`
  (`built_at`). Der Builder vergleicht einen order-unabhängigen `content_hash` und behält
  `built_at` bei unveränderten Stops bei; `checked_at` wird bei jedem erfolgreichen Rebuild
  aktualisiert und steuert die wöchentliche Sonntag-3-Uhr-Stale-Prüfung. Der Client speichert `builtAt` mit dem
  localStorage-Cache, verwirft bei geändertem `builtAt` alle Server-Cache-Halte (Map +
  localStorage) und entfernt zusätzlich bei jeder `/api/stops`-Antwort nicht mehr gelieferte
  Server-Cache-Halte im Abfrage-Radius (`_syncServerCacheVersion`, `_pruneMissingStops`).
  `stop_hierarchy.py` gruppiert Stops nach DHID/IFOPT (`parent_id`, `platform_id`, `mode`:
  `bus`, `sev`, `rail`) und hält Quelle, `board_source` sowie `alternates` fest. Gleiche
  Haltestelle + gleicher Steig + gleicher Modus werden quellenübergreifend zusammengeführt;
  unterschiedliche Steige/Gleise und Modi bleiben getrennt. Steiglose Quellen-Einträge
  erzeugen keinen zusätzlichen Marker, sondern werden als `alternates` an den Markern
  angeboten (Quellenauswahl im Panel, kein Board-Merge). Quellen ohne DHID werden über
  Nähe/Namen derselben Haltestelle zugeordnet (Primärquelle zuerst, dann kleinere `bbox`),
  ohne unterschiedliche Plattformen zu verschmelzen. Abkürzungen werden normalisiert
  (`Str.`/`Straße`, `Her.`/`Herrmann`, `Frhf`/`Friedhof`); exakte Namensgleichheit gilt bis
  250 m, ähnliche Namen bis 75 m, reine Nähe bis 15 m. `sources` filtert aktive Provider
  (Train-Quellen bleiben davon unabhängig erlaubt), `modes` die Modus-Ebene (Client lädt
  ohne Züge `bus,sev`, mit Zügen `bus,sev,rail`). Der Stops-Builder scannt zusätzlich die
  konfigurierten Train-Quellen mit `LocGeoPos` und `locFltrL` (Rail-Produktfilter, 20-km-Raster)
  und ergänzt Plattformen per `StationBoard` mit Rail-Filter.
  Die `StationBoard`-Anfrage trägt die Quelle des gewählten Eintrags; SSE-Pushes sind
  ebenfalls quellengebunden. Der Client hält die Gruppen in einer WeakMap (keine
  Selbstreferenzen in Cache-Daten); der Stops-Cache-Schlüssel ist `busradar_stops_v4`.
- **Line-Search:** `/api/line_search` fragt pro Quelle ein `rect` über deren `bbox`
  (`maxJny: 5000`) ab und dedupliziert. DB-Regio-Endpunkte kappen selbst bei 1000
  Fahrzeugen; bei mehr als 1000 aktiven Bussen einer DB-Quelle wäre eine Tile-Abfrage
  nötig.
- **Dedup:** primär über die JID-Fahrtdaten (Linie, Datum, Start-/Endzeit); der Datensatz mit
  Echtzeit gewinnt. Multi-Source-Fetches nutzen mindestens einen 15-km-Suchring
  (`MIN_MULTI_SOURCE_RING_M`), damit planlose und verspätete Live-Positionen derselben
  Fahrt gemeinsam im Snapshot landen; nach der Dedup wird auf den ursprünglichen
  Viewport-Ring zugeschnitten. Fahrzeuge derselben Quelle werden weder über die Fahrtdaten noch über die
  Positionsnähe zusammengelegt (mehrere Busse einer Linie können gleichzeitig starten).
  Fallback ist Linie + 75 m Positionsabstand zwischen verschiedenen Quellen für Fahrzeuge ohne
  diese Felder. In Heidelberg lieferten BW und RMV dieselben Busse auf Linie 721 (8,9 m), 722
  (45 m) und 717 (59 m) — bei abweichenden Zieltexten. Bei stark abweichenden CALC-Positionen
  (z. B. 2,3 km) greift nur der JID-Schlüssel. Die Abfahrtstafel dedupliziert im Client nur
  exakte JID+Zeit-Duplikate, nicht gleiche Linie/Zeit/Ziel.
- **Provider-Auswahl:** `GET /api/sources` liefert die Bus-Quellen (ohne Zugquelle) mit Label und
  Feed-Status. Das Settings-Untermenü „Datenprovider“ schreibt die abgewählten IDs in
  `settings.disabledProviders` (localStorage). Der Viewport-POST trägt `sources`; der Server
  normalisiert gegen die konfigurierten IDs und fragt nur die aktiven Quellen ab
  (`Subscriber.enabled_sources`, eigener Cache-Key). Default: alle aktiv; `sources: []` = keine.
  Stops-Marker und Suche filtern ebenfalls nach `source`; beim Umschalten werden die
  Stop-Marker neu geladen. Die Zugquelle bleibt unabhängig vom Provider-Menü.
- **Feed-Health:** Der Server führt pro Bus-Quelle den Status `ok`, `stale`, `no_live`, `error`
  oder `unknown` anhand von `planrtTS`, den Livedaten-Fahrzeugen der letzten Antwort und
  Upstream-Fehlern (`_record_feed_health`, `_record_feed_error`, `feed_health_snapshot`).
  Jeder Vehicles-Payload trägt `feeds`; `/api/sources` liefert denselben Stand. `planrtTS`
  älter als 10 min → `stale`; fehlendes `planrtTS` mit Fahrzeugen ohne Livedaten → `no_live`;
  Upstream-Fehler → `error` (letztes `lastRealtime` bleibt erhalten). Betroffene
  Provider-Zeilen zeigen eine Warnung, der Statusbereich listet nur Warnungen aktiver Provider.

### Zugtracking

Züge sind ein separates, opt-in Layer (`role: "trains"` in `BUSRADAR_HAFAS_SOURCES`, db-smartrbl,
`trainPosMode: CALC`, Schienenfilter 31). Der Bus-Router, die Line-Search und der Stops-Builder
ignorieren die Train-Source. `POST /api/stream/trains` schaltet den Layer pro SSE-Client für
maximal 30 Minuten ein; der Server hält die Deadline (`Subscriber.trains_until`), wiederholtes
Einschalten verlängert sie nicht. Ohne aktive Deadline wird nicht gepollt; ein Snapshot wird pro
quantisiertem Viewport/Tick geteilt. Der Client zeigt A2-Marker (32 × 32 px, abgerundetes Quadrat,
nur Linientext, Delay-Farbe, Bearing-Pfeil hinter dem Text; lange Linienlabels werden kleiner
gesetzt), einen Countdown und schaltet nach Ablauf automatisch ab. Standard ist aus.
Beim Aktivieren des Zug-Layers werden zusätzlich Rail-Stops (`mode: "rail"`, inkl. Gleis aus
der LID-Metadaten `i=A×…`) aus dem Stops-Cache sowie dynamisch aus den `stops` der
Zugfahrzeuge (`stopL`) eingeblendet; beim Deaktivieren/Ablauf werden Rail-Stops entfernt.
`sse_handler._fetch_trains_for_viewport` taggt die Fahrzeug-Stops mit Quelle, Modus `rail` und
`board_source`; der Client gruppiert sie über dieselbe DHID-Hierarchie wie Bus-Stops.
`trainPosMode: CALC` liefert für Züge berechnete, keine
rohen GPS-Positionen: db-smartrbl hat für Schienenfahrzeuge keinen Modus mit Report-Positionen
(Report-Modi liefern dort nur Busse, cls 32). `CALC`, `CALC_ONLY` und `CALC_REPORT` sind für Züge
positionsgleich; `CALC_REPORT` bringt kein Roh-GPS. `JourneyDetails` akzeptiert `trainPosMode`
nicht und liefert eine eigene berechnete Position. Im Positionsmodus „Nur GPS“ wird der Zug-Layer
deshalb deaktiviert. Der Client persistiert `{until: epoch_ms}` unter
`busradar_train_state_v1`; nach einem Reload sendet er die Restlaufzeit an
`POST /api/stream/trains` (`remaining`, serverseitig auf 30 min geklemmt) und setzt Countdown/Marker
fort, statt einen neuen Slot zu starten. Die Fahrtliste labelt interne
HAFAS-Werte als Zugnummer und Fahrzeugumlauf. „Fahrzeug folgen“ nutzt einen
gemeinsamen Lookup für Bus- und Zugmarker; `_handleTrainsPayload` pannt auf die
Zugposition. `_fetch_trains_for_viewport` dedupliziert exakte Journey-Dubletten
(gleiche Zeiten, Position und Halte-Namen, auch bei abweichenden Stop-IDs oder
Linienlabels) und Teilstrecken einer Durchbindung mit gleichem HAFAS-Produkt
(`prodX`), ohne Flügelungen mit verschiedenen Produkten zu verbinden; JID-Zeiten
mit Tagesoffset werden dabei berücksichtigt.

### Verspätungs-Farbcodierung (`getDelayClass` in `state.js`)

Eine Quelle für Marker, Abfahrtstafel, Routenliste und Suche:

| Delay | Klasse | Farbe |
|---|---|---|
| ≤ -2 min (verfrüht) | `early` | weiß (dark) / blau (light) |
| -1 bis +2 min | `ontime` | grün |
| +3 bis +5 min | `delayed` | gelb |
| > +5 min | `major-delay` | rot |
| keine Echtzeit | `nodata` | grau |

---

## Getestete Beispiel-Requests

### Live-Positionen Sandhausen (15km Radius)
```bash
curl -s -X POST "https://db-regio.hafas.de/bin/mgate.exe" \
  -H "Content-Type: application/json" \
  -d '{
  "auth": {"type": "AID", "aid": "YOUR_AID"},
  "client": {"type": "AND", "id": "DB-REGIO", "v": "3000000", "name": "DB Busradar BW"},
  "ext": "DB.REGIO.1", "ver": "1.39", "lang": "de",
  "svcReqL": [{"meth": "JourneyGeoPos", "req": {
    "ring": {"cCrd": {"x": 8660000, "y": 49342000}, "maxDist": 15000},
    "perSize": 120, "perStep": 10,
    "jnyFltrL": [{"type": "PROD", "mode": "INC", "value": "32"}],
    "trainPosMode": "CALC"
  }}]
}'
```

### Ergebnis (15.05.2026, 13:37 Uhr):
- **Bus 725** → Ortsbus Sandhausen (49.34252, 8.66151) — pünktlich
- **Bus 719** → Rot-Malsch Bf. (49.26046, 8.63734) — +1 min
- **Bus 719** → Neulußheim Bf. (49.24279, 8.65055) — pünktlich
- Plus ~80 weitere Busse im Umkreis

### Server-Status prüfen
```bash
curl -s -X POST "https://db-regio.hafas.de/bin/mgate.exe" \
  -H "Content-Type: application/json" \
  -d '{
  "auth": {"type": "AID", "aid": "YOUR_AID"},
  "client": {"type": "AND", "id": "DB-REGIO", "v": "3000000"},
  "ext": "DB.REGIO.1", "ver": "1.39", "lang": "de",
  "svcReqL": [{"meth": "ServerInfo", "req": {"getServerDateTime": true}}]
}'
```

---

## Bekannte Endpunkte (HAFAS DB Regio)

| Region | AID | Endpoint | Status |
|--------|-----|----------|--------|
| **BW (Baden-Württemberg)** | `YOUR_AID` | `https://db-regio.hafas.de/bin/mgate.exe` | Aktiv |
| NRW (Nordrhein-Westfalen) | `YOUR_NRW_AID` | `https://db-regio.hafas.de/bin/mgate.exe` | Aktiv |

Gleicher Endpunkt, verschiedene AIDs. Die Daten sind durch die AID regionssepariert —
NRW-AID gibt 0 Ergebnisse für BW-Koordinaten und umgekehrt.

---

## Referenzen

- HaCon (Betreiber): https://www.hacon.de/
- hafas-client Library: https://github.com/public-transport/hafas-client
- transport-apis Registry: https://github.com/public-transport/transport-apis
- Original-App (Play Store, eingestellt): https://play.google.com/store/apps/details?id=de.hafas.android.rvsbusradar
- DB Regio Bus BaWü: https://www.dbregiobus-bawue.de/
- EFA-BW (alternative Quelle, ohne GPS): https://www.efa-bw.de/nvbw/
- MobiData BW (Open Data Portal): https://mobidata-bw.de/
- APK-Download (v3.1.0): https://d-02.winudf.com/b/APK/ZGUuaGFmYXMuYW5kcm9pZC5ydnNidXNyYWRhcl8xMDAwMTAwXzdiMWMwZDIw (aus APKPure)
