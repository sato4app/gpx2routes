// GPX2Routes: 画面全体の制御
// 流れ: 基準geojson と GPX を読み込む → ルートごとに地図を見て OK / NG・調整 → 保存（geojson と 判断ファイル）
import { readGpx, readBase } from './readers.js';
import {
  analyze, DEFAULT_GLOBAL, GLOBAL_LABELS, STATUS, JOIN, nearestIds, timeStr, fmtNos, isIdLike,
} from './analyzer.js';
import { MapView, escapeHtml as esc } from './map-view.js';
import * as files from './files.js';

const $ = (id) => document.getElementById(id);

const state = {
  base: null, baseName: '',
  gpx: null, gpxName: '',
  dir: null,          // GPXのフォルダ（フォルダを開いたときだけ）
  dec: null,          // 判断
  ana: null,          // 解析結果
  selected: null,     // 選んでいるルートID
  mode: 'exclude',    // 地図の点をクリックしたとき: exclude（除外の切替） / rangeStart / rangeEnd
  dirty: false,
  savedOnce: false,
  open: { warns: true, marks: false, unused: true, global: false },
};

let mapView;

// ===== 判断 =====
function newDecision() {
  return { global: { ...DEFAULT_GLOBAL }, renames: {}, routes: {} };
}

function rd(rid) {
  state.dec.routes[rid] ??= {};
  return state.dec.routes[rid];
}

function changed() {
  state.dirty = true;
  update();
}

const stem = () => state.gpxName.replace(/\.gpx$/i, '');
const decisionName = () => `${stem()}-判断.json`;
const outName = () => `${stem()}.geojson`;

function decisionToSave() {
  const routes = {};
  for (const [rid, s] of Object.entries(state.dec.routes)) {
    const c = {};
    for (const [k, v] of Object.entries(s)) {
      if (v == null || (Array.isArray(v) && !v.length)) continue;
      c[k] = v;
    }
    if (Object.keys(c).length) routes[rid] = c;
  }
  return {
    app: 'gpx2routes', version: 1, savedAt: new Date().toISOString(),
    gpx: state.gpxName, pointCount: state.gpx.pts.length, base: state.baseName,
    global: state.dec.global, renames: state.dec.renames, routes,
  };
}

function applyDecision(obj, { ask = true } = {}) {
  if (!obj || obj.app !== 'gpx2routes') throw new Error('gpx2routes の判断ファイルではありません');
  if (ask && (obj.gpx !== state.gpxName || obj.pointCount !== state.gpx.pts.length)) {
    if (!confirm(`この判断ファイルは「${obj.gpx}」（${obj.pointCount}点）のものです。\n今のGPX「${state.gpxName}」（${state.gpx.pts.length}点）に読み込みますか？`)) return false;
  }
  state.dec = {
    global: { ...DEFAULT_GLOBAL, ...(obj.global || {}) },
    renames: obj.renames || {},
    routes: obj.routes || {},
  };
  if (obj.base && state.baseName && obj.base !== state.baseName) {
    toast(`判断ファイルは基準「${obj.base}」で作られています（今は「${state.baseName}」）`, 6000);
  }
  return true;
}

// ===== 読み込み =====
async function setBase(text, name, remember = true) {
  try {
    state.base = readBase(text);
    state.baseName = name;
    if (remember) await files.saveSetting('base', { name, text });
    update();
    if (remember) toast(`基準geojson「${name}」を読み込みました（次からは自動で読み込みます）`);
  } catch (e) {
    alert(`基準geojsonを読み込めませんでした: ${e.message}`);
  }
}

function confirmDiscard() {
  return !state.dirty || confirm('保存していない判断があります。破棄して別のGPXを開きますか？');
}

