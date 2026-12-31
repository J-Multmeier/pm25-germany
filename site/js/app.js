'use strict';

// Feinstaub-Map Deutschland — static frontend.
// Data: site/data/{stations,history}.json written by ../refresh.py
// (UBA Air Data API v4, hourly, dl-de-by-2.0). No build step, no backend.
// Basemap: OpenStreetMap (no API key). Borders: Natural Earth via Highcharts mapdata.

const DATA = 'data/';
const REFRESH_MS = 5 * 60 * 1000; // re-check the static files every 5 min

const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const TILES_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>-Mitwirkende';

// Germany + small margin; the map is pinned to this box ("only Germany")
const DE_BOUNDS = L.latLngBounds([[46.4, 4.6], [55.9, 16.2]]);

// Severity scale in TotalEffects brand hues: cyan (clean) -> blue -> purple -> pink (loaded)
const GRADIENT = {
  0.00: '#12BDEB',
  0.35: '#648AF4',
  0.60: '#A54BE4',
  1.00: '#F34399',
};

const POLLUTANTS = {
  pm25: { label: 'PM2.5', max: 30, idx: 0 },
  pm10: { label: 'PM10', max: 50, idx: 1 },
};

// UBA air quality index classes (verified: 2 = mäßig, 3 = schlecht)
const LQI_CLASSES = [
  { name: 'sehr gut', color: '#22c55e' },
  { name: 'gut', color: '#84cc16' },
  { name: 'mäßig', color: '#eab308' },
  { name: 'schlecht', color: '#f97316' },
  { name: 'sehr schlecht', color: '#ef4444' },
];

const WEEKDAYS = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];

// Major cities of neighbouring countries (coordinates via Nominatim,
// 31.12.2026) — labelled muted so border regions keep continuous naming
// without implying German measuring stations there.
const FOREIGN_CITIES = [
  ['Basel', 47.5581, 7.5878],
  ['Straßburg', 48.5846, 7.7507],
  ['Luxemburg', 49.8159, 6.1297],
  ['Innsbruck', 47.2654, 11.3928],
  ['Salzburg', 47.7981, 13.0465],
  ['Linz', 48.3059, 14.2862],
  ['Prag', 50.0875, 14.4213],
];

let map, glowLayer, heatLayer, markerLayer, borderLayer = null;
let history = null;   // parsed history.json
let byCode = {};      // station code -> station record
let pollutant = 'pm25';
let frameIdx = 0;
let playing = false;
let playTimer = null;

const $ = (id) => document.getElementById(id);

function fmtHour(key) {
  // "2026-12-30 21:00:00" -> "Mi, 30.12.2026, 21–22 Uhr"
  const d = new Date(key.replace(' ', 'T'));
  if (isNaN(d)) return key;
  const p = (n) => String(n).padStart(2, '0');
  const end = (d.getHours() + 1) % 24;
  return `${WEEKDAYS[d.getDay()]}, ${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}, ` +
         `${p(d.getHours())}–${p(end)} Uhr`;
}

function gradientCss() {
  const stops = Object.keys(GRADIENT)
    .sort((a, b) => a - b)
    .map((k) => `${GRADIENT[k]} ${Math.round(k * 100)}%`)
    .join(', ');
  return `linear-gradient(90deg, ${stops})`;
}

function framePoints(i) {
  const f = history.frames[i];
  const p = POLLUTANTS[pollutant];
  const pts = [];
  for (const code in f.values) {
    const v = f.values[code]; // [pm25, pm10, lqi, inc]
    const conc = v[p.idx];
    if (conc == null) continue;
    const s = byCode[code];
    if (!s) continue;
    pts.push([s.lat, s.lon, Math.min(1, conc / p.max)]);
  }
  return pts;
}

function popupHtml(code, s, v) {
  const [pm25, pm10, lqi, inc] = v;
  const cls = lqi != null && LQI_CLASSES[lqi] ? LQI_CLASSES[lqi].name : '–';
  let html = `<strong>${s.name}</strong><br>` +
    `${s.city} · ${s.network_name || s.network} · ${s.type}<br>` +
    `PM2.5: ${pm25 != null ? pm25 + ' µg/m³' : '–'}<br>` +
    `PM10: ${pm10 != null ? pm10 + ' µg/m³' : '–'}<br>` +
    `Luftqualitätsindex: ${lqi != null ? lqi + ' (' + cls + ')' : '–'}`;
  if (inc) html += '<br><em>⚠ Wert als unvollständig gekennzeichnet</em>';
  return html;
}

function renderMarkers(i) {
  markerLayer.clearLayers();
  const f = history.frames[i];
  for (const code in f.values) {
    const v = f.values[code];
    const s = byCode[code];
    if (!s) continue;
    const lqi = v[2];
    const cls = lqi != null && LQI_CLASSES[lqi] ? LQI_CLASSES[lqi] : null;
    const m = L.circleMarker([s.lat, s.lon], {
      radius: 4,
      color: '#FFFFFF',
      weight: 1.5,
      fillColor: cls ? cls.color : '#6B7A99',
      fillOpacity: 0.95,
    });
    m.bindPopup(popupHtml(code, s, v));
    markerLayer.addLayer(m);
  }
}

