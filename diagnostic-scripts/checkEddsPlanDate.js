// Диагностика plan_date_close для ЕДДС: что реально уйдёт из наших payload-билдеров.
// Запуск: node diagnostic-scripts/checkEddsPlanDate.js <GUID> [<GUID> ...]
require("dotenv").config();
const axios = require("axios");
const { buildEddsPayload } = require("../services/modus/eddsPayload");
const { buildEddsNewPayload } = require("../services/modus/eddsNewPayload");

const URL_STRAPI = process.env.URL_STRAPI;
const GUIDS = process.argv.slice(2);

if (!GUIDS.length) {
  console.error("Укажите GUID ТН аргументами командной строки");
  process.exit(1);
}

function showParse(label, v) {
  if (!v) {
    console.log(`  ${label}: <пусто>`);
    return;
  }
  const s = String(v);
  const d = new Date(s);
  const viaNew = new Date(s.replace(" ", "T"));
  console.log(`  ${label}: ${JSON.stringify(s)}`);
  console.log(
    `    new Date → ${isNaN(d.getTime()) ? "INVALID" : d.toISOString()}`
  );
  void viaNew;
}

async function main() {
  console.log(`process.env.TZ=${process.env.TZ || "<не задан>"}; Intl TZ=${Intl.DateTimeFormat().resolvedOptions().timeZone}`);
  const auth = await axios.post(
    `${URL_STRAPI}/api/auth/local`,
    { identifier: process.env.LOGIN_STRAPI, password: process.env.PASSWORD_STRAPI },
    { timeout: 15000 }
  );
  const jwt = auth.data.jwt;
  const headers = { Authorization: `Bearer ${jwt}` };

  for (const guid of GUIDS) {
    console.log(`\n${"=".repeat(70)}\nGUID: ${guid}`);
    const r = await axios.get(`${URL_STRAPI}/api/teh-narusheniyas`, {
      headers,
      params: { "filters[guid][$eq]": guid, "pagination[pageSize]": 1, populate: "*" },
      timeout: 20000,
    });
    const row = r.data?.data?.[0];
    if (!row) {
      console.log("  НЕ НАЙДЕНА в Strapi");
      continue;
    }
    const attrs = row.attributes || row;
    const raw = attrs.data || {};

    console.log("-- Источники даты:");
    showParse("raw.REPAIRDATETIME", raw.REPAIRDATETIME);
    showParse("raw.F81_070_RESTOR_SUPPLAYDATETIME", raw.F81_070_RESTOR_SUPPLAYDATETIME);
    showParse("raw.F81_060_EVENTDATETIME", raw.F81_060_EVENTDATETIME);
    showParse("attrs.recoveryPlanDateTime", attrs.recoveryPlanDateTime);
    showParse("attrs.repairDateTime", attrs.repairDateTime);
    showParse("attrs.createDateTime", attrs.createDateTime);
    console.log(`  STATUS_NAME=${attrs.STATUS_NAME}; BASE_TYPE=${attrs.BASE_TYPE}`);

    console.log("-- Что уйдёт:");
    try {
      const p1 = buildEddsPayload({ data: attrs });
      console.log(`  v1 plan_date_close = ${JSON.stringify(p1?.plan_date_close)}`);
      console.log(`  v1 time_create     = ${JSON.stringify(p1?.time_create)}`);
    } catch (e) {
      console.log(`  v1 build ERROR: ${e.message}`);
    }
    try {
      const { payload, errors } = buildEddsNewPayload({ data: attrs });
      if (errors.length) console.log(`  v2 errors: ${errors.join("; ")}`);
      console.log(`  v2 plannedInclusionAt = ${JSON.stringify(payload?.shutdownInfo?.plannedInclusionAt)}`);
      console.log(`  v2 disabledAt         = ${JSON.stringify(payload?.shutdownInfo?.disabledAt)}`);
      console.log(`  v2 planDateClose(не отправляется) = ${JSON.stringify(payload?.plan_date_close ?? null)}`);
    } catch (e) {
      console.log(`  v2 build ERROR: ${e.message}`);
    }
  }
}

main().catch((e) => {
  console.error("FAIL:", e.response?.data || e.message);
  process.exit(1);
});
