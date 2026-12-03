// ファイルの読み書き
// - 基準geojson は IndexedDB に覚えておき、次に開いたときに自動で読み込む
// - GPXのフォルダを開いた場合（Chrome / Edge）は、出力と判断ファイルをそのフォルダへ直接保存する
// - それ以外はダウンロードで保存する

export const canUseFolder = typeof globalThis.showDirectoryPicker === 'function';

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

// GPXのフォルダを選ぶ。キャンセルなら null
export async function pickFolder() {
  const opts = { mode: 'readwrite' };
  const last = await loadSetting('lastDir');
  if (last) opts.startIn = last;
  try {
    const dir = await globalThis.showDirectoryPicker(opts);
    await saveSetting('lastDir', dir);
    return dir;
  } catch (e) {
    if (e.name === 'AbortError') return null;
    throw e;
  }
}

// フォルダの中の GPX ファイル（名前順）
export async function listGpx(dir) {
  const out = [];
  for await (const [name, h] of dir.entries()) {
    if (h.kind === 'file' && /\.gpx$/i.test(name)) out.push(h);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
}

// フォルダの中のファイルを読む。無ければ null
export async function readFromFolder(dir, name) {
  try {
    const h = await dir.getFileHandle(name);
    return await (await h.getFile()).text();
  } catch (e) {
    if (e.name === 'NotFoundError') return null;
    throw e;
  }
}

export async function existsInFolder(dir, name) {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch {
    return false;
  }
}

// 書き込みの許可を確かめる（ボタンを押した直後に呼ぶこと）
export async function ensureWritable(dir) {
  const opts = { mode: 'readwrite' };
  if ((await dir.queryPermission(opts)) === 'granted') return true;
  return (await dir.requestPermission(opts)) === 'granted';
}

export async function writeToFolder(dir, name, text) {
  const h = await dir.getFileHandle(name, { create: true });
  const w = await h.createWritable();
  await w.write(new Blob([text], { type: 'application/json' }));
  await w.close();
}

export function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
