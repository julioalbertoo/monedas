// Actualización automática: GitHub Pages deja que el navegador guarde la página 10 minutos, y una página
// abierta no se entera de las versiones nuevas. Al abrir la app, al volver a ella y al cambiar de pantalla
// se mira qué versión hay publicada; si es otra, la página se recarga sola con ella.
const CHECK_GAP_MS = 30 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const TRIED_KEY = "monedas_update_tried";
const VIEW_KEY = "monedas_update_view";

const current = document.querySelector(".app-version").textContent.trim();
let lastCheckAt = 0;
let latest = "";

// La dirección con «?v=» se salta las copias guardadas; una vez cargada, se deja limpia.
if (new URLSearchParams(location.search).has("v")) history.replaceState(history.state, "", location.pathname);

async function publishedVersion() {
  const response = await fetch(`${location.pathname}?v=${Date.now()}`, { cache: "no-store" });
  if (!response.ok) return "";
  const page = new DOMParser().parseFromString(await response.text(), "text/html");
  return page.querySelector(".app-version")?.textContent.trim() || "";
}

// canReload: dice si se puede recargar sin que se pierda nada (una foto a medias, un texto…).
// Si no se puede, se vuelve a intentar en el siguiente aviso. view: pantalla a la que volver después.
export async function checkForUpdate(canReload, view) {
  if (Date.now() - lastCheckAt >= CHECK_GAP_MS) {
    lastCheckAt = Date.now();
    try {
      latest = (await publishedVersion()) || latest;
    } catch {
      // Sin conexión: se sigue con la versión que hay.
    }
  }
  if (!latest || latest === current || !canReload()) return;
  // Si tras recargar sigue llegando la antigua, no se entra en bucle: se espera un rato para repetir.
  try {
    const tried = JSON.parse(sessionStorage.getItem(TRIED_KEY) || "{}");
    if (tried.version === latest && Date.now() - tried.at < RETRY_MS) return;
    sessionStorage.setItem(TRIED_KEY, JSON.stringify({ version: latest, at: Date.now() }));
    sessionStorage.setItem(VIEW_KEY, view());
  } catch {
    return;
  }
  location.replace(`${location.pathname}?v=${encodeURIComponent(latest)}`);
}

// Pantalla que se estaba viendo antes de actualizar («» si no viene de una actualización).
export function viewBeforeUpdate() {
  try {
    const view = sessionStorage.getItem(VIEW_KEY) || "";
    sessionStorage.removeItem(VIEW_KEY);
    return view;
  } catch {
    return "";
  }
}
