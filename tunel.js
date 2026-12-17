import { esMapa } from "./app-cache.js";

// The protocol versions this loader speaks (design R2): it keeps at least the previous one when a new one comes.
export const VERSIONES = Object.freeze([1]);
// From the socket's open to the Mac's hello: a relay that swallows message 2 must not leave the phone waiting for ever.
export const ABRIR_MS = 30_000;
// The Mac breaks its channel past 8 messages half-received or 2 × 1 MiB reserved (tunel-mensajes.js): the phone keeps
// below both, as the Mac does towards the phone.
export const ENVIOS_EN_VUELO = 6;
export const ESPERA_INICIAL_MS = 500;
export const ESPERA_MAXIMA_MS = 15_000;
export const CIERRE_QUITADO = 4001;
// What a dropped tunnel looks like to the bridge: an unauthenticated cut, never a reason to forget anything.
export const CIERRE_CORTE = 1006;

// The relay closes a phone past 600 frames a minute (4029): uploads keep the socket below 500 in any 60 s, counting every
// frame it sent, so a cold load followed by a 25 MiB upload never reaches the cap.
export const RITMO_TRAMAS = 500;
export const RITMO_MS = 60_000;
// Handshakes in a row with no message 2, with a Mac in the room, before the phone suggests scanning again.
export const SIN_M2_AVISO = 3;
// An open tunnel brings the Mac's state every few seconds, and each frame wakes the relay's room, which the free plan
// bills (design R5): this long after the page hides, the phone lets the session go, and shown again it comes back by IK.
export const OCULTA_MS = 5_000;
// The bridge's lines leave in batches of this window, one PUENTE message of newline-separated lines, as the Mac's do: a
// held key in the terminal would otherwise pass the relay's 600 frames a minute.
export const LOTE_MS = 50;

export function crearRitmo({ ahora, programar, max = RITMO_TRAMAS, ventanaMs = RITMO_MS }) {
  let marcas = [];
  const limpiar = (t) => {
    while (marcas.length && t - marcas[0] >= ventanaMs) marcas.shift();
  };
  return {
    anotar() {
      marcas.push(ahora());
    },
    reiniciar() {
      marcas = [];
    },
    // Resolves once n more frames fit in the window; waits on the injected clock for the oldest ones to leave it.
    async esperar(n) {
      for (;;) {
        const t = ahora();
        limpiar(t);
        if (marcas.length + n <= max || marcas.length === 0) return;
        const k = Math.min(marcas.length, marcas.length + n - max);
        await new Promise((r) => programar(r, marcas[k - 1] + ventanaMs - t));
      }
    },
  };
}

export const esperaTras = (intentos) => Math.min(ESPERA_MAXIMA_MS, ESPERA_INICIAL_MS * 2 ** Math.min(intentos, 10));

const ID_MAX = 0x7fffffff;
const VACIO = new Uint8Array(0);
const codificar = (texto) => new TextEncoder().encode(texto);
const decodificar = (bytes) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);

function json(bytes) {
  try {
    return JSON.parse(decodificar(bytes));
  } catch {
    return null;
  }
}

const conByte = (byte, cuerpo) => {
  const out = new Uint8Array(1 + cuerpo.length);
  out[0] = byte;
  out.set(cuerpo, 1);
  return out;
};

// Message 2's payload: the highest common version the Mac chose, which has to be one this loader speaks.
export function versionDe(payload) {
  const v = json(payload)?.v;
  if (!Array.isArray(v) || v.length !== 1) return null;
  return VERSIONES.includes(v[0]) ? v[0] : null;
}

export function codificarPeticion({ metodo = "GET", ruta, cabeceras = {}, cuerpo = null }) {
  const cabecera = codificar(JSON.stringify({ metodo, ruta, cabeceras }));
  const resto = cuerpo ?? VACIO;
  const out = new Uint8Array(4 + cabecera.length + resto.length);
  new DataView(out.buffer).setUint32(0, cabecera.length);
  out.set(cabecera, 4);
  out.set(resto, 4 + cabecera.length);
  return out;
}

