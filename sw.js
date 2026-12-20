// RokuDoro Service Worker
// ・アプリ本体(HTML)は「ネット優先」: オンラインなら毎回サーバーの最新を取りにいくので、更新した内容がすぐ反映される。
//   オフラインの時だけ、前回保存した版で起動する。
// ・音声(Alarm / Ambient フォルダのアラーム音・環境音)は、最初に保存しておき、オフラインでも鳴らせるようにする。
//   音声は「保存済み優先」(毎回ダウンロードし直さない)。音声ファイルを差し替えた時は、AUDIO_CACHE の番号を上げる。
// ・同じサイト内のその他の画像などは「保存済みをすぐ表示 + 裏で更新」。
// ・他のサイト(YouTube・フォントなど)には何もしない。
// キャッシュを作り直したい時は、CACHE(アプリ本体)や AUDIO_CACHE(音声)の番号を上げる。
const CACHE = 'rokudoro-v1';
const AUDIO_CACHE = 'rokudoro-audio-v1';
const INDEX_URL = new URL('./index.html', self.registration.scope).href;
const CORE = ['./', './index.html', './manifest.json', './icon-192.png', './icon-512.png', './fonts/IoskeleyMono-Regular-latin.woff2', './' + encodeURI('ファビコン_tip.png')];

// 起動前に保存しておく音声。環境音は数MBになることがあるので、保存したくない場合は PRECACHE_AMBIENT を false にする
// (その場合も、一度鳴らした環境音は保存され、次からオフラインで鳴る)。
const PRECACHE_AMBIENT = true;
const ALARM_FILES = ['Alarm/決定2.mp3', 'Alarm/決定15.mp3', 'Alarm/正解7.mp3', 'Alarm/出題3.mp3'];
const AMBIENT_FILES = ['Ambient/VSQSE_rain_05.ogg', 'Ambient/VSQSE_wind_04.ogg', 'Ambient/VSQSE_river_02.ogg', 'Ambient/VSQSE_wave_35.ogg', 'Ambient/VSQSE_cafe_01.ogg'];
const toUrl = p => new URL(encodeURI(p), self.registration.scope).href;
const AUDIO_PRECACHE = ALARM_FILES.concat(PRECACHE_AMBIENT ? AMBIENT_FILES : []).map(toUrl);
const AUDIO_DIRS = ['Alarm/', 'Ambient/'].map(d => new URL(d, self.registration.scope).pathname);
const isAudioUrl = u => AUDIO_DIRS.some(d => u.pathname.indexOf(d) === 0);

self.addEventListener('install', e => {
  // 1つ取れなくても(ファイルが無くても)インストール自体は止めない
  e.waitUntil(
    Promise.all([
      caches.open(CACHE).then(c => Promise.all(CORE.map(u => c.add(u).catch(() => {})))),
      caches.open(AUDIO_CACHE).then(c => Promise.all(AUDIO_PRECACHE.map(u =>
        c.match(u, { ignoreVary: true }).then(hit => hit || c.add(u)).catch(() => {})))),
    ]).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.indexOf('rokudoro-') === 0 && k !== CACHE && k !== AUDIO_CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;                    // 他サイトは触らない
  if (isAudioUrl(url)) { e.respondWith(audioResponse(e, req)); return; }   // 音声は、部分取得(Range)もここで扱う
  if (req.headers.has('range')) return;                               // それ以外の部分取得(動画など)は触らない
  if (req.mode === 'navigate') { e.respondWith(networkFirstPage(req)); return; }
  e.respondWith(staleWhileRevalidate(e, req));
});

async function networkFirstPage(req) {
  const cache = await caches.open(CACHE);
  try {
    // ブラウザの一時保存(HTTPキャッシュ)ではなく、サーバーに最新かどうかを確認する
    const res = await fetch(req.url, { cache: 'no-cache' });
    if (res.redirected) return fetch(req);
    if (res.ok) cache.put(INDEX_URL, res.clone());
    return res;
  } catch (err) {
    const cached = await cache.match(INDEX_URL);
    return cached || new Response('オフラインで、保存済みのデータもありません。オンラインで一度開いてください。', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
}

async function staleWhileRevalidate(e, req) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(req);
  const update = fetch(req).then(res => {
    if (res && res.ok && res.type === 'basic') cache.put(req, res.clone());
    return res;
  }).catch(() => null);
  if (cached) { e.waitUntil(update); return cached; }
  return (await update) || Response.error();
}

// 音声: 保存済みがあればそれを返す(部分取得にも答える)。無ければネットから取り、次回のために保存する。
async function audioResponse(e, req) {
  const cache = await caches.open(AUDIO_CACHE);
  const hit = await cache.match(req.url, { ignoreVary: true });
  if (hit) return req.headers.has('range') ? rangeResponse(hit, req.headers.get('range')) : hit;
  if (req.headers.has('range')) {
    // 部分取得: 今回はネットの応答をそのまま返し、全体は裏で取って保存しておく(次回からオフラインでも鳴る)
    e.waitUntil(cache.add(req.url).catch(() => {}));
    return fetch(req);
  }
  try {
    const res = await fetch(req);
    if (res && res.status === 200) cache.put(req.url, res.clone());
    return res;
  } catch (err) {
    return Response.error();
  }
}

// 保存済みの音声から、要求された範囲(Range: bytes=…)の部分応答(206)を作る
async function rangeResponse(res, header) {
  const buf = await res.arrayBuffer();
  const size = buf.byteLength;
  const m = /^bytes=(\d*)-(\d*)$/.exec((header || '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return new Response(buf, { status: 200, headers: res.headers });   // 読めない指定は、全体を返す
  let start, end;
  if (m[1] === '') { start = Math.max(0, size - parseInt(m[2], 10)); end = size - 1; }                 // 末尾から n バイト
  else { start = parseInt(m[1], 10); end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1); }
  if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
  const body = buf.slice(start, end + 1);
  return new Response(body, { status: 206, statusText: 'Partial Content', headers: {
    'Content-Type': res.headers.get('Content-Type') || 'audio/mpeg',
    'Content-Length': String(body.byteLength),
    'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
    'Accept-Ranges': 'bytes',
  } });
}
