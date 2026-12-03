// GPX と 基準geojson の読み込み
import { dist } from './geo.js';

function childText(el, name) {
  for (const c of el.children) {
    if (c.localName === name) return (c.textContent || '').trim();
  }
  return null;
}

// GPX を読み込む。trkpt を先頭から数えた通し番号（no、1から）を付ける。
// 戻り値: { pts: [{ no, lat, lon, time: Date|null, name }], P: Map(no → [lat, lon]) }
export function readGpx(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('GPXファイルを読み取れませんでした');
  const toPoint = (el) => {
    const t = childText(el, 'time');
    const time = t ? new Date(t) : null;
    return {
      lat: parseFloat(el.getAttribute('lat')),
      lon: parseFloat(el.getAttribute('lon')),
      time: time && !isNaN(time) ? time : null,
      name: childText(el, 'name') || null,
    };
  };
  const pts = [...doc.getElementsByTagNameNS('*', 'trkpt')].map(toPoint);
  pts.forEach((p, i) => { p.no = i + 1; });
  // wpt の名前は、時刻（なければ位置）が一番近い trkpt に付ける
  const allTimed = pts.length && pts.every((p) => p.time);
  for (const w of [...doc.getElementsByTagNameNS('*', 'wpt')].map(toPoint)) {
    if (!w.name || !pts.length) continue;
    let best = pts[0], bestD = Infinity;
    for (const p of pts) {
      const d = allTimed && w.time ? Math.abs(p.time - w.time) : dist([p.lat, p.lon], [w.lat, w.lon]);
      if (d < bestD) { bestD = d; best = p; }
    }
    best.name = best.name ? `${best.name} / ${w.name}` : w.name;
  }
  const P = new Map(pts.map((p) => [p.no, [p.lat, p.lon]]));
  return { pts, P };
}

// 基準geojson を読み込む
// 戻り値: { gps: Map(ID → [lat, lon]), routes: Map(ルートID → feature), byPair: Map('始点|終点' → ルートID) }
export function readBase(text) {
  const d = JSON.parse(text);
  if (!d || !Array.isArray(d.features)) throw new Error('geojson の形式ではありません');
  const gps = new Map(), routes = new Map(), byPair = new Map();
  for (const f of d.features) {
    const pr = f.properties || {};
    if (pr.type === 'ポイントGPS') {
      const c = f.geometry.coordinates;
      gps.set(pr.id, [c[1], c[0]]);
    } else if (pr.type === 'route') {
      routes.set(pr.id, f);
      byPair.set(`${pr.startPoint}|${pr.endPoint}`, pr.id);
    }
  }
  if (!gps.size || !routes.size) throw new Error('ポイントGPS とルートを含む geojson を選んでください');
  return { gps, routes, byPair };
}
