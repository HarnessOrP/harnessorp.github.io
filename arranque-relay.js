// The app's boot: the bridge rides the relay session, «quitado» goes back to the loader's pairing, and only the Mac's word
// inside the tunnel may say the phone was removed. The app's modules come from app/, through the service worker.
// abrir: a socket-like view of the next tunnel session (tunel.js abrirSocketTunel).
export async function arrancarApp({ ventana, documento, abrir, alQuitado }) {
  const [{ crearPuente }, { crearLocales, temaInicial }, { atajosFuera }, { alCambiarVersion }, { disposicionFallida }] = await Promise.all([
    import("./app/movil/puente.js"),
    import("./app/movil/locales.js"),
    import("./app/movil/atajos.js"),
    import("./app/movil/version.js"),
    import("./app/disposicion.js"),
  ]);
  const raiz = documento.documentElement;
  const initialTheme = temaInicial(ventana.localStorage, ventana.matchMedia?.bind(ventana));
  raiz.dataset.themeChoice = initialTheme;
  raiz.dataset.theme = initialTheme === "sistema" ? (ventana.matchMedia?.("(prefers-color-scheme: dark)").matches ? "oscuro" : "claro") : initialTheme;

  ventana.panel = crearPuente({
    abrir,
    local: crearLocales({ storage: ventana.localStorage, abrirVentana: (...args) => ventana.open(...args), portapapeles: ventana.navigator.clipboard ?? null }),
    onEstado: (estado, version) => {
      const mostrar = (e) => (raiz.dataset.conexion = e);
      if (estado === "version") {
        return alCambiarVersion({
          storage: { getItem: (k) => ventana.sessionStorage.getItem(k), setItem: (k, v) => ventana.sessionStorage.setItem(k, v) },
          version: String(version),
          recargar: () => ventana.location.reload(),
          mostrar,
        });
      }
      if (estado === "sin-respuesta") {
        raiz.dataset.ultima = String(version);
        return mostrar("reconectando");
      }
      delete raiz.dataset.ultima;
      mostrar(estado);
      if (estado === "quitado") alQuitado();
    },
    initialTheme,
    documento,
  });

  atajosFuera(ventana);

  try {
    await import("./app/app.js");
  } catch (error) {
    disposicionFallida(documento.body, error);
  }
}
