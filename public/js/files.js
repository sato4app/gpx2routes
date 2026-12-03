// 設定の記憶とファイルの出力
// - 基準geojson は IndexedDB に覚えておき、次に開いたときに自動で読み込む
// - 出力は、保存先のフォルダとファイル名を選んで書き出す（Chrome / Edge）。選べないブラウザではダウンロードにする

const DB_NAME = 'gpx2routes';
const STORE = 'settings';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbRequest(mode, fn) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const req = fn(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

export async function loadSetting(key) {
  try {
    return (await dbRequest('readonly', (s) => s.get(key))) ?? null;
  } catch {
    return null;
  }
}

export async function saveSetting(key, value) {
  try {
    await dbRequest('readwrite', (s) => s.put(value, key));
  } catch {
    // 覚えられなくても作業は続けられる
  }
}

export async function removeSetting(key) {
  try {
    await dbRequest('readwrite', (s) => s.delete(key));
  } catch {
    // 消せなくても作業は続けられる
  }
}

// 保存先のフォルダとファイル名を選んで geojson を書き出す。name は最初に出しておくファイル名。
// ボタンを押した直後に呼ぶこと（保存先を選ぶ画面は、操作の直後でないと開けない）。
// 戻り値: { name: 書き出したファイル名, downloaded: ダウンロードにしたか }。キャンセルなら null
export async function saveGeojson(name, text) {
  if (typeof globalThis.showSaveFilePicker !== 'function') {
    download(name, text);
    return { name, downloaded: true };
  }
  let h;
  try {
    h = await globalThis.showSaveFilePicker({
      id: 'gpx2routes-output',   // 前回選んだフォルダから始める
      suggestedName: name,
      types: [{ description: 'GeoJSON', accept: { 'application/geo+json': ['.geojson'] } }],
    });
  } catch (e) {
    if (e.name === 'AbortError') return null;
    throw e;
  }
  const w = await h.createWritable();
  await w.write(new Blob([text], { type: 'application/geo+json' }));
  await w.close();
  return { name: h.name, downloaded: false };
}

function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
