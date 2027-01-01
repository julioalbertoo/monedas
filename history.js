import { CONFIG } from "./config.js";

const { history: HISTORY_KEY, historySync: SYNC_KEY } = CONFIG.STORAGE_KEYS;
const MAX_ITEMS = 500;

// «Mis monedas» vive en el móvil (para verla al momento y sin conexión) y se copia en la cuenta (ver sync.js).
// Cada usuario tiene su lista: la clave lleva su id.
let userId = "";

const historyKey = () => `${HISTORY_KEY}_${userId}`;
const syncKey = () => `${SYNC_KEY}_${userId}`;

// sync.js se apunta aquí para saber cuándo hay algo que subir.
let onChange = () => {};
export function onHistoryChange(callback) {
  onChange = callback;
}

function read(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key) || "null") || fallback;
  } catch {
    return fallback;
  }
}

// Hay que llamarla al entrar, antes de usar lo demás.
export function setHistoryUser(id) {
  userId = id;
  // Hasta la 1.10.0 había una sola lista por móvil y sin copia: es de quien entre primero, y se sube entera.
  const old = read(HISTORY_KEY, null);
  if (!Array.isArray(old)) return;
  const mine = getHistory();
  const known = new Set(mine.map((item) => String(item.type_id)));
  const added = old.filter((item) => !known.has(String(item.type_id)));
  save([...mine, ...added].sort((a, b) => String(b.date || "").localeCompare(String(a.date || ""))));
  markPending(added.map((item) => item.type_id), "full");
  localStorage.removeItem(HISTORY_KEY);
}

// Cada entrada: { type_id, title, issuer, years, value, thumb, reverseThumb, year, metal, price, date }.
// type_id es el número de la moneda en Numista: con él se vuelve a abrir su ficha.
export function getHistory() {
  const items = userId ? read(historyKey(), []) : [];
  return Array.isArray(items) ? items : [];
}

function save(items) {
  localStorage.setItem(historyKey(), JSON.stringify(items.slice(0, MAX_ITEMS)));
}

// ---------- Cambios sin subir ----------

// { type_id: { kind, rev } }. kind: "full" (moneda nueva), "patch" (solo metal o precio) o "delete".
export function getPending() {
  return read(syncKey(), {});
}

let revCounter = 0;
function markPending(ids, kind) {
  const pending = getPending();
  for (const id of ids) {
    revCounter += 1;
    // Una moneda nueva aún sin subir sigue siendo nueva aunque luego llegue su precio.
    const keep = kind === "patch" && pending[id]?.kind === "full";
    pending[id] = { kind: keep ? "full" : kind, rev: `${Date.now()}-${revCounter}` };
  }
  localStorage.setItem(syncKey(), JSON.stringify(pending));
  onChange();
}

// Ya subidos. Si alguno ha cambiado mientras se subía (otro rev), se queda pendiente.
export function clearPending(uploaded) {
  const pending = getPending();
  for (const [id, { rev }] of Object.entries(uploaded)) if (pending[id]?.rev === rev) delete pending[id];
  localStorage.setItem(syncKey(), JSON.stringify(pending));
}

// Texto igual para dos listas iguales, aunque vengan con los campos en otro orden o falten los vacíos.
function fingerprint(items) {
  return JSON.stringify(items, (key, value) => {
    if (value === "") return undefined;
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)));
  });
}

// La lista de la cuenta pasa a ser la del móvil, menos lo que aún esté sin subir.
export function applyRemote(remote) {
  const pending = getPending();
  const local = getHistory();
  const merged = [
    ...remote.filter((item) => !pending[item.type_id]),
    ...local.filter((item) => pending[item.type_id]),
  ].sort((a, b) => Date.parse(b.date || 0) - Date.parse(a.date || 0));
  const changed = fingerprint(merged) !== fingerprint(local);
  if (changed) save(merged);
  return changed;
}

// ---------- Cambios que hace el usuario ----------

// Si la moneda ya estaba, se actualiza y sube al principio en vez de duplicarse.
export function addToHistory(entry) {
  const items = getHistory().filter((item) => String(item.type_id) !== String(entry.type_id));
  items.unshift({ ...entry, date: new Date().toISOString() });
  save(items);
  markPending([entry.type_id], "full");
}

// Datos que se añaden después para el listado: { price } (ver priceSummary en app.js) o { metal }.
// No cambia el orden ni la fecha.
export function updateHistoryItem(typeId, fields) {
  const items = getHistory();
  const item = items.find((i) => String(i.type_id) === String(typeId));
  if (!item) return;
  Object.assign(item, fields);
  save(items);
  markPending([typeId], "patch");
}

export function removeFromHistory(typeId) {
  save(getHistory().filter((item) => String(item.type_id) !== String(typeId)));
  markPending([typeId], "delete");
}

export function clearHistory() {
  const ids = getHistory().map((item) => item.type_id);
  save([]);
  markPending(ids, "delete");
}

export function isInHistory(typeId) {
  return getHistory().some((item) => String(item.type_id) === String(typeId));
}
