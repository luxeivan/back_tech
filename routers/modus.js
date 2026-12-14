//123
const { exec } = require("node:child_process");
const express = require("express");
const axios = require("axios");
const { broadcast } = require("../services/sse");
const { buildAutoDescription } = require("../services/autoDescription");
const { buildEddsPayload } = require("../services/modus/eddsPayload");
const {
  buildEddsNewPayload,
  buildEddsNewDescription,
  mapEddsValidationErrors,
} = require("../services/modus/eddsNewPayload");
const { resolveAccidentLocation } = require("../services/edds/resolveAccidentLocation");
const {
  extractFiasList,
  upsertAddressesInStrapi,
} = require("../services/modus/addresses");
const { getJwt, fetchTnDescriptionById } = require("../services/modus/strapi");
const { getAutoSendState } = require("../services/modus/autoSend");
const { deleteStoredMids } = require("../services/tnmax/tnMaxChannel");
const { publishTnPost, publishClosePost } = require("../services/tnmax/postPublisher");
const closeGuard = require("../services/tnmax/closeGuard");
const { publishPressPost, deletePressPost } = require("../services/tnmax/pressPublisher");
const { notifyDistrict, appendPressBotMids } = require("../services/tnmax/pressNotifier");
const {
  schedulePressPlannedRun,
  isPressPlannedDue,
} = require("../services/tnmax/pressPlannedScheduler");
const { logAuditEvent } = require("../services/auditLogger");
const { tnSend } = require("../services/tnSendFlags");
const { isVkPressEnabled } = require("../services/vk/vkWall");
const {
  pickPlannedMesCode,
  resolveEmergencyMesCode,
  resolvePlannedMesCode,
  sendEmergencyTnToMes,
  sendPlannedTnToMes,
} = require("./mes/autoSender");
require("dotenv").config();

// ── Журнал отправок (zhurnal-otpravkis) ─────────────────────────────────────
const URL_STRAPI = process.env.URL_STRAPI;
const LOGIN_STRAPI = process.env.LOGIN_STRAPI;
const PASSWORD_STRAPI = process.env.PASSWORD_STRAPI;
const EDDS_URL = process.env.EDDS_URL;
const EDDS_URL_PUT = process.env.EDDS_URL_PUT;
const EDDS_TOKEN = process.env.EDDS_TOKEN;

// ── Расширенный аудит приёма ТН из МОДУСа (PUT/POST → audit-events) ─────────
// Тумблер: AUDIT_MODUS_TN_ENABLED=0 выключает ТОЛЬКО эти события (журнал
// действий продолжает писать остальное). Переключение — в .env + рестарт.
function modusTnAuditEnabled() {
  const v = String(process.env.AUDIT_MODUS_TN_ENABLED ?? "1").trim().toLowerCase();
  return !["0", "off", "false", "no"].includes(v);
}

const AUDIT_DIFF_MAX_FIELDS = 40;
const AUDIT_DIFF_VALUE_LEN = 300;

function auditDiffValue(v) {
  if (v === undefined) return "—";
  if (v === null) return "null";
  let s;
  if (typeof v === "object") {
    try {
      s = JSON.stringify(v);
    } catch {
      s = String(v);
    }
  } else {
    s = String(v);
  }
  return s.length > AUDIT_DIFF_VALUE_LEN ? `${s.slice(0, AUDIT_DIFF_VALUE_LEN)}…` : s;
}

// [{field, from, to}] — верхнеуровневые поля patch + ключи data-блоба (было/стало).
function buildAuditChanges({ patch, current, currentAttrs, currentRaw }) {
  const changes = [];
  const seen = new Set();
  const push = (field, from, to) => {
    if (changes.length >= AUDIT_DIFF_MAX_FIELDS || seen.has(field)) return;
    seen.add(field);
    changes.push({ field, from: auditDiffValue(from), to: auditDiffValue(to) });
  };

  Object.keys(patch || {}).forEach((key) => {
    if (key === "data") return;
    const from =
      currentAttrs && key in currentAttrs ? currentAttrs[key] : current?.[key];
    push(key, from, patch[key]);
  });

  if (patch?.data && typeof patch.data === "object") {
    const before = currentRaw || {};
    const after = patch.data;
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    keys.forEach((k) => {
      const a = before[k];
      const b = after[k];
      const eq =
        (typeof a === "object" && a !== null) || (typeof b === "object" && b !== null)
          ? JSON.stringify(a) === JSON.stringify(b)
          : a === b;
      if (!eq) push(`data.${k}`, a, b);
    });
  }

  return changes;
}

// Одна строка в audit-events на каждый приход МОДУСа (PUT/POST).
// page "/" | "/planned" — чтобы попадать в разделы «Аварийные/Плановые» /logging.
function logModusTnAudit({ action, isPlanned, guid, number, statusEvent = "info", details = {} }) {
  if (!modusTnAuditEnabled()) return;
  logAuditEvent({
    username: "МОДУС",
    role: "system",
    source: "system",
    action,
    page: isPlanned ? "/planned" : "/",
    entity: "tn",
    entity_id: String(guid || ""),
    status_event: statusEvent,
    details: { number: number ?? "", guid: guid || "", ...details },
  }).catch(() => {});
}

function parseJournalData(item) {
  const id = item.id;
  const documentId = item.documentId || item.documentID || item.document_id || null;
  const dataField = item.data ?? item.attributes?.data;
  let list = [];
  if (Array.isArray(dataField)) list = dataField.slice();
  else if (typeof dataField === "string") list = [dataField];
  else if (dataField && typeof dataField === "object" && Array.isArray(dataField.lines)) list = dataField.lines.slice();
  return { id, documentId, list };
}

async function getOrCreateJournalByIndex(jwt, index) {
  if (!URL_STRAPI || !jwt) return null;
  try {
    const r = await axios.get(
      `${URL_STRAPI}/api/zhurnal-otpravkis?pagination[page]=1&pagination[pageSize]=10&sort=createdAt:asc`,
      { headers: { Authorization: `Bearer ${jwt}` }, timeout: 15000 }
    );
    const arr = r?.data?.data || [];
    if (arr.length > index) {
      return parseJournalData(arr[index]);
    }
    const c = await axios.post(
      `${URL_STRAPI}/api/zhurnal-otpravkis`,
      { data: { data: [] } },
      { headers: { Authorization: `Bearer ${jwt}` }, timeout: 15000 }
    );
    const id = c?.data?.data?.id;
    const documentId = c?.data?.data?.documentId || null;
    return id ? { id, documentId, list: [] } : null;
  } catch (e) {
    console.warn("[modus][journal] Не удалось получить/создать запись журнала:", e?.response?.status || e?.message);
    return null;
  }
}

async function getOrCreateJournalSingle(jwt) {
  return getOrCreateJournalByIndex(jwt, 0);
}

async function getOrCreatePlannedJournal(jwt) {
  return getOrCreateJournalByIndex(jwt, 1);
}

async function appendToJournal(line, jwt, isPlanned) {
  const rec = isPlanned
    ? await getOrCreatePlannedJournal(jwt)
    : await getOrCreateJournalSingle(jwt);
  if (!rec) return;
  const MAX = 2000;
  const list = rec.list || [];
  list.push(line);
  while (list.length > MAX) list.shift();
  const targetId = rec.documentId || rec.id;
  const urlBase = `${URL_STRAPI}/api/zhurnal-otpravkis`;
  try {
    await axios.put(
      `${urlBase}/${targetId}`,
      { data: { data: list } },
      { headers: { Authorization: `Bearer ${jwt}` }, timeout: 20000 }
    );
  } catch (e) {
    if (rec.documentId && rec.id && e?.response?.status === 404) {
      await axios.put(
        `${urlBase}/${rec.id}`,
        { data: { data: list } },
        { headers: { Authorization: `Bearer ${jwt}` }, timeout: 20000 }
      );
    } else {
      throw e;
    }
  }
}

function fmtRu(dt) {
  try {
    const d = dt ? new Date(dt) : new Date();
    return d.toLocaleString("ru-RU", {
      timeZone: "Europe/Moscow",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    }).replace(",", "");
  } catch { return ""; }
}

async function saveEdsRequestId(guid, requestId, jwt) {
  if (!jwt) return;
  try {
    const search = await axios.get(`${URL_STRAPI}/api/teh-narusheniyas`, {
      headers: { Authorization: `Bearer ${jwt}` },
      params: { "filters[guid][$eq]": guid, "pagination[pageSize]": 1 },
    });
    const found = search?.data?.data?.[0];
    const documentId = found?.documentId || found?.id;
    if (!documentId) {
      console.warn(`[modus] ТН с GUID=${guid} не найдена в Strapi, edds_electricityRequestId не сохранён`);
      return;
    }
    await axios.put(
      `${URL_STRAPI}/api/teh-narusheniyas/${documentId}`,
      { data: { edds_electricityRequestId: requestId } },
      { headers: { Authorization: `Bearer ${jwt}` } }
    );
    console.log(`[modus] edds_electricityRequestId=${requestId} для GUID=${guid}`);
  } catch (e) {
    console.warn("[modus] Ошибка сохранения edds_electricityRequestId:", e?.response?.status || e?.message);
  }
}

const EDDS_FIELD_TO_MODUS = {
  plan_date_close: "REPAIRDATETIME",
  externalId: "VIOLATION_GUID_STR",
  equipmentType: "OBJECTTYPE81/VOLTAGECLASS",
  equipmentName: "F81_041_ENERGOOBJECTNAME",
  districtFiasIds: "DISTRICT/SCNAME",
  "shutdownInfo.shutdownType": "VIOLATION_TYPE",
  "shutdownInfo.disabledAt": "F81_060_EVENTDATETIME",
  "shutdownInfo.plannedInclusionAt": "REPAIRDATETIME",
  "shutdownInfo.fiasIds": "FIAS_LIST",
  "shutdownInfo.reasons": "BRIGADE_ACTION",
  "affectedObjectsCount.peopleCount": "POPULATION_COUNT",
  "affectedObjectsCount.placesCount": "SETTLEMENT_COUNT",
  count_people: "POPULATION_COUNT",
  district_id: "DISTRICT/SCNAME",
  time_create: "F81_060_EVENTDATETIME",
  accidentLocation: "FIAS_LIST (координаты через DaData/Dadata)",
};

function formatFieldErrors(parsed) {
  const parts = [];

  const data = parsed?.data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const entries = Object.entries(data).filter(([, v]) => Array.isArray(v) && v.length);
    for (const [field, msgs] of entries) {
      const modusField = EDDS_FIELD_TO_MODUS[field] || "?";
      parts.push(`${field}(${modusField})=${msgs[0]}`);
    }
  }

  const errors = parsed?.errors;
  if (Array.isArray(errors)) {
    for (const err of errors) {
      const path = err?.path || "?";
      const msg = err?.error || err?.message || "ошибка";
      const modusField = EDDS_FIELD_TO_MODUS[path] || "?";
      parts.push(`${path}(${modusField})=${msg}`);
    }
  }

  return parts.length ? parts.join('; ') : null;
}

async function writeEdsJournal({ guid, tnNumber, target, httpCode, parsed, isPlanned }) {
  try {
    const jwt = await getJwt();
    if (!jwt) return;
    const human = fmtRu(new Date());
    let msg = "";
    if (httpCode >= 200 && httpCode < 300) {
      msg = parsed?.data?.id ? `Данные приняты (id: ${parsed.data.id})` : "Данные приняты";
    } else {
      msg = parsed?.message || `HTTP ${httpCode}`;
      const fieldDetails = formatFieldErrors(parsed);
      if (fieldDetails) msg += ` [${fieldDetails}]`;
      else if (parsed?.data && typeof parsed.data === 'string') msg += ` [${parsed.data}]`;
      else if (parsed?.error) msg += ` [${parsed.error}]`;
    }
    const line = `№${tnNumber ?? "—"} - ${guid ?? "—"} - ${human} - ${target} - ${msg}`;
    await appendToJournal(line, jwt, !!isPlanned);
    console.log(`[modus][journal]${isPlanned ? " (плановая)" : ""} запись добавлена: ${line}`);
  } catch (e) {
    console.warn("[modus][journal] ошибка записи:", e?.response?.status || e?.message);
  }
}

function logEddsV2AsyncError(prefix, e) {
  console.error(prefix, e?.stack || e?.code || e?.message || e);
}