export function leerRespuesta(cuerpo) {
  if (cuerpo.length < 4) return null;
  const largo = new DataView(cuerpo.buffer, cuerpo.byteOffset, 4).getUint32(0);
  if (largo > cuerpo.length - 4) return null;
  const cabecera = json(cuerpo.subarray(4, 4 + largo));
  if (!cabecera || !Number.isInteger(cabecera.status)) return null;
  const cabeceras = cabecera.cabeceras && typeof cabecera.cabeceras === "object" ? cabecera.cabeceras : {};
  return { status: cabecera.status, cabeceras, cuerpo: cuerpo.slice(4 + largo) };
}

function adjuntoDe(paso, subida, datos) {
  const out = new Uint8Array(5 + datos.length);
  out[0] = paso;
  new DataView(out.buffer).setUint32(1, subida);
  out.set(datos, 5);
  return out;
}

// One Noise session as the page uses it: the bridge's lines, requests for the app's files and uploads. Its lines wait
// until someone listens, so the hello the loader read first is also the bridge's first frame.
function crearSesion({ canal, mensajes, ritmo, alCerrar, alSubir = () => {}, programar, anular, loteMs = LOTE_MS }) {
  const { TIPO, ADJUNTO, MAX_TROZO, MAX_DEL_MOVIL, MAX_PARTE, CABECERA_ADJUNTO: CABECERA_PARTE } = mensajes;
  const reserva = 2 * MAX_DEL_MOVIL;
  let ids = 1;
  let subidas = 1;
  let vigente = true;
  let codigo = null;
  let oyente = null;
  let puentes = Promise.resolve();
  const lineas = [];
  const alFin = new Set();
  const pendientes = new Map();
  const resultados = new Map();
  const esperan = [];
  let enVuelo = 0;
  let reservado = 0;
  let lote = null;

  const siguienteId = () => {
    const id = ids;
    ids = ids >= ID_MAX ? 1 : ids + 1;
    return id;
  };

  function soltar() {
    while (esperan.length) {
      const p = esperan[0];
      if (enVuelo >= ENVIOS_EN_VUELO || reservado + p.cuerpo.length > reserva) return;
      esperan.shift();
      enVuelo += 1;
      reservado += p.cuerpo.length;
      canal
        .enviar(p.tipo, p.id, p.cuerpo)
        .then(p.bien, p.mal)
        .finally(() => {
          enVuelo -= 1;
          reservado -= p.cuerpo.length;
          soltar();
        });
    }
  }

  // A message of one chunk never sits half-received on the Mac; longer ones wait their turn within its caps.
  function enviarMedido(tipo, cuerpo, id = siguienteId()) {
    if (!vigente) return Promise.reject(new Error("sesión cerrada"));
    if (cuerpo.length <= MAX_TROZO) return canal.enviar(tipo, id, cuerpo);
    return new Promise((bien, mal) => {
      esperan.push({ tipo, id, cuerpo, bien, mal });
      soltar();
    });
  }

  function vaciarLote() {
    const l = lote;
    lote = null;
    if (!l) return;
    anular(l.tarea);
    const cuerpo = new Uint8Array(l.bytes - 1);
    let pos = 0;
    for (const parte of l.partes) {
      if (pos > 0) cuerpo[pos++] = 10;
      cuerpo.set(parte, pos);
      pos += parte.length;
    }
    // One batch after the other: a long batch and a short one sent together would complete out of order.
    const paso = puentes.then(() => enviarMedido(TIPO.PUENTE, cuerpo));
    puentes = paso.catch(() => {});
    paso.then(l.bien, l.mal);
  }

  // Parts go strictly one after another: a PARTE carries no offset, so the Mac writes them in the order they come.
  async function subirYa({ chatId, nombre, total, leer }) {
    const subida = subidas;
    subidas = subidas >= 0xffffffff ? 1 : subidas + 1;
    let hecho = false;
    const resultado = new Promise((bien, mal) => resultados.set(subida, { bien, mal }));
    resultado.then(
      () => (hecho = true),
      () => (hecho = true),
    );
    const paso = (p, datos) => enviarMedido(TIPO.ADJUNTO, adjuntoDe(p, subida, datos));
    await paso(ADJUNTO.INICIO, codificar(JSON.stringify({ chatId, nombre, total })));
    for (let pos = 0; pos < total && !hecho; pos += MAX_PARTE) {
      const datos = await leer(pos, Math.min(MAX_PARTE, total - pos));
      if (hecho) break;
      await ritmo.esperar(Math.ceil((datos.length + CABECERA_PARTE) / MAX_TROZO));
      if (hecho) break;
      await paso(ADJUNTO.PARTE, datos);
    }
    if (!hecho) await paso(ADJUNTO.FIN, VACIO);
    return resultado;
  }

  const sesion = {
    hola: null,
    get vigente() {
      return vigente;
    },
    get codigo() {
      return codigo;
    },
    enviarMedido,
    enviarPuente(texto) {
      if (!vigente) return Promise.reject(new Error("sesión cerrada"));
      const bytes = codificar(texto);
      if (lote && lote.bytes + bytes.length + 1 > MAX_DEL_MOVIL) vaciarLote();
      if (!lote) {
        lote = { partes: [], bytes: 0, tarea: null };
        lote.hecho = new Promise((bien, mal) => Object.assign(lote, { bien, mal }));
        lote.tarea = programar(vaciarLote, loteMs);
      }
      lote.partes.push(bytes);
      lote.bytes += bytes.length + 1;
      return lote.hecho;
    },
    peticion(peticion) {
      const id = siguienteId();
      return new Promise((bien, mal) => {
        pendientes.set(id, { bien, mal });
        enviarMedido(TIPO.PETICION, codificarPeticion(peticion), id).catch((err) => {
          pendientes.delete(id);
          mal(err);
        });
      });
    },
    // The gestor counts uploads in flight: a page that hides during one keeps its session until it ends.
    async subir(datos) {
      alSubir(1);
      try {
        return await subirYa(datos);
      } finally {
        alSubir(-1);
      }
    },
    alPuente(fn) {
      oyente = fn;
      for (const l of lineas.splice(0)) fn(l);
    },
    alFin(fn) {
      if (!vigente) fn(codigo);
      else alFin.add(fn);
    },
    cerrar() {
      if (vigente) alCerrar(sesion);
    },
    lineas(texto) {
      for (const l of texto.split("\n")) {
        if (!l) continue;
        if (oyente) oyente(l);
        else lineas.push(l);
      }
    },
    recibir(tipo, id, cuerpo) {
      if (tipo === TIPO.PUENTE) {
        let texto;
        try {
          texto = decodificar(cuerpo);
        } catch {
          return;
        }
        sesion.lineas(texto);
      } else if (tipo === TIPO.RESPUESTA) {
        const p = pendientes.get(id);
        if (!p) return;
        pendientes.delete(id);
        p.bien(leerRespuesta(cuerpo) ?? { status: 502, cabeceras: {}, cuerpo: VACIO });
      } else if (tipo === TIPO.ADJUNTO && cuerpo.length >= 5 && cuerpo[0] === ADJUNTO.RESULTADO) {
        const subida = new DataView(cuerpo.buffer, cuerpo.byteOffset + 1, 4).getUint32(0);
        const r = resultados.get(subida);
        if (!r) return;
        resultados.delete(subida);
        const datos = json(cuerpo.subarray(5));
        r.bien(Number.isInteger(datos?.status) ? datos : { status: 502 });
      }
    },
    terminar(code) {
      if (!vigente) return;
      vigente = false;
      codigo = code;
      const error = new Error("sesión cerrada");
      if (lote) {
        anular(lote.tarea);
        lote.mal(error);
        lote = null;
      }
      for (const p of pendientes.values()) p.mal(error);
      pendientes.clear();
      for (const r of resultados.values()) r.mal(error);
      resultados.clear();
      for (const p of esperan.splice(0)) p.mal(error);
      for (const fn of alFin) fn(code);
      alFin.clear();
    },
  };
  return sesion;
}