function loadGpx(text, name, dir = null, decisionText = null) {
  let gpx;
  try {
    gpx = readGpx(text);
    if (!gpx.pts.length) throw new Error('軌跡の点がありません');
  } catch (e) {
    alert(`GPXを読み込めませんでした: ${e.message}`);
    return;
  }
  state.gpx = gpx;
  state.gpxName = name;
  state.dir = dir;
  state.dec = newDecision();
  state.selected = null;
  state.mode = 'exclude';
  state.dirty = false;
  state.savedOnce = false;
  let resumed = false;
  if (decisionText) {
    try {
      resumed = applyDecision(JSON.parse(decisionText), { ask: true });
    } catch (e) {
      alert(`判断ファイル「${decisionName()}」を読み込めませんでした: ${e.message}`);
    }
  }
  update();
  mapView.fitTrack(gpx);
  if (resumed) toast(`判断ファイル「${decisionName()}」を読み込みました。続きから判断できます`, 5000);
  selectNextTodo(true);
}

async function openFolder(dir) {
  if (!confirmDiscard()) return;
  dir ??= await files.pickFolder();
  if (!dir) return;
  const gpxs = await files.listGpx(dir);
  if (!gpxs.length) {
    alert(`フォルダ「${dir.name}」に GPX ファイルがありません`);
    return;
  }
  const h = gpxs.length === 1 ? gpxs[0] : await chooseGpx(gpxs);
  if (!h) return;
  const text = await (await h.getFile()).text();
  const s = h.name.replace(/\.gpx$/i, '');
  const decText = await files.readFromFolder(dir, `${s}-判断.json`);
  loadGpx(text, h.name, dir, decText);
}

function chooseGpx(handles) {
  return new Promise((resolve) => {
    const dlg = $('gpxDialog');
    const box = $('gpxChoices');
    box.innerHTML = '';
    handles.forEach((h, i) => {
      const b = document.createElement('button');
      b.className = 'btn';
      b.value = String(i);
      b.textContent = h.name;
      box.append(b);
    });
    dlg.onclose = () => resolve(dlg.returnValue === '' ? null : handles[+dlg.returnValue]);
    dlg.returnValue = '';
    dlg.showModal();
  });
}

// 読み込んだ基準geojson を消す。自動読み込みも解除する（残すと、開き直したときにまた読み込まれてしまうため）
// GPX と判断はそのまま残すので、別の基準geojson を読み込めば判断の続きができる
async function clearBase() {
  if (!confirm(`基準geojson「${state.baseName}」をクリアしますか？\n次からの自動読み込みも解除されます。`)) return;
  state.base = null;
  state.baseName = '';
  setMode('exclude', false);
  await files.removeSetting('base');
  update();
  toast('基準geojson をクリアしました');
}

// ===== 保存 =====
async function save() {
  if (!state.ana) return;
  const routes = state.ana.routes;
  const ok = routes.filter((r) => r.st.status === STATUS.ok);
  const todo = routes.filter((r) => r.st.status === STATUS.todo).length;
  if (!ok.length) {
    if (!confirm('OK のルートがまだありません。判断ファイルだけを保存しますか？')) return;
  } else if (todo && !confirm(`未判断のルートが ${todo} 本あります。\nOK の ${ok.length} 本だけで geojson を保存しますか？（判断ファイルには未判断のまま残ります）`)) {
    return;
  }
  const out = [];
  if (ok.length) {
    out.push([outName(), JSON.stringify({ type: 'FeatureCollection', features: ok.map((r) => r.feature) }, null, 2)]);
  }
  out.push([decisionName(), JSON.stringify(decisionToSave(), null, 2)]);

  if (state.dir) {
    try {
      if (!(await files.ensureWritable(state.dir))) {
        alert('フォルダへの書き込みが許可されませんでした。もう一度「保存」を押してください');
        return;
      }
      if (ok.length && !state.savedOnce && (await files.existsInFolder(state.dir, outName()))) {
        if (!confirm(`フォルダ「${state.dir.name}」の「${outName()}」を上書きします。よろしいですか？`)) return;
      }
      for (const [name, text] of out) await files.writeToFolder(state.dir, name, text);
      toast(`フォルダ「${state.dir.name}」に保存しました: ${out.map(([n]) => n).join('、')}`, 5000);
    } catch (e) {
      alert(`保存できませんでした: ${e.message}`);
      return;
    }
  } else {
    for (const [name, text] of out) files.download(name, text);
    toast(`ダウンロードしました: ${out.map(([n]) => n).join('、')}`, 5000);
  }
  state.dirty = false;
  state.savedOnce = true;
  renderHeader();
}