function renderFrame(i) {
  if (!history || !history.frames.length) return;
  frameIdx = Math.max(0, Math.min(i, history.frames.length - 1));
  const pts = framePoints(frameIdx);
  heatLayer.setLatLngs(pts);
  glowLayer.setLatLngs(pts.map((p) => [p[0], p[1], p[2] * 0.4]));
  renderMarkers(frameIdx);
  $('slider').value = frameIdx;
  $('time-label').textContent = fmtHour(history.frames[frameIdx].hour);
}

function updateLegend() {
  const p = POLLUTANTS[pollutant];
  $('legend-grad').style.background = gradientCss();
  $('legend-mid').textContent = String(Math.round(p.max / 2));
  $('legend-max').textContent = `${p.max}+`;
  $('legend-title').textContent = `${p.label} in µg/m³`;
}

function fmtStamp(key) {
  // "2026-12-30 22:00:00" -> "30.12.2026, 22:00 Uhr"
  const d = new Date(key.replace(' ', 'T'));
  if (isNaN(d)) return key;
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}, ` +
         `${p(d.getHours())}:${p(d.getMinutes())} Uhr`;
}

function updateStand() {
  if (!history) return;
  const stamp = history.latest_end || history.latest_hour;
  $('stand-badge').textContent =
    'Datenstand: ' + (stamp ? fmtStamp(stamp) : '–');
}

function setPollutant(p) {
  pollutant = p;
  $('btn-pm25').classList.toggle('active', p === 'pm25');
  $('btn-pm10').classList.toggle('active', p === 'pm10');
  $('param-label').textContent = POLLUTANTS[p].label;
  updateLegend();
  renderFrame(frameIdx);
}

function setStationsVisible(on) {
  if (on) {
    if (!map.hasLayer(markerLayer)) markerLayer.addTo(map);
  } else if (map.hasLayer(markerLayer)) {
    map.removeLayer(markerLayer);
  }
  $('btn-st-ja').classList.toggle('active', on);
  $('btn-st-nein').classList.toggle('active', !on);
}

function setPlaying(on) {
  playing = on;
  $('btn-play').textContent = on ? '❚❚' : '▶';
  $('btn-play').title = on ? 'Pause' : 'Zeit abspielen';
  if (playTimer) { clearInterval(playTimer); playTimer = null; }
  if (on) {
    playTimer = setInterval(() => {
      if (!history || !history.frames.length) return;
      renderFrame((frameIdx + 1) % history.frames.length);
    }, 500);
  }
}

function showError(msg) {
  const div = document.createElement('div');
  div.className = 'error-banner';
  div.textContent = msg;
  document.body.appendChild(div);
}

// Germany outline + paper mask that hides everything outside the country
function loadGermany() {
  fetch('vendor/de-border.geo.json?v=2')
    .then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    })
    .then((gj) => {
      borderLayer = L.geoJSON(gj, {
        style: {
          color: '#17243B',
          weight: 1,
          opacity: 0.85,
          fillOpacity: 0,
          interactive: false,
        },
      }).addTo(map);

      map.fitBounds(borderLayer.getBounds().pad(0.04));
    })
    .catch(() => { /* borders are cosmetic; map still works without them */ });
}

// OSM's raster city labels get veiled by the density overlay and cut at the
// border, so the prominent station cities get their own crisp label layer
// (tooltips sit in the tooltip pane, above mask and heat canvases).
let cityTipLayer = null;
let cityTips = [];  // [{name, lat, lon, n}] sorted by station count (desc)

function buildCityTips() {
  const byCity = {};
  for (const code in byCode) {
    const s = byCode[code];
    if (!s.city) continue;
    const e = byCity[s.city] || (byCity[s.city] = { n: 0, lat: 0, lon: 0 });
    e.n += 1; e.lat += s.lat; e.lon += s.lon;
  }
  cityTips = Object.entries(byCity)
    .map(([name, e]) => ({ name, n: e.n, lat: e.lat / e.n, lon: e.lon / e.n }))
    .sort((a, b) => b.n - a.n)
    .slice(0, 100);
  for (const [name, lat, lon] of FOREIGN_CITIES) {
    cityTips.push({ name, n: 0, lat, lon, foreign: true });
  }
  cityTipLayer = L.layerGroup().addTo(map);
  map.on('zoomend', applyCityTipZoom);
  map.on('moveend', applyCityTipZoom);
  applyCityTipZoom();
}

// Greedy declutter: place labels in importance order and skip any that would
// collide with an already-placed one (pixel boxes, ~6.2px per character).
function applyCityTipZoom() {
  if (!cityTipLayer) return;
  cityTipLayer.clearLayers();
  if (map.getZoom() > 8) return;  // above this, OSM's own names take over
  const placed = [];
  for (const c of cityTips) {
    const pt = map.latLngToContainerPoint([c.lat, c.lon]);
    const w = c.name.length * 6.2 + 10;
    let clash = false;
    for (const p of placed) {
      if (Math.abs(pt.x - p.x) < (w + p.w) / 2 && Math.abs(pt.y - p.y) < 14) {
        clash = true;
        break;
      }
    }
    if (clash) continue;
    placed.push({ x: pt.x, y: pt.y, w });
    const m = L.marker([c.lat, c.lon], {
      interactive: false,
      zIndexOffset: 2000,
      icon: L.divIcon({ className: 'city-icon-hidden', iconSize: [0, 0] }),
    });
    m.bindTooltip(c.name, {
      permanent: true,
      direction: 'center',
      className: c.foreign ? 'city-tip city-tip--foreign' : 'city-tip',
      interactive: false,
      opacity: 1,
    });
    cityTipLayer.addLayer(m);
  }
}

// Heat halos must shrink at country zoom: hundreds of overlapping blurred
// blobs otherwise merge into a uniform wash that veils the basemap labels.
// (leaflet-heat accumulates per-point alpha; the gradient only colours RGB.)
function applyHeatScale() {
  const z = map.getZoom();
  const r = Math.round(Math.max(9, Math.min(34, 4 + (z - 4) * 5)));
  heatLayer.setOptions({ radius: r, blur: Math.round(r * 0.75) });
  glowLayer.setOptions({
    radius: Math.round(r * 1.9), blur: Math.round(r * 1.3),
  });
}

// At country zoom OSM's raster names are too small to read anyway: fade the
// basemap to pure texture so the curated navy labels carry the naming.
// Zoom >= 9 restores the basemap (OSM names are legible there).
function applyTileContrast() {
  const el = document.querySelector('.leaflet-tile-pane');
  if (!el) return;
  el.style.filter = map.getZoom() <= 8
    ? 'grayscale(1) opacity(0.55)'
    : 'grayscale(1)';
}

async function loadJson(name) {
  const r = await fetch(DATA + name + '?_=' + Date.now(), { cache: 'no-store' });
  if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`);
  return r.json();
}

