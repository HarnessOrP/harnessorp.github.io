export const MAX_NOISE = 65535;
export const LARGO_TAG = 16;

const LARGO_CLAVE = 32;
const MAX_NONCE = 0xffffffffffffffffn;
const VACIO = new Uint8Array(0);

const PATRONES = {
  IK: [
    ["e", "es", "s", "ss"],
    ["e", "ee", "se"],
  ],
  IKpsk2: [
    ["e", "es", "s", "ss"],
    ["e", "ee", "se", "psk"],
  ],
};

export class NoiseError extends Error {
  constructor(codigo) {
    super(`noise: ${codigo}`);
    this.name = "NoiseError";
    this.codigo = codigo;
  }
}

function unir(...partes) {
  const salida = new Uint8Array(partes.reduce((n, p) => n + p.length, 0));
  let pos = 0;
  for (const p of partes) {
    salida.set(p, pos);
    pos += p.length;
  }
  return salida;
}

function nonce(n) {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setBigUint64(4, n, false);
  return iv;
}

async function hmac(subtle, clave, datos) {
  const k = await subtle.importKey("raw", clave, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await subtle.sign("HMAC", k, datos));
}

async function hkdf(subtle, ck, ikm, salidas) {
  const temp = await hmac(subtle, ck, ikm);
  const out1 = await hmac(subtle, temp, Uint8Array.of(1));
  const out2 = await hmac(subtle, temp, unir(out1, Uint8Array.of(2)));
  if (salidas === 2) return [out1, out2];
  return [out1, out2, await hmac(subtle, temp, unir(out2, Uint8Array.of(3)))];
}

async function sha256(subtle, datos) {
  return new Uint8Array(await subtle.digest("SHA-256", datos));
}

async function dh(subtle, privada, publica) {
  const clave = await subtle.importKey("raw", publica, { name: "X25519" }, true, []);
  return new Uint8Array(await subtle.deriveBits({ name: "X25519", public: clave }, privada, 256));
}

async function nuevaEfimera(subtle) {
  const par = await subtle.generateKey({ name: "X25519" }, false, ["deriveBits"]);
  return { publica: new Uint8Array(await subtle.exportKey("raw", par.publicKey)), privada: par.privateKey };
}

function importarAes(subtle, k) {
  const aes = subtle.importKey("raw", k, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  aes.catch(() => {});
  return aes;
}

// Only the non-extractable AES CryptoKey is kept; the raw key bytes are not referenced after import.
function estadoCifrado(subtle, inicial, n = 0n) {
  let aes = inicial === null ? null : importarAes(subtle, inicial);
  const siguiente = () => {
    if (n >= MAX_NONCE) throw new NoiseError("nonce");
    return nonce(n);
  };
  return {
    tieneClave: () => aes !== null,
    async cifrar(ad, texto) {
      if (aes === null) return texto;
      const iv = siguiente();
      n += 1n;
      return new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: ad }, await aes, texto));
    },
    async descifrar(ad, cifrado) {
      if (aes === null) return cifrado;
      const claro = new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: siguiente(), additionalData: ad }, await aes, cifrado));
      n += 1n;
      return claro;
    },
    async rekey() {
      const bloque = await subtle.encrypt({ name: "AES-GCM", iv: nonce(MAX_NONCE), additionalData: VACIO }, await aes, new Uint8Array(LARGO_CLAVE));
      aes = importarAes(subtle, new Uint8Array(bloque, 0, LARGO_CLAVE));
      await aes;
    },
  };
}

