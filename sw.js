// 离线缓存：有网时总是先拿最新版（打开就是新版本，不用重开、更不用重新加到主屏幕），
// 没网或网太慢（3 秒）才用缓存。改了文件把 VERSION 加一，旧缓存会被清掉。
const VERSION = 'meallog-v12';
const FILES = ['./', 'index.html', 'app.js', 'zip.js', 'style.css', 'manifest.webmanifest', 'icon.svg', 'icon-180.png', 'icon-512.png'];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'no-cache' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const c = await caches.open(VERSION);
    // no-cache：绕过浏览器 HTTP 缓存（GitHub Pages 默认缓存 10 分钟），向服务器确认是不是最新
    const net = fetch(e.request, { cache: 'no-cache' }).then((r) => { if (r.ok) c.put(e.request, r.clone()); return r; });
    net.catch(() => {}); // 超时后已经用了缓存的话，没网的失败没人接，免得控制台报错
    const timeout = new Promise((res) => setTimeout(() => res(null), 3000));
    try {
      const r = await Promise.race([net, timeout]);
      if (r) return r;
    } catch { /* 没网 */ }
    const hit = await c.match(e.request, { ignoreSearch: true });
    if (hit) return hit;
    try { return await net; } catch { return new Response('离线，且这个文件还没缓存', { status: 503 }); }
  })());
});
// 界面底部显示的版本号从这里要
self.addEventListener('message', (e) => { if (e.data === 'version') e.source?.postMessage({ version: VERSION }); });