// The phone's end of the relay: one socket to its room, a Noise IK session (IKpsk2 with the link's psk while pairing),
// and the states the loader shows. Only what the Mac says inside the tunnel may end in «enlace» or «quitado»; every cut
// the relay could fake is «sin-mac» and a retry while the page is visible.
// noise: { crearHandshake }; mensajes: shared/tunel-mensajes.js; cargador: { version, hash, nombre }.
export function crearGestor({ relay, sala, claveMac, estatica, psk = null, abrirWs, subtle, noise, mensajes, cargador, programar = (fn, ms) => setTimeout(fn, ms), anular = (id) => clearTimeout(id), ahora = Date.now, espera = esperaTras, abrirMs = ABRIR_MS, ocultaMs = OCULTA_MS, ritmoTramas = RITMO_TRAMAS, ritmoMs = RITMO_MS, loteMs = LOTE_MS, alEstado = () => {} }) {
  const { TIPO, TRAMA } = mensajes;
  const ritmo = crearRitmo({ ahora, programar, max: ritmoTramas, ventanaMs: ritmoMs });
  let sinM2 = 0;
  let rondaSinM2 = false;
  const url = `${String(relay).replace(/\/+$/, "")}/movil/${sala}`;
  let estado = "parado";
  let encendido = false;
  let visible = true;
  let ws = null;
  let gen = 0;
  let ronda = 0;
  let fase = "parado";
  let hs = null;
  let intentos = 0;
  let reintento = null;
  let espera1 = null;
  let actual = null;
  let pendiente = null;
  let actualCanal = null;
  let cierreOculta = null;
  let subiendo = 0;
  let cerrarTrasSubir = false;
  const esperan = [];

  function cambiar(nuevo) {
    if (estado === nuevo) return;
    estado = nuevo;
    alEstado(nuevo);
  }

  function finSesion(code) {
    const s = actual ?? pendiente;
    actual = null;
    pendiente = null;
    s?.terminar(code);
  }

  function pararEspera() {
    if (espera1 !== null) anular(espera1);
    espera1 = null;
  }

  function enviarWs(bytes) {
    if (ws?.readyState !== 1) throw new Error("relay sin conexión");
    ws.send(bytes);
    ritmo.anotar();
  }

  function soltarWs() {
    const viejo = ws;
    ws = null;
    gen += 1;
    ronda += 1;
    hs = null;
    fase = "parado";
    pararEspera();
    try {
      viejo?.close();
    } catch {}
  }

  // A terminal state: nothing more is tried until the loader starts another gestor. The state is set before the session
  // ends, so whoever hears the bridge close already knows why.
  function parar(final, code = CIERRE_CORTE) {
    encendido = false;
    if (reintento !== null) anular(reintento);
    reintento = null;
    cambiar(final);
    finSesion(code);
    soltarWs();
  }

  function programarReintento() {
    if (reintento !== null || !encendido || !visible) return;
    reintento = programar(() => {
      reintento = null;
      if (encendido && visible && ws === null) conectar();
    }, espera(intentos++));
  }

  // A handshake whose message 1 went out with a Mac in the room and got no message 2 before the relay closed the socket is
  // how a removed phone is refused; it may also be a relay dropping frames, so it only counts towards a hint.
  function cerrarRonda() {
    if (rondaSinM2) sinM2 += 1;
    rondaSinM2 = false;
  }

  // sinAbrir: the socket never opened, so this network does not reach the relay, which says nothing about the Mac.
  function perdido(code = CIERRE_CORTE, { sinAbrir = false } = {}) {
    cerrarRonda();
    finSesion(code);
    soltarWs();
    if (!encendido) return;
    cambiar(sinAbrir ? "sin-relay" : sinM2 >= SIN_M2_AVISO ? "sin-acceso" : "sin-mac");
    programarReintento();
  }

  function alMensaje(mio, { tipo, id, cuerpo }) {
    if (mio !== ronda) return;
    if (tipo === TIPO.ESTADO) {
      const m = json(cuerpo);
      if (m?.t === "enlace") return parar("enlace");
      if (m?.t === "cierre") {
        const code = Number.isInteger(m.code) ? m.code : CIERRE_CORTE;
        if (code === CIERRE_QUITADO) return parar(m.motivo === "caducado" ? "caducado" : "quitado", code);
        return perdido(code);
      }
      return;
    }
    if (fase === "abriendo") {
      if (tipo !== TIPO.PUENTE) return;
      let texto;
      try {
        texto = decodificar(cuerpo);
      } catch {
        return perdido();
      }
      let hola = null;
      try {
        hola = JSON.parse(texto.split("\n")[0]);
      } catch {}
      // A Mac without the app's map in its hello is older than the relay path.
      if (hola?.t !== "hello" || !esMapa(hola.app)) return parar("actualiza");
      const s = pendiente;
      pendiente = null;
      s.hola = hola;
      s.lineas(texto);
      actual = s;
      fase = "abierta";
      intentos = 0;
      // The hello means the Mac holds this key: every later handshake is IK, as a stored pairing's. Kept, the spent psk
      // would turn the next reconnect into «scan again» as soon as the Mac made another link or restarted.
      psk = null;
      pararEspera();
      cambiar("conectado");
      for (const r of esperan.splice(0)) r(s);
      programarCierreOculta();
      return;
    }
    if (fase === "abierta") actual?.recibir(tipo, id, cuerpo);
  }

  async function leerM2(mio, m2) {
    const h = hs;
    hs = null;
    fase = "m2";
    rondaSinM2 = false;
    sinM2 = 0;
    let payload;
    try {
      payload = await h.leer(m2);
    } catch {
      if (mio !== ronda) return;
      // With the link's psk, an unreadable message 2 is a psk the Mac no longer holds, or a relay that forged it. Another
      // try would spend one of the link's five, so the phone stops and asks for a new code.
      if (psk) return parar("ilegible");
      return perdido();
    }
    if (mio !== ronda) return;
    if (versionDe(payload) === null) return parar("actualiza");
    const { envio, recibo } = h.partir();
    fase = "abriendo";
    const canal = mensajes.crearCanalMensajes({
      envio,
      recibo,
      maxMensaje: mensajes.MAX_DEL_MAC,
      maxEnvio: mensajes.MAX_DEL_MOVIL,
      mandar: (cifrado) => {
        if (mio !== ronda) throw new Error("sesión vieja");
        enviarWs(conByte(TRAMA.TRANSPORTE, cifrado));
      },
      alMensaje: (m) => alMensaje(mio, m),
      alRoto: () => {
        if (mio === ronda) perdido();
      },
    });
    pendiente = crearSesion({ canal, mensajes, ritmo, alCerrar: reiniciar, alSubir, programar, anular, loteMs });
    actualCanal = canal;
    pendiente.enviarMedido(TIPO.ESTADO, codificar(JSON.stringify({ t: "cargador", ...cargador }))).catch(() => {});
  }

  async function empezar() {
    cerrarRonda();
    finSesion(CIERRE_CORTE);
    const mio = ++ronda;
    actualCanal = null;
    fase = "m1";
    pararEspera();
    espera1 = programar(() => {
      espera1 = null;
      if (mio !== ronda || fase === "abierta") return;
      // A Mac that refuses a key cuts it at once, so the relay closes the socket within seconds. A round that only runs
      // out of time is a Mac asleep or a socket half-open, and must not tell the person this iPhone was removed.
      rondaSinM2 = false;
      perdido();
    }, abrirMs);
    let h;
    let m1;
    try {
      h = noise.crearHandshake({ subtle, rol: "iniciador", patron: psk ? "IKpsk2" : "IK", estatica, remotaEstatica: claveMac, ...(psk ? { psk } : {}), prologo: mensajes.prologoRelay(sala) });
      m1 = await h.escribir(codificar(JSON.stringify({ v: VERSIONES })));
    } catch {
      if (mio === ronda) parar("sin-soporte");
      return;
    }
    if (mio !== ronda) return;
    hs = h;
    try {
      enviarWs(conByte(TRAMA.HANDSHAKE, m1));
      rondaSinM2 = true;
    } catch {
      perdido();
    }
  }

  function textoRelay(texto) {
    let m = null;
    try {
      m = JSON.parse(texto);
    } catch {}
    if (m?.t !== "relay") return;
    if (m.estado === "sin-mac") {
      // The relay will say «mac» when one comes in: the socket stays and waits for it, with no clock running.
      // With no Mac in the room, a message 1 that got no answer says nothing about this phone.
      rondaSinM2 = false;
      finSesion(CIERRE_CORTE);
      ronda += 1;
      hs = null;
      actualCanal = null;
      fase = "sin-mac";
      pararEspera();
      cambiar("sin-mac");
    } else if (m.estado === "mac" && (fase === "sin-mac" || fase === "abierta")) {
      // Mid-handshake it is ignored: restarting would make unreadable the message 2 already on its way. An open session
      // hearing «mac» with no «sin-mac» before belongs to a Mac that another one replaced.
      cambiar("conectando");
      empezar();
    }
  }

  function binaria(bytes) {
    if (bytes.length === 0) return perdido();
    const tipo = bytes[0];
    const cuerpo = bytes.subarray(1);
    if (tipo === TRAMA.HANDSHAKE && fase === "m1" && hs) return leerM2(ronda, cuerpo);
    if (tipo === TRAMA.TRANSPORTE && actualCanal && (fase === "abriendo" || fase === "abierta")) return actualCanal.recibir(cuerpo);
    perdido();
  }

  function conectar() {
    if (reintento !== null) anular(reintento);
    reintento = null;
    ritmo.reiniciar();
    const g = ++gen;
    let w;
    try {
      w = abrirWs(url);
    } catch {
      return perdido(CIERRE_CORTE, { sinAbrir: true });
    }
    ws = w;
    let abierto = false;
    w.binaryType = "arraybuffer";
    // Frames are decrypted asynchronously, and the Mac's last word («quitado», «enlace») comes right before the relay
    // says «sin-mac» or drops the socket: whatever arrives while a frame is still being read waits for it, so the socket's
    // events are handled in the order they came. The wait always ends: WebCrypto settles every decrypt, with bytes or an
    // error, and a frame that fails breaks the channel.
    let cola = null;
    let pendientes = 0;
    const enOrden = (paso) => {
      if (pendientes === 0) {
        const leyendo = paso();
        if (typeof leyendo?.then !== "function") return;
        pendientes += 1;
        cola = leyendo.catch(() => {}).finally(() => (pendientes -= 1));
        return;
      }
      pendientes += 1;
      cola = cola
        .then(paso)
        .catch(() => {})
        .finally(() => (pendientes -= 1));
    };
    w.addEventListener("open", () => {
      abierto = true;
      if (g === gen) empezar();
    });
    w.addEventListener("message", (ev) => {
      if (g !== gen) return;
      const datos = ev.data;
      enOrden(() => {
        if (g !== gen) return;
        if (typeof datos === "string") return textoRelay(datos);
        return binaria(new Uint8Array(datos));
      });
    });
    w.addEventListener("close", () => {
      enOrden(() => {
        if (g === gen) perdido(CIERRE_CORTE, { sinAbrir: !abierto });
      });
    });
    w.addEventListener("error", () => {});
  }

  function anularCierreOculta() {
    if (cierreOculta !== null) anular(cierreOculta);
    cierreOculta = null;
    cerrarTrasSubir = false;
  }

  function programarCierreOculta() {
    if (visible || cierreOculta !== null || fase !== "abierta") return;
    cierreOculta = programar(() => {
      cierreOculta = null;
      cerrarOculta();
    }, ocultaMs);
  }

  // Nothing is forgotten: the next session is the same pairing by IK. An upload in flight keeps the session until it
  // ends, since its parts carry no offset to resume from.
  function cerrarOculta() {
    if (visible || !encendido || fase !== "abierta") return;
    if (subiendo > 0) {
      cerrarTrasSubir = true;
      return;
    }
    finSesion(CIERRE_CORTE);
    soltarWs();
    cambiar("oculta");
  }

  function alSubir(delta) {
    subiendo += delta;
    if (subiendo > 0 || !cerrarTrasSubir) return;
    cerrarTrasSubir = false;
    cerrarOculta();
  }

  // The bridge dropped its socket (a ping without pong after the phone woke, say): a new relay socket at once.
  function reiniciar(s) {
    if (s !== actual || !encendido) return;
    finSesion(CIERRE_CORTE);
    soltarWs();
    intentos = 0;
    cambiar("conectando");
    if (visible) conectar();
  }

  return {
    iniciar() {
      if (encendido) return;
      encendido = true;
      intentos = 0;
      cambiar("conectando");
      if (visible) conectar();
    },
    parar() {
      if (!encendido) return;
      anularCierreOculta();
      parar("parado");
    },
    // Hidden, the phone stops retrying and lets its session go after OCULTA_MS; shown again, it tries at once.
    alVisible(v) {
      visible = v;
      if (!v) {
        if (reintento !== null) anular(reintento);
        reintento = null;
        programarCierreOculta();
        return;
      }
      anularCierreOculta();
      // A socket kept waiting for the Mac through a while hidden may be one iOS dropped without a close: a new one
      // answers for the room as it is now.
      if (encendido && ws !== null && fase === "sin-mac") soltarWs();
      if (encendido && ws === null) {
        intentos = 0;
        conectar();
      }
    },
    estado: () => estado,
    actual: () => actual,
    sesion: () => (actual ? Promise.resolve(actual) : new Promise((r) => esperan.push(r))),
  };
}

