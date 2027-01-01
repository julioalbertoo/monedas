import { CONFIG } from "./config.js";
import { callFunction } from "./auth.js";

const RESPONSE_FIELDS = [
  "issuer",
  "issuer_en",
  "denomination",
  "denomination_en",
  "year",
  "currency",
  "ruler",
  "commemorative",
  "composition_hint",
  "side_seen",
  "visible_text",
  "confidence",
];

const SYSTEM_PROMPT =
  "Eres un experto en numismática. Te doy una o dos fotos de una misma moneda (una cara o las dos). " +
  "Devuelve SOLO un JSON, sin texto alrededor, con estos campos exactos: " +
  "issuer, issuer_en, denomination, denomination_en, year, currency, ruler, commemorative, composition_hint, side_seen, visible_text, confidence. " +
  'issuer: país o entidad que emite la moneda, en castellano (p. ej. "España"); en los euros, el país de la cara nacional. ' +
  'issuer_en: el mismo emisor en inglés (p. ej. "Spain"). ' +
  'denomination: valor facial en castellano, con número y unidad (p. ej. "50 céntimos", "1 peseta", "2 euros"). ' +
  'denomination_en: el valor como lo escriben los catálogos en inglés (p. ej. "50 Euro Cent", "1 Peseta", "2 Euro", "1 Cent"). ' +
  "year: el año acuñado que se lee en la moneda, solo cifras. " +
  'currency: nombre de la moneda (p. ej. "euro", "peseta", "dólar"). ' +
  "ruler: rey, reina o gobernante que aparece o se nombra, si lo hay. " +
  "commemorative: qué conmemora, si es conmemorativa. " +
  'composition_hint: metal aparente (p. ej. "cobre", "latón", "bimetálica", "plata"). ' +
  'side_seen: "anverso", "reverso" o "ambas". ' +
  'visible_text: los textos legibles de la moneda, separados por " / ". ' +
  "Puedes deducir el país o el valor por el diseño aunque no estén escritos, pero no inventes el año. " +
  "Usa null en cualquier campo que no puedas deducir con certeza. " +
  "confidence es un número entre 0 y 1 que indica cuánto confías en tu lectura global.";

const MODEL_TIMEOUT_MS = 15000;

function userText(count) {
  return count > 1 ? "Las dos fotos son las dos caras de la misma moneda. Identifícala." : "Identifica esta moneda.";
}

// images: una o dos fotos (data URL). Gemma no admite instrucciones de sistema: a ese modelo se le dan dentro del mensaje.
function buildMessages(model, images) {
  const parts = images.map((url) => ({ type: "image_url", image_url: { url } }));
  if (model.startsWith("gemma")) {
    return [{ role: "user", content: [{ type: "text", text: `${SYSTEM_PROMPT}\n\n${userText(images.length)}` }, ...parts] }];
  }
  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: [{ type: "text", text: userText(images.length) }, ...parts] },
  ];
}

function extractJson(text) {
  const match = (text || "").match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

// Con los campos principales basta: si a un modelo se le olvida alguno secundario, se pone a null
// en vez de descartar su respuesta y gastar otro modelo.
const REQUIRED_FIELDS = ["issuer", "denomination", "year", "confidence"];

function hasExpectedShape(data) {
  if (!data || !REQUIRED_FIELDS.every((field) => field in data)) return false;
  for (const field of RESPONSE_FIELDS) if (!(field in data)) data[field] = null;
  return true;
}

// Google devuelve el error a veces como objeto y a veces dentro de una lista.
function errorMessageFrom(bodyText) {
  try {
    const parsed = JSON.parse(bodyText);
    const error = Array.isArray(parsed) ? parsed[0]?.error : parsed?.error;
    return error?.message || bodyText;
  } catch {
    return bodyText;
  }
}

const INVALID_KEY_MESSAGE = "La llave de Google Gemini guardada en el servidor no es válida. Avisa a quien gestiona la app.";

function describeError(status, bodyText) {
  const message = errorMessageFrom(bodyText);
  if (/api key/i.test(message) || status === 401) {
    return INVALID_KEY_MESSAGE;
  }
  if (/location/i.test(message)) {
    return "El plan gratuito de Gemini no está disponible desde tu país.";
  }
  if (status === 429) {
    return "se ha agotado su cupo gratuito por ahora";
  }
  if (status === 404) {
    return `El modelo no existe en Gemini: ${message.slice(0, 200)}`;
  }
  return `Gemini respondió con un error (código ${status}): ${message.slice(0, 200)}`;
}

// La llamada pasa por la función monedas-gemini, que añade la llave. Devuelve la respuesta de Gemini
// con la misma forma que fetch (ok, status, text) para tratarla igual que antes.
// signal (opcional): para dejarla a medias si otro modelo ya ha contestado.
async function postChat(body, timeoutMs, signal) {
  const controller = new AbortController();
  if (signal) signal.addEventListener("abort", () => controller.abort());
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const { status, body: text } = await callFunction("monedas-gemini", { action: "chat", body }, controller.signal);
    return { ok: status >= 200 && status < 300, status, text: async () => text };
  } finally {
    clearTimeout(timer);
  }
}

