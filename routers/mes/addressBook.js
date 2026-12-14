// Выборка адресов ФИАС из Strapi-коллекции `adress` (поле `all` — ответ DaData)
// для строк реестра Мосэнергосбыта (NM_AREA / NM_STREET / NM_HOUSE).

const axios = require("axios");
const { getJwt } = require("../../services/modus/strapi");

const BATCH_SIZE = 50;

function cap(v) {
  const s = String(v || "").trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : "";
}

// data — suggestions[0].data из DaData (см. поле `all` в коллекции adress).
function pickAddressFields(data) {
  if (!data || typeof data !== "object") return null;

  const area =
    data.city_with_type ||
    data.settlement_with_type ||
    data.area_with_type ||
    data.region_with_type ||
    "";

  // NM_STREET: улица; если её нет — посёлок/село внутри города (как «Решоткино»
  // в примере другой компании). Посёлок = верхний уровень (нет города) — не дублируем.
  let street = data.street || "";
  if (!street && data.city && data.settlement && data.settlement !== data.city) {
    street = data.settlement;
  }

  let house = "";
  if (data.house) {
    house = `${cap(data.house_type_full || data.house_type || "дом")} ${data.house}`;
    if (data.block) {
      house += `, ${cap(data.block_type_full || data.block_type || "строение")} ${data.block}`;
    }
  }

  const flat = data.flat ? String(data.flat) : "";

  return { area: String(area), street: String(street), house, flat };
}

function parseAllField(all) {
  let val = all;
  if (typeof val === "string") {
    try {
      val = JSON.parse(val);
    } catch {
      return null;
    }
  }
  const suggestion = Array.isArray(val?.suggestions) ? val.suggestions[0] : null;
  return suggestion?.data || null;
}

// fiasIds → Map<lowercase fiasId, { area, street, house, flat }>
// Ненайденные адреса просто отсутствуют в карте (строка реестра уйдёт с пустыми NM_*).
async function fetchMesAddresses(fiasIds) {
  const map = new Map();
  const ids = Array.from(
    new Set((fiasIds || []).map((x) => String(x || "").trim()).filter(Boolean))
  );
  if (!ids.length) return map;

  const urlStrapi = process.env.URL_STRAPI;
  if (!urlStrapi) {
    console.warn("[mesAddressBook] URL_STRAPI не задан — адреса не выбраны");
    return map;
  }

  const jwt = await getJwt();
  if (!jwt) {
    console.warn("[mesAddressBook] Не удалось получить JWT Strapi — адреса не выбраны");
    return map;
  }

  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const batch = ids.slice(i, i + BATCH_SIZE);
    const params = new URLSearchParams();
    batch.forEach((id, idx) => params.append(`filters[fiasId][$in][${idx}]`, id));
    params.append("pagination[pageSize]", String(batch.length));
    params.append("fields[0]", "fiasId");
    params.append("fields[1]", "all");

    try {
      const r = await axios.get(`${urlStrapi}/api/adress?${params.toString()}`, {
        headers: { Authorization: `Bearer ${jwt}` },
        timeout: 15000,
      });
      const rows = Array.isArray(r?.data?.data) ? r.data.data : [];
      for (const row of rows) {
        const attrs = row?.attributes || row;
        const fiasId = String(attrs?.fiasId || "").trim().toLowerCase();
        if (!fiasId) continue;
        const fields = pickAddressFields(parseAllField(attrs?.all));
        if (fields) map.set(fiasId, fields);
      }
    } catch (e) {
      console.warn(
        "[mesAddressBook] Ошибка запроса адресов:",
        e?.response?.status || e?.message
      );
    }
  }

  return map;
}

module.exports = { fetchMesAddresses, pickAddressFields, parseAllField };
