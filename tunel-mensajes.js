import { MAX_NOISE, LARGO_TAG } from "./noise.js";

export const TIPO = Object.freeze({ PUENTE: 1, PETICION: 2, RESPUESTA: 3, ADJUNTO: 4, ESTADO: 5 });

const TIPOS = new Set(Object.values(TIPO));
const CABECERA = 13;
export const MAX_TROZO = MAX_NOISE - LARGO_TAG - CABECERA;

// What the phone sends is capped as the Mac caps it; what the Mac sends is larger, because a chat's history in UTF-8
// can pass 1 MiB (100 messages of 8,000 characters).
export const MAX_DEL_MOVIL = 1048576;
export const MAX_DEL_MAC = 8 * 1048576;

// The steps of an ADJUNTO body: one byte of step, the upload's id (4 bytes big-endian), then the step's data. A PARTE
// carries no offset, so the phone sends them strictly one after another.
export const ADJUNTO = Object.freeze({ INICIO: 1, PARTE: 2, FIN: 3, RESULTADO: 4 });
export const CABECERA_ADJUNTO = 5;
export const MAX_PARTE = MAX_DEL_MOVIL - CABECERA_ADJUNTO;

// The first byte of every payload between the phone and the Mac over the relay: a Noise handshake message, or a
// transport frame of the message channel. A handshake byte on a phone id that has a session starts that phone over.
export const TRAMA = Object.freeze({ HANDSHAKE: 1, TRANSPORTE: 2 });

export const prologoRelay = (sala) => new TextEncoder().encode(`harness-movil:${sala}`);

export function crearCanalMensajes({ envio, recibo, mandar, alMensaje, alRoto, maxMensaje = 1048576, maxEnvio = maxMensaje, maxEnCurso = 8 }) {
  let roto = false;
  let colaEnvio = Promise.resolve();
  let colaRecibo = Promise.resolve();
  const salientes = new Set();
  const enCurso = new Map();
  let reservado = 0;

  function romper(motivo) {
    if (roto) return;
    roto = true;
    enCurso.clear();
    reservado = 0;
    alRoto(motivo);
  }

  // Each chunk is encrypted and handed to mandar inside the same queued step, so frames leave in nonce order.
  function mandarTrozo(trama) {
    const paso = colaEnvio.then(async () => {
      if (roto) throw new Error("canal roto");
      try {
        mandar(await envio.cifrar(trama));
      } catch (error) {
        romper("envio");
        throw error;
      }
    });
    colaEnvio = paso.catch(() => {});
    return paso;
  }

  async function enviar(tipo, id, cuerpo) {
    if (roto) throw new Error("canal roto");
    if (!TIPOS.has(tipo)) throw new RangeError(`tipo de mensaje desconocido: ${tipo}`);
    if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) throw new RangeError(`id de mensaje fuera de rango: ${id}`);
    if (cuerpo.length > maxEnvio) throw new RangeError("grande");
    if (salientes.has(id)) throw new Error(`id de mensaje en curso: ${id}`);
    salientes.add(id);
    try {
      let offset = 0;
      do {
        const largo = Math.min(MAX_TROZO, cuerpo.length - offset);
        const trama = new Uint8Array(CABECERA + largo);
        const vista = new DataView(trama.buffer);
        vista.setUint8(0, tipo);
        vista.setUint32(1, id);
        vista.setUint32(5, cuerpo.length);
        vista.setUint32(9, offset);
        trama.set(cuerpo.subarray(offset, offset + largo), CABECERA);
        // Awaiting each chunk before queueing the next lets other messages interleave instead of waiting behind a large one.
        await mandarTrozo(trama);
        offset += largo;
      } while (offset < cuerpo.length);
    } finally {
      salientes.delete(id);
    }
  }

  async function procesar(trama) {
    if (roto) return;
    let claro;
    try {
      claro = await recibo.descifrar(trama);
    } catch {
      return romper("cifrado");
    }
    if (claro.length < CABECERA) return romper("formato");
    const vista = new DataView(claro.buffer, claro.byteOffset, claro.byteLength);
    const tipo = vista.getUint8(0);
    const id = vista.getUint32(1);
    const total = vista.getUint32(5);
    const offset = vista.getUint32(9);
    const trozo = claro.subarray(CABECERA);
    if (!TIPOS.has(tipo)) return romper("formato");
    if (total > maxMensaje) return romper("grande");
    let mensaje = enCurso.get(id);
    const nuevo = !mensaje;
    if (nuevo) {
      if (offset !== 0) return romper("formato");
      mensaje = { tipo, total, trozos: [], recibidos: 0 };
    } else if (mensaje.tipo !== tipo || mensaje.total !== total) {
      return romper("formato");
    }
    if (offset !== mensaje.recibidos || trozo.length > total - offset || (trozo.length === 0 && total > 0)) return romper("formato");
    // Full chunks only, save the last: a peer cannot hold the reserved bytes as thousands of tiny pieces.
    if (offset + trozo.length < total && trozo.length !== MAX_TROZO) return romper("formato");
    // Memory follows the bytes actually received; the body is joined only once the message is complete.
    mensaje.trozos.push(trozo);
    mensaje.recibidos += trozo.length;
    if (mensaje.recibidos < total) {
      if (nuevo) {
        if (enCurso.size >= maxEnCurso || reservado + total > maxMensaje * 2) return romper("grande");
        enCurso.set(id, mensaje);
        reservado += total;
      }
      return;
    }
    if (!nuevo) {
      enCurso.delete(id);
      reservado -= total;
    }
    const cuerpo = new Uint8Array(total);
    let pos = 0;
    for (const t of mensaje.trozos) {
      cuerpo.set(t, pos);
      pos += t.length;
    }
    alMensaje({ tipo, id, cuerpo });
  }

  function recibir(trama) {
    const paso = colaRecibo.then(() => procesar(trama));
    colaRecibo = paso.catch(() => {});
    return paso;
  }

  return { enviar, recibir };
}