async function tryModel(model, images, signal) {
  let response;
  try {
    response = await postChat(
      {
        model,
        messages: buildMessages(model, images),
        temperature: 0.1,
        // Margen amplio: los modelos Flash "piensan" antes de responder y eso también consume tokens.
        max_tokens: 4096,
      },
      MODEL_TIMEOUT_MS,
      signal
    );
  } catch (err) {
    if (err && err.name === "AbortError") {
      return { ok: false, detail: `tiempo agotado (${MODEL_TIMEOUT_MS / 1000} s)` };
    }
    // Fallo de la sesión o del servidor de Monedas: ningún modelo va a funcionar.
    if (err && err.server) {
      return { ok: false, detail: err.message, stop: true, sessionError: Boolean(err.authError) };
    }
    return { ok: false, detail: `error de red: ${err && err.message ? err.message : err}` };
  }

  const body = await response.text();
  if (!response.ok) {
    const detail = describeError(response.status, body);
    return {
      ok: false,
      detail,
      stop: detail === INVALID_KEY_MESSAGE,
      quotaError: response.status === 429,
      // 404: Google ha retirado ese modelo; se salta sin contar como fallo.
      notFound: response.status === 404,
    };
  }

  let text;
  try {
    text = JSON.parse(body)?.choices?.[0]?.message?.content;
  } catch {
    return { ok: false, detail: `respuesta inesperada: ${body.slice(0, 200)}` };
  }
  const data = extractJson(text);
  if (!hasExpectedShape(data)) {
    return { ok: false, detail: `la IA no devolvió el JSON pedido: ${(text || "(vacío)").slice(0, 200)}` };
  }
  if (data.confidence !== null && data.confidence < 0.3) {
    return { ok: false, detail: `confianza baja (${data.confidence})`, data };
  }
  return { ok: true, data };
}

// Si un modelo no ha contestado en este tiempo, se pregunta también al siguiente sin dejar de esperar al primero.
const HEDGE_MS = 4000;
const MAX_PARALLEL = 3;

// Pregunta a los modelos por orden y se queda con la primera respuesta buena. El siguiente entra
// en cuanto uno falla o si el último lleva HEDGE_MS sin contestar.
function race(models, images, attempts, onSlow) {
  return new Promise((resolve) => {
    const stopAll = new AbortController();
    const queue = [...models];
    let running = 0;
    let timer = null;
    let backupsAdded = false;
    let done = false;

    function finish(result) {
      done = true;
      clearTimeout(timer);
      stopAll.abort();
      resolve(result);
    }

    async function next() {
      clearTimeout(timer);
      if (done || running >= MAX_PARALLEL) return;
      if (!queue.length && !backupsAdded) {
        // La lista de respaldos se le pide a Google solo si hace falta.
        backupsAdded = true;
        running += 1;
        queue.push(...(await backupModels()));
        running -= 1;
        if (done) return;
      }
      const model = queue.shift();
      if (!model) {
        if (!running) finish(null);
        return;
      }
      running += 1;
      timer = setTimeout(() => {
        if (onSlow) onSlow();
        next();
      }, HEDGE_MS);
      const result = await tryModel(model, images, stopAll.signal);
      running -= 1;
      if (done) return;
      if (result.ok) {
        finish({ ok: true, data: result.data, modelUsed: model, attempts });
        return;
      }
      attempts.push({
        model,
        detail: result.detail,
        quotaError: Boolean(result.quotaError),
        notFound: Boolean(result.notFound),
      });
      if (result.stop) {
        // Con la llave mal o sin sesión, ningún modelo va a funcionar: no se gasta tiempo en el resto.
        finish({ ok: false, reason: result.detail, authError: result.sessionError, attempts });
        return;
      }
      if (onSlow) onSlow();
      next();
    }

    next();
  });
}