// ===== 操作 =====
function selectRoute(rid, { fit = true } = {}) {
  state.selected = rid;
  setMode('exclude', false);
  update();
  if (fit) mapView.fitRoute(state.ana?.routes.find((r) => r.rid === rid));
  const card = document.querySelector(`.route-card[data-rid="${CSS.escape(rid)}"]`);
  card?.scrollIntoView({ block: 'nearest' });
}

function selectNextTodo(fromStart = false) {
  const list = state.ana?.routes || [];
  if (!list.length) return;
  const cur = fromStart ? -1 : list.findIndex((r) => r.rid === state.selected);
  for (let k = 1; k <= list.length; k++) {
    const r = list[(cur + k + list.length) % list.length];
    if (r.st.status === STATUS.todo) {
      selectRoute(r.rid);
      return;
    }
  }
  if (fromStart) selectRoute(list[0].rid);
  else toast('すべてのルートを判断しました。「保存」を押してください');
}

function moveSelection(step) {
  const list = state.ana?.routes || [];
  if (!list.length) return;
  const cur = list.findIndex((r) => r.rid === state.selected);
  const next = list[(cur + step + list.length) % list.length];
  selectRoute(next.rid);
}

function setStatus(rid, status) {
  rd(rid).status = status;
  state.dirty = true;
  update();
  if (status !== STATUS.todo) selectNextTodo();
}

function setMode(mode, rerender = true) {
  state.mode = mode;
  const picking = mode !== 'exclude';
  mapView.setPicking(picking);
  const banner = $('pickBanner');
  banner.hidden = !picking;
  banner.textContent = mode === 'rangeStart'
    ? '地図で区間の「始め」の点をクリックしてください（Esc でやめる）'
    : '地図で区間の「終わり」の点をクリックしてください（Esc でやめる）';
  if (rerender) renderPanel();
}

// 地図のクリック: cands は近くのGPXの点の番号（近い順）、lineRid はクリックしたルート（線の上なら）
// 往復した道では別の時間の点が重なるので、区間の番号に近い点を選ぶ
function onPointsClick(cands, lineRid) {
  const r = state.ana?.routes.find((x) => x.rid === state.selected);
  if (!r) {
    if (lineRid) selectRoute(lineRid, { fit: false });
    return;
  }
  const s = rd(r.rid);
  let a = r.nos[0], b = r.nos[r.nos.length - 1];
  if (state.mode === 'rangeStart' || state.mode === 'rangeEnd') {
    if (!cands.length) return;
    const ref = state.mode === 'rangeStart' ? a : b;
    const no = cands.reduce((m, n) => (Math.abs(n - ref) < Math.abs(m - ref) ? n : m), cands[0]);
    if (state.mode === 'rangeStart') a = no; else b = no;
    s.range = a <= b ? [a, b] : [b, a];
    setMode('exclude', false);
    changed();
    return;
  }
  const no = cands.find((n) => n >= a && n <= b);
  if (no == null) {
    if (lineRid && lineRid !== r.rid) selectRoute(lineRid, { fit: false });
    else if (cands.length) toast(`#${cands[0]} はこのルートの区間（#${a}〜#${b}）の外です`);
    return;
  }
  const ex = new Set(s.exclude || []);
  if (ex.has(no)) ex.delete(no); else ex.add(no);
  s.exclude = [...ex].sort((x, y) => x - y);
  changed();
}

// ===== 描画 =====
function update() {
  state.ana = state.base && state.gpx ? analyze(state.base, state.gpx, state.dec) : null;
  if (state.selected && !state.ana?.routes.some((r) => r.rid === state.selected)) state.selected = null;
  mapView.render({ ana: state.ana, gpx: state.gpx, gps: state.base?.gps, selected: state.selected });
  renderHeader();
  renderPanel();
}

function renderHeader() {
  $('baseName').textContent = state.baseName || '未選択';
  $('gpxName').textContent = state.gpxName
    ? `${state.gpxName}${state.dir ? `（フォルダ「${state.dir.name}」へ保存）` : '（ダウンロードで保存）'}`
    : '未選択';
  $('btnSave').disabled = !state.ana;
  $('btnDecision').disabled = !state.gpx;
  $('btnBaseClear').disabled = !state.base;
  $('dirtyMark').hidden = !state.dirty;
}

