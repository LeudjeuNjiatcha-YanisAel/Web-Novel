/* OptiManga Service Worker (cache app-shell + assets + réponses GET API en stale-while-revalidate) */
const VERSION = "optimanga-v8";
const APP_SHELL = [
  "/",
  "/index.html",
  "/css/style.css?v=18",
  "/js/main.js?v=18",
  "/js/router.js",
  "/js/api.js",
  "/js/state.js",
  "/js/ui.js",
  "/js/icons.js",
  "/js/views/home.js",
  "/js/views/catalog.js",
  "/js/views/manga.js",
  "/js/views/reader.js",
  "/js/views/library.js",
  "/js/views/favorites.js",
  "/js/views/history.js",
  "/js/views/extensions.js",
  "/js/views/settings.js",
  "/js/views/notfound.js",
  "/js/views/cards.js",
  "/manifest.webmanifest"
];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await cache.addAll(APP_SHELL.map((u) => new Request(u, { cache: "reload" }))).catch(() => {});
    self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)));
    self.clients.claim();
  })());
});

async function staleWhileRevalidate(request) {
  const cache = await caches.open(VERSION);
  const cached = await cache.match(request);
  const network = fetch(request).then((res) => {
    if (res && (res.ok || res.type === "opaque")) cache.put(request, res.clone()).catch(() => {});
    return res;
  }).catch(() => null);
  return cached || (await network) || new Response('{"error":"Hors connexion"}', { status: 503, headers: { "Content-Type": "application/json" } });
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Images proxifiées: cache-first
  if (url.pathname === "/api/image") {
    event.respondWith((async () => {
      const cache = await caches.open(VERSION);
      const cached = await cache.match(req);
      if (cached) return cached;
      try {
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone()).catch(() => {});
        return res;
      } catch {
        return cached || new Response("", { status: 504 });
      }
    })());
    return;
  }

  // API GET: stale-while-revalidate (rapide offline / réseau lent)
  if (url.pathname.startsWith("/api/")) {
    // Données mutables ou sondage : jamais de réponse périmée du Service Worker.
    if (
      url.searchParams.has("_fresh") ||
      url.pathname === "/api/state" ||
      url.pathname === "/api/metrics" ||
      url.pathname.startsWith("/api/jobs")
    ) {
      event.respondWith(fetch(req).catch(() => new Response('{"error":"Hors connexion"}', { status: 503, headers: { "Content-Type": "application/json" } })));
      return;
    }
    event.respondWith(staleWhileRevalidate(req));
    return;
  }

  // Navigation SPA: network-first puis fallback app shell
  if (req.mode === "navigate") {
    event.respondWith((async () => {
      try {
        const res = await fetch(req);
        const cache = await caches.open(VERSION);
        cache.put("/index.html", res.clone()).catch(() => {});
        return res;
      } catch {
        return (await caches.match("/index.html")) || Response.error();
      }
    })());
    return;
  }

  // Assets statiques: stale-while-revalidate
  event.respondWith(staleWhileRevalidate(req));
});
