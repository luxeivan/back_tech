// Автоотправка плановых отключений в Мосэнергосбыт (СУВК 2.0) — ТЗ ФТ-12/13.
const {
  buildPlannedRegistryItem,
  pickPlannedMesCode,
} = require("./registryMapper");
const { mesUploadRegistry } = require("./uploadClient");

// «Закрытие» плановой ТН — код 6 (отмена/окончание), даже если F81_290 не заполнен.
const MES_CLOSE_STATUSES = ["закрыта", "запитана", "удалена"];

// Возвращает код уведомления (3/4/6) или null, если отправлять нечего.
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

async function sendPlannedTnToMes({ raw, guid, tnNumber, code }) {
  const item = buildPlannedRegistryItem(raw, 1, { forceCode: code });
  if (!item) throw new Error("не удалось собрать строку реестра Мосэнергосбыта");

  const externalId =
    guid || raw?.VIOLATION_GUID_STR || raw?.F81_010_NUMBER || null;

  // Полный JSON строки — чтобы видеть в логах прод-сервера, что именно ушло.
  console.log(
    `[МосЭнергоСбыт] плановая: №${tnNumber ?? "?"} guid=${externalId ?? "?"} KD_TP_NOTIFICATION=${item.KD_TP_NOTIFICATION}`
  );
  console.log(
    `[МосЭнергоСбыт] плановая: строка реестра (JSON): ${JSON.stringify(item)}`
  );

  const result = await mesUploadRegistry([item], { externalId });

  console.log(
    `[МосЭнергоСбыт] плановая: отправлено id_registry=${result.idRegistry} id_registry_ext=${result.idRegistryExt}`
  );
  return { ...result, item };
}

module.exports = {
  pickPlannedMesCode,
  resolvePlannedMesCode,
  sendPlannedTnToMes,
};