function renderPanel() {
  const panel = $('panel');
  const scroll = panel.scrollTop;
  panel.innerHTML = state.ana ? panelHtml() : startHtml();
  panel.scrollTop = scroll;
}

function startHtml() {
  const step = (done, n, text) => `<li class="${done ? 'done' : ''}"><span class="num">${done ? '✓' : n}</span>${text}</li>`;
  return `
    <section class="sec">
      <h2>はじめに</h2>
      <ol class="steps">
        ${step(!!state.base, 1, '上の「基準geojson」の「読み込む」で、置き換え元の geojson（MapGPS-…geojson）を選びます。<br><small>一度選べば、次からは自動で読み込みます。</small>')}
        ${step(!!state.gpx, 2, `${files.canUseFolder ? '「フォルダを開く」で、GPXのあるフォルダを選びます。<br><small>判断ファイルがあれば続きから始め、保存もそのフォルダへ直接行います。</small>' : '「ファイルを選ぶ」で GPX を選びます。'}`)}
        ${step(false, 3, '右の一覧でルートを選び、地図を見て <b>OK</b> か <b>NG</b> を押します。必要なら区間・除外する点・つなぎ方を調整します。')}
        ${step(false, 4, '「保存」で、OK のルートの geojson と、判断ファイル（…-判断.json）を保存します。')}
      </ol>
      <p class="muted">ファイルはこの画面にドラッグ＆ドロップしても開けます。</p>
    </section>`;
}

