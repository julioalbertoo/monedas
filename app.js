import { currentUser, signIn, signOut } from "./auth.js";
import { CONFIG } from "./config.js";
import { testAiConnection, identify } from "./ai.js";
import { testNumistaConnection, findCandidates, searchByText, getType, getIssues, getPrices, yearRange, typeUrl } from "./numista.js";
import { prepareImage } from "./imaging.js";
import { rankCandidates } from "./scoring.js";
import { withFlag } from "./flags.js";
import { cachedSpanish, translateMarked } from "./translate.js";
import { getHistory, addToHistory, removeFromHistory, clearHistory, isInHistory, updateHistoryItem, setHistoryUser } from "./history.js";
import { startSync, stopSync, syncNow, syncState } from "./sync.js";
import { checkForUpdate, viewBeforeUpdate } from "./update.js";

// Mensajes sencillos (la usuaria es una persona mayor): sin detalles de cómo se busca por dentro.
const SEARCH_STEP_LABELS = {
  issuers: "Buscando el país de tu moneda",
  exact: "Buscando monedas parecidas",
  issuer: "Buscando monedas parecidas",
  "issuer-year": "Buscando monedas parecidas",
  "text-year": "Sigo buscando, un momento",
  text: "Sigo buscando, un momento",
  manual: "Buscando",
};

const VIEWS = ["login", "settings", "capture", "results", "detail", "collection"];
// Pestaña que se marca en la barra inferior para cada pantalla.
const TAB_FOR_VIEW = { capture: "capture", results: "capture", collection: "collection", settings: "settings" };

// ---------- Botón «atrás» del navegador ----------
// La app es una sola página: para que «atrás» (o deslizar desde el borde en el iPhone) haga lo mismo que
// «← Volver», cada pantalla de detalle (candidatos, ficha) deja una marca en el historial.
const SUB_VIEWS = ["results", "detail"];
let navDepth = 0;
let skipPop = false;

function pushNav() {
  navDepth += 1;
  history.pushState({ monedas: navDepth }, "");
}

// «← Volver» de la app: pasa por el historial para que el navegador no se descuadre.
function navBack() {
  if (navDepth > 0) history.back();
  else goBack();
}

// Lo que hace «Volver» en la pantalla que se ve ahora.
function goBack() {
  const view = activeView();
  if (view === "detail") detailBack();
  else if (view === "results") resultsBack();
}

window.addEventListener("popstate", (event) => {
  const depth = (event.state && event.state.monedas) || 0;
  if (skipPop) {
    skipPop = false;
    navDepth = depth;
    return;
  }
  const back = depth < navDepth;
  navDepth = depth;
  if (back) goBack();
});

function showView(name) {
  // Al irse a una pestaña principal se borran las marcas: «atrás» ya no tiene a qué volver dentro de la app.
  if (!SUB_VIEWS.includes(name) && navDepth > 0) {
    skipPop = true;
    history.go(-navDepth);
    navDepth = 0;
  }
  if (name === "collection") renderCollection();
  for (const view of VIEWS) {
    document.getElementById(`view-${view}`).classList.toggle("active", view === name);
  }
  // Sin sesión no hay barra: antes de nada hay que entrar.
  document.body.classList.toggle("no-tabbar", name === "login");
  for (const tab of document.querySelectorAll("#tabbar button")) {
    tab.classList.toggle("active", tab.dataset.view === tabFor(name));
  }
  updateApp();
}

// Pestaña de la barra inferior que se marca: la ficha, en la pestaña desde la que se abrió.
function tabFor(name) {
  if (name === "detail") return TAB_FOR_VIEW[detailReturnView];
  return TAB_FOR_VIEW[name];
}

function activeView() {
  return VIEWS.find((view) => document.getElementById(`view-${view}`).classList.contains("active"));
}

// Vuelve a donde estaba la pantalla al irse de ella.
function restoreScroll(y) {
  requestAnimationFrame(() => window.scrollTo(0, y || 0));
}

