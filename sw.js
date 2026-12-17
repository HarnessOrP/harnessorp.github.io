import { crearServidorApp, NOMBRE_CACHE, rutaMac } from "./app-cache.js";
import { cspCargador } from "./construir.js";
import { TEXTOS } from "./textos.js";

// The page's own policy comes with each hash; a page that did not say gets the loader's policy with no relay at all.
const CSP_SIN_RELAY = cspCargador([]);

// Asks the page that made the request; the page holds the tunnel. A module import has the page as its client; anything
// else asks the first window.
async function preguntarA(sw, clientId, mensaje) {
  const cliente = (clientId ? await sw.clients.get(clientId) : null) ?? (await sw.clients.matchAll({ type: "window" }))[0];
  if (!cliente) return null;
  const canal = new MessageChannel();
  return new Promise((bien) => {
    canal.port1.onmessage = (ev) => {
      canal.port1.close();
      bien(ev.data);
    };
    cliente.postMessage(mensaje, [canal.port2]);
  });
}

// The home-screen icon's number: how many chats wait, as the Mac counts them (Badging API, iOS 16.4+ home-screen apps).
// A browser without it, or one that refuses, still shows the notice.
async function insignia(sw, esperan) {
  if (!Number.isInteger(esperan) || esperan < 0) return;
  try {
    if (esperan === 0) await sw.navigator?.clearAppBadge?.();
    else await sw.navigator?.setAppBadge?.(esperan);
  } catch {}
}

const cuerpoDe = ({ tipo, texto }) => (tipo === "aviso" ? (typeof texto === "string" ? texto : "") : Object.hasOwn(TEXTOS.avisos, tipo) ? TEXTOS.avisos[tipo] : "");

export function montarSw(sw, { subtle = sw.crypto?.subtle, ResponseC = globalThis.Response } = {}) {
  sw.addEventListener("install", () => sw.skipWaiting());
  sw.addEventListener("activate", (event) => event.waitUntil(sw.clients.claim()));

  // Only the app's files, and never a navigation: a navigation has no live page to answer it through the tunnel.
  sw.addEventListener("fetch", (event) => {
    const { request } = event;
    if (request.method !== "GET" || request.mode === "navigate") return;
    const ruta = rutaMac(request.url, sw.registration.scope);
    if (ruta === null) return;
    const servir = crearServidorApp({
      abrirCache: () => sw.caches.open(NOMBRE_CACHE),
      subtle,
      scope: sw.registration.scope,
      preguntar: (m) => preguntarA(sw, event.clientId, m),
      ResponseC,
    });
    event.respondWith(
      servir(ruta).then(
        (r) =>
          r.status === 200
            ? new ResponseC(r.cuerpo, { status: 200, headers: { "content-type": r.tipo, "content-security-policy": typeof r.csp === "string" && r.csp ? r.csp : CSP_SIN_RELAY, "cache-control": "no-store", "x-content-type-options": "nosniff" } })
            : new ResponseC(null, { status: r.status }),
        () => new ResponseC(null, { status: 503 }),
      ),
    );
  });

  // An agent's aviso may come from no chat: it shows, and its click opens the app's start. The kind in its data lets the
  // app close a wait's notice once the chat no longer waits, and leave an aviso alone.
  sw.addEventListener("push", (event) => {
    const aviso = event.data?.json() ?? {};
    if (typeof aviso.title !== "string" || (aviso.chatId !== undefined && typeof aviso.chatId !== "string")) return;
    const chatId = aviso.chatId ?? "";
    const tipo = typeof aviso.tipo === "string" ? aviso.tipo : "";
    event.waitUntil(Promise.all([sw.registration.showNotification(aviso.title, { body: cuerpoDe(aviso), tag: chatId, data: { chatId, tipo } }), insignia(sw, aviso.esperan)]));
  });

  sw.addEventListener("notificationclick", (event) => {
    event.notification.close();
    const chatId = event.notification.data?.chatId;
    const ruta = new URL(typeof chatId === "string" && chatId !== "" ? `./#chat-${encodeURIComponent(chatId)}` : "./", sw.registration.scope).href;
    event.waitUntil(
      (async () => {
        // A window the system will not open or point elsewhere leaves the tap as it is.
        try {
          const abiertas = await sw.clients.matchAll({ type: "window", includeUncontrolled: true });
          const ventana = abiertas[0];
          if (!ventana) {
            await sw.clients.openWindow(ruta);
            return;
          }
          await ventana.focus();
          await ventana.navigate?.(ruta);
        } catch {}
      })(),
    );
  });
}

if (typeof ServiceWorkerGlobalScope !== "undefined" && self instanceof ServiceWorkerGlobalScope) montarSw(self);