function panelHtml() {
  const { routes, warns, marks, unused } = state.ana;
  const cnt = (s) => routes.filter((r) => r.st.status === s).length;
  const [nOk, nNg, nTodo] = [cnt(STATUS.ok), cnt(STATUS.ng), cnt(STATUS.todo)];
  return `
    <section class="sec progress">
      <div class="counts">
        <span class="badge ok">OK ${nOk}</span>
        <span class="badge ng">NG ${nNg}</span>
        <span class="badge todo">未判断 ${nTodo}</span>
        <span class="muted">／ ${routes.length} 本</span>
      </div>
      <div class="bar"><i class="ok" style="width:${(nOk / routes.length) * 100 || 0}%"></i><i class="ng" style="width:${(nNg / routes.length) * 100 || 0}%"></i></div>
      <p class="keys muted">キー操作: <kbd>O</kbd> OK ／ <kbd>N</kbd> NG ／ <kbd>U</kbd> 未判断に戻す ／ <kbd>↑</kbd><kbd>↓</kbd> ルートの移動 ／ <kbd>Esc</kbd> 点選びをやめる</p>
    </section>
    ${warns.length ? `
    <details class="sec" data-open="warns" ${state.open.warns ? 'open' : ''}>
      <summary>確認してほしいこと <span class="count">${warns.length}</span></summary>
      <ul class="warn-list">${warns.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>
    </details>` : ''}
    <section class="sec">
      <h2>ルート</h2>
      ${routes.length ? routes.map(routeCardHtml).join('') : '<p class="muted">当てはまる既存ルートがありません。印の読み替えや、下の「使わなかった区間」を確認してください。</p>'}
    </section>
    ${unused.length ? `
    <details class="sec" data-open="unused" ${state.open.unused ? 'open' : ''}>
      <summary>使わなかった区間 <span class="count">${unused.length}</span></summary>
      ${unused.map(unusedHtml).join('')}
    </details>` : ''}
    <details class="sec" data-open="marks" ${state.open.marks ? 'open' : ''}>
      <summary>GPXの印 <span class="count">${marks.length}</span></summary>
      <p class="muted small">IDとして使う印は、区間の区切りになります。読み替えやメモ扱いはここで選べます。</p>
      <table class="marks">${marks.map(markRowHtml).join('')}</table>
    </details>
    <details class="sec" data-open="global" ${state.open.global ? 'open' : ''}>
      <summary>全体の設定</summary>
      ${Object.entries(GLOBAL_LABELS).map(([k, [label, desc]]) => `
        <label class="grow" title="${esc(desc)}">
          <span>${esc(label)}</span>
          <input type="number" min="0" step="1" value="${state.dec.global[k]}" data-global="${k}"> m
        </label>
        <p class="muted small">${esc(desc)}</p>`).join('')}
      <button type="button" class="btn btn-small" data-action="global-reset">既定値に戻す</button>
    </details>`;
}

const STATUS_CLASS = { [STATUS.ok]: 'ok', [STATUS.ng]: 'ng', [STATUS.todo]: 'todo' };

function routeCardHtml(r) {
  const sel = r.rid === state.selected;
  const cls = STATUS_CLASS[r.st.status];
  const head = `
    <div class="rc-head" data-action="select">
      <span class="badge ${cls}">${r.st.status}</span>
      <span class="rc-title">${esc(r.sId)} <span class="arrow">—</span> ${esc(r.eId)}</span>
      ${r.warns.length ? `<span class="warn-dot" title="${esc(r.warns.join('\n'))}">!</span>` : ''}
      ${r.rangeUser || !r.auto ? '<span class="tag">区間指定</span>' : ''}
    </div>`;
  if (!sel) return `<div class="route-card ${cls}" data-rid="${esc(r.rid)}">${head}</div>`;
  const s = state.dec.routes[r.rid] || {};
  const g = state.ana.global;
  const joinSel = (field, val) => `
    <select data-field="${field}">
      ${[JOIN.line, JOIN.old].map((v) => `<option ${v === val ? 'selected' : ''}>${v}</option>`).join('')}
    </select>`;
  return `
  <div class="route-card ${cls} selected" data-rid="${esc(r.rid)}">
    ${head}
    <div class="rc-body">
      <div class="rc-id muted small">${esc(r.rid)} ／ 歩いた区間 ${esc(r.origin)}${r.rev ? '（逆向きに歩いた）' : ''}</div>
      <div class="rc-buttons">
        <button type="button" class="btn btn-ok" data-action="ok">OK <kbd>O</kbd></button>
        <button type="button" class="btn btn-ng" data-action="ng">NG <kbd>N</kbd></button>
        ${r.st.status !== STATUS.todo ? '<button type="button" class="btn btn-small" data-action="todo">未判断に戻す</button>' : ''}
      </div>
      <div data-live="stat">${statHtml(r)}</div>
      <div data-live="warns">${warnsHtml(r)}</div>

      <div class="rc-adjust">
        <div class="row">
          <span class="row-label">区間</span>
          <b>#${r.nos[0]}〜#${r.nos[r.nos.length - 1]}</b>
          <button type="button" class="btn btn-small ${state.mode === 'rangeStart' ? 'active' : ''}" data-action="pick-start">始めを地図で選ぶ</button>
          <button type="button" class="btn btn-small ${state.mode === 'rangeEnd' ? 'active' : ''}" data-action="pick-end">終わりを地図で選ぶ</button>
          ${s.range && r.auto ? '<button type="button" class="btn btn-small" data-action="range-auto">自動に戻す</button>' : ''}
          ${!r.auto ? '<button type="button" class="btn btn-small" data-action="route-remove">このルートを外す</button>' : ''}
        </div>
        <div class="row">
          <span class="row-label">除外</span>
          <span>${r.st.exclude.size ? `<b>${fmtNos([...r.st.exclude])}</b>` : '<span class="muted">なし</span>'}</span>
          ${r.st.exclude.size ? '<button type="button" class="btn btn-small" data-action="exclude-clear">すべて戻す</button>' : ''}
          <div class="muted small full">地図の点をクリックすると、除外する／戻すが切り替わります（黒い点が除外）。</div>
        </div>
        <div class="row">
          <span class="row-label">寄り道の距離</span>
          <input type="range" min="0" max="40" step="1" value="${r.st.loopM}" data-field="loopM">
          <output data-live="loopM">${r.st.loopM}m</output>
          ${r.st.loopUser ? `<button type="button" class="btn btn-small" data-action="loop-reset">全体の値（${g.loopM}m）に戻す</button>` : ''}
          <div class="muted small full">一度通った場所にこの距離以内で戻ったら、その間を外します。ジグザグの角が削られるときは小さく、0 で外しません。</div>
        </div>
        <div class="row">
          <label><input type="checkbox" data-field="cutEnds" ${r.st.cutEnds ? 'checked' : ''}> 端点付近の寄り道・行き過ぎを切る</label>
        </div>
        <div class="row">
          <span class="row-label">${esc(r.sId)}側</span>${joinSel('joinStart', r.st.joinStart)}
          <span class="row-label">${esc(r.eId)}側</span>${joinSel('joinEnd', r.st.joinEnd)}
          <div class="muted small full">端点までを直線でつなぐか、既存ルートの線を足してつなぐかを選びます。</div>
        </div>
      </div>
      <div data-live="removed">${removedHtml(r)}</div>
      <div class="legend small">
        <span><i class="ln sel"></i>新ルート</span><span><i class="ln old"></i>既存ルート</span>
        <span><i class="pt used"></i>使う点</span><span><i class="pt drop"></i>自動で外した点</span><span><i class="pt excl"></i>除外した点</span>
      </div>
    </div>
  </div>`;
}

function statHtml(r) {
  const s = r.stat;
  const f = (x) => x.toFixed(0);
  return `
    <table class="stat">
      <tr><th></th><th>新</th><th>既存</th></tr>
      <tr><td>点数</td><td>${s.count}</td><td>${s.oldCount}</td></tr>
      <tr><td>長さ</td><td>${f(s.len)}m</td><td>${f(s.oldLen)}m</td></tr>
      <tr><td>既存とのずれ</td><td colspan="2">平均 ${f(s.devAvg)}m ／ 最大 ${f(s.devMax)}m</td></tr>
      <tr><td>端点とのすき間</td><td colspan="2">${esc(r.sId)}側 ${f(s.gapStart)}m ／ ${esc(r.eId)}側 ${f(s.gapEnd)}m</td></tr>
    </table>`;
}

function warnsHtml(r) {
  return r.warns.length ? `<ul class="warn-list">${r.warns.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : '';
}

function removedHtml(r) {
  if (!r.removed.length) return '';
  return `
    <details class="removed">
      <summary>自動で外した点（${r.removed.length}か所）</summary>
      <ul>${r.removed.map(([a, b, why]) => `<li>#${a}${a === b ? '' : `〜#${b}`}（${esc(why)}）</li>`).join('')}</ul>
    </details>`;
}

function unusedHtml(u) {
  const label = `#${u.a}〜#${u.b}　${esc(u.A)} → ${esc(u.B)}`;
  if (u.reason !== '既存ルートなし') return `<div class="unused"><span>${label}</span><span class="muted small">${esc(u.reason)}</span></div>`;
  // 当てる候補: どちらかの端点を含む既存ルート
  const cands = [...state.base.routes.keys()].filter((rid) => {
    const p = state.base.routes.get(rid).properties;
    return [p.startPoint, p.endPoint].some((x) => x === u.A || x === u.B);
  }).sort();
  return `
    <div class="unused">
      <span>${label}</span><span class="muted small">既存ルートなし</span>
      <div class="full">
        <select data-unused="${u.a}-${u.b}">
          <option value="">当てるルートを選ぶ…</option>
          ${cands.map((rid) => `<option>${esc(rid)}</option>`).join('')}
        </select>
        <span class="muted small">選ぶと、この区間をそのルートに使います（区間は後から地図で調整できます）</span>
      </div>
    </div>`;
}

function markRowHtml(m) {
  if (m.virtual) {
    return `<tr class="virtual"><td>#${m.no}</td><td>${timeStr(m.time)}</td><td>${esc(m.name)}</td><td colspan="2">${esc(m.note)}（${m.d.toFixed(0)}m）</td></tr>`;
  }
  const r = state.dec.renames[m.no] || '';
  const p = state.gpx.P.get(m.no);
  const near = nearestIds(p, state.base.gps, 6);
  const autoLabel = r ? '自動' : (m.id ? `自動（${m.id}）` : '自動（メモ）');
  const opts = [['', autoLabel], ['メモ', 'メモ扱い'], ...near.map((n) => [n.id, `${n.id}（${n.d.toFixed(0)}m）`])];
  if (r && r !== 'メモ' && !near.some((n) => n.id === r)) opts.push([r, r]);
  return `
    <tr class="${m.warn ? 'warn' : ''}">
      <td>#${m.no}</td><td>${timeStr(m.time)}</td><td>${esc(m.name)}${isIdLike(m.name) || m.id ? '' : ' <span class="muted small">メモ</span>'}</td>
      <td><select data-rename="${m.no}">${opts.map(([v, l]) => `<option value="${esc(v)}" ${v === r ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></td>
      <td class="small ${m.warn ? 'warn-text' : 'muted'}">${m.id ? `${esc(m.id)}から${m.d.toFixed(0)}m` : ''}${m.note && m.note !== 'メモ' ? `<br>${esc(m.note)}` : ''}</td>
    </tr>`;
}

// スライダーを動かしている間は、パネルを作り直さず、選んだルートの数値だけ書き換える
function updateLive() {
  state.ana = analyze(state.base, state.gpx, state.dec);
  mapView.render({ ana: state.ana, gpx: state.gpx, gps: state.base.gps, selected: state.selected });
  const r = state.ana.routes.find((x) => x.rid === state.selected);
  const card = document.querySelector('.route-card.selected');
  if (!r || !card) return;
  card.querySelector('[data-live="stat"]').innerHTML = statHtml(r);
  card.querySelector('[data-live="warns"]').innerHTML = warnsHtml(r);
  card.querySelector('[data-live="removed"]').innerHTML = removedHtml(r);
  card.querySelector('[data-live="loopM"]').textContent = `${r.st.loopM}m`;
}

// ===== パネルの操作 =====
function onPanelClick(e) {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  const rid = el.closest('.route-card')?.dataset.rid;
  switch (action) {
    case 'select':
      if (rid !== state.selected) selectRoute(rid);
      else mapView.fitRoute(state.ana.routes.find((r) => r.rid === rid));
      break;
    case 'ok': setStatus(rid, STATUS.ok); break;
    case 'ng': setStatus(rid, STATUS.ng); break;
    case 'todo': setStatus(rid, STATUS.todo); break;
    case 'pick-start': setMode(state.mode === 'rangeStart' ? 'exclude' : 'rangeStart'); break;
    case 'pick-end': setMode(state.mode === 'rangeEnd' ? 'exclude' : 'rangeEnd'); break;
    case 'range-auto': delete rd(rid).range; changed(); break;
    case 'route-remove':
      if (confirm(`${rid} をこのGPXのルートから外しますか？`)) {
        delete state.dec.routes[rid];
        state.selected = null;
        changed();
      }
      break;
    case 'exclude-clear': rd(rid).exclude = []; changed(); break;
    case 'loop-reset': delete rd(rid).loopM; changed(); break;
    case 'global-reset': state.dec.global = { ...DEFAULT_GLOBAL }; changed(); break;
    default:
  }
}

function onPanelInput(e) {
  const t = e.target;
  if (t.dataset.field === 'loopM' && e.type === 'input') {
    rd(state.selected).loopM = +t.value;
    state.dirty = true;
    updateLive();
    renderHeader();
  }
}

function onPanelChange(e) {
  const t = e.target;
  const rid = t.closest('.route-card')?.dataset.rid;
  if (t.dataset.field) {
    const s = rd(rid);
    if (t.dataset.field === 'loopM') s.loopM = +t.value;
    else if (t.dataset.field === 'cutEnds') s.cutEnds = t.checked;
    else s[t.dataset.field] = t.value;
    changed();
  } else if (t.dataset.rename) {
    if (t.value) state.dec.renames[t.dataset.rename] = t.value;
    else delete state.dec.renames[t.dataset.rename];
    changed();
  } else if (t.dataset.unused && t.value) {
    const [a, b] = t.dataset.unused.split('-').map(Number);
    const s = rd(t.value);
    s.range = [a, b];
    s.status = STATUS.todo;
    state.dirty = true;
    selectRoute(t.value);
  } else if (t.dataset.global) {
    const v = parseFloat(t.value);
    if (!(v >= 0)) return;
    state.dec.global[t.dataset.global] = v;
    changed();
  }
}

function onPanelToggle(e) {
  const key = e.target.dataset?.open;
  if (key) state.open[key] = e.target.open;
}

function onKey(e) {
  if (e.target.closest?.('input, select, textarea, dialog') || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === 'escape') {
    if (state.mode !== 'exclude') setMode('exclude');
    return;
  }
  if (!state.ana) return;
  if (k === 'arrowdown' || k === 'j') { moveSelection(1); e.preventDefault(); return; }
  if (k === 'arrowup' || k === 'k') { moveSelection(-1); e.preventDefault(); return; }
  if (!state.selected) return;
  if (k === 'o') setStatus(state.selected, STATUS.ok);
  else if (k === 'n') setStatus(state.selected, STATUS.ng);
  else if (k === 'u') setStatus(state.selected, STATUS.todo);
}

// ===== ファイル選択・ドロップ =====
async function readFileInput(input) {
  const f = input.files[0];
  input.value = '';
  return f ? { name: f.name, text: await f.text() } : null;
}

async function onDrop(e) {
  e.preventDefault();
  $('dropOverlay').hidden = true;
  const items = [...(e.dataTransfer.items || [])].filter((i) => i.kind === 'file');
  // フォルダのハンドルは、イベントの中で先に取り出しておく必要がある
  const fileList = [...e.dataTransfer.files];
  const handles = await Promise.all(items.map((i) => (i.getAsFileSystemHandle ? i.getAsFileSystemHandle().catch(() => null) : null)));
  const dir = handles.find((h) => h?.kind === 'directory');
  if (dir) {
    if ((await dir.requestPermission({ mode: 'readwrite' })) !== 'granted') return;
    await openFolder(dir);
    return;
  }
  const pick = (re) => fileList.find((f) => re.test(f.name));
  const base = pick(/\.geojson$/i);
  const gpx = pick(/\.gpx$/i);
  const dec = pick(/-判断\.json$/i) || pick(/\.json$/i);
  if (base) await setBase(await base.text(), base.name);
  if (gpx) {
    if (!confirmDiscard()) return;
    loadGpx(await gpx.text(), gpx.name, null, dec ? await dec.text() : null);
  } else if (dec && state.gpx) {
    loadDecisionText(await dec.text());
  }
}

function loadDecisionText(text) {
  try {
    if (applyDecision(JSON.parse(text))) {
      state.dirty = true;
      update();
      toast('判断ファイルを読み込みました');
    }
  } catch (e) {
    alert(`判断ファイルを読み込めませんでした: ${e.message}`);
  }
}

// ===== 知らせ =====
let toastTimer;
function toast(msg, ms = 3500) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

// ===== 起動 =====
async function init() {
  mapView = new MapView($('map'), { onPointsClick });
  if (!files.canUseFolder) $('btnFolder').hidden = true;

  $('btnBase').onclick = () => $('inBase').click();
  $('btnGpx').onclick = () => { if (confirmDiscard()) $('inGpx').click(); };
  $('btnFolder').onclick = () => openFolder();
  $('btnDecision').onclick = () => $('inDecision').click();
  $('btnSave').onclick = save;
  $('btnBaseClear').onclick = clearBase;
  $('inBase').onchange = async (e) => { const f = await readFileInput(e.target); if (f) setBase(f.text, f.name); };
  $('inGpx').onchange = async (e) => { const f = await readFileInput(e.target); if (f) loadGpx(f.text, f.name); };
  $('inDecision').onchange = async (e) => { const f = await readFileInput(e.target); if (f) loadDecisionText(f.text); };

  const panel = $('panel');
  panel.addEventListener('click', onPanelClick);
  panel.addEventListener('input', onPanelInput);
  panel.addEventListener('change', onPanelChange);
  panel.addEventListener('toggle', onPanelToggle, true);
  document.addEventListener('keydown', onKey);

  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('dropOverlay').hidden = false; });
  window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('dropOverlay').hidden = true; } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => { dragDepth = 0; onDrop(e); });
  window.addEventListener('beforeunload', (e) => { if (state.dirty) e.preventDefault(); });
  window.addEventListener('resize', () => mapView.invalidate());

  const cached = await files.loadSetting('base');
  if (cached?.text) await setBase(cached.text, cached.name, false);
  update();
}

init();
