const BASE = "harness-cargador";
const TABLA = "datos";
const X25519 = { name: "X25519" };
const USOS = ["deriveBits"];

const promesa = (peticion) =>
  new Promise((bien, mal) => {
    peticion.onsuccess = () => bien(peticion.result);
    peticion.onerror = () => mal(peticion.error);
  });

// IndexedDB of the loader's origin: «clave», the phone's X25519 pair with a non-extractable private key, and «sala», which
// Mac it is paired with ({ relay, sala, clave }). Kept apart so the wipe can take them out one by one, in its order.
//
// WebKit bug 312279 (Safari 26.4): a non-extractable X25519 CryptoKey stored in IndexedDB reads back as null, while
// AES-GCM keys come back whole. nuevoPar keeps the native key when a read-back of it works; otherwise the private key is
// made extractable once, wrapped with a non-extractable AES-GCM key, and «clave» holds that AES key and the wrapped
// bytes. README.md › «La clave del iPhone» has the trade-off.
export function abrirAlmacen(idb = globalThis.indexedDB, subtle = globalThis.crypto?.subtle, aleatorio = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n))) {
  let base = null;
  const abrir = () => {
    base ??= new Promise((bien, mal) => {
      const p = idb.open(BASE, 1);
      p.onupgradeneeded = () => p.result.createObjectStore(TABLA);
      p.onsuccess = () => bien(p.result);
      p.onerror = () => mal(p.error);
    });
    return base;
  };
  const tabla = async (modo) => (await abrir()).transaction(TABLA, modo).objectStore(TABLA);
  const leer = async (k) => (await promesa((await tabla("readonly")).get(k))) ?? null;
  const guardar = async (k, v) => void (await promesa((await tabla("readwrite")).put(v, k)));
  const borrar = async (k) => void (await promesa((await tabla("readwrite")).delete(k)));

  async function nativaGuardable(privada) {
    try {
      await guardar("prueba", { privada });
      return Boolean((await leer("prueba"))?.privada);
    } catch {
      // A store that refuses the key outright (DataCloneError, quota) cannot keep it natively either.
      return false;
    } finally {
      await borrar("prueba").catch(() => {});
    }
  }

  const desenvolver = ({ aes, iv, bytes }) => subtle.unwrapKey("pkcs8", bytes, aes, { name: "AES-GCM", iv }, X25519, false, USOS);

  async function nuevoPar() {
    const par = await subtle.generateKey(X25519, false, USOS);
    const publica = new Uint8Array(await subtle.exportKey("raw", par.publicKey));
    if (await nativaGuardable(par.privateKey)) return { publica, privada: par.privateKey };
    const abierto = await subtle.generateKey(X25519, true, USOS);
    const aes = await subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["wrapKey", "unwrapKey"]);
    const iv = aleatorio(12);
    const bytes = new Uint8Array(await subtle.wrapKey("pkcs8", abierto.privateKey, aes, { name: "AES-GCM", iv }));
    const envuelta = { aes, iv, bytes };
    return { publica: new Uint8Array(await subtle.exportKey("raw", abierto.publicKey)), privada: await desenvolver(envuelta), envuelta };
  }

  async function leerClave() {
    const v = await leer("clave");
    if (!v?.publica) return null;
    if (!v.envuelta) return v.privada ? v : null;
    try {
      return { publica: v.publica, privada: await desenvolver(v.envuelta), envuelta: v.envuelta };
    } catch {
      return null;
    }
  }

  return {
    nuevoPar,
    leerClave,
    guardarClave: (par) => guardar("clave", par.envuelta ? { publica: par.publica, envuelta: par.envuelta } : { publica: par.publica, privada: par.privada }),
    borrarClave: async () => {
      await borrar("clave");
      await borrar("prueba");
    },
    leerSala: () => leer("sala"),
    guardarSala: (v) => guardar("sala", v),
    borrarSala: () => borrar("sala"),
  };
}
