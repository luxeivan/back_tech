// Выборка адресов ФИАС из Strapi-коллекции `tn-fias-mosenergosbyts`
// (поля OBJ_GUID / TOWN / STREET / HOUSE / TERRUNIT) для строк реестра
// Мосэнергосбыта (NM_AREA / NM_STREET / NM_HOUSE).

const axios = require("axios");
const { getJwt } = require("../../services/modus/strapi");

// У одного OBJ_GUID может быть НЕСКОЛЬКО строк (разные точки потребления на
// одном адресе) — Strapi режет ответ по pagination[pageSize]. Раньше pageSize
// равнялся размеру батча, и лишние дубли-строки выталкивали из ответа целые
// GUID (адрес молча терялся). Теперь: батч из 25 GUID, pageSize=100 и догон
// недостающих страниц, пока pageCount не исчерпан.
const BATCH_SIZE = 25;
const PAGE_SIZE = 100;

function cap(v) {
  const s = String(v || "").trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : "";
}

// rec — атрибуты записи tn-fias-mosenergosbyts.
// NM_AREA ← TOWN (населённый пункт с типами, ближе всего к старому city_with_type);
// NM_STREET ← STREET, при пустой улице — TERRUNIT (посёлок/территория), если его
//   нет в TOWN (не дублируем);
// NM_HOUSE ← HOUSE: «7»/«31А» → «Дом 7»/«Дом 31А», значения с готовым префиксом
//   («з/у 22», «уч.28») — как есть;
// NM_FLAT ← "" — квартир в новой коллекции нет (точки потребления: дома/ТП).
function pickAddressFields(rec) {
  if (!rec || typeof rec !== "object") return null;

  const town = String(rec.TOWN || "").trim();
  const terr = String(rec.TERRUNIT || "").trim();
  const streetRaw = String(rec.STREET || "").trim();
  const houseRaw = String(rec.HOUSE || "").trim();

  let street = streetRaw;
  if (!street && terr && !town.includes(terr)) street = terr;

  let house = "";
  if (houseRaw) {
    const core = houseRaw.replace(/^(д\.?|дом)\s*/i, "").trim();
    house = /^\d/.test(core) ? `Дом ${core}` : houseRaw;
  }

  return { area: town, street, house, flat: "" };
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

  // OBJ_GUID в коллекции хранится верхним регистром, входные FIAS_LIST могут быть
  // в любом — в $in кладём оба варианта, чтобы не промахнуться мимо сравнения.
  const filterIds = Array.from(
    new Set(ids.flatMap((id) => [id, id.toUpperCase()]))
  );

  for (let i = 0; i < filterIds.length; i += BATCH_SIZE) {
    const batch = filterIds.slice(i, i + BATCH_SIZE);
    let page = 1;
    let pageCount = 1;

    do {
      const params = new URLSearchParams();
      batch.forEach((id, idx) =>
        params.append(`filters[OBJ_GUID][$in][${idx}]`, id)
      );
      params.append("pagination[pageSize]", String(PAGE_SIZE));
      params.append("pagination[page]", String(page));
      params.append("fields[0]", "OBJ_GUID");
      params.append("fields[1]", "TOWN");
      params.append("fields[2]", "STREET");
      params.append("fields[3]", "HOUSE");
      params.append("fields[4]", "TERRUNIT");

      try {
        const r = await axios.get(
          `${urlStrapi}/api/tn-fias-mosenergosbyts?${params.toString()}`,
          {
            headers: { Authorization: `Bearer ${jwt}` },
            timeout: 15000,
          }
        );
        const rows = Array.isArray(r?.data?.data) ? r.data.data : [];
        for (const row of rows) {
          const attrs = row?.attributes || row;
          const fiasId = String(attrs?.OBJ_GUID || "").trim().toLowerCase();
          if (!fiasId) continue;
          const fields = pickAddressFields(attrs);
          if (fields) map.set(fiasId, fields);
        }
        pageCount = Number(r?.data?.meta?.pagination?.pageCount) || 1;
      } catch (e) {
        console.warn(
          "[mesAddressBook] Ошибка запроса адресов:",
          e?.response?.status || e?.message
        );
        pageCount = 1;
      }

      page += 1;
    } while (page <= pageCount);
  }

  return map;
}

module.exports = { fetchMesAddresses, pickAddressFields };
