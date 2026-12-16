// Автоотправка ТН в Мосэнергосбыт (СУВК 2.0) из МОДУС-потока — ТЗ ФТ-12/13.
const {
  buildEmergencyRegistryItems,
  buildPlannedRegistryItems,
  parseFiasAll,
  pickPlannedMesCode,
} = require("./registryMapper");
const { fetchMesAddresses } = require("./addressBook");
const { mesUploadRegistry } = require("./uploadClient");
const { journalAndNotify } = require("../../services/journal");

// «Закрытие» ТН — у плановых код 6 (отмена/окончание), у аварийных код 2.
const MES_CLOSE_STATUSES = ["закрыта", "запитана", "удалена"];

// Строки реестра для raw: один ФИАС → одна строка, адреса из Strapi
// `tn-fias-mosenergosbyts`. Без ФИАСов → [] — отправлять в Мосэнергосбыт нечего.
async function buildRows(raw, kind, opts = {}) {
  const fiasList = parseFiasAll(raw.FIAS_LIST);
  if (!fiasList.length) return [];
  const addresses = await fetchMesAddresses(fiasList);
  return kind === "planned"
    ? buildPlannedRegistryItems(raw, 1, { ...opts, addresses })
    : buildEmergencyRegistryItems(raw, 1, { ...opts, addresses });
}

// Плановая: возвращает код (3/4/6) или null, если отправлять нечего.
// prevRaw — состояние записи до апдейта: повторная отправка только при изменении.
function resolvePlannedMesCode({ raw, prevRaw, statusChanged, nextStatus }) {
  const code = pickPlannedMesCode(raw);
  const s = String(nextStatus || "").trim().toLowerCase();
  const forceClose =
    !!statusChanged && MES_CLOSE_STATUSES.includes(s) && code !== "6";
  const effective = forceClose ? "6" : code;
  if (!effective) return null;
  // Без ФИАСов в Мосэнергосбыт не отправляем.
  if (!parseFiasAll(raw.FIAS_LIST).length) return null;

  const item = buildPlannedRegistryItems(raw, 1, { forceCode: effective })[0];
  const prevCode = prevRaw ? pickPlannedMesCode(prevRaw) : null;
  const prevRows =
    prevCode != null
      ? buildPlannedRegistryItems(prevRaw, 1, { forceCode: prevCode })
      : [];
  const prevItem = prevRows[0] || null;
  const changed =
    !prevItem ||
    item.KD_TP_NOTIFICATION !== prevItem.KD_TP_NOTIFICATION ||
    item.DT_OUTAGE_TIME_PLANNED !== prevItem.DT_OUTAGE_TIME_PLANNED ||
    item.DT_RESTORATION_TIME_PLANNED !== prevItem.DT_RESTORATION_TIME_PLANNED;

  if (!changed && !forceClose) return null;
  return effective;
}

// Аварийная: PUT со сменой статуса на финальный (закрыта/запитана) → код 2.
function resolveEmergencyMesCode({ statusChanged, nextStatus }) {
  const s = String(nextStatus || "").trim().toLowerCase();
  if (statusChanged && MES_CLOSE_STATUSES.includes(s)) return "2";
  return null;
}

async function sendTnToMes({ items, externalId, tnNumber, kind, isPlanned }) {
  if (!Array.isArray(items) || !items.length) {
    throw new Error("нет ФИАС-адресов — отправка в Мосэнергосбыт невозможна");
  }

  // Полный JSON строк — чтобы видеть в логах прод-сервера, что именно ушло.
  console.log(
    `[МосЭнергоСбыт] ${kind}: №${tnNumber ?? "?"} guid=${externalId ?? "?"} строк=${items.length} KD_TP_NOTIFICATION=${items[0].KD_TP_NOTIFICATION}`
  );
  console.log(
    `[МосЭнергоСбыт] ${kind}: строки реестра (JSON): ${JSON.stringify(items)}`
  );

  // Кружок в столбце «Отправки» — из журнала (target «МЭС» → mes на фронте).
  let result;
  try {
    result = await mesUploadRegistry(items, { externalId });
  } catch (e) {
    journalAndNotify({
      num: tnNumber,
      guid: externalId,
      target: "МЭС",
      message: `Ошибка: ${e?.response?.data?.message || e?.message || e}`,
      isPlanned,
    });
    throw e;
  }
  journalAndNotify({
    num: tnNumber,
    guid: externalId,
    target: "МЭС",
    message: `Данные приняты (id_registry=${result.idRegistry})`,
    isPlanned,
  });

  console.log(
    `[МосЭнергоСбыт] ${kind}: отправлено id_registry=${result.idRegistry} id_registry_ext=${result.idRegistryExt}`
  );
  return { ...result, items };
}

function mesExternalId(raw, guid) {
  return guid || raw?.VIOLATION_GUID_STR || raw?.F81_010_NUMBER || null;
}

async function sendPlannedTnToMes({ raw, guid, tnNumber, code }) {
  const items = await buildRows(raw, "planned", { forceCode: code });
  return sendTnToMes({
    items,
    externalId: mesExternalId(raw, guid),
    tnNumber,
    kind: "плановая",
    isPlanned: true,
  });
}

async function sendEmergencyTnToMes({ raw, guid, tnNumber, code, statusName }) {
  const items = await buildRows(raw, "emergency", { code, statusName });
  return sendTnToMes({
    items,
    externalId: mesExternalId(raw, guid),
    tnNumber,
    kind: "аварийная",
    isPlanned: false,
  });
}

module.exports = {
  pickPlannedMesCode,
  resolveEmergencyMesCode,
  resolvePlannedMesCode,
  sendEmergencyTnToMes,
  sendPlannedTnToMes,
};