function applyData(sh, st, { keepHour = true } = {}) {
  const prevHour = keepHour && history && history.frames.length
    ? history.frames[frameIdx].hour : null;

  history = sh;
  byCode = {};
  for (const s of st.stations) byCode[s.code] = s;
  if (!cityTipLayer) buildCityTips();

  $('slider').max = String(history.frames.length - 1);

  let idx = history.frames.length - 1; // default: newest frame
  if (prevHour) {
    const found = history.frames.findIndex((f) => f.hour === prevHour);
    if (found >= 0) idx = found;
  }
  updateStand();
  updateLegend();
  renderFrame(idx);
}

async function loadAll(initial) {
  try {
    const [sh, st] = await Promise.all([loadJson('history.json'), loadJson('stations.json')]);
    if (!sh.frames || !sh.frames.length) {
      if (initial) showError('Noch keine Messdaten vorhanden – nächster Lauf des Aktualisierungsskripts folgt.');
      return;
    }
    applyData(sh, st, { keepHour: !initial });
    if (initial) document.querySelectorAll('.error-banner').forEach((e) => e.remove());
  } catch (e) {
    if (initial) {
      showError('Daten konnten nicht geladen werden (' + e.message + '). ' +
        'Die Seite muss über http:// ausgeliefert werden, z. B. «python3 -m http.server» im Ordner site/.');
    }
  }
}

function init() {
  map = L.map('map', {
    center: [51.2, 10.4],
    zoom: 6,
    minZoom: 5,
    maxZoom: 13,
    maxBounds: DE_BOUNDS,
    maxBoundsViscosity: 1.0,
  });

  L.tileLayer(TILES, { attribution: TILES_ATTR, maxZoom: 19 }).addTo(map);

  // stacking order: ambient glow -> density -> station markers -> border on top
  glowLayer = L.heatLayer([], {
    radius: 26, blur: 19, max: 1.0, maxZoom: 18, gradient: GRADIENT,
  }).addTo(map);
  heatLayer = L.heatLayer([], {
    radius: 14, blur: 10, max: 1.0, maxZoom: 18, gradient: GRADIENT,
  }).addTo(map);
  markerLayer = L.layerGroup().addTo(map);
  applyHeatScale();
  applyTileContrast();
  map.on('zoomend', applyHeatScale);
  map.on('zoomend', applyTileContrast);

  loadGermany();

  $('btn-pm25').addEventListener('click', () => setPollutant('pm25'));
  $('btn-pm10').addEventListener('click', () => setPollutant('pm10'));
  $('btn-st-ja').addEventListener('click', () => setStationsVisible(true));
  $('btn-st-nein').addEventListener('click', () => setStationsVisible(false));
  $('btn-play').addEventListener('click', () => setPlaying(!playing));
  $('slider').addEventListener('input', (ev) => {
    setPlaying(false);
    renderFrame(parseInt(ev.target.value, 10));
  });

  updateLegend();
  loadAll(true);
  setInterval(() => loadAll(false), REFRESH_MS);
}

document.addEventListener('DOMContentLoaded', init);