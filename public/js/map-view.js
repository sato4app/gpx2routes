// 地図の表示（Leaflet・国土地理院タイル）
// 重なり順: GPXの軌跡 → ルート → 選んだルート → GPXの点（ここまで1枚の canvas） → 既存ポイント

const ATTR = '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener">国土地理院</a>';
const TILES = [
  ['標準地図', 'https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png'],
  ['淡色地図', 'https://cyberjapandata.gsi.go.jp/xyz/pale/{z}/{x}/{y}.png'],
  ['写真', 'https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/{z}/{x}/{y}.jpg'],
];
const CENTER = [34.853667, 135.472041]; // 箕面大滝

export const COLORS = {
  todo: '#e8710a',  // 未判断
  ok: '#1e8e3e',    // OK
  ng: '#80868b',    // NG
  sel: '#d93025',   // 選んだルート
  old: '#1a73e8',   // 既存ルート
  track: '#9aa0a6', // GPXの軌跡
};
const STATUS_COLOR = { '未判断': COLORS.todo, 'OK': COLORS.ok, 'NG': COLORS.ng };

export class MapView {
  // handlers: { onPointsClick(近くの点の番号[近い順], クリックしたルートID または null) }
  constructor(el, handlers) {
    this.h = handlers;
    const map = L.map(el, { zoomControl: true }).setView(CENTER, 14);
    this.map = map;
    const bases = {};
    TILES.forEach(([label, url], i) => {
      bases[label] = L.tileLayer(url, { attribution: ATTR, maxZoom: 20, maxNativeZoom: 18 });
      if (i === 0) bases[label].addTo(map);
    });
    // canvas を重ねると上の canvas がクリックを受け止めて下に届かないため、
    // ルート・選んだルート・GPXの点は1枚の canvas に描く（重なり順は描いた順）。
    // 既存ポイントはクリックしないので、別の面に置いてクリックを素通りさせる。
    map.createPane('main').style.zIndex = 410;
    const gpsPane = map.createPane('gps');
    gpsPane.style.zIndex = 440;
    gpsPane.style.pointerEvents = 'none';
    const main = L.canvas({ pane: 'main', tolerance: 4 });
    this.r = { routes: main, sel: main, pts: main, gps: L.canvas({ pane: 'gps' }) };
    this.g = {
      track: L.layerGroup().addTo(map),
      routes: L.layerGroup().addTo(map),
      sel: L.layerGroup().addTo(map),
      pts: L.layerGroup().addTo(map),
      gps: L.layerGroup().addTo(map),
    };
    L.control.layers(bases, {
      'GPXの軌跡': this.g.track, 'ルート': this.g.routes, 'GPXの点（番号）': this.g.pts, '既存ポイント': this.g.gps,
    }, { position: 'topright' }).addTo(map);
    L.control.scale({ imperial: false, position: 'bottomright' }).addTo(map);
    // 地図をクリックしたら、近く（18ピクセル以内）のGPXの点を全部渡す。
    // 往復した道では点が重なるので、どれを使うかは app.js が区間の番号から決める
    map.on('click', (e) => this.h.onPointsClick(this.pointsNear(e.latlng, 18), null));
  }

  // 近くのGPXの点の番号（近い順）
  pointsNear(latlng, maxPx) {
    if (!this.pts) return [];
    const c = this.map.latLngToContainerPoint(latlng);
    return this.pts
      .map((p) => ({ no: p.no, d: c.distanceTo(this.map.latLngToContainerPoint([p.lat, p.lon])) }))
      .filter((x) => x.d <= maxPx)
      .sort((a, b) => a.d - b.d)
      .map((x) => x.no);
  }

  setPicking(on) {
    this.map.getContainer().classList.toggle('picking', on);
  }