// images: lista con una o dos fotos (data URL) de la misma moneda. onSlow: avisa de que va más lento de lo normal.
export async function identify(images, onSlow) {
  const { primaryModel, fallbackModel } = CONFIG.AI_PROVIDER;
  const attempts = [];
  const result = await race([primaryModel, fallbackModel], images, attempts, onSlow);
  if (result) return result;
  const counted = attempts.filter((a) => !a.notFound);
  if (counted.length && counted.every((a) => a.quotaError)) {
    return {
      ok: false,
      reason:
        "Se ha agotado el cupo gratuito de Gemini por ahora. Inténtalo más tarde (el cupo se renueva cada día).",
      attempts,
    };
  }
  if (attempts.some((a) => a.quotaError)) {
    return {
      ok: false,
      reason:
        "Gemini está sin cupo gratuito o saturado ahora mismo. Espera unos minutos y pulsa «Reintentar».",
      attempts,
    };
  }
  return {
    ok: false,
    reason: "No se pudo identificar la moneda. Prueba con otra foto, de frente y con más luz, o añade la otra cara.",
    attempts,
  };
}

export async function testAiConnection() {
  let response;
  try {
    response = await postChat(
      {
        model: CONFIG.AI_PROVIDER.pingModel,
        messages: [{ role: "user", content: "Responde solo con la palabra: ok" }],
        max_tokens: 20,
      },
      20000
    );
  } catch (err) {
    if (err && err.server) return { ok: false, reason: err.message, authError: err.authError };
    return { ok: false, reason: "No se pudo contactar con Google Gemini. Comprueba tu conexión a internet." };
  }
  const body = await response.text();
  if (!response.ok) {
    return { ok: false, reason: describeError(response.status, body) };
  }
  try {
    if (Array.isArray(JSON.parse(body).choices)) {
      return { ok: true, reason: "Conexión correcta: Gemini ha respondido." };
    }
  } catch {
    // cae al mensaje de abajo
  }
  return { ok: false, reason: `Respuesta inesperada de Gemini: ${body.slice(0, 120)}` };
}

// Google retira modelos cada pocos meses, así que los de respaldo se le preguntan a Google
// (a través de la función) en vez de fijarlos en el código. La lista se pide una vez por visita.
const MAX_BACKUPS = 4;
let modelNamesPromise = null;

async function fetchModelNames() {
  const { status, body } = await callFunction("monedas-gemini", { action: "models" });
  if (status !== 200) throw new Error(`código ${status}`);
  return new Set(JSON.parse(body).names || []);
}

// Versión de un modelo ("gemini-3.8-flash" → 3.8) para probar antes los más nuevos.
const modelVersion = (name) => Number((/-(\d+(?:\.\d+)?)/.exec(name) || [])[1]) || 0;

// Modelos que entienden fotos y devuelven texto: Gemini Flash (normal o Lite) y Gemma grandes.
// Se dejan fuera las variantes de voz, imagen, vídeo, etc. y las versiones de prueba.
function isUsefulModel(name) {
  if (/^gemini-\d+(\.\d+)?-flash(-lite)?$/.test(name)) return true;
  const gemma = /^gemma-\d+(?:\.\d+)?-(\d+)b-it$/.exec(name);
  return Boolean(gemma) && Number(gemma[1]) >= 12;
}

async function backupModels() {
  const { primaryModel, fallbackModel, extraModels = [] } = CONFIG.AI_PROVIDER;
  if (!modelNamesPromise) {
    modelNamesPromise = fetchModelNames().catch(() => {
      modelNamesPromise = null;
      return null;
    });
  }
  const names = await modelNamesPromise;
  // Si Google no da la lista, se usan los de la configuración tal cual.
  if (!names) return extraModels;
  const skip = new Set([primaryModel, fallbackModel]);
  const configured = extraModels.filter((m) => names.has(m) && !skip.has(m));
  const found = [...names]
    .filter((m) => isUsefulModel(m) && !skip.has(m) && !configured.includes(m))
    // Primero Gemini (del más nuevo al más viejo) y Gemma al final.
    .sort((a, b) => Number(a.startsWith("gemma")) - Number(b.startsWith("gemma")) || modelVersion(b) - modelVersion(a));
  return [...configured, ...found].slice(0, MAX_BACKUPS);
}