// Muestra un error en `statusEl`; si es un problema de sesión, añade un botón para volver a entrar.
function showError(statusEl, message, authError = false) {
  statusEl.textContent = `❌ ${message} `;
  if (authError) {
    const button = el("button", "secondary", "Volver a entrar");
    button.type = "button";
    button.addEventListener("click", logout);
    statusEl.append(button);
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

// Texto de Numista que viene en inglés: sale la traducción guardada (o el inglés) y translateMarked
// lo cambia al castellano en cuanto Gemini responde.
function trEl(tag, className, text) {
  const node = el(tag, className, cachedSpanish(text));
  if (text) node.dataset.tr = text;
  return node;
}

function img(className, src, alt = "") {
  const node = el("img", className);
  node.src = src;
  node.alt = alt;
  node.loading = "lazy";
  return node;
}

// Foto de Numista. Numista no siempre deja que otras webs enseñen sus fotos (aunque abiertas sueltas sí se ven),
// así que cada foto se prueba de varias formas hasta que una carga: directa (sin decir desde qué web viene),
// a través de dos intermediarios de imágenes que solo reciben el enlace público de la foto (wsrv.nl e i0.wp.com,
// el de WordPress) y otra vez por wsrv con otra dirección, por si se quedó con un fallo pasajero. Después se pasa
// a la siguiente foto de la lista (p. ej. la miniatura). Si ninguna carga, lo dice.
// (No se usa el emoji 🪙: en el iPhone parece la foto de una moneda de verdad.)
const PHOTO_ROUTES = [
  { name: "directa", url: (src) => src },
  { name: "wsrv", url: (src) => `https://wsrv.nl/?w=800&url=${encodeURIComponent(src)}` },
  { name: "wp.com", url: (src) => `https://i0.wp.com/${src.replace(/^https?:\/\//, "")}?ssl=1&w=800` },
  { name: "wsrv 2", url: (src) => `https://wsrv.nl/?w=800&q=85&url=${encodeURIComponent(src)}` },
];

function noPhoto(className, text = "Sin foto") {
  return el("span", `${className} coin-empty`, text);
}

// failedText: lo que se lee en el círculo si hay foto pero no carga. tried: se añade qué formas se probaron
// (solo en la ficha, donde cabe), para saber por dónde falla.
function coinImg(className, sources, alt = "", failedText = "Foto no disponible", tried = false) {
  const attempts = [];
  for (const src of new Set(sources.filter(Boolean))) {
    for (const route of PHOTO_ROUTES) attempts.push({ name: route.name, url: route.url(src) });
  }
  if (!attempts.length) return noPhoto(className);
  const node = el("img", className);
  node.alt = alt;
  node.loading = "lazy";
  node.referrerPolicy = "no-referrer";
  let attempt = 0;
  node.addEventListener("error", () => {
    attempt += 1;
    if (attempt < attempts.length) {
      node.src = attempts[attempt].url;
      return;
    }
    const empty = noPhoto(className, failedText);
    if (tried) empty.append(el("small", "coin-tried", [...new Set(attempts.map((a) => a.name))].join(" · ")));
    node.replaceWith(empty);
  });
  node.src = attempts[0].url;
  return node;
}

// ---------- Sesión y ajustes ----------

async function showSignedIn(user) {
  document.getElementById("settings-user").textContent = `👤 Has entrado como ${user.email}`;
  setHistoryUser(user.id);
  startSync(user.id, (changed) => {
    if (activeView() !== "collection") return;
    if (changed) renderCollection();
    else showSyncState();
  });
  // Tras actualizarse sola, la app vuelve a la pestaña en la que estaba.
  const before = viewBeforeUpdate();
  showView(["collection", "settings"].includes(before) ? before : "capture");
}

async function logout() {
  // Lo que falte por subir se sube antes de salir, pero sin hacer esperar si no hay conexión.
  await Promise.race([syncNow(), new Promise((resolve) => setTimeout(resolve, 3000))]);
  stopSync();
  await signOut();
  document.getElementById("login-password").value = "";
  document.getElementById("login-status").textContent = "";
  showView("login");
}

function initLogin() {
  const form = document.getElementById("login-form");
  const status = document.getElementById("login-status");
  const submit = document.getElementById("login-submit");
  // Ver lo que se escribe ayuda a no equivocarse con la contraseña en el móvil.
  document.getElementById("login-show-password").addEventListener("change", (event) => {
    document.getElementById("login-password").type = event.target.checked ? "text" : "password";
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const email = document.getElementById("login-email").value;
    const password = document.getElementById("login-password").value;
    if (!email.trim() || !password) {
      status.textContent = "Escribe tu email y tu contraseña.";
      return;
    }
    submit.disabled = true;
    status.textContent = "Entrando...";
    const result = await signIn(email, password).catch(() => ({ ok: false, reason: "No se pudo conectar. Comprueba tu conexión a internet." }));
    submit.disabled = false;
    if (!result.ok) {
      status.textContent = `❌ ${result.reason}`;
      return;
    }
    status.textContent = "";
    document.getElementById("login-password").value = "";
    showSignedIn(result.user);
  });
}

// En el iPhone, al abrir el teclado la barra de abajo se sube con él y tapa la caja en la que
// escribes. Mientras hay una caja de texto activa, la barra se esconde.
function isTextField(target) {
  return target instanceof HTMLInputElement && !["button", "checkbox", "radio", "file"].includes(target.type);
}

function initTypingMode() {
  document.addEventListener("focusin", (event) => {
    if (isTextField(event.target)) document.body.classList.add("typing");
  });
  document.addEventListener("focusout", (event) => {
    if (!isTextField(event.target)) return;
    // Si el foco salta directamente a otra caja, la barra sigue escondida.
    setTimeout(() => {
      if (!isTextField(document.activeElement)) document.body.classList.remove("typing");
    }, 0);
  });
}

function initTabbar() {
  document.getElementById("tabbar").addEventListener("click", (event) => {
    const tab = event.target.closest("button");
    if (tab) {
      showView(tab.dataset.view);
      window.scrollTo(0, 0);
    }
  });
}

function initSettings() {
  document.getElementById("settings-logout").addEventListener("click", logout);

  document.getElementById("settings-test-ai").addEventListener("click", async () => {
    const result = document.getElementById("settings-test-ai-status");
    result.textContent = "Probando...";
    const { ok, reason, authError } = await testAiConnection();
    if (ok) result.textContent = `✅ ${reason}`;
    else showError(result, reason, authError);
  });

  document.getElementById("settings-test-numista").addEventListener("click", async () => {
    const result = document.getElementById("settings-test-numista-status");
    result.textContent = "Probando...";
    const { ok, reason, authError } = await testNumistaConnection();
    if (ok) result.textContent = `✅ ${reason}`;
    else showError(result, reason, authError);
  });
}

// ---------- Candidatos ----------

// Anverso y reverso en pequeño (o «Sin foto» si Numista no tiene).
function coinThumbs(className, front, back) {
  const box = el("div", className);
  const pictures = [front, back].filter(Boolean);
  if (!pictures.length) box.append(noPhoto("coin-thumb"));
  for (const src of pictures) box.append(coinImg("coin-thumb", [src]));
  return box;
}

// Metal en corto («Bimetálica: centro de níquel…» → «Bimetálica»); entero va en la lista de la ficha.
function shortMetal(composition) {
  // Sin la ley: «Plata (,903)» → «Plata».
  const metal = (composition || "").split(/[:(]/)[0].trim();
  return metal.length <= 30 ? metal : "";
}

// Pastilla con el metal. La búsqueda de Numista no lo trae: sale de la ficha, que se pide aparte
// (1 consulta) y se guarda 30 días en el móvil, así que luego «✓ Es esta» ya no gasta.
function metalPill(id) {
  const pill = el("p", "card-metal");
  pill.hidden = true;
  getType(id)
    .then((coin) => {
      const metal = shortMetal(coin.composition);
      if (metal) {
        pill.textContent = metal;
        pill.hidden = false;
      }
    })
    .catch(() => {});
  return pill;
}

function renderCard(candidate, index, owned) {
  const best = index === 0;
  const have = owned.has(String(candidate.id));
  const card = el("article", ["card", best && "card--best", have && "card--owned"].filter(Boolean).join(" "));
  if (best) card.append(el("span", "card-badge", "★ La más parecida"));
  card.append(coinThumbs("card-coins", candidate.thumb, candidate.reverseThumb));

  const body = el("div", "card-body");
  body.append(trEl("h3", null, candidate.title));
  if (have) body.append(el("p", "card-owned", "🪙 Ya la tienes"));
  const place = el("p", null, `${candidate.issuer ? withFlag(candidate.issuer) : "País ?"} · `);
  // Los años juntos: «1759–1771» partido en dos líneas se lee mal.
  place.append(el("span", "nowrap", candidate.years || "Años ?"));
  body.append(place);
  body.append(metalPill(candidate.id));
  if (candidate.matches && candidate.matches.length) {
    body.append(el("p", "card-matches", candidate.matches.map((m) => `✓ ${m}`).join("  ")));
  }
  // Solo el mejor candidato lleva el botón lila: es la acción más probable.
  const select = el("button", best ? "card-select" : "card-select secondary", "✓ Es esta");
  select.type = "button";
  select.addEventListener("click", () => openDetail(candidate));
  body.append(select);

  card.append(body);
  return card;
}

let lastClues = {};
let lastIssuerCode = "";

const RESULTS_FIRST = 5;
const RESULTS_STEP = 10;

// ranked: candidatos ordenados de mejor a peor. Se enseñan 5 al principio y luego de 10 en 10 con «Ver 10 más».
function renderResults(ranked, total, strategy, clues) {
  lastClues = clues;
  const summary = document.getElementById("results-summary");
  const list = document.getElementById("results-list");
  const more = document.getElementById("results-more");
  // Monedas que ya están en «Mis monedas», para marcarlas con «Ya la tienes».
  const owned = new Set(getHistory().map((item) => String(item.type_id)));
  // Numista da una sola página: si hay más, se dice de cuántas se ha elegido.
  const many = Math.max(total, ranked.length);
  const found = many === 1 ? "He encontrado 1 moneda parecida." : `He encontrado ${many} monedas parecidas.`;
  let shown = 0;
  function showMore() {
    const next = ranked.slice(shown, shown + (shown ? RESULTS_STEP : RESULTS_FIRST));
    list.append(...next.map((candidate, i) => renderCard(candidate, shown + i, owned)));
    shown += next.length;
    translateMarked(list);
    summary.textContent = `${found} Mira las fotos y pulsa «✓ Es esta» en la tuya.`;
    const left = ranked.length - shown;
    more.hidden = left <= 0;
    more.textContent =
      left > RESULTS_STEP ? `Ver ${RESULTS_STEP} más (quedan ${left})` : left === 1 ? "Ver la que queda" : `Ver las ${left} que quedan`;
  }
  list.replaceChildren();
  more.onclick = showMore;
  showMore();
  document.getElementById("results-add-side").hidden = !canAddSide();
  // Con muchas parecidas y una sola cara, se propone arriba hacer la foto de la otra.
  document.getElementById("results-side-tip").hidden = !(canAddSide() && many > RESULTS_FIRST);
  document.getElementById("results-clues-json").textContent = JSON.stringify(clues, null, 2);
  if (activeView() !== "results") pushNav();
  showView("results");
  window.scrollTo(0, 0);
}

function resetManualSearch(clues) {
  document.getElementById("results-manual").hidden = true;
  document.getElementById("results-manual-input").value = [clues.issuer, clues.denomination, clues.year].filter(Boolean).join(" ");
  document.getElementById("results-manual-status").textContent = "";
}

// ---------- Ficha ----------

const number = (n, digits = 2) => Number(n).toLocaleString("es-ES", { maximumFractionDigits: digits });

// Numista da la orientación con estas palabras; las que no están se enseñan tal cual.
const ORIENTATIONS = { coin: "Moneda (⇅)", medal: "Medalla (⇈)", variable: "Variable" };

// "2009-12-31" → "31/12/2009"; si no se entiende, tal cual.
function shortDate(value) {
  const [, y, m, d] = /^(\d{4})-(\d{2})-(\d{2})/.exec(value || "") || [];
  if (!y) return value || "";
  if (m === "00") return y;
  return d === "00" ? `${m}/${y}` : `${d}/${m}/${y}`;
}

// Apartado plegable de la ficha: empieza cerrado y se abre al tocar el título.
function foldable(title, ...content) {
  const box = el("details", "detail-fold");
  box.append(el("summary", null, title), ...content);
  return box;
}

// Datos de la ficha que Numista da en inglés.
const TRANSLATED_FACTS = new Set(["Gobernante", "Gobernantes", "Tipo", "Serie", "Conmemora"]);

function factList(rows) {
  const list = el("dl", "detail-facts");
  for (const [term, value] of rows) {
    if (value) list.append(el("dt", null, term), TRANSLATED_FACTS.has(term) ? trEl("dd", null, String(value)) : el("dd", null, String(value)));
  }
  return list;
}

// Una cara de la moneda (anverso, reverso): descripción y leyenda.
function sideFold(title, side) {
  if (!side || !(side.description || side.lettering)) return null;
  const nodes = [];
  if (side.description) nodes.push(el("p", "detail-notes", side.description));
  if (side.lettering) {
    nodes.push(el("p", "detail-sub", "Leyenda"), el("p", "detail-notes detail-lettering", side.lettering));
  }
  if (side.translation) nodes.push(el("p", "detail-sub", "Traducción"), el("p", "detail-notes", side.translation));
  return foldable(title, ...nodes);
}

// Foto grande de una cara; al tocarla se abre entera. sources: la foto grande y, de reserva, la miniatura.
function sidePicture(sources, caption) {
  const figure = el("figure", "detail-side");
  const urls = sources.filter(Boolean);
  if (urls.length) {
    const link = el("a");
    link.href = urls[0];
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.append(coinImg("detail-side-img", urls, caption, "No se ve: tócala para abrirla", true));
    figure.append(link);
  } else {
    figure.append(noPhoto("detail-side-img"));
  }
  figure.append(el("figcaption", null, caption));
  return figure;
}

// ---------- Valoración ----------

// Estados de conservación de Numista, con su nombre en España (de peor a mejor).
const GRADES = [
  ["g", "Muy gastada", "RC"],
  ["vg", "Gastada", "BC"],
  ["f", "Bien conservada", "BC+"],
  ["vf", "Muy bien conservada", "MBC"],
  ["xf", "Excelente", "EBC"],
  ["au", "Casi sin circular", "SC-"],
  ["unc", "Sin circular", "SC"],
];

const money = (amount, currency) =>
  Number(amount).toLocaleString("es-ES", { style: "currency", currency, maximumFractionDigits: amount < 10 ? 2 : 0 });

// Años que se miran cada vez que se pulsa el botón de otros años: cada uno gasta 1 consulta.
const OTHER_YEARS_STEP = 6;

// Tabla de referencia: año, estado y precio. Un estado por fila, para que quepa a lo ancho del móvil.
function otherYearsTable(rows) {
  const sorted = [...rows].sort((a, b) => (a.issue.year ?? Infinity) - (b.issue.year ?? Infinity));
  const table = el("table", "price-table");
  const head = el("tr");
  head.append(el("th", null, "Año"), el("th", null, "Estado"), el("th", null, "Precio"));
  const thead = el("thead");
  thead.append(head);
  table.append(thead);
  for (const { issue, currency, byGrade } of sorted) {
    const body = el("tbody");
    const grades = GRADES.filter(([grade]) => byGrade.has(grade));
    for (const [index, [grade, name, code]] of grades.entries()) {
      const row = el("tr");
      if (index === 0) {
        const year = el("th", null, issue.label);
        year.scope = "rowgroup";
        year.rowSpan = grades.length;
        row.append(year);
      }
      const state = el("td", null, name);
      state.append(el("span", "price-grade", ` (${code})`));
      row.append(state, el("td", null, money(byGrade.get(grade), currency)));
      body.append(row);
    }
    table.append(body);
  }
  return table;
}

// Cuando el año de la moneda no tiene precio: busca los de los años más cercanos, de 6 en 6 y solo al pulsar.
function otherYears(typeId, issue, issues) {
  const distance = (i) => (i.year && issue.year ? Math.abs(i.year - issue.year) : Infinity);
  const pending = issues
    .filter((i) => i !== issue && !i.special)
    .map((i) => ({ i, d: distance(i) }))
    .sort((a, b) => (a.d === b.d ? 0 : a.d - b.d))
    .map(({ i }) => i);
  const box = el("div");
  if (!pending.length) return box;
  const result = el("div");
  const status = el("p", "status");
  status.hidden = true;
  const button = el("button", "secondary", "📊 Ver precios de otros años");
  button.type = "button";
  const rows = [];
  let looked = 0;
  button.addEventListener("click", async () => {
    button.hidden = true;
    status.hidden = false;
    status.className = "status loading";
    status.textContent = "Buscando precios de otros años…";
    let failed = false;
    try {
      for (let n = 0; n < OTHER_YEARS_STEP && pending.length; n += 1) {
        const { currency, prices } = await getPrices(typeId, pending[0].id);
        const other = pending.shift();
        looked += 1;
        if (prices.length) rows.push({ issue: other, currency, byGrade: new Map(prices.map((p) => [p.grade, p.price])) });
        // Si ya se ha cerrado la ficha o elegido otro año, no se gastan más consultas.
        if (!box.isConnected) return;
      }
    } catch (err) {
      failed = true;
      status.className = "status";
      showError(status, `No he podido ver los precios: ${err.message}`, err.authError);
    }
    if (rows.length) {
      result.replaceChildren(
        el("p", "price-sub", "Precios de otros años, como referencia"),
        otherYearsTable(rows),
        el("p", "price-note", "El tuyo puede valer bastante más o menos: cambia mucho según el año. Al vender, suelen pagar menos.")
      );
    }
    if (!failed) {
      status.className = "status";
      status.hidden = rows.length > 0;
      const where = looked === 1 ? "He mirado otra tirada y tampoco tiene" : `He mirado ${looked} tiradas cercanas y tampoco tienen`;
      status.textContent = `${where} precio.`;
    }
    button.textContent = failed ? "↻ Intentarlo otra vez" : `Mirar más años (quedan ${pending.length})`;
    button.hidden = !pending.length;
  });
  box.append(result, status, button);
  return box;
}

// Tabla de precios de un año. Cada año nuevo gasta 1 consulta (luego se guarda 30 días).
// issues: todos los años de la moneda, para ofrecer otros si este no tiene precio.
async function showPrices(out, typeId, issue, issues) {
  const status = el("p", "status loading", "Buscando precios…");
  out.replaceChildren(status);
  const request = {};
  out.priceRequest = request;
  const draw = ({ currency, prices }) => {
    // Si mientras tanto se ha elegido otro año, este ya no se enseña.
    if (out.priceRequest !== request) return;
    if (!prices.length) {
      out.replaceChildren(el("p", "price-note", `Numista no tiene precios de ${issue.year ? `${issue.year}` : "esta moneda"}.`), otherYears(typeId, issue, issues));
      return;
    }
    const byGrade = new Map(prices.map((p) => [p.grade, p.price]));
    const list = el("dl", "price-list");
    for (const [grade, name, code] of GRADES) {
      if (!byGrade.has(grade)) continue;
      const term = el("dt", null, name);
      term.append(el("span", "price-grade", ` (${code})`));
      list.append(term, el("dd", null, money(byGrade.get(grade), currency)));
    }
    out.replaceChildren(
      list,
      el("p", "price-note", "Son precios orientativos de coleccionista. Al venderla, suelen pagar bastante menos.")
    );
  };
  try {
    // Con más de 30 días, se enseña el precio que había y se cambia por el nuevo cuando llega.
    draw(await getPrices(typeId, issue.id, draw));
  } catch (err) {
    if (out.priceRequest !== request) return;
    out.replaceChildren(status);
    status.classList.remove("loading");
    showError(status, `No he podido ver los precios: ${err.message}`, err.authError);
  }
}

// Siempre se enseña un precio: el del año de la foto o, si no se sabe, el del primer año (mine: false).
// Mejor una tirada normal que una de cartera o de prueba, que valen más y casi nadie tiene.
function chooseIssue(issues, myYear) {
  const sameYear = issues.filter((issue) => myYear && String(issue.year) === String(myYear));
  const pool = sameYear.length ? sameYear : issues;
  return { chosen: pool.find((issue) => !issue.special) || pool[0], mine: sameYear.length > 0 };
}

// Resumen para «Mis monedas»: del precio más bajo (más gastada) al más alto (sin circular).
// low null: Numista no tiene precio. year: solo si no es seguro que sea el año de la moneda.
async function priceSummary(typeId, myYear) {
  const issues = await getIssues(typeId);
  if (!issues.length) return { low: null, at: Date.now() };
  const { chosen, mine } = chooseIssue(issues, myYear);
  const { currency, prices, at = Date.now() } = await getPrices(typeId, chosen.id);
  if (!prices.length) return { low: null, at };
  const amounts = prices.map((p) => Number(p.price));
  const year = mine || issues.length === 1 ? "" : String(chosen.year ?? "");
  return { low: Math.min(...amounts), high: Math.max(...amounts), currency, year, at };
}

// «¿Cuánto vale?»: los precios se piden solos al abrir la ficha (2 consultas la primera vez, luego guardados 30 días).
// myYear: el año que leyó Gemini en la foto (o el guardado en «Mis monedas»), para elegirlo solo.
function pricePanel(typeId, myYear) {
  const box = el("div", "panel price-panel");
  box.append(el("p", "panel-title", "💶 ¿Cuánto vale?"));
  // Solo se ve si falla, para volver a intentarlo.
  const button = el("button", "secondary", "↻ Intentarlo otra vez");
  button.type = "button";
  button.hidden = true;
  const out = el("div");
  box.append(button, out);
  const load = async () => {
    button.hidden = true;
    out.replaceChildren(el("p", "status loading", "Buscando precios…"));
    let issues;
    try {
      issues = await getIssues(typeId);
    } catch (err) {
      button.hidden = false;
      const status = el("p", "status");
      showError(status, `No he podido ver los precios: ${err.message}`, err.authError);
      out.replaceChildren(status);
      return;
    }
    button.remove();
    // Si ya se ha cerrado la ficha, no hace falta seguir.
    if (!box.isConnected) return;
    if (!issues.length) {
      out.replaceChildren(el("p", "price-note", "Numista no tiene precios de esta moneda."));
      return;
    }
    const { chosen, mine } = chooseIssue(issues, myYear);
    const prices = el("div");
    // El precio cambia mucho según el año: con varios, se deja elegir.
    if (issues.length > 1) {
      const id = `price-year-${typeId}`;
      const label = el("label", null, mine ? "Año de tu moneda (puedes cambiarlo):" : "Precio de este año. Si tu moneda es de otro, cámbialo:");
      label.htmlFor = id;
      const select = el("select", "price-year");
      select.id = id;
      for (const issue of issues) select.append(new Option(issue.label, issue.id, false, issue === chosen));
      select.addEventListener("change", () => {
        const issue = issues.find((i) => String(i.id) === select.value);
        if (issue) showPrices(prices, typeId, issue, issues);
      });
      box.insertBefore(label, out);
      box.insertBefore(select, out);
    }
    out.replaceChildren(prices);
    showPrices(prices, typeId, chosen, issues);
  };
  button.addEventListener("click", load);
  load();
  return box;
}

// coin: ficha (completa o provisional, con lo que ya se sabe del candidato). photos: las fotos del usuario, si las hay.
function renderDetail(coin, photos = []) {
  const nodes = [];
  const sides = el("div", "detail-sides");
  sides.append(
    sidePicture([coin.obverse?.picture, coin.obverse?.thumbnail, coin.thumb], "Cara (anverso)"),
    sidePicture([coin.reverse?.picture, coin.reverse?.thumbnail, coin.reverseThumb], "Cruz (reverso)")
  );
  nodes.push(sides);
  nodes.push(trEl("h2", null, coin.title));
  const years = coin.years || yearRange(coin.minYear, coin.maxYear);
  nodes.push(el("p", "detail-meta", [coin.issuer ? withFlag(coin.issuer) : "País ?", years || "Años ?"].join(" · ")));

  const chips = el("div", "detail-chips");
  if (coin.value) chips.append(el("span", "detail-chip detail-chip--main", coin.value));
  // En la etiqueta, el metal en corto ("Bimetálica: centro de níquel…" → "Bimetálica"); entero va en la lista.
  const metal = shortMetal(coin.composition);
  if (metal) chips.append(el("span", "detail-chip", metal));
  if (coin.commemorated) chips.append(el("span", "detail-chip detail-chip--soft", "Conmemorativa"));
  if (coin.demonetized) chips.append(el("span", "detail-chip detail-chip--rose", "Fuera de circulación"));
  if (chips.children.length) nodes.push(chips);

  if (coin.full) {
    nodes.push(pricePanel(coin.id, detailYear));
    nodes.push(
      factList([
        ["Valor", [coin.value, coin.currency].filter(Boolean).join(" · ")],
        ["Emisor", coin.issuer],
        ["Años", years],
        [coin.rulers.length > 1 ? "Gobernantes" : "Gobernante", coin.rulers.join(", ")],
        ["Tipo", coin.type],
        ["Conmemora", coin.commemorated],
        ["Serie", coin.series],
        ["Metal", coin.composition],
        ["Peso", coin.weight ? `${number(coin.weight)} g` : ""],
        ["Diámetro", coin.size ? `${number(coin.size)} mm` : ""],
        ["Grosor", coin.thickness ? `${number(coin.thickness)} mm` : ""],
        ["Forma", coin.shape],
        ["Técnica", coin.technique],
        ["Orientación", ORIENTATIONS[coin.orientation] || coin.orientation],
        ["Canto", coin.edge?.description],
        ["Cecas", coin.mints.join(", ")],
        ["Retirada", coin.demonetized ? shortDate(coin.demonetizedDate) || "Sí" : ""],
      ])
    );
    for (const fold of [sideFold("🪙 La cara", coin.obverse), sideFold("🪙 La cruz", coin.reverse)]) {
      if (fold) nodes.push(fold);
    }
    if (coin.edge && coin.edge.lettering) {
      nodes.push(foldable("〰️ El canto", el("p", "detail-notes detail-lettering", coin.edge.lettering)));
    }
  }
  if (photos.length) {
    const box = el("div", "detail-photos");
    for (const photo of photos) box.append(img("detail-photo", photo, "Tu foto"));
    nodes.push(foldable(photos.length > 1 ? "📷 Tus fotos" : "📷 Tu foto", box));
  }
  const link = el("a", "btn btn-soft detail-numista", "Ver en Numista ↗");
  link.href = coin.url;
  link.target = "_blank";
  link.rel = "noopener";
  nodes.push(link);
  const content = document.getElementById("detail-content");
  content.replaceChildren(...nodes);
  translateMarked(content);
}

let detailRequest = 0;
let detailReturnView = "results";
let detailScroll = 0;
let detailCandidate = null;
// Año de la moneda del usuario, para elegir solo su precio.
let detailYear = "";

const BACK_LABELS = {
  results: "← Volver a la lista",
  collection: "← Volver a mis monedas",
};

// returnView: pantalla a la que lleva "Volver". Desde «Mis monedas» la moneda ya está guardada: no se vuelve a guardar.
async function openDetail(candidate, { returnView = "results" } = {}) {
  const fromHistory = returnView !== "results";
  detailYear = fromHistory ? candidate.year || "" : lastClues.year || "";
  if (activeView() !== "detail") {
    detailScroll = window.scrollY;
    pushNav();
  }
  detailReturnView = returnView;
  document.getElementById("detail-back").textContent = BACK_LABELS[returnView];
  // Quitar una moneda se hace desde su ficha: en la cuadrícula, una ✕ pequeña era fácil de tocar sin querer.
  detailCandidate = candidate;
  document.getElementById("detail-remove").hidden = !fromHistory;
  const savedNote = document.getElementById("detail-saved");
  savedNote.textContent = "";
  // Las fotos del usuario solo se enseñan si vienen de identificar (no se guardan en el móvil).
  const photos = fromHistory ? [] : capturedPhotos();

  // Mientras llega la ficha completa se enseña lo que ya sabemos del candidato.
  renderDetail(candidate, photos);
  showView("detail");
  window.scrollTo(0, 0);

  const request = ++detailRequest;
  let coin = null;
  try {
    coin = await getType(candidate.id);
    if (request === detailRequest) renderDetail(coin, photos);
  } catch (err) {
    if (request === detailRequest) {
      const note = el("p", "status");
      showError(note, `No se pudo cargar la ficha completa: ${err.message}`, err.authError);
      document.getElementById("detail-content").append(note);
    }
  }

  if (fromHistory) return;
  const alreadyOwned = isInHistory(candidate.id);
  // Si la ficha no llegó, se guarda con los datos del candidato para no perder la confirmación.
  try {
    addToHistory({
      type_id: candidate.id,
      title: coin ? coin.title : candidate.title,
      issuer: coin ? coin.issuer : candidate.issuer,
      years: coin ? yearRange(coin.minYear, coin.maxYear) : candidate.years,
      value: coin ? coin.value : "",
      thumb: (coin && coin.obverse?.thumbnail) || candidate.thumb || "",
      reverseThumb: (coin && coin.reverse?.thumbnail) || candidate.reverseThumb || "",
      // El año leído en la foto: luego «¿Cuánto vale?» lo elige solo.
      year: detailYear ? String(detailYear) : "",
      // Si la ficha no llegó, se buscará al abrir «Mis monedas».
      metal: coin ? shortMetal(coin.composition) : undefined,
    });
    if (request === detailRequest) savedNote.textContent = alreadyOwned ? "🪙 Ya estaba en tu colección" : "✓ Guardada en «Mis monedas»";
  } catch {
    if (request === detailRequest) savedNote.textContent = "❌ No se pudo guardar (¿memoria del navegador llena?).";
  }
}

function detailBack() {
  showView(detailReturnView);
  restoreScroll(detailScroll);
}

function initDetail() {
  document.getElementById("detail-back").addEventListener("click", navBack);
  document.getElementById("detail-back-top").addEventListener("click", navBack);
  document.getElementById("detail-remove").addEventListener("click", () => {
    if (!detailCandidate) return;
    if (!window.confirm(`¿Quitar «${cachedSpanish(detailCandidate.title)}» de tus monedas?`)) return;
    removeFromHistory(detailCandidate.id);
    navBack();
  });
}

// ---------- Mis monedas ----------

function historyItemToCandidate(item) {
  return {
    id: item.type_id,
    title: item.title,
    issuer: item.issuer || "",
    years: item.years || "",
    value: item.value || "",
    thumb: item.thumb || "",
    reverseThumb: item.reverseThumb || "",
    year: item.year || "",
    url: typeUrl(item.type_id),
  };
}

function showHistoryPrice(node, price) {
  node.classList.toggle("history-price--none", price.low === null);
  if (price.low === null) {
    node.textContent = "Sin precio en Numista";
    return;
  }
  const { low, high, currency, year } = price;
  const range = low === high ? money(high, currency) : `${number(low, low < 10 ? 2 : 0)}–${money(high, currency)}`;
  node.textContent = year ? `${range} (${year})` : range;
}

// El precio guardado se enseña siempre; pasados 30 días se busca el nuevo por detrás y se cambia al llegar.
const PRICE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const needsPrice = (item) => !item.price || !(Date.now() - item.price.at < PRICE_MAX_AGE_MS);

// El metal y el precio que faltan se piden de uno en uno y solo de las monedas que se ven en pantalla.
// Se guardan con la moneda: el precio gasta 2 consultas y el metal 1 (0 si su ficha está en el móvil), una sola vez.
let extrasQueue = Promise.resolve();

const extrasObserver = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    extrasObserver.unobserve(target);
    extrasQueue = extrasQueue.then(() => loadHistoryExtras(target));
  }
});

