# Feinstaub-Karte Deutschland

Static dashboard showing hourly PM2.5 / PM10 measurements from Germany's official
air-quality monitoring networks as a density overlay on a map, with a time slider.

- **Live site:** GitHub Pages (deployed hourly by GitHub Actions from `site/`)
- **Data:** [UBA Air Data API v4](https://luftdaten.umweltbundesamt.de/api/air-data/v4)
  (public, no key) — *Umweltbundesamt mit Daten der Messnetze der Länder und des
  Bundes*, Lizenz: [Datenlizenz Deutschland – Namensnennung – 2.0](https://www.govdata.de/dl-de/by-2-0)
- **Borders:** Natural Earth (public domain) · **Basemap:** © OpenStreetMap contributors
- **Pipeline:** a local LaunchAgent refreshes every 15 min (dev copy); GitHub Actions
  refreshes hourly in the cloud and deploys to Pages. `pm_stations.json` pins the
  PM-measuring stations so cloud runs stay incremental (~370 requests/run).
- **Methodology:** see [`METHODOLOGY.md`](METHODOLOGY.md) for sources, processing,
  visualization assumptions and limitations (provisional values, feed lag, hourly
  resolution).
