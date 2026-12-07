// Шаблоны постов для канала press «Мособлэнерго24» (без таблиц — MAX их не умеет).
// Плановые — по живому примеру из канала; внеплановые — по шаблону пресс-службы.

const MONTHS_GENITIVE = [
  "января", "февраля", "марта", "апреля", "мая", "июня",
  "июля", "августа", "сентября", "октября", "ноября", "декабря",
];

const MSK_OPTIONS = { timeZone: "Europe/Moscow", hour12: false };

function parseDate(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

// "05.11.2026"
function fmtDmy(d) {
  if (!d) return "";
  const p = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).formatToParts(d);
  const get = (t) => p.find((x) => x.type === t)?.value || "";
  return `${get("day")}.${get("month")}.${get("year")}`;
}

// "5 ноября" — день без ведущего нуля, для заголовка
function fmtDayMonthTitle(d) {
  if (!d) return "";
  const parts = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    day: "numeric",
    month: "numeric",
  }).formatToParts(d);
  const day = Number(parts.find((x) => x.type === "day")?.value || 0);
  const month = Number(parts.find((x) => x.type === "month")?.value || 0);
  if (!day || !month) return "";
  return `${day} ${MONTHS_GENITIVE[month - 1]}`;
}

// "11:00"
function fmtHm(d) {
  if (!d) return "";
  return new Intl.DateTimeFormat("ru-RU", {
    ...MSK_OPTIONS,
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

// "11:00 – 16:00"; если конец в другой день — с датой
function fmtWindow(start, end) {
  if (!start) return "";
  const s = fmtHm(start);
  if (!end) return s;
  const sameDay = fmtDmy(start) === fmtDmy(end);
  return sameDay ? `${s} – ${fmtHm(end)}` : `${s} – ${fmtDmy(end)} ${fmtHm(end)}`;
}

// "Пушкинский г.о." / "Городской Округ Истра" → "пушкинский" / "истра"
// ё→е: МОДУС шлёт «Щелково г.о.», в tn-okruga «Щёлково» (и наоборот)
function normalizeDistrictKey(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/г\s*\.\s*о\s*\.?/g, " ")
    .replace(/муниципальн\w*\s+округ/g, " ")
    .replace(/городской\s+округ/g, " ")
    .replace(/муниципальное\s+образование/g, " ")
    .replace(/город\s+/g, " ")
    .replace(/[^а-яё0-9]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// «Пушкинский г.о.» → «Пушкинский» (для заголовка)
function districtTitle(value) {
  const s = String(value || "").trim();
  if (!s) return "";
  return s
    .replace(/\s*г\s*\.\s*о\s*\.?$/i, "")
    .replace(/\s*городской\s+округ\s*$/i, "")
    .replace(/\s*муниципальный\s+округ\s*$/i, "")
    .trim();
}

// Схлопывает мусорные пробелы/переносы в адресном списке
function cleanAddressList(value) {
  return String(value || "")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function lastCharIsPunct(s) {
  return /[.!?;:]$/.test(s);
}

// ── Плановые ────────────────────────────────────────────────────────────────
// Заголовок/пример — из канала: «В муниципальном округе Истра 5 ноября …».
// Строки: «📍 05.11.2026 (11:00 – 16:00) адрес. Отключение для безопасного проведения работ.»
function buildPressPlannedText(raw = {}) {
  const data = raw.data && typeof raw.data === "object" ? raw.data : {};
  const start = parseDate(raw.createDateTime || data.F81_060_EVENTDATETIME);
  const end = parseDate(raw.repairDateTime || raw.recoveryPlanDateTime || data.REPAIRDATETIME);
  const districtRaw = data.DISTRICT || raw.DISTRICT || "";
  const titleDistrict = districtTitle(districtRaw) || "—";
  const address = cleanAddressList(raw.addressList || data.ADDRESS_LIST);

  const lines = [];
  const titleDate = fmtDayMonthTitle(start);
  // Заголовок крупно+жирно: MAX рендерит <h1>–<h4> одинаково (docs dev.max.ru).
  lines.push(
    `<h2>В муниципальном округе ${escapeHtml(titleDistrict)}${titleDate ? ` ${titleDate}` : ""} возможны плановые отключения электроэнергии</h2>`
  );
  lines.push("");
  lines.push(
    "«Мособлэнерго» информирует о возможных плановых отключениях электроэнергии. На энергообъектах, обслуживаемых компанией, будут проводиться технические работы для повышения надежности электроснабжения потребителей. Для обеспечения безопасного выполнения работ отключение электричества планируется:"
  );
  lines.push("");

  const when = fmtWindow(start, end);
  // Дата и окно — жирным (спека заказчика 11.11.2026).
  const whenBold = `<b>${fmtDmy(start)}${when ? ` (${when})` : ""}</b>`;
  if (address) {
    lines.push(`📍 ${whenBold} ${escapeHtml(address)}${lastCharIsPunct(address) ? "" : "."} Отключение для безопасного проведения работ.`);
  } else {
    lines.push(`📍 ${whenBold}. Отключение для безопасного проведения работ.`);
  }
  lines.push("");
  lines.push("Приносим извинения за доставленные неудобства!");
  lines.push("");
  lines.push(
    "По вопросам отключений и качества электроснабжения просим обращаться на «Горячую линию» АО «Мособлэнерго» по телефону 8(495) 99-500-99."
  );

  return lines.join("\n");
}

// ── Плановые: групповой пост (округ + дата, несколько ТН) ───────────────────
// Заголовок: first_line_shablon из tn-okruga (индивидуальный на округ) + дата + хвост.
// Строка: «📍 <b>DD.MM.YYYY (HH:MM – HH:MM)</b> адрес.» — окно своё у каждой ТН,
// причина уходит отдельной жирной строкой внизу (спека заказчика 11.11.2026).
// additional=true — пост-дополнение (в группу прилетели новые ТН после первой
// публикации): первой строкой «ДОПОЛНИТЕЛЬНАЯ ИНФОРМАЦИЯ ПО ОТКЛЮЧЕНИЮ».
function buildPressPlannedGroupText(entries = [], { firstLine, district, additional = false } = {}) {
  const starts = entries
    .map((e) => e.start)
    .filter(Boolean)
    .sort((a, b) => a - b);
  const titleDate = fmtDayMonthTitle(starts[0]);
  const head =
    String(firstLine || "").trimEnd() ||
    `В муниципальном образовании ${districtTitle(district) || "—"}`;

  const lines = [];
  if (additional) {
    lines.push("ДОПОЛНИТЕЛЬНАЯ ИНФОРМАЦИЯ ПО ОТКЛЮЧЕНИЮ");
    lines.push("");
  }
  // Заголовок крупно+жирно: MAX рендерит <h1>–<h4> одинаково (docs dev.max.ru).
  lines.push(
    `<h2>${escapeHtml(head)}${titleDate ? ` ${titleDate}` : ""} возможны плановые отключения электроснабжения</h2>`
  );
  lines.push("");
  lines.push(
    "«Мособлэнерго» информирует о возможных плановых отключениях электроэнергии. На энергообъектах, обслуживаемых компанией, будут проводиться технические работы для повышения надежности электроснабжения потребителей. Для обеспечения безопасного выполнения работ отключение электричества планируется:"
  );
  lines.push("");

  for (const e of entries) {
    const when = fmtWindow(e.start, e.end);
    const address = cleanAddressList(e.address);
    // Дата и окно — жирным; адрес обычным.
    let line = `📍 <b>${fmtDmy(e.start)}${when ? ` (${when})` : ""}</b>`;
    if (address) line += ` ${escapeHtml(address)}${lastCharIsPunct(address) ? "" : "."}`;
    lines.push(line);
  }

  // Причина — внизу, отдельной строкой, вся жирная; уникальные через «; ».
  const reasons = [];
  const seenReasons = new Set();
  for (const e of entries) {
    const r = String(e.reason || "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[.\s]+$/, "");
    if (!r) continue;
    const key = r.toLowerCase();
    if (seenReasons.has(key)) continue;
    seenReasons.add(key);
    reasons.push(escapeHtml(r));
  }
  if (reasons.length) {
    lines.push("");
    lines.push(`<b>Причина планового отключения - ${reasons.join("; ")}.</b>`);
  }

  lines.push("");
  lines.push("Приносим извинения за доставленные неудобства!");
  lines.push("");
  lines.push(
    "По вопросам отключений и качества электроснабжения просим обращаться на «Горячую линию» АО «Мособлэнерго» по телефону 8(495) 99-500-99."
  );

  return lines.join("\n");
}

// ── Внеплановые (аварийные) ────────────────────────────────────────────────
// Возвращает HTML (format: "html" в MAX): лейблы в <b>, значения экранированы.
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function buildPressEmergencyText(raw = {}) {
  const data = raw.data && typeof raw.data === "object" ? raw.data : {};
  const start = parseDate(raw.createDateTime || data.F81_060_EVENTDATETIME);
  const address = cleanAddressList(raw.addressList || data.ADDRESS_LIST);

  // Прогноз = +2 часа от момента возникновения (ТЗ пресс-службы: не тянуть
  // recoveryPlanDateTime из МОДУСа — оно уезжает и путает потребителя).
  const plan = start ? new Date(start.getTime() + 2 * 3600 * 1000) : null;

  const planValue =
    !plan
      ? "—"
      : fmtDmy(start) === fmtDmy(plan)
        ? fmtHm(plan)
        : `${fmtDmy(plan)} ${fmtHm(plan)}`;

  const lines = [];
  lines.push("<b>Уважаемый потребитель!</b>");
  lines.push(
    `❗️❗️ ❗️❗️ АО «Мособлэнерго» информирует о произошедшем внеплановом отключении электроэнергии`
  );
  lines.push("");
  lines.push(`<b>Дата:</b> ${start ? fmtDmy(start) : "—"}`);
  lines.push(
    `<b>Время регистрации технологического нарушения:</b> ${start ? fmtHm(start) : "—"}`
  );
  lines.push(`<b>Адрес:</b> ${address ? escapeHtml(address) : "—"}`);
  lines.push(`<b>Прогнозируемое время восстановления:</b> ${planValue}`);
  lines.push("");
  lines.push(
    "Мы предпринимаем все необходимые меры для скорейшего восстановления электроснабжения. Для проведения работ направлены оперативно-выездные бригады и необходимая спецтехника."
  );
  lines.push("Приносим извинения за доставленные неудобства!");
  lines.push("");
  lines.push("<b>С уважением, АО «Мособлэнерго»</b>");

  return lines.join("\n");
}

// ── Подписи только для ВК (заказчик; в MAX не встраивать) ──────────────────
// Плановые — после «Горячей линии», одна новая строка; внеплановые — после
// «С уважением…» пустая строка ×2 и канал. Крепятся при зеркале на стену.
const VK_PLANNED_SUBSCRIBE =
  "Подписывайтесь на наш бот – https://max.ru/mosoblenergo_otklyucheniya_bot и канал о плановых отключениях в MAX https://max.ru/mosoblenergo24";
const VK_EMERGENCY_SUBSCRIBE =
  "Подписывайтесь на наш канал о плановых отключениях в MAX https://max.ru/mosoblenergo24";

// kind: "planned" | "emergency". Возвращает суффикс ПОСЛЕ основного текста
// (уже без HTML): planned → одна пустая строка не нужна — один \n при склейке
// в mirrorToWall; emergency → две пустые строки = \n\n\n при склейке.
function vkPressSubscribeSuffix(kind) {
  if (kind === "planned") return VK_PLANNED_SUBSCRIBE;
  if (kind === "emergency") return `\n\n${VK_EMERGENCY_SUBSCRIBE}`;
  return "";
}

// ── Разбивка по лимиту MAX (4000 символов; 3900 с запасом) ────────────────
function splitPressText(text, limit = 3900) {
  const src = String(text || "");
  if (src.length <= limit) return [src];

  const lines = src.split("\n");
  const chunks = [];
  let cur = "";

  const pushCur = () => {
    if (cur) chunks.push(cur);
    cur = "";
  };

  for (let line of lines) {
    // гигантская строка (адрес) — жёсткий разрез по словам
    while (line.length > limit) {
      pushCur();
      let cut = line.lastIndexOf(" ", limit);
      if (cut < limit * 0.5) cut = limit;
      chunks.push(line.slice(0, cut));
      line = line.slice(cut).replace(/^\s+/, "");
    }
    const candidate = cur ? `${cur}\n${line}` : line;
    if (candidate.length > limit && cur) {
      pushCur();
      cur = line;
    } else {
      cur = candidate;
    }
  }
  pushCur();
  return chunks.length ? chunks : [src];
}

module.exports = {
  buildPressPlannedText,
  buildPressPlannedGroupText,
  buildPressEmergencyText,
  vkPressSubscribeSuffix,
  normalizeDistrictKey,
  districtTitle,
  cleanAddressList,
  splitPressText,
  fmtDmy,
  fmtHm,
  fmtWindow,
  parseDate,
  escapeHtml,
};