// Sin conexión o sin cupo se deja en blanco y se vuelve a intentar la próxima vez que se abra la lista.
async function loadHistoryExtras(wrapper) {
  // Si ya se ha salido de la lista, no se gasta cupo: se pedirá al volver.
  const pending = () => wrapper.isConnected && activeView() === "collection";
  const item = pending() && getHistory().find((i) => String(i.type_id) === wrapper.dataset.typeId);
  if (!item) return;
  if (item.metal === undefined) {
    try {
      const metal = shortMetal((await getType(item.type_id)).composition);
      updateHistoryItem(item.type_id, { metal });
      showHistoryMetal(wrapper.querySelector(".history-metal"), metal);
    } catch {
      // se sigue con el precio
    }
  }
  if (needsPrice(item) && pending()) {
    const node = wrapper.querySelector(".history-price");
    try {
      const fresh = await priceSummary(item.type_id, item.year);
      // Si ahora no hay precio pero antes sí, se queda el de antes.
      const price = fresh.low === null && item.price?.low ? { ...item.price, at: fresh.at } : fresh;
      updateHistoryItem(item.type_id, { price });
      showHistoryPrice(node, price);
    } catch {
      if (!item.price) node.textContent = "";
    }
  }
}

function showHistoryMetal(node, metal) {
  node.textContent = metal || "";
  node.hidden = !metal;
}

