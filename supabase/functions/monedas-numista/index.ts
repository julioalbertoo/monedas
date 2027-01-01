// Intermediario de la API de Numista para Monedas: la llave vive aquí (secreto NUMISTA_KEY), nunca en el móvil.
import { CORS, json, checkUser, wrap, getKey, adminClient } from "../_shared/common.ts";

const BASE_URL = "https://api.numista.com/v3";
// Solo lo que usa la app: lista de países, búsqueda, ficha, años de la moneda y sus precios.
const ALLOWED_PATH = /^\/(issuers|types|types\/\d+|types\/\d+\/issues|types\/\d+\/issues\/\d+\/prices)$/;

// Respuestas que casi no cambian: se guardan 30 días en monedas.cache, compartidas entre todos los usuarios,
// y no gastan cupo. Las búsquedas (/types) no: casi nunca se repiten.
// Con ellas va «at»: cuándo las dio Numista, para que el móvil sepa lo viejas que son.
const CACHEABLE = (path: string) => path !== "/types";
const CACHE_MS = 30 * 24 * 60 * 60 * 1000;

async function readCache(key: string): Promise<{ body: string; at: number } | null> {
  const since = new Date(Date.now() - CACHE_MS).toISOString();
  const { data } = await adminClient().schema("monedas").from("cache").select("data, at").eq("key", key).gt("at", since).maybeSingle();
  return data ? { body: JSON.stringify(data.data), at: Date.parse(data.at) } : null;
}

async function writeCache(key: string, text: string): Promise<void> {
  try {
    const cache = () => adminClient().schema("monedas").from("cache");
    const { error } = await cache().upsert({ key, data: JSON.parse(text), at: new Date().toISOString() });
    if (error) console.error("cache", error.message);
    // Lo caducado se borra, no se guarda más de 30 días.
    await cache().delete().lt("at", new Date(Date.now() - CACHE_MS).toISOString());
  } catch (err) {
    console.error("cache", err);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const denied = await checkUser(req);
  if (denied) return denied;

  let payload: { path?: string; params?: Record<string, string> };
  try {
    payload = await req.json();
  } catch {
    return json({ error: "bad_request" }, 400);
  }
  const path = String(payload.path || "");
  if (!ALLOWED_PATH.test(path)) return json({ error: "bad_path" }, 400);

  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(payload.params || {})) query.set(name, String(value));
  query.sort();
  const cacheKey = `${path}?${query}`;
  if (CACHEABLE(path)) {
    const saved = await readCache(cacheKey).catch(() => null);
    if (saved) return json({ status: 200, ...saved });
  }

  const key = await getKey("numista");
  if (!key) return json({ error: "missing_key" }, 500);
  const response = await fetch(`${BASE_URL}${path}?${query}`, { headers: { "Numista-API-Key": key } });
  if (!CACHEABLE(path) || !response.ok) return wrap(response);
  const text = await response.text();
  // Se guarda después de contestar, para no hacer esperar.
  // @ts-ignore EdgeRuntime solo existe en Supabase
  EdgeRuntime.waitUntil(writeCache(cacheKey, text));
  return json({ status: response.status, body: text });
});