// A WebSocket-like view of the tunnel for the bridge (crearPuente's abrir): it opens on the next session, delivers its
// bridge lines as messages, and closes with the Mac's own code only when the Mac said it inside the tunnel.
export function abrirSocketTunel(obtenerSesion) {
  const s = new EventTarget();
  s.readyState = 0;
  let sesion = null;
  const cerrarCon = (code) => {
    if (s.readyState === 3) return;
    s.readyState = 3;
    s.dispatchEvent(Object.assign(new Event("close"), { code }));
  };
  obtenerSesion().then(
    (ses) => {
      if (s.readyState === 3) return;
      sesion = ses;
      s.readyState = 1;
      ses.alFin((code) => cerrarCon(code ?? CIERRE_CORTE));
      ses.alPuente((linea) => {
        if (s.readyState === 1) s.dispatchEvent(Object.assign(new Event("message"), { data: linea }));
      });
    },
    () => cerrarCon(CIERRE_CORTE),
  );
  s.send = (texto) => {
    if (s.readyState !== 1) throw new Error("túnel sin abrir");
    sesion.enviarPuente(texto).catch(() => {});
  };
  s.close = () => {
    if (s.readyState === 3) return;
    s.readyState = 3;
    sesion?.cerrar();
  };
  return s;
}