function renderHistoryItem(item) {
  const wrapper = el("div", "history-item");

  const open = el("button", "history-open");
  open.type = "button";
  open.append(coinImg("history-cover", [item.thumb, item.reverseThumb]));
  open.append(trEl("span", "history-title", item.title));
  // El año de la moneda si se leyó en la foto; si no, los años en que se hizo.
  const meta = [item.issuer && withFlag(item.issuer), item.year || item.years].filter(Boolean).join(" · ");
  if (meta) open.append(el("span", "history-meta", meta));
  const metal = el("span", "history-metal");
  showHistoryMetal(metal, item.metal);
  const price = el("span", "history-price history-price--none", "Buscando precio…");
  if (item.price) showHistoryPrice(price, item.price);
  open.append(metal, price);
  if (needsPrice(item) || item.metal === undefined) {
    wrapper.dataset.typeId = String(item.type_id);
    extrasObserver.observe(wrapper);
  }
  open.addEventListener("click", () => openDetail(historyItemToCandidate(item), { returnView: "collection" }));

  wrapper.append(open);
  return wrapper;
}

// Orden del listado. descending: de mayor a menor; al tocar otra vez el mismo botón se le da la vuelta.
let collectionSort = { by: "recent", descending: true };
const SORT_LABELS = { recent: "Últimas", price: "Precio", year: "Año" };

