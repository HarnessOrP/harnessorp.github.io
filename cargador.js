import { TEXTOS } from "./textos.js";
import { abrirAlmacen } from "./almacen.js";
import { crearAnfitrionApp, mismoMapa, NOMBRE_CACHE, podarCache, sha256Hex } from "./app-cache.js";
import { abrirSocketTunel, crearGestor, fetchConAdjuntos } from "./tunel.js";

export const VERSION_CARGADOR = "1";
// Every frame through the relay wakes the Mac's room, which the free plan bills (design R5): the end-to-end beat is a
// minute apart, and there is none while the page is hidden.
export const LATIDO_MS = 60_000;

const B64URL = /^[A-Za-z0-9_-]+$/;
const SALA = /^[A-Za-z0-9_-]{22,43}$/;
const LARGO_CLAVE = 32;
// A screen to show after a reload, kept in sessionStorage: the mounted app cannot host the loader's screens.
const PANTALLA = "cargador:pantalla";

export function deBase64url(texto) {
  if (typeof texto !== "string" || !B64URL.test(texto)) return null;
  const b64 = texto.replace(/-/g, "+").replace(/_/g, "/");
  try {
    return Uint8Array.from(atob(b64 + "===".slice((b64.length + 3) % 4)), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

export const aBase64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const sinBarra = (url) => String(url).replace(/\/+$/, "");

// The pairing link's fragment, #v=1&r=<relay>&s=<sala>&k=<Mac's key>&p=<psk>. A relay that is not in the loader's list is
// refused: the CSP would not let the page reach it anyway, and nobody's link may point the phone elsewhere.
export function leerEnlace(hash, relaysPermitidos) {
  const f = new URLSearchParams(String(hash ?? "").replace(/^#/, ""));
  const v = f.get("v");
  if (v === null) return { error: "forma" };
  if (v !== "1") return { error: "version" };
  const relay = sinBarra(f.get("r") ?? "");
  if (!relay) return { error: "forma" };
  if (!(relaysPermitidos ?? []).some((r) => sinBarra(r) === relay)) return { error: "relay" };
  const sala = f.get("s") ?? "";
  const clave = deBase64url(f.get("k") ?? "");
  const psk = deBase64url(f.get("p") ?? "");
  if (!SALA.test(sala) || clave?.length !== LARGO_CLAVE || psk?.length !== LARGO_CLAVE) return { error: "forma" };
  return { v: 1, relay, sala, clave, psk };
}

// What was scanned or pasted: a whole URL, or only its fragment.
export function fragmentoDe(texto) {
  const t = String(texto ?? "").trim();
  const i = t.indexOf("#");
  return i >= 0 ? t.slice(i) : t;
}

export const mismoMac = (guardada, enlace) => !!guardada && guardada.relay === enlace.relay && guardada.sala === enlace.sala && guardada.clave === aBase64url(enlace.clave);

const PASOS_BORRADO = ["anularAvisos", "vaciarCache", "vaciarLocal", "borrarClave", "borrarSala"];

// One Mac per phone (design R4): before another Mac's pairing starts, the previous one goes, push first and the room last,
// so a wipe that stops half-way still names the old Mac and the next try asks again. A step that throws stops it, and
// the pairing with it.
export async function cambiarDeMac({ almacen }) {
  for (const paso of PASOS_BORRADO) await almacen[paso]();
}

// The Mac said, inside the tunnel, that this phone was removed: every step is tried, so a push service that will not
// answer does not keep the key and the room.
export async function olvidarMac({ almacen }) {
  for (const paso of PASOS_BORRADO) {
    try {
      await almacen[paso]();
    } catch {}
  }
}

export function nombreDeAgente(ua = "", tactil = 0) {
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && tactil > 1)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Macintosh/.test(ua)) return "Mac";
  return "Navegador";
}

export const esIOS = (ua = "", tactil = 0) => /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && tactil > 1);

// The app's page as the Mac serves it, inside the loader's own: its html attributes, its stylesheets under app/ and its
// body, never its scripts. The loader's banner stays on top.
export function montarDocumento(documento, html, baseApp, Parser = globalThis.DOMParser) {
  const doc = new Parser().parseFromString(html, "text/html");
  for (const a of [...doc.documentElement.attributes]) documento.documentElement.setAttribute(a.name, a.value);
  for (const l of doc.head.querySelectorAll('link[rel="stylesheet"]')) {
    const n = documento.createElement("link");
    n.rel = "stylesheet";
    n.href = new URL(l.getAttribute("href"), baseApp).href;
    documento.head.append(n);
  }
  for (const s of doc.querySelectorAll("script")) s.remove();
  const aviso = documento.getElementById("cgAviso");
  documento.body.replaceChildren(...[...doc.body.childNodes].map((n) => documento.importNode(n, true)));
  if (aviso) documento.body.append(aviso);
}

function crearPantallas(documento) {
  const $ = (id) => documento.getElementById(id);
  const texto = $("cgTexto");
  const acciones = $("cgAcciones");
  const pegar = $("cgPegar");
  const video = $("cgVideo");
  const boton = (t, fn, clase = "") => {
    const b = documento.createElement("button");
    b.type = "button";
    b.className = `cg-boton ${clase}`.trim();
    b.textContent = t;
    b.addEventListener("click", fn);
    return b;
  };
  const ui = {
    video,
    mensaje(t, botones = []) {
      texto.textContent = t;
      acciones.replaceChildren(...botones.map((b) => boton(b.texto, b.alPulsar, b.clase)));
      pegar.hidden = true;
      video.hidden = true;
    },
    // «Pegar enlace» is always there under the scan: the Mac offers «Copiar enlace», and the camera may be refused.
    escanear({ error = "", alEscanear, alPegar, alVolver = null }) {
      ui.mensaje(error, [{ texto: TEXTOS.escanear, alPulsar: alEscanear, clase: "cg-principal" }, ...(alVolver ? [{ texto: TEXTOS.volver, alPulsar: alVolver }] : [])]);
      pegar.hidden = false;
      pegar.onsubmit = (ev) => {
        ev.preventDefault();
        alPegar($("cgEnlace").value);
      };
    },
    confirmar(t) {
      return new Promise((bien) => ui.mensaje(t, [{ texto: TEXTOS.cambiar, alPulsar: () => bien(true), clase: "cg-principal" }, { texto: TEXTOS.cancelar, alPulsar: () => bien(false) }]));
    },
    // The banner over the mounted app, with at most one button.
    aviso(t, accion = null) {
      const aviso = $("cgAviso");
      aviso.textContent = t ?? "";
      if (t && accion) aviso.append(boton(accion.texto, accion.alPulsar));
      aviso.hidden = !t;
    },
  };
  $("cgPegarBoton").textContent = TEXTOS.pegar;
  $("cgEnlace").placeholder = TEXTOS.pegarAyuda;
  return ui;
}

function cargarScript(documento, src) {
  return new Promise((bien, mal) => {
    const s = documento.createElement("script");
    s.src = src;
    s.onload = bien;
    s.onerror = mal;
    documento.head.append(s);
  });
}

// A beat a minute while the page is on screen: what tells the Mac the page is still there (main/movil/relay.js cuts a
// session silent for longer). Shown again, the bridge probes by itself, so the next beat waits its minute.
export function crearLatido({ latir, programar, anular, ms = LATIDO_MS }) {
  let visible = false;
  let tarea = null;
  const parar = () => {
    if (tarea !== null) anular(tarea);
    tarea = null;
  };
  const siguiente = () => {
    tarea = programar(() => {
      tarea = null;
      if (!visible) return;
      latir();
      siguiente();
    }, ms);
  };
  return {
    alVisible(v) {
      if (v === visible) return;
      visible = v;
      if (v) siguiente();
      else parar();
    },
    parar() {
      visible = false;
      parar();
    },
  };
}

// A bare ping inside the tunnel, with no verdict on its pong: it may wait behind upload parts paced against the relay's
// cap and behind a Mac batch of megabytes, and a slow link is not a dead one. The bridge ignores the pong it never asked for.
export function latirPor(gestor) {
  gestor?.actual()?.enviarPuente(JSON.stringify({ t: "ping" })).catch(() => {});
}

// deps, for the tests: base, abrirAlmacen, crearGestor, cargarModulos, montarApp, programar, anular.
export async function iniciar(ventana, documento, deps = {}) {
  // The fragment carries the psk: it leaves the address bar before anything else runs.
  const { hash } = ventana.location;
  const conEnlace = /(?:^#|&)v=/.test(hash);
  if (conEnlace) ventana.history.replaceState(null, "", ventana.location.pathname + ventana.location.search);
  // A <meta> CSP cannot forbid framing: a page framed by another runs nothing.
  if (ventana.top !== ventana) return;
  const base = deps.base ?? new URL("./", import.meta.url).href;
  const ui = crearPantallas(documento);
  const nav = ventana.navigator;
  // The app imports /vendor/*.mjs root-absolute: anywhere else those would come from the network unchecked.
  if (new URL(base).pathname !== "/") return ui.mensaje(TEXTOS.raiz);
  const instalada = ventana.matchMedia?.("(display-mode: standalone)").matches || nav.standalone === true;
  if (esIOS(nav.userAgent, nav.maxTouchPoints) && !instalada) return ui.mensaje(TEXTOS.instalar);
  const subtle = ventana.crypto?.subtle;
  if (!subtle || !nav.serviceWorker || !ventana.indexedDB) return ui.mensaje(TEXTOS.sinSoporte);
  ui.mensaje(TEXTOS.conectando);
  let pantalla = null;
  try {
    pantalla = ventana.sessionStorage.getItem(PANTALLA);
    ventana.sessionStorage.removeItem(PANTALLA);
  } catch {}

  const almacen = (deps.abrirAlmacen ?? abrirAlmacen)(ventana.indexedDB, subtle, (n) => ventana.crypto.getRandomValues(new Uint8Array(n)));
  const limpieza = {
    anularAvisos: async () => {
      const registro = await nav.serviceWorker.getRegistration(base);
      await (await registro?.pushManager?.getSubscription())?.unsubscribe();
    },
    vaciarCache: () => ventana.caches.delete(NOMBRE_CACHE),
    vaciarLocal: () => ventana.localStorage.clear(),
    borrarClave: () => almacen.borrarClave(),
    borrarSala: () => almacen.borrarSala(),
  };
  const crear = deps.crearGestor ?? crearGestor;

  let mapa = null;
  let gestor = null;
  let montada = false;
  let fallida = false;
  let respaldo = null;
  const csp = () => documento.querySelector?.('meta[http-equiv="Content-Security-Policy"]')?.content ?? null;
  const anfitrion = crearAnfitrionApp({ mapa: () => mapa, traer: (ruta) => traerApp(ruta), csp });
  nav.serviceWorker.addEventListener("message", (ev) => {
    const puerto = ev.ports?.[0];
    if (!puerto) return;
    anfitrion(ev.data).then((r) => puerto.postMessage(r, r?.cuerpo?.buffer ? [r.cuerpo.buffer] : []));
  });
  nav.serviceWorker.startMessages?.();
  let latido = null;
  documento.addEventListener("visibilitychange", () => {
    gestor?.alVisible(documento.visibilityState !== "hidden");
    latido?.alVisible(documento.visibilityState === "visible");
  });
  await nav.serviceWorker.register(new URL("sw.js", base).href, { type: "module", scope: base });
  await nav.serviceWorker.ready;
  if (!nav.serviceWorker.controller) await new Promise((bien) => nav.serviceWorker.addEventListener("controllerchange", bien, { once: true }));

  const relays = await ventana
    .fetch(new URL("relays.json", base).href)
    .then((r) => r.json())
    .catch(() => []);
  const [noise, mensajes] = await (deps.cargarModulos ?? (() => Promise.all([import("./noise.js"), import("./tunel-mensajes.js")])))();
  const cargador = {
    version: VERSION_CARGADOR,
    hash: await ventana
      .fetch(new URL("cargador.js", base).href)
      .then((r) => r.arrayBuffer())
      .then((b) => sha256Hex(subtle, new Uint8Array(b)))
      .catch(() => "?"),
    nombre: nombreDeAgente(nav.userAgent, nav.maxTouchPoints),
  };

  // Every session after the first must be of the app the page is running; another map means the Mac changed, and the
  // page starts over rather than run a module of one version next to one of the other.
  async function sesionValida() {
    const ses = await gestor.sesion();
    if (mismoMapa(ses.hola.app, mapa)) return ses;
    ventana.location.reload();
    return new Promise(() => {});
  }

  async function traerApp(ruta) {
    for (;;) {
      const ses = await sesionValida();
      try {
        return await ses.peticion({ metodo: "GET", ruta });
      } catch (err) {
        if (ses.vigente) throw err;
      }
    }
  }

  // The gestor and the bridge both hear the Mac's 4001; the pairing goes once.
  let olvidando = false;
  async function olvidar() {
    if (olvidando) return;
    olvidando = true;
    gestor?.parar();
    await olvidarMac({ almacen: limpieza });
    ventana.location.replace(base);
  }

  // The mounted app has taken the page: a loader screen is shown again from a clean load.
  function irAPantalla(nombre) {
    try {
      ventana.sessionStorage.setItem(PANTALLA, nombre);
    } catch {}
    ventana.location.reload();
  }

  async function hayEmparejado() {
    try {
      const [sala, estatica] = await Promise.all([almacen.leerSala(), almacen.leerClave()]);
      return Boolean(sala && estatica);
    } catch {
      return false;
    }
  }

  // With a pairing stored, «Volver» goes back to it without opening the camera.
  async function pantallaEscanear(error = "") {
    const volverA = (await hayEmparejado()) ? volver : null;
    ui.escanear({ error, alEscanear: escanearCamara, alPegar: (t) => emparejar(t), alVolver: volverA });
  }

  // A scan given up goes back to the stored pairing, if there is one.
  async function volver() {
    await arrancar();
  }

  async function escanearCamara() {
    gestor?.parar();
    let flujo;
    try {
      flujo = await nav.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
      if (!ventana.jsQR) await cargarScript(documento, new URL("vendor/jsQR.js", base).href);
    } catch {
      flujo?.getTracks().forEach((t) => t.stop());
      return pantallaEscanear();
    }
    const { video } = ui;
    let activo = true;
    const parar = (siguiente) => {
      activo = false;
      flujo.getTracks().forEach((t) => t.stop());
      video.srcObject = null;
      video.hidden = true;
      siguiente();
    };
    ui.mensaje(TEXTOS.escanear, [{ texto: TEXTOS.cancelar, alPulsar: () => parar(volver) }]);
    video.hidden = false;
    video.srcObject = flujo;
    await video.play().catch(() => {});
    const lienzo = documento.createElement("canvas");
    const ctx = lienzo.getContext("2d", { willReadFrequently: true });
    const mirar = () => {
      if (!activo) return;
      if (video.videoWidth > 0) {
        lienzo.width = video.videoWidth;
        lienzo.height = video.videoHeight;
        ctx.drawImage(video, 0, 0);
        const img = ctx.getImageData(0, 0, lienzo.width, lienzo.height);
        const leido = ventana.jsQR(img.data, img.width, img.height, { inversionAttempts: "dontInvert" });
        if (leido?.data) return parar(() => emparejar(leido.data));
      }
      ventana.requestAnimationFrame(mirar);
    };
    ventana.requestAnimationFrame(mirar);
  }

  const escanearBoton = { texto: TEXTOS.escanear, alPulsar: () => escanearCamara() };

  function alEstado(e) {
    if (montada) {
      if (e === "quitado") return void olvidar();
      if (e === "caducado") return irAPantalla("caducado");
      if (e === "sin-mac") return ui.aviso(TEXTOS.sinMac);
      if (e === "sin-relay") return ui.aviso(TEXTOS.sinRelay);
      if (e === "sin-acceso") return ui.aviso(TEXTOS.sinAcceso, { texto: TEXTOS.escanear, alPulsar: () => irAPantalla("escanear") });
      if (e === "actualiza") return ui.aviso(TEXTOS.actualiza);
      if (e === "conectado") ui.aviso(null);
      return;
    }
    // Behind «No se pudo cargar la app» the session comes and goes; only «Reintentar» leaves that screen, or a state that
    // needs the person.
    if (fallida && (e === "conectando" || e === "sin-mac" || e === "sin-relay" || e === "conectado" || e === "oculta")) return;
    if (e === "conectando") ui.mensaje(TEXTOS.conectando);
    else if (e === "sin-mac") ui.mensaje(TEXTOS.sinMac, [escanearBoton]);
    else if (e === "sin-relay") ui.mensaje(TEXTOS.sinRelay);
    else if (e === "sin-acceso") ui.mensaje(TEXTOS.sinAcceso, [escanearBoton]);
    else if (e === "ilegible") pantallaEscanear(TEXTOS.noEmparejado);
    else if (e === "caducado") pantallaEscanear(TEXTOS.caducado);
    else if (e === "enlace") {
      // A re-link to the Mac this phone is already paired with: the code was spent, the pairing still stands.
      if (respaldo) {
        const r = respaldo;
        respaldo = null;
        ui.aviso(TEXTOS.gastado);
        conectar(r);
      } else pantallaEscanear(TEXTOS.gastado);
    } else if (e === "actualiza") ui.mensaje(TEXTOS.actualiza);
    else if (e === "sin-soporte") ui.mensaje(TEXTOS.sinSoporte);
    else if (e === "quitado") olvidar();
  }

  async function montarReal(_ses, { alMontar }) {
    const r = await ventana.fetch(new URL("app/", base).href);
    if (!r.ok) throw new Error(`app ${r.status}`);
    montarDocumento(documento, await r.text(), new URL("app/", base).href);
    alMontar();
    ventana.fetch = fetchConAdjuntos({ original: ventana.fetch.bind(ventana), sesion: () => gestor.actual(), base });
    const { arrancarApp } = await import("./arranque-relay.js");
    await arrancarApp({ ventana, documento, abrir: () => abrirSocketTunel(sesionValida), alQuitado: () => gestor?.estado() === "quitado" && olvidar() });
    podarCache(await ventana.caches.open(NOMBRE_CACHE), base, mapa).catch(() => {});
  }

  async function montar(ses) {
    mapa = ses.hola.app;
    try {
      await (deps.montarApp ?? montarReal)(ses, { alMontar: () => (montada = true) });
      montada = true;
      // The stored pairing went on after a spent code: once the app is up, the warning has done its job.
      if (documento.getElementById("cgAviso")?.textContent === TEXTOS.gastado) ui.aviso(null);
    } catch {
      // Half-mounted, the page is the app's and none of the loader's screens is left in it: a clean load shows the failure.
      if (montada) return irAPantalla("fallida");
      fallida = true;
      pantallaFallida();
    }
    // Behind the failure screen too: a session silent past the Mac's limit is cut, and the screen would flicker with
    // every reconnect.
    latido ??= crearLatido({ latir: () => latirPor(gestor), programar: deps.programar ?? ((fn, ms) => ventana.setTimeout(fn, ms)), anular: deps.anular ?? ((t) => ventana.clearTimeout(t)) });
    latido.alVisible(documento.visibilityState === "visible");
  }

  function pantallaFallida() {
    ui.mensaje(TEXTOS.appFallida, [{ texto: TEXTOS.reintentar, alPulsar: () => ventana.location.reload() }]);
  }

  async function conectar({ sala, estatica, psk = null }) {
    gestor?.parar();
    const este = crear({
      relay: sala.relay,
      sala: sala.sala,
      claveMac: deBase64url(sala.clave),
      estatica,
      psk,
      abrirWs: (u) => new ventana.WebSocket(u),
      subtle,
      noise,
      mensajes,
      cargador,
      alEstado: (e) => {
        if (este === gestor) alEstado(e);
      },
    });
    gestor = este;
    este.alVisible(documento.visibilityState !== "hidden");
    este.iniciar();
    const ses = await este.sesion();
    if (este !== gestor) return;
    // Recorded before any of the Mac's code runs, and only once the Mac took the key: a refused pairing leaves nothing.
    if (psk) {
      await almacen.guardarClave(estatica);
      await almacen.guardarSala(sala);
    }
    respaldo = null;
    await montar(ses);
  }

  async function emparejar(texto) {
    const enlace = leerEnlace(fragmentoDe(texto), relays);
    if (enlace.error) return pantallaEscanear(TEXTOS.enlaceMalo);
    gestor?.parar();
    const previa = await almacen.leerSala();
    let estatica = null;
    respaldo = null;
    if (previa && !mismoMac(previa, enlace)) {
      if (!(await ui.confirmar(TEXTOS.otroMac))) return arrancar();
      try {
        await cambiarDeMac({ almacen: limpieza });
      } catch {
        return pantallaEscanear(TEXTOS.noSeBorro);
      }
    } else if (previa) {
      estatica = await almacen.leerClave();
      if (estatica) respaldo = { sala: previa, estatica };
    }
    try {
      estatica ??= await almacen.nuevoPar();
    } catch {
      return ui.mensaje(TEXTOS.sinSoporte);
    }
    await conectar({ sala: { relay: enlace.relay, sala: enlace.sala, clave: aBase64url(enlace.clave) }, estatica, psk: enlace.psk });
  }

  async function arrancar() {
    const [sala, estatica] = await Promise.all([almacen.leerSala(), almacen.leerClave()]);
    if (sala && estatica) return conectar({ sala, estatica });
    await pantallaEscanear();
  }

  if (conEnlace) await emparejar(hash);
  else if (pantalla === "caducado") await pantallaEscanear(TEXTOS.caducado);
  else if (pantalla === "escanear") await pantallaEscanear(TEXTOS.sinAcceso);
  else if (pantalla === "fallida") pantallaFallida();
  else await arrancar();
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  iniciar(window, document).catch(() => {
    const t = document.getElementById("cgTexto");
    if (t) t.textContent = TEXTOS.noAbre;
  });
}