async function estadoSimetrico(subtle, nombre) {
  const bytes = new TextEncoder().encode(nombre);
  let h = bytes.length <= 32 ? unir(bytes, new Uint8Array(32 - bytes.length)) : await sha256(subtle, bytes);
  let ck = h;
  let cs = estadoCifrado(subtle, null);
  const mezclarHash = async (datos) => {
    h = await sha256(subtle, unir(h, datos));
  };
  return {
    mezclarHash,
    tieneClave: () => cs.tieneClave(),
    async mezclarClave(ikm) {
      const [a, b] = await hkdf(subtle, ck, ikm, 2);
      ck = a;
      cs = estadoCifrado(subtle, b);
    },
    async mezclarClaveYHash(ikm) {
      const [a, b, c] = await hkdf(subtle, ck, ikm, 3);
      ck = a;
      await mezclarHash(b);
      cs = estadoCifrado(subtle, c);
    },
    async cifrarYHash(texto) {
      const cifrado = await cs.cifrar(h, texto);
      await mezclarHash(cifrado);
      return cifrado;
    },
    async descifrarYHash(cifrado) {
      const texto = await cs.descifrar(h, cifrado);
      await mezclarHash(cifrado);
      return texto;
    },
    async partir() {
      const claves = await hkdf(subtle, ck, VACIO, 2);
      ck = null;
      h = null;
      cs = null;
      return claves;
    },
  };
}

export function crearCifrador(subtle, clave, { soloPruebas = false, nonce: inicial } = {}) {
  if (inicial !== undefined && soloPruebas !== true) throw new NoiseError("solo-pruebas");
  const cs = estadoCifrado(subtle, clave, inicial ?? 0n);
  let cola = Promise.resolve();
  let roto = false;
  // Operations run strictly in call order: the nonce is an implicit counter, so two overlapping calls must not race for it.
  const enCola = (paso) => {
    const resultado = cola.then(() => {
      if (roto) throw new NoiseError("roto");
      return paso();
    });
    cola = resultado.catch(() => {});
    return resultado;
  };
  return {
    cifrar: (texto) =>
      enCola(() => {
        if (texto.length + LARGO_TAG > MAX_NOISE) throw new NoiseError("grande");
        return cs.cifrar(VACIO, texto);
      }),
    descifrar: (cifrado) =>
      enCola(async () => {
        try {
          if (cifrado.length < LARGO_TAG || cifrado.length > MAX_NOISE) throw new NoiseError("formato");
          return await cs.descifrar(VACIO, cifrado);
        } catch {
          // With an implicit counter nonce a replayed, reordered or altered frame all look the same: the tag fails.
          // The receiver stays broken so the peer gets no second guess.
          roto = true;
          throw new NoiseError("nonce");
        }
      }),
    rekey: () => enCola(() => cs.rekey()),
  };
}

