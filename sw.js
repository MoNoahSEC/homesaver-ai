const CACHE_NAME = "homesaver-pwa-v56";
const ASSETS = [
  "/",
  "/index.html",
  "/styles.css",
  "/app.js",
  "/js/metrics.js",
  "/js/auth.js",
  "/js/miniapps.js",
  "/manifest.json",
  "/icon-192.png",
  "/icon-512.png",
  "/badge-96.png",
  "/notif-banner-alert.png",
  "/notif-banner-test.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).catch(() => {})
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

// Network-first for static assets so UI updates appear immediately, falling back to cache offline
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname === "/ws" || url.pathname.startsWith("/firmware/")) return;

  event.respondWith(
    fetch(event.request)
      .then((resp) => {
        if (resp && resp.status === 200 && resp.type === "basic") {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone)).catch(() => {});
        }
        return resp;
      })
      .catch(() => caches.match(event.request))
  );
});

// Honor urgent flag & target URL in push notifications (fixes M-12)
self.addEventListener("push", (event) => {
  let title = "HomeSaver Safety Alert";
  let body = "URGENT: Elevated gas or temperature detected. Open HomeSaver immediately!";
  let urgent = true;
  let targetUrl = "/";
  let eventData = {};
  try {
    eventData = event.data ? event.data.json() : {};
    if (eventData.title) title = eventData.title;
    if (eventData.body) body = eventData.body;
    if (typeof eventData.urgent === "boolean") urgent = eventData.urgent;
    if (eventData.url && typeof eventData.url === "string") targetUrl = eventData.url;
  } catch (_) {
    if (event.data) body = event.data.text() || body;
  }

  const isTestPush = title.includes("[TEST]");
  const upperTitle = title.toUpperCase();
  const isStatusPush = upperTitle.includes("OFFLINE") || upperTitle.includes("ONLINE");
  const notifOptions = {
    body,
    icon: "/icon-192.png?v=8",
    badge: "/badge-96.png?v=8",
    tag: isTestPush ? `homesaver-test-${Date.now()}` : (urgent && !isStatusPush ? "homesaver-urgent-alert" : "homesaver-info"),
    renotify: urgent || isTestPush,
    requireInteraction: urgent && !isStatusPush,
    silent: !urgent && !isTestPush,
    vibrate: urgent && !isStatusPush ? [600, 140, 600, 140, 900] : [140],
    actions: urgent && !isStatusPush && !isTestPush
      ? [
          { action: "call", title: "Call Emergency" },
          { action: "open", title: "Open HomeSaver" },
        ]
      : [
          { action: "open", title: "Open HomeSaver" },
          { action: "dismiss", title: "Acknowledge" },
        ],
    data: { url: targetUrl, emergencyNumber: eventData.emergencyNumber || "112" },
  };
  if (isTestPush) {
    notifOptions.image = "/notif-banner-test.png?v=8";
  } else if (urgent && !isStatusPush) {
    notifOptions.image = "/notif-banner-alert.png?v=8";
  }
  event.waitUntil(self.registration.showNotification(title, notifOptions));
});

// Automatically handle browser push subscription rotation (fixes H-02)
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const opts = event.oldSubscription ? event.oldSubscription.options : { userVisibleOnly: true };
        const newSub = await self.registration.pushManager.subscribe(opts);
        const list = await clients.matchAll({ type: "window", includeUncontrolled: true });
        for (const client of list) {
          client.postMessage({ type: "PUSH_SUBSCRIPTION_ROTATED", subscription: newSub.toJSON() });
        }
      } catch (_) {}
    })()
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  if (event.action === "dismiss") return;
  const nData = event.notification.data || {};
  const targetUrl = event.action === "call" ? "/?emergency=call" : (nData.url || "/");
  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ("focus" in client) {
          if (event.action === "call") {
            client.postMessage({ type: "EMERGENCY_CALL_REQUEST", number: nData.emergencyNumber || "112" });
          } else if ("navigate" in client && targetUrl !== "/") {
            client.navigate(targetUrl).catch(() => {});
          }
          return client.focus();
        }
      }
      if (clients.openWindow) return clients.openWindow(targetUrl);
    })
  );
});
