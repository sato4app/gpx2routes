// ファイルの出力
// - 出力は、保存先のフォルダとファイル名を選んで書き出す（Chrome / Edge）。選べないブラウザではダウンロードにする

// 以前の版は基準geojson を IndexedDB に覚えて自動で読み込んでいた。
// 今は画面を開くたびにファイルを選ぶので、ブラウザに残っていれば消しておく
export function forgetOldSettings() {
  try {
    globalThis.indexedDB?.deleteDatabase('gpx2routes');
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
