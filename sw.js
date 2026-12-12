/* =========================================================
   Service Worker (PWA & Billet Hors-Ligne)
   Éclairer le Monde — Noël à Aboisso (24 Décembre 2026)
   ========================================================= */
const CACHE_NAME = "noel-aboisso-v43";
const CORE_ASSETS = [
  "/",
  "/index.html",
  "/styles.css?v=43",
  "/script.js?v=43",
  "/assets/shared.js?v=43",
  "/assets/qrcode-generator.js",
  "/assets/light_the_world.webp",
  "/assets/pattern-light.svg",
  "/assets/pattern-white.svg",
  "/manifest.json",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  /* Ne pas mettre en cache les vidéos MP4 lourdes, les MP3, les routes admin, comité ou push */
  if (
    url.pathname.endsWith(".mp4") ||
    url.pathname.endsWith(".mp3") ||
    url.pathname.startsWith("/api/admin") ||
    url.pathname.startsWith("/api/comite") ||
    url.pathname.startsWith("/api/push") ||
    url.pathname.startsWith("/api/cron") ||
    url.pathname === "/admin.html" ||
    url.pathname === "/accueil.html" ||
    url.pathname === "/accueil" ||
    url.pathname === "/comite"
  ) {
    return;
  }

  /* Images du mur photo et assets statiques : Cache-First avec mise en cache dynamique */
  if (
    url.pathname.startsWith("/assets/") ||
    url.pathname === "/api/photo-wall/img"
  ) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((res) => {
          if (res && res.status === 200) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(request, clone));
          }
          return res;
        });
      })
    );
    return;
  }

  /* Pages HTML et données publiques : toujours frais depuis le réseau (no-store), repli Hors-Ligne */
  const netReq = request.mode === "navigate" || url.pathname === "/" || url.pathname.endsWith(".html")
    ? new Request(request, { cache: "no-store" })
    : request;
  event.respondWith(
    fetch(netReq)
      .then((res) => {
        if (res && res.status === 200) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(request, clone));
        }
        return res;
      })
      .catch(() =>
        caches.match(request).then((cached) => cached || caches.match("/index.html"))
      )
  );
});

/* ---------- Réception des notifications Push (rappels du matin 06h30) ---------- */
self.addEventListener("push", (event) => {
  let data = {
    title: "✨ Noël à Aboisso · Éclairer le Monde",
    body: "Rejoignez-nous le jeudi 24 décembre 2026 (10h00 – 15h00) à la Salle des fêtes de la mairie d'Aboisso !",
    url: "/",
  };
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === "object") {
        data = { ...data, ...parsed };
      }
    } catch {
      const txt = event.data.text();
      if (txt) data.body = txt;
    }
  }

  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: "/assets/light_the_world.webp",
      badge: "/assets/light_the_world.webp",
      tag: "noel-aboisso-rappel",
      renotify: true,
      data: { url: data.url || "/" },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.startsWith(self.location.origin) && "focus" in client) {
          if (client.navigate) client.navigate(targetUrl).catch(() => {});
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
  );
});