const ADJUNTAR = /\/attach\/([^/]+)$/;

function respuestaJson(ResponseC, status, valor) {
  return new ResponseC(JSON.stringify(valor), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}

// The app uploads with fetch to /attach/<chat>; here that request becomes an ADJUNTO upload through the session, answered
// with the Mac's statuses. With no session at hand it fails at once, as a fetch with no network does.
export function fetchConAdjuntos({ original, sesion, base, ResponseC = globalThis.Response, HeadersC = globalThis.Headers }) {
  return async function fetchTunel(entrada, init = {}) {
    const crudo = typeof entrada === "string" || entrada instanceof URL ? String(entrada) : entrada?.url;
    let url = null;
    try {
      url = new URL(crudo, base);
    } catch {}
    const m = url && url.origin === new URL(base).origin ? ADJUNTAR.exec(url.pathname) : null;
    if (!m || String(init.method ?? "GET").toUpperCase() !== "POST") return original(entrada, init);
    let chatId;
    let nombre;
    try {
      chatId = decodeURIComponent(m[1]);
      nombre = decodeURIComponent(new HeadersC(init.headers ?? {}).get("x-nombre") ?? "") || "adjunto";
    } catch {
      return new ResponseC(null, { status: 400 });
    }
    const cuerpo = init.body;
    const blob = cuerpo && typeof cuerpo.arrayBuffer === "function" && typeof cuerpo.size === "number";
    const bytes = cuerpo instanceof ArrayBuffer ? new Uint8Array(cuerpo) : ArrayBuffer.isView(cuerpo) ? new Uint8Array(cuerpo.buffer, cuerpo.byteOffset, cuerpo.byteLength) : null;
    if (!blob && !bytes) return new ResponseC(null, { status: 400 });
    const total = blob ? cuerpo.size : bytes.length;
    const leer = blob ? async (pos, largo) => new Uint8Array(await cuerpo.slice(pos, pos + largo).arrayBuffer()) : async (pos, largo) => bytes.subarray(pos, pos + largo);
    const ses = sesion();
    if (!ses) throw new TypeError("sin conexión con el Mac");
    let r;
    try {
      r = await ses.subir({ chatId, nombre, total, leer });
    } catch {
      throw new TypeError("sin conexión con el Mac");
    }
    if (r.status === 200 && typeof r.ruta === "string") return respuestaJson(ResponseC, 200, { ruta: r.ruta });
    return new ResponseC(null, { status: r.status >= 200 && r.status <= 599 ? r.status : 502 });
  };
}
