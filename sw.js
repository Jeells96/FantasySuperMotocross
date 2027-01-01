/* Fantasy SMX service worker — installable app shell + push notifications. */
const VERSION = "fsmx-v53";
const SHELL = ["./", "./index.html", "./app.js", "./app.css", "./league-core.js", "./notify-core.js", "./tutorial.js", "./raceday.js", "./manifest.webmanifest",
  "./icons/icon-192.png", "./icons/icon-512.png", "./icons/apple-touch-icon.png", "./icons/badge-96.png"];
const PUSH_API = "https://fantasy-smx-push.jarens-contests.workers.dev";
const META_CACHE = "fsmx-meta";

self.addEventListener("install", event => {
  event.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== VERSION && k !== META_CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

// Network first (always the latest league code), cache as the offline fallback.
self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith((async () => {
    try {
      // Code and pages: always check for a newer copy (GitHub Pages lets phones
      // reuse a 10-minute-old one otherwise). Images can come from the cache.
      const img = /\.(jpe?g|png|webp|gif|svg)$/i.test(url.pathname);
      const res = await fetch(img ? req : new Request(req.url, { cache: "no-cache", credentials: "same-origin" }));
      if (res && res.ok && res.type === "basic") {
        const copy = res.clone();
        caches.open(VERSION).then(c => c.put(req.mode === "navigate" ? "./index.html" : req, copy)).catch(() => {});
      }
      return res;
    } catch (err) {
      const cached = await caches.match(req.mode === "navigate" ? "./index.html" : req, { ignoreSearch: req.mode === "navigate" });
      if (cached) return cached;
      throw err;
    }
  })());
});

self.addEventListener("push", event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = { body: event.data ? event.data.text() : "" }; }
  const title = data.title || "Fantasy SMX";
  const options = {
    body: data.body || "",
    icon: "./icons/icon-192.png",
    badge: "./icons/badge-96.png",
    tag: data.tag || undefined,
    renotify: !!data.tag,
    data: { url: data.url || "./", kind: data.kind || "" },
    vibrate: data.kind === "draft-turn" ? [120, 60, 120, 60, 240] : [80, 40, 80]
  };
  event.waitUntil((async () => {
    await self.registration.showNotification(title, options);
    try {
      if (self.navigator && "setAppBadge" in self.navigator) {
        if (data.badge > 0) await self.navigator.setAppBadge(data.badge);
        else await self.navigator.clearAppBadge();
      }
    } catch (e) {}
    // Let an open app refresh its to-do list immediately.
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    wins.forEach(w => w.postMessage({ type: "push", data }));
  })());
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || "./", self.registration.scope).href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const w of wins) {
      if (w.url.startsWith(self.registration.scope)) {
        await w.focus();
        w.postMessage({ type: "navigate", url: target });
        return;
      }
    }
    await self.clients.openWindow(target);
  })());
});

// The page tells us who is signed in so a rotated subscription can be re-filed.
self.addEventListener("message", event => {
  const msg = event.data || {};
  if (msg.type === "account") {
    event.waitUntil(caches.open(META_CACHE).then(c => c.put("./__account", new Response(JSON.stringify({ accountId: msg.accountId || "" })))));
  }
});

self.addEventListener("pushsubscriptionchange", event => {
  event.waitUntil((async () => {
    try {
      const meta = await (await caches.open(META_CACHE)).match("./__account");
      const { accountId } = meta ? await meta.json() : {};
      const key = event.oldSubscription && event.oldSubscription.options && event.oldSubscription.options.applicationServerKey;
      const sub = event.newSubscription || (key && await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
      if (sub && accountId) {
        await fetch(`${PUSH_API}/subscribe`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accountId, subscription: sub.toJSON(), device: "renewed" })
        });
      }
    } catch (e) {}
  })());
});