// Valor por el que se ordena, o null si no se sabe (esas monedas van siempre al final).
function sortValue(item, by) {
  // Del precio se mira el más alto, el de la moneda mejor conservada.
  if (by === "price") return item.price?.high ?? null;
  // El año leído en la foto o, si no se sabe, el primero en que se hizo.
  const match = /-?\d+/.exec(String(item.year || item.years || ""));
  return match ? Number(match[0]) : null;
}

// El historial ya viene con las últimas añadidas primero; a igual valor se respeta ese orden.
function sortItems(items) {
  const { by, descending } = collectionSort;
  if (by === "recent") return items;
  return items
    .map((item) => ({ item, value: sortValue(item, by) }))
    .sort((a, b) => {
      if (a.value === null || b.value === null) return Number(a.value === null) - Number(b.value === null);
      return descending ? b.value - a.value : a.value - b.value;
    })
    .map(({ item }) => item);
}

function renderSortBar(count) {
  const bar = document.getElementById("collection-sort");
  bar.hidden = count < 2;
  for (const button of bar.querySelectorAll("button")) {
    const { sort } = button.dataset;
    const active = sort === collectionSort.by;
    button.setAttribute("aria-pressed", String(active));
    const arrow = active && sort !== "recent" ? (collectionSort.descending ? " ↓" : " ↑") : "";
    button.textContent = SORT_LABELS[sort] + arrow;
  }
}

