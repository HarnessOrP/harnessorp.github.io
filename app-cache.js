export const NOMBRE_CACHE = "harness-app";

// The loader's own files, which Pages serves: never asked of the Mac, even if its app had a file by the same name.
export const PROPIOS = new Set(["vendor/jsQR.js", "vendor/jsQR.LICENSE"]);

export async function sha256Hex(subtle, bytes) {
  const h = new Uint8Array(await subtle.digest("SHA-256", bytes));
  return Array.from(h, (b) => b.toString(16).padStart(2, "0")).join("");
}

// The path of the Mac's app a request under the loader's scope stands for, or null for the loader's own files. The app
// lives under app/; its files that reach for ../shared/ from the app's root, and its root-absolute /vendor/ imports,
// land beside app/ and are the Mac's too.
export function rutaMac(url, scope) {
  if (typeof url !== "string" || typeof scope !== "string" || !url.startsWith(scope)) return null;
  const crudo = url.slice(scope.length).split(/[?#]/)[0];
  let rel;
  try {
    rel = decodeURIComponent(crudo);
  } catch {
    return null;
  }
  if (rel === "app" || rel === "app/") return "/";
  if (rel.startsWith("app/")) return `/${rel.slice(4)}`;
  if (rel.startsWith("shared/")) return `/${rel}`;
  if (rel.startsWith("vendor/") && !PROPIOS.has(rel)) return `/${rel}`;
  return null;
}

const extension = (ruta) => /\.[A-Za-z0-9]+$/.exec(ruta)?.[0] ?? "";

// Each file is kept under its hash; the extension keeps apart two files with the same bytes and different types.
export const claveCache = (scope, ruta, hash) => new URL(`_app/${hash}${extension(ruta)}`, scope).href;

// The cached bytes are hashed again on every read: an entry that no longer matches the hello's hash is dropped.
export async function leerDeCache(cache, ruta, hashEsperado, subtle) {
  const r = await cache.match(ruta);
  if (!r) return null;
  const cuerpo = new Uint8Array(await r.arrayBuffer());
  if ((await sha256Hex(subtle, cuerpo)) !== hashEsperado) {
    await cache.delete(ruta);
    return null;
  }
  return { cuerpo, tipo: r.headers.get("content-type") ?? "application/octet-stream" };
}

// The service worker's side: ask the page which hash the Mac gives a path, serve it from the cache if it still has
// those bytes, and otherwise have the page bring it through the tunnel. Bytes that do not match are never served.
// preguntar({t:"hash", ruta}) → {hash, csp}; preguntar({t:"traer", ruta}) → {status, tipo, cuerpo}. csp is the page's own
// policy, which the service worker also puts on what it serves.
export function crearServidorApp({ abrirCache, subtle, scope, preguntar, ResponseC = globalThis.Response }) {
  return async function servir(ruta) {
    const { hash, csp = null } = (await preguntar({ t: "hash", ruta })) ?? {};
    if (typeof hash !== "string") return { status: 404 };
    const cache = await abrirCache();
    const clave = claveCache(scope, ruta, hash);
    const guardado = await leerDeCache(cache, clave, hash, subtle);
    if (guardado) return { status: 200, ...guardado, csp };
    const r = (await preguntar({ t: "traer", ruta })) ?? {};
    if (r.status !== 200 || !(r.cuerpo instanceof Uint8Array)) return { status: Number.isInteger(r.status) && r.status !== 200 ? r.status : 502 };
    if ((await sha256Hex(subtle, r.cuerpo)) !== hash) return { status: 502 };
    const tipo = typeof r.tipo === "string" ? r.tipo : "application/octet-stream";
    await cache.put(clave, new ResponseC(r.cuerpo, { headers: { "content-type": tipo } }));
    return { status: 200, cuerpo: r.cuerpo, tipo, csp };
  };
}

// The page's side of the same exchange: the hash from the hello it booted with, and the file from the Mac.
// traer(ruta) → {status, cabeceras, cuerpo}, a RESPUESTA.
export function crearAnfitrionApp({ mapa, traer, csp = () => null }) {
  return async function atender(mensaje) {
    const ruta = mensaje?.ruta;
    if (typeof ruta !== "string") return null;
    const app = mapa();
    if (mensaje.t === "hash") return { hash: app && Object.hasOwn(app, ruta) ? app[ruta] : null, csp: csp() };
    if (mensaje.t !== "traer") return null;
    try {
      const r = await traer(ruta);
      return { status: r.status, tipo: r.cabeceras?.["content-type"] ?? null, cuerpo: r.cuerpo };
    } catch {
      return { status: 503 };
    }
  };
}

// What the hello no longer lists goes: the cache holds the app of one Mac at one version, not its history.
export async function podarCache(cache, scope, mapa) {
  const vigentes = new Set(Object.entries(mapa).map(([ruta, hash]) => claveCache(scope, ruta, hash)));
  for (const peticion of await cache.keys()) {
    const url = typeof peticion === "string" ? peticion : peticion.url;
    if (!vigentes.has(url)) await cache.delete(peticion);
  }
}

export function mismoMapa(a, b) {
  if (!a || !b) return false;
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && b[k] === a[k]);
}

export const esMapa = (app) =>
  !!app && typeof app === "object" && !Array.isArray(app) && Object.hasOwn(app, "/") && Object.entries(app).every(([k, v]) => k.startsWith("/") && typeof v === "string" && /^[0-9a-f]{64}$/.test(v));
