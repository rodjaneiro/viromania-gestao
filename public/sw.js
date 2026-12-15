const CACHE_NAME = "viromania-gestao-v2";

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") {
    return;
  }

  event.respondWith(fetch(event.request));
});

// Notificação dos lembretes (enviada pelo site na hora certa)
self.addEventListener("push", (event) => {
  let dados = {};
  try {
    dados = event.data ? event.data.json() : {};
  } catch (_) {
    dados = { titulo: "Lembrete", corpo: event.data ? event.data.text() : "" };
  }

  event.waitUntil(
    self.registration.showNotification(dados.titulo || "Lembrete", {
      body: dados.corpo || "",
      icon: "/icons/icon-192.png",
      badge: "/icons/badge-96.png",
      tag: dados.tag,
      renotify: true,
      data: { url: dados.url || "/lembretes" },
    })
  );
});

// Tocou na notificação: abre (ou traz para frente) a aba Lembretes
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const destino = (event.notification.data && event.notification.data.url) || "/lembretes";

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((janelas) => {
      for (const janela of janelas) {
        if ("focus" in janela) {
          janela.navigate(destino).catch(() => {});
          return janela.focus();
        }
      }
      return self.clients.openWindow(destino);
    })
  );
});
