// Copia de «Mis monedas» en la cuenta (Supabase, tabla monedas.coleccion): primero sube lo que ha cambiado
// en el móvil y luego baja la lista, así todos los dispositivos ven lo mismo. Sin conexión, se queda pendiente.
import { db } from "./auth.js";
import { getHistory, getPending, clearPending, applyRemote, onHistoryChange } from "./history.js";

const WAIT_MS = 1000;
const MAX_ITEMS = 500;

const toRow = (item) => ({
  type_id: Number(item.type_id),
  title: item.title || "",
  issuer: item.issuer || "",
  years: item.years || "",
  year: String(item.year || ""),
  value: item.value || "",
  thumb: item.thumb || "",
  reverse_thumb: item.reverseThumb || "",
  metal: item.metal ?? null,
  price: item.price ?? null,
  saved_at: item.date || new Date().toISOString(),
});

function fromRow(row) {
  const item = {
    type_id: Number(row.type_id),
    title: row.title,
    issuer: row.issuer,
    years: row.years,
    value: row.value,
    thumb: row.thumb,
    reverseThumb: row.reverse_thumb,
    year: row.year,
    date: new Date(row.saved_at).toISOString(),
  };
  // Si no se saben, no se ponen: la lista los buscará.
  if (row.metal !== null) item.metal = row.metal;
  if (row.price !== null) item.price = row.price;
  return item;
}

function check({ data, error }) {
  if (error) throw new Error(error.message);
  return data;
}

async function push(userId) {
  const pending = getPending();
  const ids = (kind) => Object.keys(pending).filter((id) => pending[id].kind === kind);
  const items = new Map(getHistory().map((item) => [String(item.type_id), item]));
  const table = () => db.from("coleccion");

  const removed = ids("delete");
  if (removed.length) check(await table().delete().eq("user_id", userId).in("type_id", removed.map(Number)));
  const full = ids("full").filter((id) => items.has(id));
  if (full.length) check(await table().upsert(full.map((id) => ({ ...toRow(items.get(id)), user_id: userId }))));
  // Solo metal y precio, y solo si sigue existiendo: no resucita una moneda quitada desde otro dispositivo.
  for (const id of ids("patch").filter((i) => items.has(i))) {
    const { metal, price } = toRow(items.get(id));
    check(await table().update({ metal, price }).eq("user_id", userId).eq("type_id", Number(id)));
  }
  clearPending(pending);
}

let userId = "";
let onDone = () => {};
let timer = null;
let running = null;

// Estado para enseñar: "ok", "pending" (aún sin subir) o "error".
export let syncState = "pending";

async function run() {
  const user = userId;
  try {
    await push(user);
    const rows = check(await db.from("coleccion").select("*").eq("user_id", user).order("saved_at", { ascending: false }).limit(MAX_ITEMS));
    if (user !== userId) return;
    const changed = applyRemote(rows.map(fromRow));
    syncState = Object.keys(getPending()).length ? "pending" : "ok";
    onDone(changed);
  } catch {
    if (user !== userId) return;
    syncState = "error";
    onDone(false);
  }
}

// De una en una: si ya hay una en marcha, se espera a que acabe.
export function syncNow() {
  clearTimeout(timer);
  if (!userId) return Promise.resolve();
  running = (running || Promise.resolve()).then(run);
  return running;
}

// callback(changed): al acabar cada copia. changed: la lista del móvil ha cambiado.
export function startSync(id, callback) {
  userId = id;
  onDone = callback;
  syncState = "pending";
  return syncNow();
}

export function stopSync() {
  clearTimeout(timer);
  userId = "";
}

onHistoryChange(() => {
  syncState = "pending";
  clearTimeout(timer);
  timer = setTimeout(syncNow, WAIT_MS);
});
window.addEventListener("online", syncNow);
