// Автоотправка ТН в Мосэнергосбыт (СУВК 2.0) из МОДУС-потока — ТЗ ФТ-12/13.
const {
  buildEmergencyRegistryItem,
  buildPlannedRegistryItem,
  pickPlannedMesCode,
} = require("./registryMapper");
const { mesUploadRegistry } = require("./uploadClient");
const { journalAndNotify } = require("../../services/journal");

// «Закрытие» ТН — у плановых код 6 (отмена/окончание), у аварийных код 2.
const MES_CLOSE_STATUSES = ["закрыта", "запитана", "удалена"];

// Плановая: возвращает код (3/4/6) или null, если отправлять нечего.
// prevRaw — состояние записи до апдейта: повторная отправка только при изменении.
function resolvePlannedMesCode({ raw, prevRaw, statusChanged, nextStatus }) {
  const code = pickPlannedMesCode(raw);
  const s = String(nextStatus || "").trim().toLowerCase();
  const forceClose =
    !!statusChanged && MES_CLOSE_STATUSES.includes(s) && code !== "6";
  const effective = forceClose ? "6" : code;
  if (!effective) return null;

  const item = buildPlannedRegistryItem(raw, 1, { forceCode: effective });
  const prevCode = prevRaw ? pickPlannedMesCode(prevRaw) : null;
  const prevItem =
    prevCode != null
      ? buildPlannedRegistryItem(prevRaw, 1, { forceCode: prevCode })
      : null;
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

async function sendTnToMes({ item, externalId, tnNumber, kind, isPlanned }) {
  if (!item) throw new Error("не удалось собрать строку реестра Мосэнергосбыта");

  // Полный JSON строки — чтобы видеть в логах прод-сервера, что именно ушло.
  console.log(
    `[МосЭнергоСбыт] ${kind}: №${tnNumber ?? "?"} guid=${externalId ?? "?"} KD_TP_NOTIFICATION=${item.KD_TP_NOTIFICATION}`
  );
  console.log(
    `[МосЭнергоСбыт] ${kind}: строка реестра (JSON): ${JSON.stringify(item)}`
  );

  // Кружок в столбце «Отправки» — из журнала (target «МЭС» → mes на фронте).
  let result;
  try {
    result = await mesUploadRegistry([item], { externalId });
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
  return { ...result, item };
}

function mesExternalId(raw, guid) {
  return guid || raw?.VIOLATION_GUID_STR || raw?.F81_010_NUMBER || null;
}

async function sendPlannedTnToMes({ raw, guid, tnNumber, code }) {
  return sendTnToMes({
    item: buildPlannedRegistryItem(raw, 1, { forceCode: code }),
    externalId: mesExternalId(raw, guid),
    tnNumber,
    kind: "плановая",
    isPlanned: true,
  });
}

async function sendEmergencyTnToMes({ raw, guid, tnNumber, code, statusName }) {
  return sendTnToMes({
    item: buildEmergencyRegistryItem(raw, 1, { code, statusName }),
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
