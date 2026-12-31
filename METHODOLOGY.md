# Methodik — Feinstaub-Map Deutschland

Stand: 31.12.2026 · Projekt: `~/pm25-germany/`

## 1. Datenquelle

- **Messnetze:** die offiziellen Luftqualitäts-Messnetze der deutschen Bundesländer und
  des Bundes, gebündelt über das Umweltbundesamt (UBA).
- **API:** UBA Air Data API v4, `https://luftdaten.umweltbundesamt.de/api/air-data/v4`
  (öffentlich, kein API-Key nötig).
- **Verwendete Endpunkte:**
  - `/stations/json` — Stationsmetadaten: Code, Name, Ort, Länge/Breite, Messnetz,
    Stationstyp, Aktivzeitraum.
  - `/airquality/json` — stündliche Konzentrationen je Station (das API akzeptiert
    genau eine Station pro Anfrage).
- **Parameter:** Feinstaub PM10 (Komponente 1) und PM2,5 (Komponente 9) in µg/m³,
  stündliche arithmetic Mittelwerte (Scope „1SMW“); zusätzlich der UBA-Luftqualitätsindex
  (LQI, 0 = sehr gut … 4 = sehr schlecht) und ein „unvollständig“-Flag je Stunde.
- **Lizenz:** Datenlizenz Deutschland – Namensnennung – 2.0 (dl-de-by-2.0) bzw. § 12a
  EGovG — freie Nutzung inkl. kommerziell, mit Quellenangabe:
  *„Umweltbundesamt mit Daten der Messnetze der Länder und des Bundes“*.
- **Grenzen:** Natural Earth (50 m, public domain). **Basemap:** OpenStreetMap (ODbL),
  Darstellung greswertig/grau.

## 2. Datenerhebung

- Lokales Skript `refresh.py`, gestartet per macOS-LaunchAgent
  (`com.janmultmeier.pm25-refresh`) **alle 15 Minuten**.
- **Vollscan (Sweep):** erster Lauf und spätestens alle 20 h — fragt alle ~1 180 aktiven
  Stationen ab, um herauszufinden, welche PM10/PM2,5 messen (~349 bzw. ~339 Stationen).
- **Inkrementelle Läufe:** nur die bekannten PM-Stationen (~372), rollierendes Fenster
  der letzten 78 Stunden.
- Lockfile verhindert überlappende Läufe; Retries mit Backoff bei Netzwerk-/Serverfehlern
  (HTTP 429: 30 s Pause).
- **Ausgabedateien:**
  - `site/data/stations.json` — Stationsmetadaten + PM-Flags (statisch, für die Karte),
  - `site/data/history.json` — rollierendes Fenster stündlicher Frames (für die Karte),
  - `data/archive.jsonl` — **append-only**, eine JSON-Zeile pro Stunde: Basis für
    Animationen/GIFs über längere Zeiträume (z. B. Silvester), ohne dass das rollierende
    Fenster etwas vergisst.

## 3. Datenverarbeitung

- Je Stunde und Station: `[PM2.5, PM10, LQI, unvollständig]`; Stunden ohne PM-Wert
  fließen nicht in die Frames.
- Zeitstempel in lokaler Zeit (MEZ/MESZ); die UBA nennt das Stunden-Ende, die Karte
  zeigt das Stunden-Start-Label („21–22 Uhr“).
- Das Fenster gleitet mit jedem Lauf; das Archiv behält alle erfassten Stunden.

## 4. Visualisierung und Annahmen

- **Dichte-Overlay:** Heatmap (Leaflet.heat). Intensität = Konzentration, normiert auf
  30 µg/m³ (PM2,5) bzw. 50 µg/m³ (PM10). Radius und Blur skalieren mit der Zoomstufe,
  damit die Halo-Kreise bei Landesansicht nicht zu einem einheitlichen Schleier
  verschmelzen (der die Kartennamen verdeckt hätten).
- **Farbskala** in Markenfarben: Cyan (gering) → Blau → Violett → Pink (hoch).
- **Basemap:** OpenStreetMap in Graustufen; bei Landesansicht (Zoom ≤ 8) auf 55 %
  Deckkraft verblasst, damit keine unleserlichen Kartennamen konkurrieren; ab Zoom 9
  voll sichtbar (dort sind die OSM-Namen lesbar).
- **Grenzverlauf:** dünne Navy-Linie (Natural Earth 50 m); Nachbarländer bleiben
  sichtbar, damit Ortsnamen kontinuirlich über die Grenze laufen; Schwenken/Zoomen
  auf Deutschland begrenzt. Große Nachbarländer-Städte (Basel, Straßburg,
  Luxemburg, Innsbruck, Salzburg, Linz, Prag) tragen eine gedämpfte Label-Ebene
  (Koordinaten via Nominatim).
- **Ortsnamen:** eigene Label-Ebene (Top-100-Städte nach Stationsanzahl), navy mit
  weißem Halo; bei Zoom ≤ 8 werden overlap-frei nach Wichtigkeit platzziert
  (greedy declutter) plus gedämpfte Nachbarländer-Städte; ab Zoom 9 übernehmen
  die OSM-Namen.
- **Stationspunkte:** eingefärbt nach LQI-Klasse (grün → rot); Popup mit Werten,
  Index und Unvollständig-Flag.
- **Zeitsteuerung:** Slider über stündliche Frames des rollierenden Fensters,
  Wiedergabe 0,5 s/Frame; Daten-Auto-Refresh alle 5 Minuten.
- **Annahmen und Grenzen (offen kommuniziert):**
  - Werte des laufenden Jahres sind **vorläufig** (Qualitätssicherung im Folgejahr)
    und können Lücken enthalten.
  - Der UBA-Feed selbst wird stündlich, aber **mit Verzögerung von mehreren Stunden**
    aktualisiert (zum Jahreswechsel ~14–17 h beobachtet); das „Datenstand“-Badge
    in der Karte nennt Datum und Uhrzeit der letzten verfügbaren Stunde.
  - Auflösung ist **stündlich** — sub-stündliche Spitzen (einzelne Raketen-Volleys)
    sind nicht sichtbar; Feuerspitzen bauen sich über Stunden auf und sind daher
    stündlich gut abbildbar.
  - PM2,5 wird an ~340 der ~1 180 aktiven Stationen gemessen; flächendeckende
    Konzentration ist eine **Interpolation von Punktmessungen**, kein simuliertes
    physikalisches Konzentrationsfeld.

## 5. Elevator Pitch (für Vormerke)

> „Die Karte zeigt stündliche PM2,5- und PM10-Werte aller offiziellen Messnetze von Bund
> und Ländern über die UBA-Air-Data-API (Datenlizenz Deutschland Namensnennung 2.0).
> Ein lokales Skript zieht alle 15 Minuten die Daten und schreibt sie als statisches
> JSON; das Dichte-Overlay interpoliert die Punktmessungen als Heatmap, normiert auf
> 30/50 µg/m³, der Zeit-Slider schaltet stündlich durch die letzten drei Tage.
> Da die Rohwerte des laufenden Jahres vorläufig sind und der Feed stundenweise
> verzögert nachliefert, weist die Karte Stand und Alpha-Daten offen aus.“