export function crearHandshake({ subtle, rol, patron, estatica, remotaEstatica, psk, prologo, efimera, soloPruebas = false }) {
  const mensajes = PATRONES[patron];
  if (!mensajes) throw new NoiseError("patron");
  if (rol !== "iniciador" && rol !== "respondedor") throw new NoiseError("rol");
  if (efimera !== undefined && soloPruebas !== true) throw new NoiseError("solo-pruebas");
  const conPsk = patron.includes("psk");
  if (conPsk ? psk?.length !== LARGO_CLAVE : psk !== undefined) throw new NoiseError("psk");
  if (rol === "iniciador" && remotaEstatica?.length !== LARGO_CLAVE) throw new NoiseError("remota");
  const iniciador = rol === "iniciador";
  let e = efimera ?? null;
  let re = null;
  let rs = iniciador ? remotaEstatica.slice() : null;
  let paso = 0;
  let ocupado = false;
  let roto = false;
  let terminado = false;
  let rsLista = false;
  let claves = null;
  let partido = false;

  let simetrico = (async () => {
    const ss = await estadoSimetrico(subtle, `Noise_${patron}_25519_AESGCM_SHA256`);
    await ss.mezclarHash(prologo);
    await ss.mezclarHash(iniciador ? rs : estatica.publica);
    return ss;
  })();
  simetrico.catch(() => {});

  const dhs = {
    ee: () => dh(subtle, e.privada, re),
    es: () => (iniciador ? dh(subtle, e.privada, rs) : dh(subtle, estatica.privada, re)),
    se: () => (iniciador ? dh(subtle, estatica.privada, re) : dh(subtle, e.privada, rs)),
    ss: () => dh(subtle, estatica.privada, rs),
  };

  function soltar() {
    simetrico = null;
    e = null;
    re = null;
    estatica = null;
    psk = null;
  }

  async function turno(escribo, accion) {
    if (roto) throw new NoiseError("roto");
    const mio = (paso % 2 === 0) === iniciador;
    if (ocupado || paso >= mensajes.length || mio !== escribo) throw new NoiseError("turno");
    ocupado = true;
    try {
      const ss = await simetrico;
      const salida = await accion(ss, mensajes[paso]);
      // A message that carries s is only accepted after its payload tag, which follows ss, checks out; from then on rs is authenticated.
      if (!escribo && mensajes[paso].includes("s")) rsLista = true;
      paso += 1;
      if (paso === mensajes.length) {
        claves = await ss.partir();
        terminado = true;
        rsLista = true;
        soltar();
      }
      return salida;
    } catch (error) {
      roto = true;
      soltar();
      throw error instanceof NoiseError ? error : new NoiseError("handshake");
    } finally {
      ocupado = false;
    }
  }

  return {
    escribir: (payload) =>
      turno(true, async (ss, tokens) => {
        const partes = [];
        for (const token of tokens) {
          if (token === "e") {
            e ??= await nuevaEfimera(subtle);
            partes.push(e.publica);
            await ss.mezclarHash(e.publica);
            if (conPsk) await ss.mezclarClave(e.publica);
          } else if (token === "s") {
            partes.push(await ss.cifrarYHash(estatica.publica));
          } else if (token === "psk") {
            await ss.mezclarClaveYHash(psk);
          } else {
            await ss.mezclarClave(await dhs[token]());
          }
        }
        partes.push(await ss.cifrarYHash(payload));
        const mensaje = unir(...partes);
        if (mensaje.length > MAX_NOISE) throw new NoiseError("grande");
        return mensaje;
      }),
    leer: (mensaje) =>
      turno(false, async (ss, tokens) => {
        if (mensaje.length > MAX_NOISE) throw new NoiseError("grande");
        let pos = 0;
        const tomar = (largo) => {
          if (pos + largo > mensaje.length) throw new NoiseError("formato");
          const trozo = mensaje.slice(pos, pos + largo);
          pos += largo;
          return trozo;
        };
        for (const token of tokens) {
          if (token === "e") {
            re = tomar(LARGO_CLAVE);
            await ss.mezclarHash(re);
            if (conPsk) await ss.mezclarClave(re);
          } else if (token === "s") {
            const cifrada = tomar(LARGO_CLAVE + (ss.tieneClave() ? LARGO_TAG : 0));
            try {
              rs = await ss.descifrarYHash(cifrada);
            } catch {
              throw new NoiseError("handshake");
            }
          } else if (token === "psk") {
            await ss.mezclarClaveYHash(psk);
          } else {
            await ss.mezclarClave(await dhs[token]());
          }
        }
        if (mensaje.length - pos < (ss.tieneClave() ? LARGO_TAG : 0)) throw new NoiseError("formato");
        try {
          return await ss.descifrarYHash(mensaje.slice(pos));
        } catch {
          throw new NoiseError("handshake");
        }
      }),
    get terminado() {
      return terminado;
    },
    partir() {
      if (partido) throw new NoiseError("partido");
      if (!terminado || roto) throw new NoiseError("turno");
      partido = true;
      const [c1, c2] = claves;
      claves = null;
      const [envio, recibo] = iniciador ? [c1, c2] : [c2, c1];
      return { envio: crearCifrador(subtle, envio), recibo: crearCifrador(subtle, recibo) };
    },
    remotaEstatica: () => (rsLista && !roto ? rs.slice() : null),
  };
}