  // ana: analyze() の結果 / gpx: 読み込んだGPX / gps: 既存ポイント / selected: 選んでいるルートID
  render({ ana, gpx, gps, selected }) {
    Object.values(this.g).forEach((g) => g.clearLayers());
    this.pts = gpx?.pts || null;
    if (!gpx) return;
    const { pts, P } = gpx;
    L.polyline(pts.map((p) => [p.lat, p.lon]), { color: COLORS.track, weight: 2, opacity: 0.7, interactive: false, renderer: this.r.routes })
      .addTo(this.g.track);

    const sel = ana?.routes.find((r) => r.rid === selected) || null;
    // ルート（選んでいないもの）
    for (const r of ana?.routes || []) {
      if (r === sel) continue;
      const line = L.polyline(r.newLine, {
        color: STATUS_COLOR[r.st.status], weight: 4, opacity: 0.85, renderer: this.r.routes,
        dashArray: r.st.status === 'NG' ? '4 6' : null,
      }).addTo(this.g.routes);
      line.bindTooltip(`${r.sId} → ${r.eId}（${r.st.status}）`, { sticky: true });
      line.on('click', (e) => {
        L.DomEvent.stopPropagation(e);
        this.h.onPointsClick(this.pointsNear(e.latlng, 18), r.rid);
      });
    }
    // 選んだルート：既存（青の点線）と新（赤）
    if (sel) {
      L.polyline(sel.oldLine, { color: COLORS.old, weight: 5, opacity: 0.8, dashArray: '8 8', interactive: false, renderer: this.r.sel })
        .addTo(this.g.sel);
      L.polyline(sel.newLine, { color: COLORS.sel, weight: 6, opacity: 0.85, interactive: false, renderer: this.r.sel })
        .addTo(this.g.sel);
    }

    // GPXの点
    const inRange = sel ? new Set(sel.nos) : null;
    const kept = sel ? new Set(sel.kept) : null;
    const excl = sel ? sel.st.exclude : null;
    const rangeEnds = sel ? new Set([sel.nos[0], sel.nos[sel.nos.length - 1]]) : null;
    const markByNo = new Map((ana?.marks || []).filter((m) => !m.virtual).map((m) => [m.no, m]));
    for (const p of pts) {
      const ll = P.get(p.no);
      const mark = markByNo.get(p.no);
      let style;
      if (sel && excl.has(p.no)) style = { radius: 5, color: '#000', fillColor: '#000', fillOpacity: 0.9, weight: 1 };
      else if (sel && kept.has(p.no)) style = { radius: 4, color: '#a33', fillColor: '#ff9c33', fillOpacity: 1, weight: 1 };
      else if (sel && inRange.has(p.no)) style = { radius: 4, color: '#555', fillColor: '#fff', fillOpacity: 1, weight: 1.5 };
      else style = { radius: 3, color: '#777', fillColor: '#bbb', fillOpacity: 0.6, weight: 1 };
      if (sel && rangeEnds.has(p.no)) style = { ...style, radius: 7, color: COLORS.sel, weight: 3 };
      if (mark) style = { ...style, radius: Math.max(style.radius, 6), color: '#c5221f', weight: 2 };
      const cm = L.circleMarker(ll, { ...style, renderer: this.r.pts });
      const t = p.time ? p.time.toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false }) : '';
      if (mark) {
        cm.bindTooltip(`#${p.no} ${escapeHtml(p.name)}`, { permanent: true, direction: 'right', className: 'lbl mark' });
      } else {
        cm.bindTooltip(`#${p.no} ${t}`, { direction: 'top' });
      }
      cm.on('click', (e) => {
        L.DomEvent.stopPropagation(e);
        this.h.onPointsClick(this.pointsNear(e.latlng, 18), null);
      });
      cm.addTo(this.g.pts);
    }

    // 既存ポイント（GPXの範囲の近くだけ）
    const lats = pts.map((p) => p.lat), lons = pts.map((p) => p.lon);
    const pad = 0.003;
    const [la0, la1, lo0, lo1] = [Math.min(...lats) - pad, Math.max(...lats) + pad, Math.min(...lons) - pad, Math.max(...lons) + pad];
    for (const [id, [la, lo]] of gps || []) {
      if (la < la0 || la > la1 || lo < lo0 || lo > lo1) continue;
      const hot = sel && (id === sel.sId || id === sel.eId);
      L.circleMarker([la, lo], {
        radius: hot ? 8 : 5, color: '#000', fillColor: hot ? '#ffd400' : '#fff59d', fillOpacity: 1, weight: 2,
        interactive: false, renderer: this.r.gps,
      }).bindTooltip(id, { permanent: true, direction: 'left', className: hot ? 'lbl gps hot' : 'lbl gps' }).addTo(this.g.gps);
    }
  }

  fitTrack(gpx) {
    if (gpx?.pts.length) this.map.fitBounds(L.latLngBounds(gpx.pts.map((p) => [p.lat, p.lon])), { padding: [20, 20], animate: false });
  }

  fitRoute(r) {
    if (r) this.map.fitBounds(L.latLngBounds([...r.newLine, ...r.oldLine]), { padding: [40, 40], maxZoom: 18, animate: false });
  }

  invalidate() {
    this.map.invalidateSize();
  }
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