// Para ordenar por precio hacen falta todos: se piden los que falten (también los que no se ven) y se reordena al final.
let priceSortRun = 0;
async function loadMissingPrices() {
  const run = ++priceSortRun;
  const status = document.getElementById("collection-sort-status");
  const missing = getHistory().filter((item) => !item.price);
  status.hidden = true;
  if (collectionSort.by !== "price" || !missing.length) return;
  const wanted = () => run === priceSortRun && activeView() === "collection";
  status.hidden = false;
  for (const [index, { type_id: typeId }] of missing.entries()) {
    status.textContent = `Buscando precios para ordenar… ${index + 1} de ${missing.length}`;
    let failed = false;
    extrasQueue = extrasQueue.then(async () => {
      const item = wanted() && getHistory().find((i) => String(i.type_id) === String(typeId));
      if (!item || item.price) return;
      try {
        updateHistoryItem(typeId, { price: await priceSummary(typeId, item.year) });
      } catch {
        failed = true;
      }
    });
    await extrasQueue;
    if (!wanted()) return;
    // Sin conexión o sin cupo: se ordena con los que haya.
    if (failed) break;
  }
  status.hidden = true;
  drawCollection();
}

function renderCollection() {
  drawCollection();
  loadMissingPrices();
}

const SYNC_LABELS = {
  ok: "☁️ Guardadas en tu cuenta",
  pending: "☁️ Guardando en tu cuenta…",
  error: "📱 Guardadas en este móvil. Se copiarán en tu cuenta cuando haya conexión.",
};

