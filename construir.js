const MARCA = "__CSP__";

// A relay is wss://, or ws:// on this machine for the local test server; the CSP names its origin, the path is the
// link's business.
export function origenRelay(relay) {
  let u;
  try {
    u = new URL(relay);
  } catch {
    throw new Error(`relay no válido: ${JSON.stringify(String(relay))}`);
  }
  const local = u.hostname === "127.0.0.1" || u.hostname === "localhost";
  if (u.protocol !== "wss:" && !(u.protocol === "ws:" && local)) throw new Error(`relay no válido: ${JSON.stringify(String(relay))}`);
  if (u.username || u.password || u.search || u.hash) throw new Error(`relay no válido: ${JSON.stringify(String(relay))}`);
  return `${u.protocol}//${u.host}`;
}

export function cspCargador(relays) {
  if (!Array.isArray(relays)) throw new Error("relays.json tiene que ser una lista de URLs");
  const origenes = [...new Set(relays.map(origenRelay))];
  // style-src as the desktop's own CSP: the app's terminal writes inline styles. Scripts stay 'self' only.
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "worker-src 'self'",
    ["connect-src 'self'", ...origenes].join(" "),
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

const atributo = (texto) => texto.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

// relays: the parsed relays.json, a list of relay URLs.
export function construirIndice({ relays, plantilla }) {
  const partes = String(plantilla).split(MARCA);
  if (partes.length !== 2) throw new Error(`la plantilla tiene que llevar ${MARCA} una vez`);
  return partes.join(atributo(cspCargador(relays)));
}
