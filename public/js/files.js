// 設定の記憶とファイルの出力
// - 基準geojson は IndexedDB に覚えておき、次に開いたときに自動で読み込む
// - 出力はダウンロードで行う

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

export function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
