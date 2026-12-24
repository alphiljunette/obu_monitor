const CACHE_NAME = "obu-monitor-static-v3";
const STATIC_ASSETS = [
  "./login.html",
  "./app.html",
  "./admin.html",
  "./manifest.json",
  "./assets/css/theme.css",
  "./assets/css/login.css",
  "./assets/css/app.css",
  "./assets/css/admin.css",
  "./assets/js/config.js",
  "./assets/js/api.js",
  "./assets/js/login.js",
  "./assets/js/app.js",
  "./assets/js/admin.js",
  "./assets/images/icons/icon-192.png",
  "./assets/images/icons/icon-512.png",
  "./assets/images/login/slide-supervision.svg",
  "./assets/images/login/slide-vitesses.svg",
  "./assets/images/login/slide-tracabilite.svg",
  "./assets/images/login/diego.jpg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(STATIC_ASSETS))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // NetworkOnly strict pour API temps réel, healthcheck, WebSocket et méthodes non-GET
  if (
    req.method !== "GET" ||
    req.headers.get("upgrade") === "websocket" ||
    url.pathname.startsWith("/api/") ||
    url.pathname === "/health" ||
    url.origin !== self.location.origin
  ) {
    event.respondWith(fetch(req));
    return;
  }

  // Ressources statiques locales : cache rapide + mise à jour en arrière-plan
  event.respondWith(
    caches.match(req).then((cached) => {
      const networkFetch = fetch(req).then((res) => {
        if (res && res.ok && res.type === "basic") {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return res;
      });
      return cached || networkFetch;
    })
  );
});