// ── Поэтапное логирование (Этап N — Название) ───────────────────────────────
// Формат (Стас, 2026-10-16): по одной короткой строке на этап по завершении
// (✓ успех / ⊘ пропуск с причиной / ✗ провал); при ошибке — подробный ИТОГ.
function createStageLogger(prefix, sharedStages) {
  const stages = sharedStages || [];
  return {
    start(num, name) {
      const stage = { num, name, status: "pending", error: null, detail: null };
      stages.push(stage);
      return stage;
    },
    success(stage, detail) {
      stage.status = "success";
      stage.detail = detail || null;
      console.log(`[${prefix}] Этап ${stage.num} — ${stage.name} ✓`);
    },
    fail(stage, error) {
      stage.status = "error";
      stage.error = String(error || "неизвестная ошибка");
      console.error(`[${prefix}] Этап ${stage.num} — ${stage.name} ✗ ${stage.error}`);
    },
    skip(stage, reason) {
      stage.status = "skipped";
      stage.detail = reason || "пропущен";
      console.log(`[${prefix}] Этап ${stage.num} — ${stage.name} ⊘ ${stage.detail}`);
    },
    summary() {
      const errors = stages.filter((s) => s.status === "error");
      if (!errors.length) {
        const skipped = stages.filter((s) => s.status === "skipped").length;
        console.log(
          `[${prefix}] ✓ Готово — этапов: ${stages.length}${skipped ? `, пропущено: ${skipped}` : ""}`
        );
        return;
      }
      const line = "═".repeat(60);
      console.error(`\n${line}`);
      console.error(`  ИТОГ [${prefix}] — ЕСТЬ ОШИБКИ`);
      console.error(line);
      for (const s of stages) {
        const icon = s.status === "success" ? "✓" : s.status === "error" ? "✗" : s.status === "skipped" ? "⊘" : "…";
        const extra = s.error ? ` — ${s.error}` : s.detail ? ` (${s.detail})` : "";
        console.error(`  Этап ${s.num} — ${s.name} ${icon}${extra}`);
      }
      console.error(
        `  ⚠ ОШИБКА: ${errors.map((e) => `Этап ${e.num} (${e.name})`).join(", ")}\n${line}\n`
      );
    },
  };
}

function writeEddsV2AsyncErrorJournal({ guid, tnNumber, target, e }) {
  const message = e?.message || e?.code || "Ошибка до ответа ЕДДС v2";
  return writeEdsJournal({
    guid,
    tnNumber,
    target,
    httpCode: 0,
    parsed: { message },
    isPlanned: true,
  }).catch((journalError) => {
    console.warn("[modus][journal] ошибка записи ошибки ЕДДС v2:", journalError?.message || journalError);
  });
}

function writeEddsV2CurlErrorJournal({ guid, tnNumber, target, err, stderr }) {
  const code = err?.code != null ? err.code : "unknown";
  const message = `curl error ${code}`;
  const error = String(stderr || err?.message || "").trim();
  return writeEdsJournal({
    guid,
    tnNumber,
    target,
    httpCode: 0,
    parsed: error ? { message, error } : { message },
    isPlanned: true,
  }).catch((journalError) => {
    console.warn("[modus][journal] ошибка записи curl-ошибки ЕДДС v2:", journalError?.message || journalError);
  });
}

const PLANNED_EDDS_TRANSPORT = "v1"; // "v2" вернет прямую отправку плановых в ЕДДС v2.
const PLANNED_EDDS_SEND_PAUSED = false; // true временно поставит отправку плановых на паузу.
// Автоотправка в МосЭнергосбыт (плановые + аварийные) отключена: уходят только в ЕДДС.
// Ручная отправка из модалки (POST /services/mes/upload) от этого не зависит.
const MES_AUTOSEND_DISABLED = true;
const MES_AUTOSEND_DISABLED_REASON = "Автоотправка в МосЭнергосбыт отключена";
const PLANNED_EDDS_PAUSE_MESSAGE =
  "Отправки временно приостановлены: не отправлено";

function jsonForShell(data) {
  return JSON.stringify(data).replace(/'/g, `'\\''`);
}

function isDuplicateEddsV1Error(resp) {
  try {
    const msg = String(
      (resp?.parsed && (resp.parsed.message || resp.parsed.error)) || resp?.stdout || ""
    );
    return /существует|уже существует/i.test(msg);
  } catch {
    return false;
  }
}

// Self-POST в /services/edds (тот же роутер, что и ручная отправка) —
// возвращает { delivered, ok, claimId, error }. src — маркер для журнала
// (autosend-create / autosend-update), без него запись считается ручной.
async function deliverEddsV1SelfPost({ jwt, payload, guid, req, logLabel, src }) {
  const explicitSelf = String(process.env.SELF_EDDS_URL || "").trim();
  const port = Number(process.env.PORT || process.env.BACK_PORT || 3110);
  const protocol = req?.protocol || "http";
  const host = req?.get?.("host") || `127.0.0.1:${port}`;
  const qs = src ? `debug=1&src=${encodeURIComponent(src)}` : "debug=1";
  const candidates = [
    explicitSelf && `${explicitSelf}?${qs}`,
    `http://127.0.0.1:${port}/services/edds?${qs}`,
    `http://localhost:${port}/services/edds?${qs}`,
    `${protocol}://${host}/services/edds?${qs}`,
    `${protocol}://${host}/api/services/edds?${qs}`,
  ].filter(Boolean);

  for (const url of candidates) {
    try {
      const resp = await axios.post(url, payload, {
        headers: { Authorization: `Bearer ${jwt}` },
        timeout: 30000,
        validateStatus: () => true,
      });

      const body =
        typeof resp?.data === "string" ? resp.data : JSON.stringify(resp?.data ?? "", null, 2);
      const bodyClip = body.length > 4000 ? body.slice(0, 4000) + `… (${body.length} chars)` : body;
      console.log(`[${logLabel}] try ${url} → HTTP ${resp?.status}; body=${bodyClip}`);

      if (resp?.status === 404) continue;

      const claimId = resp?.data?.data?.claim_id ?? resp?.data?.claim_id;
      const ok =
        resp?.status >= 200 &&
        resp?.status < 300 &&
        (resp?.data?.success === true || !!claimId);

      if (ok) {
        console.log(
          `[${logLabel}] ✅ GUID=${guid} отправлен в ЕДДС через ${url}` +
            (claimId ? `; claim_id=${claimId}` : "")
        );
      } else {
        console.warn(
          `[${logLabel}] ❌ ЕДДС не приняла GUID=${guid}: HTTP ${resp?.status}; success=${resp?.data?.success}; message=${resp?.data?.message}`
        );
      }

      return {
        delivered: true,
        ok,
        claimId: claimId || null,
        error: ok ? null : resp?.data?.message || `HTTP ${resp?.status}`,
      };
    } catch (e) {
      const code = e?.response?.status || e?.code || e?.message;
      console.warn(`[${logLabel}] Ошибка запроса ${url} для GUID=${guid}: ${code}`);
    }
  }

  console.error(
    `[${logLabel}] ❌ Не удалось доставить GUID=${guid} до /services/edds — все кандидаты вернули 404`
  );
  return { delivered: false, ok: false, claimId: null, error: "Все кандидаты вернули 404" };
}

function normStatus(s) {
  return String(s || "")
    .trim()
    .toLowerCase();
}

function plannedStatusToEddsV1Status(statusName) {
  const status = normStatus(statusName);
  if (status === "начата") return "2";
  if (["закрыта", "удалена"].includes(status)) return "4";
  return null;
}

function isPlannedEddsV1CreateOrUpdateStatus(statusName) {
  return ["начата", "закрыта"].includes(normStatus(statusName));
}

function buildPlannedEddsV1Payload(item) {
  const payload = buildEddsPayload({ data: item });
  if (!payload) return null;

  const raw = item?.data || {};
  const statusName = String(item?.STATUS_NAME || raw?.STATUS_NAME || "")
    .trim()
    .toLowerCase();
  const statusCode = plannedStatusToEddsV1Status(statusName);
  if (!statusCode) return null;

  payload.type = "3";
  payload.status = statusCode;

  const description = buildEddsNewDescription({ data: item });
  if (description) {
    payload.description = description;
  }

  return payload;
}

function runEddsV1Curl(url, payload, { target }) {
  return new Promise((resolve) => {
    try {
      if (!url) {
        return resolve({
          ok: false,
          code: "NO_URL",
          stderr: "EDDS_URL не задан в .env",
        });
      }
      if (!EDDS_TOKEN) {
        return resolve({
          ok: false,
          code: "NO_TOKEN",
          stderr: "EDDS_TOKEN не задан в .env",
        });
      }

      const command =
        `curl -sS -X POST ` +
        `-H "Content-Type: application/json" ` +
        `-H "HTTP-X-API-TOKEN: ${EDDS_TOKEN}" ` +
        `-d '${jsonForShell(payload)}' ` +
        `-w "\\nHTTP_CODE:%{http_code}" ` +
        `"${url}" --insecure`;

      exec(command, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          const code = err.code != null ? err.code : "unknown";
          console.error(`[${target}] ✗ curl error code=${code}`);
          if (stderr) console.error(`    ${stderr}`);
          return resolve({ ok: false, code, stdout: stdout || "", stderr: stderr || "" });
        }

        let httpCode = null;
        let body = stdout;
        const codeMatch = stdout.match(/\nHTTP_CODE:(\d+)/);
        if (codeMatch) {
          httpCode = Number(codeMatch[1]);
          body = stdout.slice(0, codeMatch.index).trim();
        }

        let parsed = null;
        try { parsed = JSON.parse(body); } catch { /* raw */ }

        resolve({ ok: true, httpCode, parsed, stdout: body });
      });
    } catch (e) {
      return resolve({ ok: false, code: "EXCEPTION", stderr: e.message });
    }
  });
}

async function sendPlannedEddsV1({ item, guid, tnNumber, mode = "create" }) {
  const target = mode === "update" ? "ЕДДС v1 update" : "ЕДДС v1";
  const payload = buildPlannedEddsV1Payload(item);
  if (!payload) {
    await writeEdsJournal({
      guid,
      tnNumber,
      target,
      httpCode: 0,
      parsed: { message: "Не удалось сформировать JSON для ЕДДС v1" },
      isPlanned: true,
    });
    return;
  }

  try {
    const locationResult = await resolveAccidentLocation(payload);
    if (locationResult.ok) {
      payload.accidentLocation = locationResult.accidentLocation;
      console.log(
        `[planned→edds-v1] accidentLocation=${JSON.stringify(locationResult.accidentLocation)}`
      );
    } else {
      console.warn(`[planned→edds-v1] accidentLocation: ${locationResult.message} — отправка продолжается`);
    }
  } catch (e) {
    console.warn(`[planned→edds-v1] accidentLocation error: ${e?.message} — отправка продолжается`);
  }

  const primaryUrl = mode === "update" ? EDDS_URL_PUT || EDDS_URL : EDDS_URL;
  const fallbackUrl = mode !== "update" && EDDS_URL_PUT ? EDDS_URL_PUT : null;

  console.log(`\n${"═".repeat(60)}`);
  console.log(`  Плановая ЕДДС v1 ${mode} → payload (${Object.keys(payload).length} полей)`);
  console.log(`${"═".repeat(60)}`);
  console.log(JSON.stringify(payload, null, 2));
  console.log(`${"═".repeat(60)}\n`);

  let resp = await runEddsV1Curl(primaryUrl, payload, { target });
  let finalTarget = target;

  if (resp.ok && resp.parsed?.success === false && fallbackUrl && isDuplicateEddsV1Error(resp)) {
    console.log("[planned→edds-v1] Дубликат — пробуем update.php");
    resp = await runEddsV1Curl(fallbackUrl, payload, { target: "ЕДДС v1 update" });
    finalTarget = "ЕДДС v1 update";
  }

  const httpCode = resp.httpCode || 0;
  const parsed = resp.parsed || {
    message: resp.stderr || resp.stdout || resp.code || "Ошибка отправки ЕДДС v1",
  };
  const ok =
    resp.ok &&
    httpCode >= 200 &&
    httpCode < 300 &&
    (parsed?.success === true || parsed?.data?.claim_id || parsed?.claim_id);

  console.log(
    `[planned→edds-v1] GUID=${guid || "—"} HTTP=${httpCode || "—"} ok=${ok} target=${finalTarget}`
  );
  if (!ok) {
    console.warn(`[planned→edds-v1] Ответ ЕДДС v1: ${JSON.stringify(parsed)}`);
  }

  const journalHttpCode = ok ? httpCode : httpCode >= 200 ? 400 : httpCode;
  await writeEdsJournal({
    guid,
    tnNumber,
    target: finalTarget,
    httpCode: journalHttpCode,
    parsed,
    isPlanned: true,
  });
}

function writePlannedEddsPausedJournal({ guid, tnNumber, target }) {
  console.warn(
    `[${target}] GUID=${guid || "—"} №${tnNumber || "—"} — ${PLANNED_EDDS_PAUSE_MESSAGE}`
  );
  return writeEdsJournal({
    guid,
    tnNumber,
    target,
    httpCode: 0,
    parsed: { message: PLANNED_EDDS_PAUSE_MESSAGE },
    isPlanned: true,
  }).catch((journalError) => {
    console.warn(
      "[modus][journal] ошибка записи паузы плановой отправки ЕДДС:",
      journalError?.message || journalError
    );
  });
}
// ─────────────────────────────────────────────────────────────────────────────

