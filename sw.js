// オフラインでも開けるように、アプリ本体と文字認識の部品をキャッシュする
const CACHE = 'meter-check-v0.4.0';
const APP_SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './meterocr.js',
  './manifest.webmanifest',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
];
// 文字認識（Tesseract.js）の部品・学習データの配信元
const OCR_HOSTS = ['cdn.jsdelivr.net', 'tessdata.projectnaptha.com'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(APP_SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    // アプリ本体：ネットを優先し、つながらなければキャッシュ（更新がすぐ反映されるように）
    e.respondWith(
      fetch(req)
        .then(res => {
          if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
          return res;
        })
        .catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match('./index.html')))
    );
    return;
  }

  if (OCR_HOSTS.includes(url.hostname)) {
    // 文字認識の部品：版を固定しているのでキャッシュ優先
    e.respondWith(
      caches.match(req).then(hit => hit || fetch(req).then(res => {
        // <script> での読み込みは中身の見えない応答（opaque）になるので、それも保存する
        if (res.ok || res.type === 'opaque') { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
        return res;
      }))
    );
  }
});