function showSyncState() {
  document.getElementById("collection-sync").textContent = getHistory().length ? SYNC_LABELS[syncState] : "";
}

function drawCollection() {
  showSyncState();
  const items = sortItems(getHistory());
  renderSortBar(items.length);
  const empty = items.length === 0;
  document.getElementById("collection-empty").hidden = !empty;
  document.getElementById("history-clear").hidden = empty;
  // Título y número en una sola línea: «Mis 7 monedas».
  document.getElementById("collection-title").textContent =
    items.length === 1 ? "Mi moneda" : empty ? "Mis monedas" : `Mis ${items.length} monedas`;
  const grid = document.getElementById("history-grid");
  extrasObserver.disconnect();
  grid.replaceChildren(...items.map(renderHistoryItem));
  translateMarked(grid);
}

function initHistory() {
  document.getElementById("collection-sort").addEventListener("click", (event) => {
    const by = event.target.closest("button")?.dataset.sort;
    if (!by) return;
    // Al empezar: el precio de mayor a menor y el año del más antiguo al más nuevo.
    const descending = by === collectionSort.by ? !collectionSort.descending : by !== "year";
    collectionSort = { by, descending };
    renderCollection();
  });
  document.getElementById("collection-start").addEventListener("click", () => showView("capture"));
  document.getElementById("history-clear").addEventListener("click", () => {
    // Doble confirmación: el botón está al final de la lista y borrar no tiene vuelta atrás.
    const count = getHistory().length;
    const what = count === 1 ? "tu moneda guardada" : `tus ${count} monedas guardadas`;
    if (!window.confirm(`¿Borrar ${what}?`)) return;
    if (!window.confirm(`⚠️ ¿Seguro del todo? Vas a perder ${what} en todos tus dispositivos y no se puede deshacer.`)) return;
    clearHistory();
    renderCollection();
  });
}

// ---------- Resultados ----------

let resultsBack = () => showView("capture");

function initResults(resetCapture) {
  const manual = document.getElementById("results-manual");
  const input = document.getElementById("results-manual-input");
  const status = document.getElementById("results-manual-status");
  const searchButton = document.getElementById("results-manual-search");

  resultsBack = () => {
    resetCapture();
    showView("capture");
  };
  document.getElementById("results-back").addEventListener("click", navBack);

  document.getElementById("results-none").addEventListener("click", () => {
    manual.hidden = false;
    input.focus();
  });

  async function runManualSearch() {
    const text = input.value.trim();
    if (!text) return;
    searchButton.disabled = true;
    status.textContent = "Buscando...";
    try {
      const { candidates, strategy, total } = await searchByText(text);
      if (candidates.length === 0) {
        status.textContent = `❌ No he encontrado nada con «${text}». Prueba a escribir menos palabras, por ejemplo: Peseta 1980.`;
      } else {
        status.textContent = "";
        renderResults(rankCandidates(candidates, lastClues, lastIssuerCode), total, strategy, lastClues);
      }
    } catch (err) {
      showError(status, err.message, err.authError);
    } finally {
      searchButton.disabled = false;
    }
  }

  searchButton.addEventListener("click", runManualSearch);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") runManualSearch();
  });
}

// ---------- Identificar ----------

// Fotos preparadas de la moneda que se está identificando: una o dos caras.
let photos = [];
// Ya se ha intentado identificar la foto actual (para ofrecer «Añadir la otra cara»).
let identified = false;

function capturedPhotos() {
  return [...photos];
}

function canAddSide() {
  return photos.length === 1 && identified;
}

