const { KD_ORG } = require("./config");
const { nextSeq, peekSeq } = require("./sendCounter");
const { clean, normalizeBaseType, toIsoT } = require("./utils");
const { resolveDamageReason } = require("../../services/damageReason");
const { fetchMesAddresses } = require("./addressBook");

function getBaseTypeFromPayload(p = {}) {
  return normalizeBaseType(p.base_type ?? p.BASE_TYPE);
}

function getBaseTypeFromTn(tn) {
  const raw = tn?.data?.data || {};
  const obj = tn?.data || {};
  return normalizeBaseType(obj.BASE_TYPE ?? raw.BASE_TYPE);
}

function getExternalIdFromPayload(p = {}) {
  return (
    clean(p.external_id) ||
    clean(p.VIOLATION_GUID_STR) ||
    clean(p.guid) ||
    clean(p.id_registry_ext) ||
    null
  );
}

function getExternalIdFromTn(tn) {
  const raw = tn?.data?.data || {};
  const obj = tn?.data || {};
  return (
    clean(raw.VIOLATION_GUID_STR) ||
    clean(obj.guid) ||
    clean(obj.documentId) ||
    clean(obj.id) ||
    null
  );
}

function buildRegistryExternalId(externalId, { increment = true } = {}) {
  const base = clean(externalId) || "mosoblenergo";
  const safeBase = base.replace(/[^\w.-]+/g, "_").slice(0, 80);
  const seq = increment ? nextSeq(base) : peekSeq(base);
  return `${safeBase}_${seq}`;
}