const router = express.Router();
const secretModus = process.env.SECRET_FOR_MODUS;

const isAuthorized = (req) => {
  const raw = (
    req.get("authorization") ||
    req.get("Authorization") ||
    ""
  ).trim();
  const match = /^Bearer\s+(.+)$/i.exec(raw);
  const token = match ? match[1].trim() : "";
  const ok = token && token === String(secretModus || "");
  if (!ok) {
    const mask = (s) => (s ? `${s.slice(0, 4)}…${s.slice(-4)}` : "<empty>");
    console.warn(
      "[modus] Доступ запрещен: token=",
      mask(token),
      " ожидался=",
      mask(String(secretModus || ""))
    );
  }
  return ok;
};

const urlStrapi = process.env.URL_STRAPI;

const norm = (s) =>
  String(s || "")
    .trim()
    .toLowerCase();
const parseBaseType = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return parsed === 0 || parsed === 1 ? parsed : null;
};
const isFinalStatus = (s) =>
  ["закрыта", "запитана", "удалена"].includes(norm(s));

router.put("/", async (req, res) => {
  const sharedStages = [];
  const slog = createStageLogger("PUT", sharedStages);
  try {
    // Этап 1 — Авторизация
    const st1 = slog.start(1, "Авторизация (Bearer SECRET_FOR_MODUS)");
    if (!isAuthorized(req)) {
      slog.fail(st1, "Неверный или отсутствующий токен");
      slog.summary();
      return res.status(403).json({ status: "Forbidden" });
    }
    slog.success(st1);

    // Этап 2 — Валидация тела запроса
    const st2 = slog.start(2, "Валидация тела запроса (Data/data массив)");
    const items = req.body.data || req.body.Data;
    if (!items || !Array.isArray(items) || items.length === 0) {
      slog.fail(st2, "Не хватает требуемых данных (ожидается Data или data: массив)");
      slog.summary();
      return res.status(400).json({
        status: "error",
        message:
          "Не хватает требуемых данных (ожидается Data или data: массив)",
      });
    }
    slog.success(st2, `получено элементов: ${items.length}`);

    const mapItem = (item) => {
      const status = (item.STATUS_NAME || "").toString().trim().toLowerCase();
      const isActive = status === "открыта";
      const baseType = parseBaseType(item.BASE_TYPE);
      const mapped = {
        guid: item.VIOLATION_GUID_STR,
        number: `${item.F81_010_NUMBER}`,
        energoObject: item.F81_041_ENERGOOBJECTNAME,
        createDateTime: item.F81_060_EVENTDATETIME,
        recoveryPlanDateTime: item.REPAIRDATETIME,
        repairDateTime: item.REPAIRDATETIME,
        addressList: item.ADDRESS_LIST,
        // description: item.F81_042_DISPNAME,
        recoveryFactDateTime: item.F81_290_RECOVERYDATETIME,
        factRestoreDateTime: item.F81_070_RESTOR_SUPPLAYDATETIME,
        normalizationDateTime: item.F81_290_RECOVERYDATETIME,
        dispCenter: item.DISPCENTER_NAME_,
        STATUS_NAME: (item.STATUS_NAME || "").toString().trim(),
        isActive,
        data: item,
      };
      if (baseType !== null) {
        mapped.BASE_TYPE = baseType;
      }
      return mapped;
    };

    const buildPatch = (current, next) => {
      const patch = {};
      Object.keys(next).forEach((key) => {
        const prevVal = current?.[key];
        const nextVal = next[key];
        const eq =
          typeof nextVal === "object" && nextVal !== null
            ? JSON.stringify(prevVal) === JSON.stringify(nextVal)
            : prevVal === nextVal;
        if (!eq && nextVal !== undefined) patch[key] = nextVal;
      });
      return patch;
    };

    // Этап 3 — Strapi JWT
    const st3 = slog.start(3, "Авторизация в Strapi (JWT)");
    const jwt = await getJwt();
    if (!jwt) {
      slog.fail(st3, "Не удалось авторизоваться в Strapi");
      slog.summary();
      return res.status(500).json({
        status: "error",
        message: "Не удалось авторизоваться в Strapi",
      });
    }
    slog.success(st3);

    const fiasSet = new Set();
    let itemCounter = 0;

    const results = await items.reduce(async (prevPromise, rawItem, index) => {
      const acc = await prevPromise;
      itemCounter++;
      const islg = createStageLogger(`PUT[${index + 1}]`, sharedStages);

      // Этап 4 — Маппинг полей МОДУС → внутренняя форма
      const st4 = islg.start(4, "Маппинг полей МОДУС → внутренняя форма");
      const mapped = mapItem(rawItem);
      islg.success(st4, `guid=${mapped.guid || "нет"}`);

      try {
        const fiasCodes = extractFiasList(rawItem);
        fiasCodes.forEach((id) => fiasSet.add(id));
      } catch (e) {
        console.warn(
          `[PUT] Ошибка при извлечении FIAS для элемента ${index + 1}:`,
          e.message
        );
      }

      if (!mapped.guid) {
        islg.fail(islg.start(5, "Проверка GUID"), "Не передан GUID записи");
        acc.push({
          success: false,
          index: index + 1,
          error: "Не передан GUID записи",
        });
        return acc;
      }

      try {
        // Этап 5 — Поиск записи в Strapi + расчёт веток
        const st5 = islg.start(5, "Поиск записи в Strapi + расчёт веток");
        const search = await axios.get(`${urlStrapi}/api/teh-narusheniyas`, {
          headers: { Authorization: `Bearer ${jwt}` },
          params: {
            "filters[guid][$eq]": mapped.guid,
            "pagination[pageSize]": 1,
            "populate": "*",
          },
        });

        const found = search?.data?.data?.[0];
        const documentId = found?.documentId || found?.id;
        const current = found || {};
        const currentAttrs = current?.attributes || current || {};
        const currentRaw = currentAttrs?.data || current?.data || {};
        const prevStatus = norm(
          current?.STATUS_NAME || current?.attributes?.STATUS_NAME
        );
        const nextStatus = norm(mapped?.STATUS_NAME);
        const statusChanged = prevStatus !== nextStatus;
        const nextIsFinal = isFinalStatus(nextStatus);
        const nextBaseType =
          parseBaseType(mapped?.BASE_TYPE) ??
          parseBaseType(currentAttrs?.BASE_TYPE) ??
          parseBaseType(currentRaw?.BASE_TYPE);
        const needEdds = statusChanged && nextIsFinal && nextBaseType === 0;
        const existingEdsRequestId = current?.edds_electricityRequestId || currentAttrs?.edds_electricityRequestId || null;
        const isPlanned = nextBaseType === 1;
        const nextIsPlannedCreateOrUpdateStatus =
          isPlannedEddsV1CreateOrUpdateStatus(nextStatus);
        const needEddsDelete =
          isPlanned &&
          statusChanged &&
          nextStatus === "удалена" &&
          !!existingEdsRequestId;
        const needEddsPlanned =
          isPlanned &&
          statusChanged &&
          nextIsPlannedCreateOrUpdateStatus &&
          !needEddsDelete;
        const needEddsRestore =
          statusChanged &&
          !existingEdsRequestId &&
          isPlanned &&
          prevStatus === "удалена" &&
          nextIsPlannedCreateOrUpdateStatus;

        islg.success(st5, `documentId=${documentId || "не найден"} baseType=${nextBaseType} statusChanged=${statusChanged} needEdds=${needEdds} needEddsPlanned=${needEddsPlanned} needEddsDelete=${needEddsDelete} needEddsRestore=${needEddsRestore}`);

        if (!documentId) {
          islg.fail(st5, "Запись с таким GUID не найдена");
          acc.push({
            success: false,
            index: index + 1,
            status: "not_found",
            error: "Запись с таким GUID не найдена",
          });
          return acc;
        }

        // Этап 5.5 — Удаление ошибочной ТН из MAX (номер=-1 → пост гасим: канал ОО + группа И + press)
        if (Number(mapped.number) === -1) {
          const st55 = islg.start(5.5, "Удаление ошибочной ТН из MAX (номер=-1)");
          if (!tnSend("PUT", "MAX_OO") && !tnSend("PUT", "MAX_I") && !tnSend("PUT", "MAX_PRESS") && !isVkPressEnabled("PUT")) {
            islg.skip(st55, "TN_PUT_MAX_OO/I/MAX_PRESS=false, VK выключен");
          } else {
          const storedMid =
            found?.mid_MAX_operativnayObstanovka ||
            currentAttrs?.mid_MAX_operativnayObstanovka ||
            null;
          const storedIncidentMid =
            found?.mid_MAX_incident || currentAttrs?.mid_MAX_incident || null;
          const storedPressMid =
            found?.mid_MAX_press || currentAttrs?.mid_MAX_press || null;
          if (
            !((tnSend("PUT", "MAX_OO") && storedMid) || (tnSend("PUT", "MAX_I") && storedIncidentMid)) &&
            !(tnSend("PUT", "MAX_PRESS") && storedPressMid) &&
            !isVkPressEnabled("PUT")
          ) {
            islg.skip(st55, "mid не сохранён / флаги выключены — пост не отправлялся");
          } else {
            const notes = [];
            let hadError = false;
            // Канал ОО — основной: его ошибка валит этап
            if (storedMid && tnSend("PUT", "MAX_OO")) {
              try {
                // mid-поле: один mid или несколько через запятую (текст + 2 PDF)
                const { deleted, failed } = await deleteStoredMids(storedMid);
                const remaining = failed.map((f) => f.mid).join(",") || null;
                try {
                  await axios.put(
                    `${urlStrapi}/api/teh-narusheniyas/${documentId}`,
                    { data: { mid_MAX_operativnayObstanovka: remaining } },
                    { headers: { Authorization: `Bearer ${jwt}` }, timeout: 15000 }
                  );
                  if (!failed.length) {
                    notes.push(`канал ОО: mid=${deleted.join(",")} удалён, поле очищено`);
                  } else {
                    hadError = true;
                    notes.push(
                      `канал ОО: удалены ${deleted.join(",") || "—"}; не удалены: ${failed
                        .map((f) => `${f.mid} (${f.error})`)
                        .join("; ")}; в поле оставлены: ${remaining}`
                    );
                  }
                } catch (ce) {
                  notes.push(
                    `канал ОО: mid=${deleted.join(",")} удалён, но поле не очищено: ${ce?.response?.status || ce?.message}`
                  );
                }
              } catch (e) {
                hadError = true;
                notes.push(`канал ОО: ${e?.response?.data?.message || e?.message}`);
              }
            }
            // Группа И — зеркало: ошибка НЕ валит этап
            if (storedIncidentMid && tnSend("PUT", "MAX_I")) {
              try {
                const { deleted, failed } = await deleteStoredMids(storedIncidentMid, "i");
                const remaining = failed.map((f) => f.mid).join(",") || null;
                try {
                  await axios.put(
                    `${urlStrapi}/api/teh-narusheniyas/${documentId}`,
                    { data: { mid_MAX_incident: remaining } },
                    { headers: { Authorization: `Bearer ${jwt}` }, timeout: 15000 }
                  );
                  if (!failed.length) {
                    notes.push(`группа И: mid=${deleted.join(",")} удалён, поле очищено`);
                  } else {
                    notes.push(
                      `группа И: удалены ${deleted.join(",") || "—"}; не удалены: ${failed
                        .map((f) => `${f.mid} (${f.error})`)
                        .join("; ")}; в поле оставлены: ${remaining}`
                    );
                  }
                } catch (ce) {
                  notes.push(
                    `группа И: mid=${deleted.join(",")} удалён, но поле не очищено: ${ce?.response?.status || ce?.message}`
                  );
                }
              } catch (e) {
                notes.push(`группа И: ${e?.response?.data?.message || e?.message}`);
              }
            }
            // Канал press — публичный: ошибка валит этап (как ОО)
            if ((storedPressMid && tnSend("PUT", "MAX_PRESS")) || isVkPressEnabled("PUT")) {
              try {
                const pr = await deletePressPost({
                  jwt,
                  urlStrapi,
                  tnId: documentId,
                  storedMid: storedPressMid,
                });
                if (pr.ok) notes.push(`press: ${pr.message}`);
                else {
                  hadError = true;
                  notes.push(`press: ${pr.message}`);
                }
              } catch (e) {
                hadError = true;
                notes.push(`press: ${e?.response?.data?.message || e?.message}`);
              }
            }
            const detail = notes.join("; ");
            if (hadError) islg.fail(st55, detail);
            else islg.success(st55, detail);
          }
          }
        }

        // Этап 6 — Сборка patch (diff + merge raw JSON + auto-description)
        const st6 = islg.start(6, "Сборка patch (diff + merge raw JSON + auto-description)");
        // Сначала считаем обычный патч по всем полям
        let patch = buildPatch(current, mapped);

        // Всегда объединяем сырые данные: то, что прилетело из MODUS (mapped.data),
        // накладываем поверх того, что уже хранится в Strapi (currentRaw)
        // null из incoming ОБНУЛЯЕТ поле (нет данных → пусто), пустая строка —
        // не затирает; ключи, отсутствующие в payload, не трогаются
        const incomingRaw = mapped.data || {};
        const mergedRaw = { ...(currentRaw || {}) };
        Object.entries(incomingRaw).forEach(([key, value]) => {
          if (value === null) mergedRaw[key] = null;
          else if (value !== "") mergedRaw[key] = value;
        });
        const rawChanged = JSON.stringify(mergedRaw) !== JSON.stringify(currentRaw || {});
        if (rawChanged) {
          patch.data = mergedRaw;
        }

        // Если статус стал финальным и нужно отправлять в ЕДДС —
        // не урезаем патч, а лишь гарантируем, что статусные поля совпадают
        if (needEdds) {
          if (currentAttrs?.STATUS_NAME !== mapped.STATUS_NAME) {
            patch.STATUS_NAME = mapped.STATUS_NAME;
          }
          const nextIsActive = nextStatus === "открыта";
          if (currentAttrs?.isActive !== nextIsActive) {
            patch.isActive = nextIsActive;
          }
          // и дублируем STATUS_NAME внутрь raw-объекта
          if ((mergedRaw?.STATUS_NAME || "") !== mapped.STATUS_NAME) {
            patch.data = { ...mergedRaw, STATUS_NAME: mapped.STATUS_NAME };
          }
        }
        // ── Auto‑description on update: fill only when empty (never overwrite manual edits) ──
        try {
          const isEmptyDesc = (t) => {
            const s = String(t ?? "").trim();
            return !s || s === "—";
          };

          const currentDesc = currentAttrs?.description ?? "";

          // Сохраняем оригинальное описание MODUS для "Исходник"
          const rawModusDesc = String(mergedRaw?.description ?? "").trim();
          const currentRawDesc = currentAttrs?.raw_description ?? "";
          if (rawModusDesc && isEmptyDesc(currentRawDesc)) {
            patch = patch || {};
            patch.raw_description = rawModusDesc;
          }

          // Если описание пустое — генерим автоописание. Если дежурный редактировал — не трогаем.
          if (isEmptyDesc(currentDesc)) {
            const nextAuto = buildAutoDescription({
              ...(mergedRaw || {}),
            });

            if (nextAuto && String(nextAuto).trim()) {
              patch = patch || {};
              patch.description = nextAuto;
            }
          }
        } catch (e) {
          console.warn("[PUT] autoDescription generation skipped:", e?.message);
        }
        islg.success(st6, `полей в patch: ${Object.keys(patch).length}`);

        if (Object.keys(patch).length === 0) {
          islg.skip(islg.start(7, "Запись в Strapi (PUT)"), "Изменений нет");
          logModusTnAudit({
            action: "tn_modus_put",
            isPlanned,
            guid: mapped.guid,
            number: mapped.number,
            details: {
              status_from: prevStatus,
              status_to: nextStatus,
              changes: [],
              note: "изменений нет",
            },
          });
          acc.push({
            success: true,
            index: index + 1,
            id: documentId,
            updated: false,
            message: "Изменений нет",
          });
          return acc;
        }

        // Этап 7 — Запись в Strapi (PUT)
        const st7 = islg.start(7, "Запись в Strapi (PUT /api/teh-narusheniyas)");
        const upd = await axios.put(
          `${urlStrapi}/api/teh-narusheniyas/${documentId}`,
          { data: patch },
          { headers: { Authorization: `Bearer ${jwt}` } }
        );
        islg.success(st7, `documentId=${documentId}`);

        logModusTnAudit({
          action: "tn_modus_put",
          isPlanned,
          guid: mapped.guid,
          number: mapped.number,
          details: {
            status_from: prevStatus,
            status_to: nextStatus,
            changes: buildAuditChanges({ patch, current, currentAttrs, currentRaw }),
          },
        });

        // Этап 8 — SSE-уведомление
        const st8 = islg.start(8, "SSE-уведомление (tn-upsert)");
        try {
          broadcast({
            type: "tn-upsert",
            source: "modus",
            action: "update",
            id: documentId,
            guid: mapped.guid,
            patch,
            timestamp: Date.now(),
          });
          islg.success(st8);
        } catch (e) {
          islg.fail(st8, e?.message);
        }

        // Этап 8.5 — Пост-закрытие/запитка в MAX (авария, уже был первый пост)
        {
          // «Закрыли и забыли» (заказчик, 18.11.2026): если финальный статус
          // (закрыта/запитана/удалена) уже приходил — повторных постов в MAX нет.
          // Ловит и правки ТН после закрытия, и флапы МОДУСа
          // (запитана→открыта→запитана, №170 от 15.11 — три поста-закрытия),
          // и восстановления (удалена→запитана).
          const finalSeenBefore = closeGuard.has(mapped.guid);
          if (nextBaseType === 0 && isFinalStatus(nextStatus) && !finalSeenBefore) {
            closeGuard.mark(mapped.guid);
          }
          const gate = closeGuard.evaluate({
            statusChanged,
            prevStatus,
            nextStatus,
            nextBaseType,
            wasActive: currentAttrs?.isActive !== false,
            finalSeen: finalSeenBefore,
          });
          if (!gate.send) {
            if (gate.reason) {
              const st85 = islg.start(8.5, "Пост-закрытие в MAX (Доп. информация)");
              islg.skip(st85, gate.reason);
            }
            // иначе тихо — этап не логируем, чтобы не засорять журнал плановых/прочих PUT
          } else if (!tnSend("PUT", "MAX_OO") && !tnSend("PUT", "MAX_I")) {
            const st85 = islg.start(8.5, "Пост-закрытие в MAX (Доп. информация)");
            islg.skip(st85, "TN_PUT_MAX_OO/I=false");
          } else {
            const st85 = islg.start(8.5, "Пост-закрытие в MAX (Доп. информация)");
            const firstDescription =
              currentAttrs?.description_MAX_operativnayObstanovka || null;
            const firstMidRaw = currentAttrs?.mid_MAX_operativnayObstanovka || "";
            const firstMid = String(firstMidRaw).split(",")[0].trim() || null;
            const firstIncidentMidRaw = currentAttrs?.mid_MAX_incident || "";
            const firstIncidentMid = String(firstIncidentMidRaw).split(",")[0].trim() || null;
            const recoveryAt =
              rawItem?.F81_070_RESTOR_SUPPLAYDATETIME ||
              rawItem?.F81_290_RECOVERYDATETIME ||
              mapped?.factRestoreDateTime ||
              mapped?.recoveryFactDateTime ||
              null;
            if (!firstDescription) {
              islg.skip(st85, "первый пост не отправлялся (нет description_MAX_operativnayObstanovka)");
            } else if (!recoveryAt) {
              islg.skip(st85, "нет F81_070/F81_290 (время восстановления)");
            } else {
              // try/catch обязателен: ошибка поста в MAX не должна убивать
              // последующие этапы (в т.ч. отправку закрытия в ЕДДС).
              try {
                const result = await publishClosePost({
                  jwt,
                  guid: mapped.guid,
                  raw: rawItem,
                  firstDescription,
                  firstMid,
                  firstIncidentMid,
                });
                if (result.ok) islg.success(st85, result.message);
                else islg.fail(st85, result.message);
              } catch (e) {
                islg.fail(st85, e?.message || String(e));
                console.error(`[modus→max] Ошибка поста-закрытия guid=${mapped.guid}:`, e?.message || e);
              }
            }
          }
        }

        // Этап 8.6 — Гашение поста press (внеплановая: статус финальный).
        // Вне isOpenToClose: гасим при ЛЮБОМ PUT, где статус
        // закрыта/запитана/удалена и mid ещё висит (ловит и «удалена»,
        // и повтор после упавшего предыдущего гашения).
        {
          const storedPressMid =
            currentAttrs?.mid_MAX_press || found?.mid_MAX_press || null;
          const storedVkPostId =
            currentAttrs?.post_id_press_vk || found?.post_id_press_vk || null;
          const pressFinal = nextBaseType === 0 && isFinalStatus(nextStatus);
          // Тихо, если гасить нечего и статус не менялся — не засоряем журнал
          if (pressFinal && (storedPressMid || storedVkPostId || statusChanged)) {
            const st86 = islg.start(8.6, "Гашение поста press (внеплановая не открыта)");
            if (!tnSend("PUT", "MAX_PRESS") && !isVkPressEnabled("PUT")) {
              islg.skip(st86, "TN_PUT_MAX_PRESS=false, VK выключен");
            } else if (!storedPressMid && !storedVkPostId) {
              islg.skip(st86, "mid/post_id не сохранены — пост в press не отправлялся");
            } else {
              try {
                const pr = await deletePressPost({
                  jwt,
                  urlStrapi,
                  tnId: documentId,
                  storedMid: storedPressMid,
                });
                if (pr.ok) islg.success(st86, pr.message);
                else islg.fail(st86, pr.message);
              } catch (de) {
                islg.fail(st86, de?.response?.data?.message || de?.message);
              }
            }
          }
        }

        // Этап 8.7 — Гашение оповещений бота press в ЛС подписчиков
        // (внеплановая: статус финальный; условие то же, что у 8.6).
        // mid'ы в поле mid_press_bot; тихо, если оповещения не шлались.
        {
          const storedBotMid =
            currentAttrs?.mid_press_bot || found?.mid_press_bot || null;
          const botFinal = nextBaseType === 0 && isFinalStatus(nextStatus);
          if (botFinal && storedBotMid) {
            const st87 = islg.start(8.7, "Гашение оповещений бота press (ЛС)");
            if (!tnSend("PUT", "BOT")) {
              islg.skip(st87, "TN_PUT_BOT=false");
            } else {
            try {
              const { deleted, failed } = await deleteStoredMids(storedBotMid, "press");
              const remaining = failed.map((f) => f.mid).join(",") || null;
              let putOk = true;
              try {
                await axios.put(
                  `${urlStrapi}/api/teh-narusheniyas/${documentId}`,
                  { data: { mid_press_bot: remaining } },
                  { headers: { Authorization: `Bearer ${jwt}` }, timeout: 15000 }
                );
              } catch (ce) {
                putOk = false;
                islg.fail(
                  st87,
                  `удалено ${deleted.length}, но поле не очищено: ${ce?.response?.status || ce?.message}`
                );
              }
              if (putOk) {
                if (failed.length) {
                  islg.fail(
                    st87,
                    `удалено ${deleted.length}/${deleted.length + failed.length}, не удалены: ${failed
                      .map((f) => f.mid)
                      .join(",")}`
                  );
                } else {
                  islg.success(st87, `удалено оповещений: ${deleted.length}`);
                }
              }
            } catch (de) {
              islg.fail(st87, de?.response?.data?.message || de?.message);
            }
            }
          }
        }

        if (needEdds) {
          // Этап 9 — Отправка в ЕДДС (авария, BASE_TYPE=0)
          if (!tnSend("PUT", "EDDS")) {
            const st9skip = islg.start(9, "Отправка в ЕДДС v1 (авария, через /services/edds)");
            islg.skip(st9skip, "TN_PUT_EDDS=false");
          } else {
          const st9 = islg.start(9, "Отправка в ЕДДС v1 (авария, через /services/edds)");
          let strapiTn = null;
          try {
            const rFull = await axios.get(`${urlStrapi}/api/teh-narusheniyas`, {
              headers: { Authorization: `Bearer ${jwt}` },
              params: {
                "filters[guid][$eq]": mapped.guid,
                "pagination[pageSize]": 1,
                populate: "*",
              },
            });
            const full = rFull?.data?.data?.[0];
            strapiTn = full?.attributes || full || null;
          } catch (e) {
            console.warn(
              `[modus→edds] Не удалось подтянуть полную запись из Strapi по guid=${mapped.guid}:`,
              e?.response?.status || e?.message
            );
          }

          if (!strapiTn) {
            strapiTn = { ...mapped };
          }

          const mergedForPayload = { ...strapiTn };
          if (mapped?.STATUS_NAME != null)
            mergedForPayload.STATUS_NAME = mapped.STATUS_NAME;
          if (mapped?.recoveryFactDateTime != null)
            mergedForPayload.recoveryFactDateTime = mapped.recoveryFactDateTime;
          if (mapped?.recoveryPlanDateTime != null)
            mergedForPayload.recoveryPlanDateTime = mapped.recoveryPlanDateTime;
          if (mapped?.createDateTime != null)
            mergedForPayload.createDateTime = mapped.createDateTime;
          const payload = buildEddsPayload({ data: mergedForPayload });
          try {
            const dbg = {
              mergedForPayload,
              eddsPayload: payload,
            };
            const snap = JSON.stringify(dbg);
            const snapClip =
              snap.length > 4000
                ? snap.slice(0, 4000) + `… (${snap.length} chars)`
                : snap;
            console.log(`[modus→edds] payload snapshot: ${snapClip}`);
          } catch (e) {
            console.warn(
              "[modus→edds] Не удалось сформировать debug snapshot:",
              e?.message
            );
          }

          const explicitSelf = String(process.env.SELF_EDDS_URL || "").trim();
          const port = Number(
            process.env.PORT || process.env.BACK_PORT || 3110
          );
          const protocol = req.protocol || "http";
          const host = req.get("host");
          const qs = "debug=1&src=autosend-update";
          const candidates = [
            explicitSelf && `${explicitSelf}?${qs}`,
            `http://127.0.0.1:${port}/services/edds?${qs}`,
            `http://localhost:${port}/services/edds?${qs}`,
            `${protocol}://${host}/services/edds?${qs}`,
            `${protocol}://${host}/api/services/edds?${qs}`,
          ].filter(Boolean);

          console.log(`[modus→edds] candidates: ${candidates.join(", ")}`);
          islg.success(st9, `payload сформирован, self-POST через setTimeout`);
          setTimeout(async () => {
            const asyncSlog = createStageLogger(`PUT[${index + 1}→EDDS]`);
            const ast = asyncSlog.start(1, "Доставка в /services/edds (self-POST)");
            let delivered = false;

            for (const url of candidates) {
              try {
                const resp = await axios.post(url, payload, {
                  headers: { Authorization: `Bearer ${jwt}` },
                  timeout: 30000,
                  validateStatus: () => true,
                });

                const body =
                  typeof resp?.data === "string"
                    ? resp.data
                    : JSON.stringify(
                        resp?.data ?? resp?.statusText ?? "",
                        null,
                        2
                      );
                const bodyClip =
                  body.length > 4000
                    ? body.slice(0, 4000) + `… (${body.length} chars)`
                    : body;

                console.log(
                  `[modus→edds] try ${url} → HTTP ${resp?.status}; body=${bodyClip}`
                );
                if (resp?.status !== 404) {
                  const claimId =
                    resp?.data?.data?.claim_id ?? resp?.data?.claim_id;
                  const ok =
                    resp?.status >= 200 &&
                    resp?.status < 300 &&
                    (resp?.data?.success === true || !!claimId);

                  if (ok) {
                    asyncSlog.success(ast, `claim_id=${claimId || "—"}`);
                    console.log(
                      `[modus→edds] ✅ GUID=${mapped.guid} отправлен в ЕДДС через ${url}` +
                        (claimId ? `; claim_id=${claimId}` : "")
                    );
                  } else {
                    asyncSlog.fail(ast, `HTTP ${resp?.status}; success=${resp?.data?.success}; message=${resp?.data?.message}`);
                    console.warn(
                      `[modus→edds] ❌ ЕДДС не приняла GUID=${mapped.guid}: HTTP ${resp?.status}; success=${resp?.data?.success}; message=${resp?.data?.message}; тело=${bodyClip}`
                    );
                  }

                  delivered = true;
                  break;
                }
              } catch (e) {
                const code = e?.response?.status || e?.code || e?.message;
                console.warn(
                  `[modus→edds] Ошибка запроса ${url} для GUID=${mapped.guid}: ${code}`
                );
              }
            }

            if (!delivered) {
              asyncSlog.fail(ast, "Все кандидаты вернули 404");
              console.error(
                `[modus→edds] ❌ Не удалось доставить GUID=${mapped.guid} до /services/edds — все кандидаты вернули 404`
              );
            }
          }, 0);
          } // TN_SEND_EDDS (Этап 9)
        }

        // Этап 9.5 — Автоотправка в МосЭнергосбыт (авария, код 2, свитч tn-avtootpravkas)
        if (nextBaseType === 0) {
          const mesCode = resolveEmergencyMesCode({ statusChanged, nextStatus });
          if (mesCode) {
            const stMes = islg.start(9.5, "Автоотправка в МосЭнергосбыт (авария, свитч tn-avtootpravkas)");
            if (MES_AUTOSEND_DISABLED) {
              islg.skip(stMes, MES_AUTOSEND_DISABLED_REASON);
            } else if (!tnSend("PUT", "MES")) {
              islg.skip(stMes, "TN_PUT_MES=false");
            } else {
              try {
                const { enabled: autoSendOn } = await getAutoSendState(jwt);
                if (!autoSendOn) {
                  islg.skip(stMes, "Автоотправка выключена");
                } else {
                  await sendEmergencyTnToMes({
                    raw: mergedRaw,
                    guid: mapped.guid,
                    tnNumber: mapped.number,
                    code: mesCode,
                    statusName: nextStatus,
                  });
                  islg.success(stMes, `KD_TP_NOTIFICATION=${mesCode}`);
                }
              } catch (e) {
                islg.fail(stMes, e?.message || String(e));
                console.error(
                  "[МосЭнергоСбыт] аварийная PUT: ошибка отправки:",
                  e?.response?.data ? JSON.stringify(e.response.data) : e?.message || e
                );
              }
            }
          }
        }

        if ((needEddsPlanned || needEddsRestore) && !needEddsDelete) {
          // Этап 10 — Отправка плановой в ЕДДС
          if (!tnSend("PUT", "EDDS")) {
            const st10skip = islg.start(10, `Отправка плановой в ЕДДС (${PLANNED_EDDS_TRANSPORT})`);
            islg.skip(st10skip, "TN_PUT_EDDS=false");
          } else {
          const st10 = islg.start(10, `Отправка плановой в ЕДДС (${PLANNED_EDDS_TRANSPORT})`);
          const usePut = !!existingEdsRequestId;
          const method = usePut ? "PUT" : "POST";
          const suffix = usePut ? `/${existingEdsRequestId}` : "";
          const action = needEddsRestore ? "Восстановление" : "Плановая заявка";
          const mergedForNew = { ...mapped, data: mergedRaw };
          if (mapped?.STATUS_NAME) mergedForNew.STATUS_NAME = mapped.STATUS_NAME;
          if (mapped?.recoveryFactDateTime) mergedForNew.recoveryFactDateTime = mapped.recoveryFactDateTime;
          console.log(
            `[PUT→EDDS] ${action}, отправка плановой в ЕДДС ${PLANNED_EDDS_TRANSPORT}: guid=${mapped.guid}` +
              (usePut ? ` edds_electricityRequestId=${existingEdsRequestId}` : "")
          );

          if (PLANNED_EDDS_SEND_PAUSED) {
            islg.skip(st10, PLANNED_EDDS_PAUSE_MESSAGE);
            await writePlannedEddsPausedJournal({
              guid: mapped.guid,
              tnNumber: mapped.number,
              target: `ЕДДС ${PLANNED_EDDS_TRANSPORT} ${method}`,
            });
          } else if (PLANNED_EDDS_TRANSPORT === "v1") {
            islg.success(st10, `mode=${usePut ? "update" : "create"}`);
            await sendPlannedEddsV1({
              item: mergedForNew,
              guid: mapped.guid,
              tnNumber: mapped.number,
              mode: usePut ? "update" : "create",
            });
          } else {
            islg.success(st10, `v2 mode=${method} suffix=${suffix}`);
            setTimeout(async () => {
            try {
              const { payload: v2Payload, errors: buildErrors } = buildEddsNewPayload({ data: mergedForNew });
              if (!v2Payload) {
                console.error(`[PUT→EDDS] Ошибка сборки v2 payload:`, buildErrors);
                return;
              }
              if (buildErrors.length) {
                console.warn(`[PUT→EDDS] Предупреждения при сборке v2 payload:`, buildErrors);
              }

              const locationResult = await resolveAccidentLocation(v2Payload);
              if (locationResult.ok) {
                v2Payload.accidentLocation = locationResult.accidentLocation;
              } else {
                console.warn(`  ⚠ accidentLocation: ${locationResult.message} — координаты не определены`);
              }

              const eddsUrl = `${process.env.EDDS_NEW_BASE_URL}/edds/external/requests/electricity${suffix}`;
              const eddsToken = process.env.EDDS_TOKEN;
              // console.log(`  🔑 EDDS_TOKEN (ПОЛНЫЙ): ${eddsToken || 'ОТСУТСТВУЕТ'}`);
              // console.log(`  🌐 EDDS_URL:            ${eddsUrl}`);

              console.log(`\n${"═".repeat(60)}`);
              console.log(`  ЕДДС v2 ${method} → финальный JSON (${Object.keys(v2Payload).length} полей)`);
              console.log(`${"═".repeat(60)}`);
              console.log(JSON.stringify(v2Payload, null, 2));
              console.log(`${"═".repeat(60)}\n`);

              const jsonEscaped = JSON.stringify(v2Payload).replace(/'/g, `'\\''`);

              const command =
                `curl -sS --http1.1 -X ${method} ` +
                `-H "Content-Type: application/json" ` +
                `-H "Authorization: Service ${eddsToken}" ` +
                `-d '${jsonEscaped}' ` +
                `-w "\\nHTTP_CODE:%{http_code}" ` +
                `"${eddsUrl}" --insecure`;

              // console.log(`  📤 curl headers:`);
              // console.log(`     Content-Type: application/json`);
              // console.log(`     Authorization: Service ${eddsToken}`);

              await new Promise((resolve) => {
                exec(command, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
                  if (err) {
                    console.error(`[PUT→EDDS] ✗ curl error code=${err.code}`);
                    if (stderr) console.error(`    ${stderr}`);
                    writeEddsV2CurlErrorJournal({
                      guid: mapped.guid,
                      tnNumber: mapped.number,
                      target: `ЕДДС v2 ${method}`,
                      err,
                      stderr,
                    });
                    resolve();
                    return;
                  }

                  let httpCode = null;
                  let body = stdout;
                  const codeMatch = stdout.match(/\nHTTP_CODE:(\d+)/);
                  if (codeMatch) {
                    httpCode = Number(codeMatch[1]);
                    body = stdout.slice(0, codeMatch.index).trim();
                  }

                  let parsed = null;
                  try { parsed = JSON.parse(body); } catch { /* raw */ }

                  const icon = httpCode >= 200 && httpCode < 300 ? "✓" : "✗";
                  console.log(`\n  ${icon} API ЕДДС ответил: HTTP ${httpCode}`);
                  console.log(`${"─".repeat(60)}`);
                  console.log(JSON.stringify(parsed || body, null, 2));
                  console.log(`${"─".repeat(60)}`);

                  if (httpCode >= 200 && httpCode < 300) {
                    const requestId = parsed?.data?.id || null;
                    console.log(`[PUT→EDDS] ✅ GUID=${mapped.guid} — ЕДДС v2 ${method} прошёл` + (requestId ? ` (id: ${requestId})` : ""));
                    if (requestId && !usePut) {
                      getJwt().then(jwt => saveEdsRequestId(mapped.guid, requestId, jwt)).catch(() => {});
                    }
                  } else {
                    console.warn(`[PUT→EDDS] ❌ GUID=${mapped.guid} — ЕДДС v2 отклонила: ${parsed?.message || JSON.stringify(parsed || body)}`);
                    const eddsFieldErrors = parsed?.data;
                    if (eddsFieldErrors && typeof eddsFieldErrors === 'object') {
                      const mapped = mapEddsValidationErrors(Object.entries(eddsFieldErrors).map(([field, msgs]) => ({ field, message: Array.isArray(msgs) ? msgs[0] : msgs })), v2Payload);
                      mapped.forEach(m => console.warn(`  → ${m}`));
                    }
                  }

                  writeEdsJournal({ guid: mapped.guid, tnNumber: mapped.number, target: `ЕДДС v2 ${method}`, httpCode, parsed, isPlanned: true }).catch((e) => console.warn("[modus][journal] ошибка:", e?.message || e));

                  resolve();
                });
              });
            } catch (e) {
              logEddsV2AsyncError(`[PUT→EDDS] Ошибка отправки в ЕДДС v2 для GUID=${mapped.guid}:`, e);
              writeEddsV2AsyncErrorJournal({
                guid: mapped.guid,
                tnNumber: mapped.number,
                target: `ЕДДС v2 ${method}`,
                e,
              });
            }
            }, 0);
          }
          } // TN_SEND_EDDS (Этап 10)
        }

        // Этап 10.5 — Отправка плановой в МосЭнергосбыт (СУВК 2.0, ТЗ ФТ-13)
        if (isPlanned) {
          const stMes = islg.start(10.5, "Отправка плановой в МосЭнергосбыт (СУВК)");
          const mesCode = resolvePlannedMesCode({
            raw: mergedRaw,
            prevRaw: currentRaw,
            statusChanged,
            nextStatus,
          });
          if (!mesCode) {
            islg.skip(stMes, "нет изменений для уведомления (код/даты прежние)");
          } else if (MES_AUTOSEND_DISABLED) {
            islg.skip(stMes, MES_AUTOSEND_DISABLED_REASON);
          } else if (!tnSend("PUT", "MES")) {
            islg.skip(stMes, "TN_PUT_MES=false");
          } else {
            try {
              await sendPlannedTnToMes({
                raw: mergedRaw,
                guid: mapped.guid,
                tnNumber: mapped.number,
                code: mesCode,
              });
              islg.success(stMes, `KD_TP_NOTIFICATION=${mesCode}`);
            } catch (e) {
              islg.fail(stMes, e?.message || String(e));
              console.error(
                "[МосЭнергоСбыт] плановая PUT: ошибка отправки:",
                e?.response?.data ? JSON.stringify(e.response.data) : e?.message || e
              );
            }
          }
        }

        if (needEddsDelete) {
          // Этап 11 — Удаление в ЕДДС (DELETE)
          if (!tnSend("PUT", "EDDS")) {
            const st11skip = islg.start(11, `Удаление в ЕДДС (${PLANNED_EDDS_TRANSPORT} DELETE)`);
            islg.skip(st11skip, "TN_PUT_EDDS=false");
          } else {
          const st11 = islg.start(11, `Удаление в ЕДДС (${PLANNED_EDDS_TRANSPORT} DELETE)`);
          const mergedForDelete = { ...mapped, data: mergedRaw };
          if (mapped?.STATUS_NAME) mergedForDelete.STATUS_NAME = mapped.STATUS_NAME;
          console.log(
            `[PUT→EDDS] ТН удалена, отправка плановой в ЕДДС ${PLANNED_EDDS_TRANSPORT}: guid=${mapped.guid} edds_electricityRequestId=${existingEdsRequestId}`
          );

          if (PLANNED_EDDS_SEND_PAUSED) {
            islg.skip(st11, PLANNED_EDDS_PAUSE_MESSAGE);
            await writePlannedEddsPausedJournal({
              guid: mapped.guid,
              tnNumber: mapped.number,
              target: `ЕДДС ${PLANNED_EDDS_TRANSPORT} DELETE`,
            });
          } else if (PLANNED_EDDS_TRANSPORT === "v1") {
            islg.success(st11, "mode=update (статус «удалена» → code 4)");
            await sendPlannedEddsV1({
              item: mergedForDelete,
              guid: mapped.guid,
              tnNumber: mapped.number,
              mode: "update",
            });
          } else {
            islg.success(st11, `DELETE /${existingEdsRequestId}`);
            setTimeout(async () => {
            try {
              const eddsUrl = `${process.env.EDDS_NEW_BASE_URL}/edds/external/requests/electricity/${existingEdsRequestId}`;
              const eddsToken = process.env.EDDS_TOKEN;

              const command =
                `curl -sS --http1.1 -X DELETE ` +
                `-H "Content-Type: application/json" ` +
                `-H "Authorization: Service ${eddsToken}" ` +
                `-w "\\nHTTP_CODE:%{http_code}" ` +
                `"${eddsUrl}" --insecure`;

              await new Promise((resolve) => {
                exec(command, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
                  if (err) {
                    console.error(`[PUT→EDDS] ✗ DELETE curl error code=${err.code}`);
                    if (stderr) console.error(`    ${stderr}`);
                    writeEddsV2CurlErrorJournal({
                      guid: mapped.guid,
                      tnNumber: mapped.number,
                      target: "ЕДДС v2 DELETE",
                      err,
                      stderr,
                    });
                    resolve();
                    return;
                  }

                  let httpCode = null;
                  let body = stdout;
                  const codeMatch = stdout.match(/\nHTTP_CODE:(\d+)/);
                  if (codeMatch) {
                    httpCode = Number(codeMatch[1]);
                    body = stdout.slice(0, codeMatch.index).trim();
                  }

                  let parsed = null;
                  try { parsed = JSON.parse(body); } catch { /* raw */ }

                  const icon = httpCode >= 200 && httpCode < 300 ? "✓" : "✗";
                  console.log(`\n  ${icon} API ЕДДС ответил: HTTP ${httpCode}`);
                  console.log(`${"─".repeat(60)}`);
                  console.log(JSON.stringify(parsed || body, null, 2));
                  console.log(`${"─".repeat(60)}`);

                  if (httpCode >= 200 && httpCode < 300) {
                    console.log(`[PUT→EDDS] ✅ GUID=${mapped.guid} — ЕДДС v2 DELETE прошёл`);
                    getJwt().then(j => saveEdsRequestId(mapped.guid, null, j)).catch(e => console.warn(`[PUT→EDDS] Ошибка обнуления edds_electricityRequestId для GUID=${mapped.guid}:`, e?.message || e));
                  } else {
                    console.warn(`[PUT→EDDS] ❌ GUID=${mapped.guid} — ЕДДС v2 DELETE отклонила: ${parsed?.message || JSON.stringify(parsed || body)}`);
                  }

                  writeEdsJournal({ guid: mapped.guid, tnNumber: mapped.number, target: "ЕДДС v2 DELETE", httpCode, parsed, isPlanned: true }).catch((e) => console.warn("[journal] ошибка:", e?.message || e));

                  resolve();
                });
              });
            } catch (e) {
              logEddsV2AsyncError(`[PUT→EDDS] Ошибка DELETE для GUID=${mapped.guid}:`, e);
              writeEddsV2AsyncErrorJournal({
                guid: mapped.guid,
                tnNumber: mapped.number,
                target: "ЕДДС v2 DELETE",
                e,
              });
            }
            }, 0);
          }
          } // TN_SEND_EDDS (Этап 11)
        }

        // Этап 12 — Удаление «удалённых» из Strapi (только для плановых)
        if (isPlanned && nextStatus === "удалена") {
          const st12 = islg.start(12, "Удаление плановой ТН из Strapi (status=удалена)");
          // Сначала гасим пост в press — НО только если этот mid/post_id не общий
          // с другими живыми участниками группового поста (гашение = потеря поста для них)
          try {
            const storedPressMid =
              currentAttrs?.mid_MAX_press || found?.mid_MAX_press || null;
            const storedVkPostId =
              currentAttrs?.post_id_press_vk || found?.post_id_press_vk || null;
            // Общий идентификатор группового поста: mid (MAX) или post_id_press_vk (VK-only)
            const sharedField = storedPressMid
              ? "mid_MAX_press"
              : storedVkPostId
                ? "post_id_press_vk"
                : null;
            const sharedValue = storedPressMid
              ? String(storedPressMid).split(",")[0].trim()
              : storedVkPostId;
            if (sharedField) {
              let sharedWithAlive = false;
              try {
                const siblings = await axios.get(`${urlStrapi}/api/teh-narusheniyas`, {
                  headers: { Authorization: `Bearer ${jwt}` },
                  params: {
                    [`filters[${sharedField}][$containsi]`]: sharedValue,
                    "filters[guid][$ne]": mapped.guid,
                    "pagination[pageSize]": 50,
                    "fields[0]": "guid",
                    "fields[1]": "STATUS_NAME",
                  },
                  timeout: 15000,
                });
                const alive = (siblings?.data?.data || []).filter(
                  (s) => !["удалена", "отменена"].includes(String(s.STATUS_NAME || "").toLowerCase())
                );
                sharedWithAlive = alive.length > 0;
                if (sharedWithAlive) {
                  console.log(
                    `[PUT] press mid общий с ${alive.length} живой(ыми) участником(ами) — не гасим, только удаляем ТН`
                  );
                }
              } catch (qe) {
                // не смогли проверить — НЕ рискуем гасить чужой общий пост
                sharedWithAlive = true;
                console.warn(`[PUT] press: не удалось проверить соседей по mid, пропускаем гашение: ${qe?.response?.status || qe?.message}`);
              }
              if (!sharedWithAlive) {
                const pr = await deletePressPost({
                  jwt,
                  urlStrapi,
                  tnId: documentId,
                  storedMid: storedPressMid,
                });
                if (pr.ok) console.log(`[PUT] press гашение перед удалением: ${pr.message}`);
                else console.warn(`[PUT] press НЕ погашен перед удалением: ${pr.message}`);
              }
            }
          } catch (pe) {
            console.warn(
              `[PUT] press гашение упало (запись удаляем): ${pe?.response?.status || pe?.message}`
            );
          }
          try {
            await axios.delete(
              `${urlStrapi}/api/teh-narusheniyas/${documentId}`,
              { headers: { Authorization: `Bearer ${jwt}` } }
            );
            islg.success(st12, `documentId=${documentId}`);
            console.log(`[PUT] ✅ Плановая ТН удалена из Strapi: guid=${mapped.guid} documentId=${documentId}`);
            broadcast({
              type: "tn-delete",
              source: "modus",
              action: "delete",
              id: documentId,
              guid: mapped.guid,
              timestamp: Date.now(),
            });
          } catch (e) {
            islg.fail(st12, e?.response?.data || e?.message);
            console.error(
              `[PUT] ❌ Не удалось удалить плановую ТН из Strapi: guid=${mapped.guid} documentId=${documentId}:`,
              e?.response?.data || e?.message
            );
          }
        }

        acc.push({
          success: true,
          index: index + 1,
          id: upd?.data?.data?.id || documentId,
          updated: true,
        });
      } catch (e) {
        const msg =
          e?.response?.data?.error?.message ||
          e?.message ||
          "Неизвестная ошибка";
        islg.fail(islg.start(99, "Обработка элемента"), msg);
        logModusTnAudit({
          action: "tn_modus_put",
          isPlanned: parseBaseType(mapped?.BASE_TYPE) === 1,
          guid: mapped.guid,
          number: mapped.number,
          statusEvent: "error",
          details: { error: msg, changes: [] },
        });
        acc.push({ success: false, index: index + 1, error: msg });
      }

      return acc;
    }, Promise.resolve([]));

    // Этап 13 — Фоновый геокодинг адресов
    const st13 = slog.start(13, "Фоновый геокодинг адресов (DaData)");
    setTimeout(() => {
      if (!fiasSet.size) {
        slog.skip(st13, "FIAS не найдены");
        slog.summary();
        return;
      }
      upsertAddressesInStrapi([...fiasSet], jwt).catch((e) =>
        console.warn("[modus] Ошибка фоновой обработки адресов:", e?.message)
      );
      slog.success(st13, `FIAS: ${fiasSet.size}`);
      slog.summary();
    }, 0);

    return res.json({ status: "ok", results });
  } catch (e) {
    const msg = e?.message || "Внутренняя ошибка сервера";
    slog.fail(slog.start(99, "Обработка запроса"), msg);
    slog.summary();
    return res.status(500).json({ status: "error", message: msg });
  }
});

router.post("/", async (req, res) => {
  const sharedStages = [];
  const slog = createStageLogger("POST", sharedStages);
  const authorization = req.get("Authorization");

  async function sendDataSequentially(dataArray) {
    const jwt = await getJwt();
    const fiasSet = new Set();

    const results = await dataArray.reduce(
      async (previousPromise, item, index) => {
        const accumulatedResults = await previousPromise;
        const islg = createStageLogger(`POST[${index + 1}]`, sharedStages);
        try {
          const guid = item?.guid;

          // Этап 1 — Проверка дубликатов (GUID)
          const st1 = islg.start(1, "Проверка дубликатов (GUID в Strapi)");
          if (guid) {
            try {
              const search = await axios.get(
                `${urlStrapi}/api/teh-narusheniyas`,
                {
                  headers: { Authorization: `Bearer ${jwt}` },
                  params: {
                    "filters[guid][$eq]": guid,
                    "pagination[pageSize]": 1,
                  },
                }
              );
              const found = search?.data?.data?.[0];
              if (found) {
                islg.fail(st1, "Запись с таким GUID уже существует (duplicate)");
                const existingId = found?.documentId || found?.id;
                accumulatedResults.push({
                  success: false,
                  index: index + 1,
                  status: "duplicate",
                  error: "Запись с таким GUID уже существует",
                  guid,
                  id: existingId,
                });
                return accumulatedResults;
              }
              islg.success(st1, "дубликатов нет");
            } catch (e) {
              islg.fail(st1, `Не удалось проверить: ${e?.response?.status || e?.message}`);
              console.warn(
                `[POST] Не удалось выполнить проверку дубликатов для guid=${guid}:`,
                e?.response?.status || e?.message
              );
            }
          } else {
            islg.skip(st1, "GUID не передан");
          }

          // Этап 2 — Формирование payload + auto-description
          const st2 = islg.start(2, "Формирование payload + auto-description");
          const payload = { ...item };
          const originalModusDesc = String(item.description ?? "").trim();
          if (originalModusDesc) {
            payload.raw_description = originalModusDesc;
          }
          try {
            const autoDesc = buildAutoDescription({
              ...(item?.data || {}),
              ...item,
            });
            if (autoDesc) payload.description = autoDesc;
            islg.success(st2, autoDesc ? "auto-description сгенерирован" : "auto-description пуст");
          } catch (e) {
            islg.fail(st2, e?.message);
            console.warn("[POST] autoDescription generation failed:", e?.message);
          }

          // Этап 3 — Запись в Strapi (POST /api/teh-narusheniyas)
          const st3 = islg.start(3, "Запись в Strapi (POST /api/teh-narusheniyas)");
          const response = await axios.post(
            `${urlStrapi}/api/teh-narusheniyas`,
            { data: payload },
            { headers: { Authorization: `Bearer ${jwt}` } }
          );

          const created = response?.data?.data;
          const createdId = created?.id || created?.documentId;
          const createdAttrs = created?.attributes || {};
          islg.success(st3, `createdId=${createdId}`);

          logModusTnAudit({
            action: "tn_modus_create",
            isPlanned: Number(item?.BASE_TYPE ?? item?.data?.BASE_TYPE) === 1,
            guid: item?.guid || null,
            number: item?.F81_010_NUMBER ?? "",
            details: {
              status_to: String(item?.STATUS_NAME || "").trim(),
              changes: [],
              note: "создана",
            },
          });

          // Этап 4 — Извлечение FIAS
          const st4 = islg.start(4, "Извлечение FIAS из ADDRESS_LIST");
          try {
            const fiasCodes = extractFiasList(item);
            fiasCodes.forEach((id) => fiasSet.add(id));
            islg.success(st4, `FIAS: ${fiasCodes.size || fiasCodes.length}`);
          } catch (e) {
            islg.fail(st4, e?.message);
            console.warn("[POST] Пропущено извлечение адресов:", e?.message);
          }

          // Этап 5 — SSE-уведомление (tn-upsert)
          const st5 = islg.start(5, "SSE-уведомление (tn-upsert)");
          try {
            let descriptionFromStrapi = createdAttrs?.description;
            if (descriptionFromStrapi == null && createdId) {
              descriptionFromStrapi = await fetchTnDescriptionById(createdId, jwt);
            }
            const entryForSse = {
              ...item,
              id: createdId,
              description: descriptionFromStrapi,
              PES_COUNT: createdAttrs?.PES_COUNT ?? 0,
              PES_POWER: createdAttrs?.PES_POWER ?? 0,
            };
            broadcast({
              type: "tn-upsert",
              source: "modus",
              action: "create",
              id: createdId,
              entry: entryForSse,
              timestamp: Date.now(),
            });
            islg.success(st5);
          } catch (e) {
            islg.fail(st5, e?.message);
            console.error("Ошибка SSE broadcast (create):", e?.message);
          }

          // Этап 5а — Автоотправка аварийной ТН в ЕДДС (если включена, BASE_TYPE=0)
          const isEmergency = Number(item?.BASE_TYPE ?? item?.data?.BASE_TYPE) === 0;
          if (isEmergency) {
            const st5a = islg.start(5.5, "Автоотправка в ЕДДС v1 (авария, флаг tn-avtootpravkas)");
            if (!tnSend("POST", "EDDS")) {
              islg.skip(st5a, "TN_POST_EDDS=false");
            } else {
            try {
              const { enabled: autoSendOn } = await getAutoSendState(jwt);
              if (!autoSendOn) {
                islg.skip(st5a, "Автоотправка выключена");
              } else {
                const mergedForEdds = { ...payload };
                const eddsPayload = buildEddsPayload({ data: mergedForEdds });
                if (!eddsPayload) {
                  islg.skip(st5a, "Не удалось собрать payload для ЕДДС");
                } else {
                  islg.success(st5a, "payload собран, доставка через setTimeout");
                  const guidForLog = item?.guid || null;
                  const createdDocumentId = created?.documentId || createdId;
                  setTimeout(async () => {
                    const logLabel = `POST[${index + 1}→EDDS]`;
                    try {
                      const result = await deliverEddsV1SelfPost({
                        jwt,
                        payload: eddsPayload,
                        guid: guidForLog,
                        req,
                        logLabel,
                        src: "autosend-create",
                      });
                      if (result.ok) {
                        try {
                          await axios.put(
                            `${urlStrapi}/api/teh-narusheniyas/${createdDocumentId}`,
                            { data: { sendedEdds: true } },
                            { headers: { Authorization: `Bearer ${jwt}` }, timeout: 15000 }
                          );
                          console.log(
                            `[autosend] GUID=${guidForLog} sendedEdds=true проставлен` +
                              (result.claimId ? `; claim_id=${result.claimId}` : "")
                          );
                        } catch (e) {
                          console.warn(
                            "[autosend] Не удалось проставить sendedEdds:",
                            e?.response?.status || e?.message
                          );
                        }
                        // Фронт перечитывает столбец «Отправки»/флаг sendedEdds только по SSE
                        broadcast({
                          type: "tn-upsert",
                          source: "modus",
                          action: "autosend-edds",
                          id: createdDocumentId,
                          guid: guidForLog,
                          timestamp: Date.now(),
                        });
                      }
                      logAuditEvent({
                        username: "Автоотправка",
                        role: "system",
                        source: "backend",
                        action: result.ok ? "send_edds_auto_ok" : "send_edds_auto_error",
                        page: "/services/modus",
                        entity: "tn",
                        entity_id: String(guidForLog || createdDocumentId || ""),
                        details: {
                          claim_id: result.claimId,
                          delivered: result.delivered,
                          error: result.error,
                        },
                      }).catch(() => {});
                    } catch (e) {
                      console.error(
                        `[autosend] Ошибка автоотправки GUID=${guidForLog}:`,
                        e?.message
                      );
                    }
                  }, 0);
                }
              }
            } catch (e) {
              islg.fail(st5a, e?.message);
              console.warn("[autosend] Ошибка проверки флага автоотправки:", e?.message);
            }
            } // TN_SEND_EDDS (Этап 5а)
          }

          // Этап 5.55 — Автоотправка аварийной ТН в МосЭнергосбыт (СУВК, свитч tn-avtootpravkas)
          if (isEmergency) {
            const stMes = islg.start(5.55, "Автоотправка в МосЭнергосбыт (авария, свитч tn-avtootpravkas)");
            if (MES_AUTOSEND_DISABLED) {
              islg.skip(stMes, MES_AUTOSEND_DISABLED_REASON);
            } else if (!tnSend("POST", "MES")) {
              islg.skip(stMes, "TN_POST_MES=false");
            } else {
              try {
                const { enabled: autoSendOn } = await getAutoSendState(jwt);
                if (!autoSendOn) {
                  islg.skip(stMes, "Автоотправка выключена");
                } else {
                  const r = await sendEmergencyTnToMes({
                    raw: item?.data || {},
                    guid: item.guid,
                    tnNumber: item.number,
                    statusName: item?.STATUS_NAME || item?.data?.STATUS_NAME,
                  });
                  islg.success(stMes, `KD_TP_NOTIFICATION=${r.item.KD_TP_NOTIFICATION}`);
                  // Флаг «Отправлено» в модалке — как sendedEdds у авто-ЕДДС.
                  try {
                    await axios.put(
                      `${urlStrapi}/api/teh-narusheniyas/${created?.documentId || createdId}`,
                      { data: { sendedMosEnergoSbit: true } },
                      { headers: { Authorization: `Bearer ${jwt}` }, timeout: 15000 }
                    );
                    console.log(`[autosend] GUID=${item?.guid} sendedMosEnergoSbit=true проставлен`);
                  } catch (fe) {
                    console.warn("[autosend] Не удалось проставить sendedMosEnergoSbit:", fe?.response?.status || fe?.message);
                  }
                  broadcast({
                    type: "tn-upsert",
                    source: "modus",
                    action: "autosend-mes",
                    id: created?.documentId || createdId,
                    guid: item?.guid || null,
                    timestamp: Date.now(),
                  });
                }
              } catch (e) {
                islg.fail(stMes, e?.message || String(e));
                console.error(
                  "[МосЭнергоСбыт] аварийная POST: ошибка отправки:",
                  e?.response?.data ? JSON.stringify(e.response.data) : e?.message || e
                );
              }
            }
          }

          // Этап 5.9 — Пост в канал press «Мособлэнерго24» (только аварийные).
          // Плановые идут ТОЛЬКО из pressPlannedScheduler: дневной прогон 07:30 МСК;
          // опоздавшие (<3 сут до старта) — debounce-триггер сразу из этого этапа.
          {
            const st9 = islg.start(9, "Пост в MAX press (Мособлэнерго24)");
            if (!guid) {
              islg.skip(st9, "GUID отсутствует");
            } else if (!isEmergency) {
              const startIso =
                item?.createDateTime || item?.data?.F81_060_EVENTDATETIME || null;
              const due = startIso && isPressPlannedDue(startIso);
              islg.skip(
                st9,
                due
                  ? "плановая T-3d/опоздала — триггер pressPlannedScheduler"
                  : "плановые — дневной прогон 07:30 МСК (pressPlannedScheduler)"
              );
              if (due) {
                schedulePressPlannedRun("late-planned-tn");
              }
            } else {
              const pressRaw = { ...(item?.data || {}), ...item };
              if (!tnSend("POST", "MAX_PRESS") && !isVkPressEnabled("POST")) {
                islg.skip(st9, "TN_POST_MAX_PRESS=false, VK выключен");
              } else {
              try {
                const result = await publishPressPost({
                  jwt,
                  guid,
                  raw: pressRaw,
                  urlStrapi,
                  midDocId: created?.documentId || createdId,
                });
                if (result.ok) islg.success(st9, result.message);
                else islg.fail(st9, result.message);
              } catch (pe) {
                islg.fail(st9, pe?.message || String(pe));
              }
              }
              // Оповещение подписчикам бота — только пока ТН открыта (спека 16.11.2026);
              // ошибки не валят этап (notifyDistrict не бросает). mid → поле mid_press_bot.
              const notifyStatus = String(
                item?.STATUS_NAME || pressRaw.STATUS_NAME || ""
              )
                .trim()
                .toLowerCase();
              if (!tnSend("POST", "BOT")) {
                console.log("[press-bot] оповещение пропущено: TN_POST_BOT=false");
              } else if (isFinalStatus(notifyStatus)) {
                console.log(
                  "[press-bot] оповещение пропущено: ТН пришла с финальным статусом"
                );
              } else {
                try {
                  const notif = await notifyDistrict(
                    pressRaw.DISTRICT,
                    "emergency",
                    pressRaw
                  );
                  if (notif?.mids?.length) {
                    await appendPressBotMids({
                      jwt,
                      urlStrapi,
                      documentId: created?.documentId || createdId,
                      mids: notif.mids,
                    });
                  }
                } catch (ne) {
                  console.warn("[press-bot] оповещение не отправлено:", ne?.message || ne);
                }
              }
            }
          }

          // Этап 5.95 — Отправка плановой в МосЭнергосбыт (СУВК 2.0, ТЗ ФТ-13)
          if (Number(item?.BASE_TYPE ?? item?.data?.BASE_TYPE) === 1) {
            const stMes = islg.start(5.95, "Отправка плановой в МосЭнергосбыт (СУВК)");
            const mesCode = pickPlannedMesCode(item?.data || {});
            if (!mesCode) {
              islg.skip(stMes, "нет заполненных полей (F81_060/STARTDATETIME/F81_290)");
            } else if (MES_AUTOSEND_DISABLED) {
              islg.skip(stMes, MES_AUTOSEND_DISABLED_REASON);
            } else if (!tnSend("POST", "MES")) {
              islg.skip(stMes, "TN_POST_MES=false");
            } else {
              try {
                await sendPlannedTnToMes({
                  raw: item.data,
                  guid: item.guid,
                  tnNumber: item.number,
                  code: mesCode,
                });
                islg.success(stMes, `KD_TP_NOTIFICATION=${mesCode}`);
              } catch (e) {
                islg.fail(stMes, e?.message || String(e));
                console.error(
                  "[МосЭнергоСбыт] плановая POST: ошибка отправки:",
                  e?.response?.data ? JSON.stringify(e.response.data) : e?.message || e
                );
              }
            }
          }

          // Этап 6 — Отправка плановой в ЕДДС
          if (item.BASE_TYPE === 1) {
            const st6 = islg.start(6, `Отправка плановой в ЕДДС (${PLANNED_EDDS_TRANSPORT})`);
            if (!tnSend("POST", "EDDS")) {
              islg.skip(st6, "TN_POST_EDDS=false");
            } else {
            const plannedStatus = item.STATUS_NAME || payload.STATUS_NAME || payload?.data?.STATUS_NAME;
            const canSendPlanned =
              isPlannedEddsV1CreateOrUpdateStatus(plannedStatus);
            if (!canSendPlanned) {
              islg.skip(st6, `status="${plannedStatus || "пусто"}" — не «начата»/«закрыта»`);
              console.log(
                `[POST→EDDS] Плановая заявка не отправляется в ЕДДС: status="${plannedStatus || "пусто"}", guid=${item.guid}`
              );
              accumulatedResults.push({
                success: true,
                id: createdId,
                index: index + 1,
              });
              return accumulatedResults;
            } else {

            console.log(
              `[POST→EDDS] Плановая заявка, автоматическая отправка в ЕДДС ${PLANNED_EDDS_TRANSPORT}: guid=${item.guid}`
            );
            if (PLANNED_EDDS_SEND_PAUSED) {
              islg.skip(st6, PLANNED_EDDS_PAUSE_MESSAGE);
              await writePlannedEddsPausedJournal({
                guid: item.guid,
                tnNumber: item.number,
                target: `ЕДДС ${PLANNED_EDDS_TRANSPORT}`,
              });
            } else if (PLANNED_EDDS_TRANSPORT === "v1") {
              islg.success(st6, "mode=create (v1)");
              await sendPlannedEddsV1({
                item: payload,
                guid: item.guid,
                tnNumber: item.number,
                mode: "create",
              });
            } else {
              islg.success(st6, "v2 mode=POST");
              setTimeout(async () => {
              try {
                const { payload: v2Payload, errors: buildErrors } = buildEddsNewPayload({ data: item });
                if (!v2Payload) {
                  console.error(`[POST→EDDS] Ошибка сборки v2 payload:`, buildErrors);
                  return;
                }
                if (buildErrors.length) {
                  console.warn(`[POST→EDDS] Предупреждения при сборке v2 payload:`, buildErrors);
                }

                const locationResult = await resolveAccidentLocation(v2Payload);
                if (locationResult.ok) {
                  v2Payload.accidentLocation = locationResult.accidentLocation;
                } else {
                  console.warn(`  ⚠ accidentLocation: ${locationResult.message} — координаты не определены, отправка с placeholder`);
                }

                const eddsUrl = `${process.env.EDDS_NEW_BASE_URL}/edds/external/requests/electricity`;
                const eddsToken = process.env.EDDS_TOKEN;
                // console.log(`  🔑 EDDS_TOKEN (ПОЛНЫЙ): ${eddsToken || 'ОТСУТСТВУЕТ'}`);
                // console.log(`  🌐 EDDS_URL:            ${eddsUrl}`);

                console.log(`\n${"═".repeat(60)}`);
                console.log(`  ЕДДС v2 → финальный JSON (${Object.keys(v2Payload).length} полей)`);
                console.log(`${"═".repeat(60)}`);
                console.log(JSON.stringify(v2Payload, null, 2));
                console.log(`${"═".repeat(60)}\n`);

                const jsonEscaped = JSON.stringify(v2Payload).replace(/'/g, `'\\''`);

                const command =
                  `curl -sS --http1.1 -X POST ` +
                  `-H "Content-Type: application/json" ` +
                  `-H "Authorization: Service ${eddsToken}" ` +
                  `-d '${jsonEscaped}' ` +
                  `-w "\\nHTTP_CODE:%{http_code}" ` +
                  `"${eddsUrl}" --insecure`;

                  // console.log(`  📤 curl headers:`);
                  // console.log(`     Content-Type: application/json`);
                  // console.log(`     Authorization: Service ${eddsToken}`);

                await new Promise((resolve) => {
                  exec(command, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
                    if (err) {
                      console.error(`[POST→EDDS] ✗ curl error code=${err.code}`);
                      if (stderr) console.error(`    ${stderr}`);
                      writeEddsV2CurlErrorJournal({
                        guid: item.guid,
                        tnNumber: item.number,
                        target: "ЕДДС v2",
                        err,
                        stderr,
                      });
                      resolve();
                      return;
                    }

                    let httpCode = null;
                    let body = stdout;
                    const codeMatch = stdout.match(/\nHTTP_CODE:(\d+)/);
                    if (codeMatch) {
                      httpCode = Number(codeMatch[1]);
                      body = stdout.slice(0, codeMatch.index).trim();
                    }

                    let parsed = null;
                    try { parsed = JSON.parse(body); } catch { /* raw */ }

                    const icon = httpCode >= 200 && httpCode < 300 ? "✓" : "✗";
                    console.log(`\n  ${icon} API ЕДДС ответил: HTTP ${httpCode}`);
                    console.log(`${"─".repeat(60)}`);
                    console.log(JSON.stringify(parsed || body, null, 2));
                    console.log(`${"─".repeat(60)}`);

                    if (httpCode >= 200 && httpCode < 300) {
                      const requestId = parsed?.data?.id || null;
                      console.log(`[POST→EDDS] ✅ GUID=${item.guid} — ЕДДС v2 приняла` + (requestId ? ` (id: ${requestId})` : ""));
                      if (requestId) {
                        getJwt().then(jwt => saveEdsRequestId(item.guid, requestId, jwt)).catch(() => {});
                      }
                    } else {
                      console.warn(`[POST→EDDS] ❌ GUID=${item.guid} — ЕДДС v2 отклонила: ${parsed?.message || JSON.stringify(parsed || body)}`);
                      const eddsFieldErrors = parsed?.data;
                      if (eddsFieldErrors && typeof eddsFieldErrors === 'object') {
                        const mapped = mapEddsValidationErrors(Object.entries(eddsFieldErrors).map(([field, msgs]) => ({ field, message: Array.isArray(msgs) ? msgs[0] : msgs })), v2Payload);
                        mapped.forEach(m => console.warn(`  → ${m}`));
                      }
                    }

                    writeEdsJournal({ guid: item.guid, tnNumber: item.number, target: "ЕДДС v2", httpCode, parsed, isPlanned: true }).catch((e) => console.warn("[modus][journal] ошибка:", e?.message || e));

                    resolve();
                  });
                });
              } catch (e) {
                logEddsV2AsyncError(`[POST→EDDS] Ошибка отправки в ЕДДС v2 для GUID=${item.guid}:`, e);
                writeEddsV2AsyncErrorJournal({
                  guid: item.guid,
                  tnNumber: item.number,
                  target: "ЕДДС v2",
                  e,
                });
              }
              }, 0);
            }
            } // TN_SEND_EDDS else (canSendPlanned else inside)
            } // TN_SEND_EDDS (Этап 6)
          }

          // Этап 7 — Удаление «удалённых» из Strapi (только для плановых)
          if (item.BASE_TYPE === 1) {
            const st7 = islg.start(7, "Удаление плановой ТН из Strapi (status=удалена)");
            const delStatus = (item.STATUS_NAME || "").toString().trim().toLowerCase();
            if (delStatus === "удалена") {
              try {
                await axios.delete(
                  `${urlStrapi}/api/teh-narusheniyas/${createdId}`,
                  { headers: { Authorization: `Bearer ${jwt}` } }
                );
                islg.success(st7, `documentId=${createdId}`);
                console.log(`[POST] ✅ Плановая ТН удалена из Strapi: guid=${item.guid} documentId=${createdId}`);
                broadcast({
                  type: "tn-delete",
                  source: "modus",
                  action: "delete",
                  id: createdId,
                  guid: item.guid,
                  timestamp: Date.now(),
                });
              } catch (e) {
                islg.fail(st7, e?.response?.data || e?.message);
                console.error(
                  `[POST] ❌ Не удалось удалить плановую ТН из Strapi: guid=${item.guid} documentId=${createdId}:`,
                  e?.response?.data || e?.message
                );
              }
            } else {
              islg.skip(st7, `status="${delStatus}" — не «удалена»`);
            }
          }

          // Этап 8 — Автоотправка в MAX (тестовый канал, только аварийные):
          // Вся логика публикации (текст + 2 PDF, ROLLBACK-блок) — в services/tnmax/postPublisher.js
          if (isEmergency) {
            const st8 = islg.start(8, "Автоотправка в MAX (текст + 2 PDF)");
            if (!guid) {
              islg.skip(st8, "GUID отсутствует");
            } else if (!tnSend("POST", "MAX_OO") && !tnSend("POST", "MAX_I")) {
              islg.skip(st8, "TN_POST_MAX_OO/I=false");
            } else {
              // «Закрыли и забыли»: ТН пришла уже с финальным статусом —
              // фиксируем, чтобы повторные PUT/флапы не устроили второй пост-закрытие.
              if (isFinalStatus(item?.STATUS_NAME)) {
                closeGuard.mark(guid);
              }
              const result = await publishTnPost({
                jwt,
                guid,
                raw: { ...(item?.data || {}), ...item },
                midDocId: created?.documentId || createdId,
                urlStrapi,
              });
              if (result.ok) {
                islg.success(st8, result.message);
              } else {
                islg.fail(st8, result.message);
              }
            }
          }

          accumulatedResults.push({
            success: true,
            id: createdId,
            index: index + 1,
          });
        } catch (error) {
          islg.fail(islg.start(99, "Обработка элемента"), error.message);
          console.error(
            `[POST] Ошибка при отправке элемента ${index + 1}:`,
            error.message
          );
          accumulatedResults.push({
            success: false,
            error: error.message,
            index: index + 1,
          });
        }

        return accumulatedResults;
      },
      Promise.resolve([])
    );
    setTimeout(() => {
      if (!fiasSet.size) {
        return;
      }
      upsertAddressesInStrapi([...fiasSet], jwt).catch((e) =>
        console.warn("[modus] Ошибка фоновой обработки адресов:", e?.message)
      );
    }, 0);

    slog.summary();
    return results;
  }

  // Этап 1 — Авторизация
  const stAuth = slog.start(1, "Авторизация (Bearer SECRET_FOR_MODUS)");
  if (authorization !== `Bearer ${secretModus}`) {
    slog.fail(stAuth, "Неверный или отсутствующий токен");
    slog.summary();
    return res.status(403).json({ status: "Forbidden" });
  }
  slog.success(stAuth);

  // Этап 2 — Валидация тела запроса
  const stBody = slog.start(2, "Валидация тела запроса (Data массив)");
  if (!req.body?.Data) {
    slog.fail(stBody, "Не хватает требуемых данных (ожидается Data)");
    slog.summary();
    return res
      .status(400)
      .json({ status: "error", message: "Не хватает требуемых данных" });
  }
  const data = req.body.Data;
  slog.success(stBody, `получено элементов: ${data.length}`);

  // Этап 3 — Маппинг полей МОДУС → внутренняя форма
  const stMap = slog.start(3, "Маппинг полей МОДУС → внутренняя форма");
  const prepareData = data.map((item) => {
    const baseType = parseBaseType(item.BASE_TYPE);
    const prepared = {
      guid: item.VIOLATION_GUID_STR,
      number: `${item.F81_010_NUMBER}`,
      energoObject: item.F81_041_ENERGOOBJECTNAME,
      createDateTime: item.F81_060_EVENTDATETIME,
      recoveryPlanDateTime: item.REPAIRDATETIME,
      repairDateTime: item.REPAIRDATETIME,
      addressList: item.ADDRESS_LIST,
      recoveryFactDateTime: item.F81_290_RECOVERYDATETIME,
      factRestoreDateTime: item.F81_070_RESTOR_SUPPLAYDATETIME,
      normalizationDateTime: item.F81_290_RECOVERYDATETIME,
      dispCenter: item.DISPCENTER_NAME_,
      STATUS_NAME: (item.STATUS_NAME || "").toString().trim(),
      isActive:
        (item.STATUS_NAME || "").toString().trim().toLowerCase() === "открыта",
      data: item,
    };
    if (baseType !== null) {
      prepared.BASE_TYPE = baseType;
    }
    return prepared;
  });
  slog.success(stMap, `подготовлено: ${prepareData.length}`);

  const results = await sendDataSequentially(prepareData);
  if (!results) {
    slog.fail(slog.start(99, "Обработка"), "sendDataSequentially вернул null");
    slog.summary();
    return res.status(500).json({ status: "error" });
  }

  const anyCreated = results.some((r) => r?.success === true);
  const allDuplicates =
    results.length > 0 && results.every((r) => r?.status === "duplicate");

  if (allDuplicates && !anyCreated) {
    slog.summary();
    return res.status(409).json({
      status: "duplicate",
      message: "Запись с таким GUID уже существует",
      results,
    });
  }

  return res.json({ status: "ok", results });
});

module.exports = router;