function initCapture() {
  const view = document.getElementById("view-capture");
  const cameraInput = document.getElementById("capture-camera-input");
  const galleryInput = document.getElementById("capture-gallery-input");
  const sideInput = document.getElementById("capture-side-input");
  const previewWrap = document.getElementById("capture-preview-wrap");
  const preview = document.getElementById("capture-preview");
  const retryButton = document.getElementById("capture-identify");
  const addSideButton = document.getElementById("capture-add-side");
  const cameraLabel = document.getElementById("capture-camera-label");
  const status = document.getElementById("capture-status");
  const rawJson = document.getElementById("capture-raw-json");
  // Los detalles técnicos van plegados: solo sirven si hay que pedir ayuda.
  const rawBox = document.getElementById("capture-raw");

  // Cada foto nueva invalida lo que estuviera en marcha con la anterior.
  let identifyRun = 0;

  function setBusy(busy) {
    previewWrap.classList.toggle("busy", busy);
    status.classList.toggle("loading", busy);
    addSideButton.hidden = busy || !canAddSide();
  }

  function showPhotos() {
    preview.replaceChildren(...photos.map((photo, i) => img("preview-photo", photo, i ? "Otra cara" : "Tu foto")));
    previewWrap.hidden = photos.length === 0;
  }

  // addSide: la foto es la otra cara de la moneda que ya está en pantalla.
  async function handleFile(file, { addSide = false } = {}) {
    if (!file) {
      status.textContent = "No ha llegado ninguna foto. Vuelve a pulsar «📷 Hacer foto».";
      return;
    }
    const run = ++identifyRun;
    if (activeView() !== "capture") showView("capture");
    retryButton.hidden = true;
    rawBox.hidden = true;
    identified = false;
    setBusy(true);
    status.textContent = "Preparando la foto…";
    try {
      const image = await prepareImage(file);
      if (run !== identifyRun) return;
      photos = addSide && photos.length ? [photos[0], image] : [image];
      showPhotos();
      view.classList.add("has-photo");
      cameraLabel.textContent = "📷 Hacer foto de otra moneda";
      window.scrollTo(0, 0);
    } catch (err) {
      if (run !== identifyRun) return;
      setBusy(false);
      status.textContent = "❌ No he podido abrir esa foto. Prueba con otra.";
      rawJson.textContent = String(err && err.message ? err.message : err);
      rawBox.hidden = false;
      return;
    }
    // Se identifica nada más subir la foto: el usuario no tiene que pulsar nada más.
    await runIdentify(run);
  }

  for (const input of [cameraInput, galleryInput, sideInput]) {
    input.addEventListener("change", (event) => {
      handleFile(event.target.files[0], { addSide: input === sideInput });
      event.target.value = "";
    });
  }

  async function runIdentify(run) {
    if (!photos.length) return;
    rawBox.hidden = true;
    retryButton.hidden = true;
    identified = false;
    setBusy(true);

    const what = photos.length > 1 ? "las dos caras de tu moneda" : "tu moneda";
    let fallbackNote = "";
    const startedAt = Date.now();
    const renderProgress = () => {
      if (run !== identifyRun) return;
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      status.textContent = `${fallbackNote}Mirando ${what}… ${seconds} s`;
    };
    const ticker = setInterval(renderProgress, 1000);

    renderProgress();
    const result = await identify(photos, () => {
      fallbackNote = "Va un poco lento, sigo intentándolo. ";
      renderProgress();
    });

    clearInterval(ticker);
    if (run !== identifyRun) return;
    identified = true;

    if (!result.ok) {
      setBusy(false);
      retryButton.hidden = false;
      showError(status, result.reason, result.authError);
      rawJson.textContent = `Diagnóstico:\n${result.attempts.map((a) => `• ${a.model}: ${a.detail}`).join("\n")}`;
      rawBox.hidden = false;
      return;
    }

    await searchAndShow(result.data, run);
    if (run === identifyRun) setBusy(false);
  }

  retryButton.addEventListener("click", () => runIdentify(++identifyRun));
  // Al volver a esta pantalla, tocar la foto la busca de nuevo (salvo si ya se está buscando).
  const searchAgain = () => {
    if (!previewWrap.classList.contains("busy")) runIdentify(++identifyRun);
  };
  previewWrap.addEventListener("click", searchAgain);
  previewWrap.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      searchAgain();
    }
  });

  async function searchAndShow(clues, run) {
    status.classList.add("loading");
    try {
      const { candidates, strategy, total, issuerCode } = await findCandidates(clues, (step) => {
        if (run === identifyRun) status.textContent = `${SEARCH_STEP_LABELS[step] || "Buscando en Numista"}...`;
      });
      if (run !== identifyRun) return;
      status.classList.remove("loading");
      lastIssuerCode = issuerCode;
      if (candidates.length === 0) {
        const tip = photos.length === 1 ? " Prueba a añadir la otra cara," : " Prueba";
        status.textContent = `❌ No he encontrado esta moneda.${tip} con otra foto más de frente o búscala escribiendo.`;
        rawJson.textContent = `Pistas usadas:\n${JSON.stringify(clues, null, 2)}`;
        rawBox.hidden = false;
        lastClues = clues;
        resetManualSearch(clues);
        showManualFromCapture();
      } else {
        status.textContent = "";
        resetManualSearch(clues);
        renderResults(rankCandidates(candidates, clues, issuerCode), total, strategy, clues);
      }
    } catch (err) {
      if (run !== identifyRun) return;
      status.classList.remove("loading");
      showError(status, err.message, err.authError);
    }
  }

  // Sin resultados: botón para buscar escribiendo, que lleva a la pantalla de candidatos con la caja abierta.
  function showManualFromCapture() {
    const button = el("button", "secondary", "✏️ Buscar escribiendo");
    button.type = "button";
    button.addEventListener("click", () => {
      document.getElementById("results-list").replaceChildren();
      document.getElementById("results-summary").textContent = "Escribe lo que se lee en la moneda y pulsa «Buscar».";
      document.getElementById("results-more").hidden = true;
      document.getElementById("results-add-side").hidden = true;
      document.getElementById("results-side-tip").hidden = true;
      document.getElementById("results-clues-json").textContent = JSON.stringify(lastClues, null, 2);
      document.getElementById("results-manual").hidden = false;
      pushNav();
      showView("results");
      document.getElementById("results-manual-input").focus();
    });
    status.append(button);
  }

  function resetCapture() {
    identifyRun++;
    photos = [];
    identified = false;
    cameraInput.value = "";
    galleryInput.value = "";
    sideInput.value = "";
    setBusy(false);
    showPhotos();
    view.classList.remove("has-photo");
    cameraLabel.textContent = "📷 Hacer foto";
    retryButton.hidden = true;
    status.textContent = "";
    rawBox.hidden = true;
  }

  return resetCapture;
}

// ---------- Actualización automática ----------

// Cámara o galería abiertas: al volver llega la foto, y recargar la perdería.
let pickingPhoto = false;

// Solo se recarga si no se pierde nada: ni una foto a medias, ni unos resultados, ni algo escrito.
function canReload() {
  const view = activeView();
  if (pickingPhoto || SUB_VIEWS.includes(view)) return false;
  if (photos.length && (view === "capture" || !identified)) return false;
  return !["login-email", "login-password"].some((id) => document.getElementById(id).value);
}

function updateApp() {
  checkForUpdate(canReload, activeView);
}

function initAutoUpdate() {
  for (const input of document.querySelectorAll('input[type="file"]')) {
    input.addEventListener("click", () => (pickingPhoto = true));
    input.addEventListener("cancel", () => (pickingPhoto = false));
    // Un margen para que la foto elegida termine de prepararse.
    input.addEventListener("change", () => setTimeout(() => (pickingPhoto = false), 5000));
  }
  // Al volver a la app (estaba en segundo plano o guardada por el navegador).
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    updateApp();
    syncNow();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) updateApp();
  });
}

initAutoUpdate();
initTabbar();
initTypingMode();
initLogin();
initSettings();
const resetCapture = initCapture();
initResults(resetCapture);
initDetail();
initHistory();
// Las llaves de antes ya no hacen falta: se borran del móvil.
for (const key of CONFIG.STORAGE_KEYS.oldKeys) localStorage.removeItem(key);
currentUser()
  .then((user) => (user ? showSignedIn(user) : showView("login")))
  .catch(() => showView("login"));