function parseFiasAll(v) {
  const val = clean(v);
  if (!val) return [];
  return Array.from(
    new Set(
      val
        .split(/[;,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );
}

// ── Строки реестра СУВК (Мосэнергосбыт) ─────────────────────────────────────
// Поля (СУВК v1.9 / ТЗ ФТ-14): по ОДНОЙ строке на каждый ФИАС из FIAS_LIST —
// NM_AREA / NM_STREET / NM_HOUSE из Strapi `tn-fias-mosenergosbyts`
// (NM_FLAT пуст — в коллекции нет квартир), GUID_FIAS_HOUSE — один ФИАС на
// строку в НИЖНЕМ регистре (биллинг ЛС иначе отвечает «ФИАС ЛС не найдены»),
// KD_TP_NOTIFICATION (число), DT_OUTAGE_TIME_PLANNED, DT_RESTORATION_TIME_PLANNED,
// NM_REASON ← BRIGADE_ACTION (нижний регистр), KD_ORG=2 (число).
// Без ФИАСов строк нет → отправлять нечего.

function composeMesRows({
  code,
  idRegline,
  fiasList = [],
  dateOff,
  dateRest,
  reason,
  addresses = null,
}) {
  if (!fiasList.length) return [];

  return fiasList.map((fiasId) => {
    const addr = addresses?.get?.(String(fiasId).trim().toLowerCase()) || null;
    const item = {
      id_regline_ext: String(idRegline),
      kd_tp_client: 1,
      NM_AREA: addr?.area || "",
      NM_STREET: addr?.street || "",
      NM_HOUSE: addr?.house || "",
      NM_FLAT: addr?.flat || "",
      // Биллинг принимает ФИАС только строчными буквами.
      GUID_FIAS_HOUSE: String(fiasId).trim().toLowerCase(),
      // Число, не строка (пример в доках со строкой — неактуален).
      KD_TP_NOTIFICATION: Number(code),
    };
    if (dateOff) item.DT_OUTAGE_TIME_PLANNED = dateOff;
    if (dateRest) item.DT_RESTORATION_TIME_PLANNED = dateRest;
    if (reason) item.NM_REASON = String(reason).toLowerCase();
    item.KD_ORG = KD_ORG;
    return item;
  });
}

// ── Плановые: код по заполненности поля МОДУСа (ТЗ ФТ-15) ───────────────────
//   F81_290_RECOVERYDATETIME → 6 (отмена/окончание), STARTDATETIME → 4 (начало
//   работ), F81_060_EVENTDATETIME → 3 (плановое отключение).

function pickPlannedMesCode(raw = {}) {
  if (clean(raw.F81_290_RECOVERYDATETIME)) return "6";
  if (clean(raw.STARTDATETIME)) return "4";
  if (clean(raw.F81_060_EVENTDATETIME)) return "3";
  return null;
}

function buildPlannedRegistryItems(raw = {}, idx = 1, { forceCode, addresses } = {}) {
  const code = forceCode || pickPlannedMesCode(raw);
  if (!code) return [];

  // ФТ-14: код 3 → F81_060_EVENTDATETIME, код 4 → STARTDATETIME;
  // для кода 6 источник не указан — берём плановое время отключения.
  const dateOff =
    code === "4" ? toIsoT(raw.STARTDATETIME) : toIsoT(raw.F81_060_EVENTDATETIME);
  // ФТ-14: код 3/4 → F81_070_RESTOR_SUPPLAYDATETIME, код 6 → F81_290_RECOVERYDATETIME.
  const dateRest =
    code === "6"
      ? toIsoT(raw.F81_290_RECOVERYDATETIME) ||
        toIsoT(raw.F81_070_RESTOR_SUPPLAYDATETIME) ||
        toIsoT(raw.REPAIRDATETIME)
      : toIsoT(raw.F81_070_RESTOR_SUPPLAYDATETIME) || toIsoT(raw.REPAIRDATETIME);

  return composeMesRows({
    code,
    idRegline: clean(raw.F81_010_NUMBER) || idx,
    fiasList: parseFiasAll(raw.FIAS_LIST),
    dateOff,
    dateRest,
    reason: clean(raw.BRIGADE_ACTION),
    addresses,
  });
}

// ── Аварийные: СУВК v1.9 — 1 «аварийное отключение», 2 «устранение аварии и
// восстановление ЭЭ». Фактическое время отключения/восстановления по спеке
// передаётся в тех же DT_*-полях.

function pickEmergencyMesCode(statusName = "") {
  const s = String(statusName || "").trim().toLowerCase();
  return s.includes("запитан") || s.includes("закрыт") || s.includes("удал")
    ? "2"
    : "1";
}

function buildEmergencyRegistryItems(raw = {}, idx = 1, { code, statusName, addresses } = {}) {
  const c = code || pickEmergencyMesCode(statusName ?? raw.STATUS_NAME);
  const dateOff = toIsoT(raw.F81_060_EVENTDATETIME);
  const dateRest =
    c === "2"
      ? toIsoT(raw.F81_290_RECOVERYDATETIME) ||
        toIsoT(raw.F81_070_RESTOR_SUPPLAYDATETIME)
      : toIsoT(raw.F81_070_RESTOR_SUPPLAYDATETIME);

  return composeMesRows({
    code: c,
    idRegline: clean(raw.F81_010_NUMBER) || idx,
    fiasList: parseFiasAll(raw.FIAS_LIST),
    dateOff,
    dateRest,
    // NM_REASON аварийной ТН — из DAMAGE_DESCRIPTION; пусто/«null» → «Электропробой»
    reason: resolveDamageReason(raw.DAMAGE_DESCRIPTION),
    addresses,
  });
}

// ── Вход с фронта (модалка «Мосэнергосбыт»: date_off/…/team_action/Guid2) и
// вход объектом ТН — приводим к raw-виду МОДУСа и делегируем билдерам выше.

function mesPayloadToRaw(p = {}) {
  return {
    F81_010_NUMBER: p.F81_010_NUMBER ?? p.id_regline_ext ?? null,
    VIOLATION_GUID_STR: p.VIOLATION_GUID_STR ?? p.external_id ?? null,
    FIAS_LIST: p.FIAS_LIST || p.fias || p.Guid2 || p.GUID_FIAS_HOUSE || null,
    F81_060_EVENTDATETIME: p.F81_060_EVENTDATETIME || p.date_off || null,
    STARTDATETIME: p.STARTDATETIME || null,
    F81_070_RESTOR_SUPPLAYDATETIME:
      p.F81_070_RESTOR_SUPPLAYDATETIME || p.date_on_plan || null,
    F81_290_RECOVERYDATETIME: p.F81_290_RECOVERYDATETIME || p.date_on_fact || null,
    BRIGADE_ACTION: p.BRIGADE_ACTION || p.team_action || null,
    REASON_OPER: p.REASON_OPER || null,
    DAMAGE_DESCRIPTION: p.DAMAGE_DESCRIPTION || null,
    STATUS_NAME: p.STATUS_NAME || p.condition || null,
  };
}

function tnToRaw(tn) {
  const raw = tn?.data?.data || {};
  const obj = tn?.data || {};
  return {
    F81_010_NUMBER: raw.F81_010_NUMBER ?? obj.number ?? null,
    VIOLATION_GUID_STR: raw.VIOLATION_GUID_STR ?? obj.guid ?? null,
    FIAS_LIST: raw.FIAS_LIST || obj.FIAS_LIST || obj.house_fias_list || null,
    F81_060_EVENTDATETIME: raw.F81_060_EVENTDATETIME || obj.createDateTime || null,
    STARTDATETIME: raw.STARTDATETIME || null,
    F81_070_RESTOR_SUPPLAYDATETIME:
      raw.F81_070_RESTOR_SUPPLAYDATETIME ||
      raw.REPAIRDATETIME ||
      obj.recoveryPlanDateTime ||
      null,
    F81_290_RECOVERYDATETIME:
      raw.F81_290_RECOVERYDATETIME ||
      obj.recoveryFactDateTime ||
      obj.recoveryDateTime ||
      null,
    BRIGADE_ACTION: raw.BRIGADE_ACTION || null,
    REASON_OPER: raw.REASON_OPER || null,
    DAMAGE_DESCRIPTION:
      raw.DAMAGE_DESCRIPTION ?? obj.DAMAGE_DESCRIPTION ?? null,
    STATUS_NAME: obj.STATUS_NAME || raw.STATUS_NAME || null,
  };
}

// Собирают строки реестра: один ФИАС → одна строка, адреса из Strapi
// `tn-fias-mosenergosbyts`. Без ФИАСов возвращают [] — отправка в
// Мосэнергосбыт невозможна.
async function buildRegistryItemsFromMesPayload(p, idx = 1) {
  const raw = mesPayloadToRaw(p);
  const fiasList = parseFiasAll(raw.FIAS_LIST);
  if (!fiasList.length) return [];
  const addresses = await fetchMesAddresses(fiasList);
  return getBaseTypeFromPayload(p) === 1
    ? buildPlannedRegistryItems(raw, idx, { addresses })
    : buildEmergencyRegistryItems(raw, idx, { addresses });
}

async function buildRegistryItems(tn, idx = 1) {
  const raw = tnToRaw(tn);
  const fiasList = parseFiasAll(raw.FIAS_LIST);
  if (!fiasList.length) return [];
  const addresses = await fetchMesAddresses(fiasList);
  return getBaseTypeFromTn(tn) === 1
    ? buildPlannedRegistryItems(raw, idx, { addresses })
    : buildEmergencyRegistryItems(raw, idx, { addresses });
}

module.exports = {
  buildEmergencyRegistryItems,
  buildPlannedRegistryItems,
  buildRegistryExternalId,
  buildRegistryItems,
  buildRegistryItemsFromMesPayload,
  getExternalIdFromPayload,
  getExternalIdFromTn,
  parseFiasAll,
  pickEmergencyMesCode,
  pickPlannedMesCode,
};
