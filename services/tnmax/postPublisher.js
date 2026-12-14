// Публикация поста ОО в MAX-канал (Этап 8 POST МОДУСа).
// Формат v3: текст → PDF#1 → PDF#2 тремя сообщениями (MAX: max 1 file-вложение на сообщение).
// mid-поле: "mid1,mid2,mid3" через запятую; гашение (Этап 5.5 / DELETE-ручка) парсит запятые.
// ROLLBACK (пост «2 PNG + текст одним mid», картинки сверху): см. закомментированный блок в конце файла.
const axios = require("axios");
const { sendToChannel, uploadFile } = require("./tnMaxChannel");
const { generateTablesPdfs } = require("./pdf");
const { buildMaxPostText, buildClosePostText, boldifyForMax, skipIncidentFirstPost } = require("./postTextTemplate");
const { splitPressText } = require("./pressTextTemplate");
const { tnSend } = require("../tnSendFlags");

const SEND_PAUSE_MS = 600; // лимит MAX: 2 сообщ/сек
const RETRY_PAUSE_MS = 1200;
const MAX_SEND_ATTEMPTS = 3;
const MSK_OFFSET_MS = 3 * 60 * 60 * 1000; // MSK = UTC+3, без перехода на летнее время
const OPERATIONAL_DAY_START_HOUR_MSK = 8;

// Начало операционного окна: последняя 08:00 МСК ≤ now.
// TN в 07:30 попадает в окно, начавшееся вчера в 08:00.
function operationalWindowStart(now = new Date()) {
  const msk = new Date(now.getTime() + MSK_OFFSET_MS);
  const today0800Shifted = Date.UTC(
    msk.getUTCFullYear(), msk.getUTCMonth(), msk.getUTCDate(),
    OPERATIONAL_DAY_START_HOUR_MSK, 0, 0, 0
  );
  const startShifted = msk.getTime() < today0800Shifted
    ? today0800Shifted - 24 * 60 * 60 * 1000
    : today0800Shifted;
  return new Date(startShifted - MSK_OFFSET_MS);
}

// Порядковый номер аварийки в текущем операционном окне (с 08:00 МСК).
// Считаем аварийные (BASE_TYPE=0) без удалённых (-1) с createDateTime ≥ windowStart.
// Текущая ТН уже записана в Strapi к Этапу 8 — входит в счёт.
// При ошибке запроса возвращает null (fallback на номер МОДУСа в шаблоне).
async function calcSequenceNumber({ jwt, urlStrapi, now = new Date() }) {
  const windowStart = operationalWindowStart(now);
  const iso = windowStart.toISOString();
  try {
    const { data } = await axios.get(`${urlStrapi}/api/teh-narusheniyas`, {
      headers: { Authorization: `Bearer ${jwt}` },
      params: {
        "filters[BASE_TYPE][$eq]": 0,
        "filters[number][$ne]": -1,
        "filters[createDateTime][$gte]": iso,
        "pagination[pageSize]": 1,
        "sort[0]": "createDateTime:asc",
      },
      timeout: 15000,
    });
    const total = Number(data?.meta?.pagination?.total);
    console.log(
      `[tnmax] порядковый номер: total=${total} для окна с ${iso} (опер. окно с 08:00 МСК)`
    );
    return Number.isFinite(total) && total > 0 ? total : null;
  } catch (e) {
    console.warn(
      `[tnmax] Не удалось посчитать порядковый номер (окно с ${iso}):`,
      e?.response?.status || e?.message
    );
    return null;
  }
}

// Сохранение mid-поля и текста поста в Strapi ОТДЕЛЬНЫМИ PUT (mid первым):
// падение записи длинного текста не должно терять mid.
// incidentMids/incidentPostText — mid и текст для тестовой группы И (mid_MAX_incident / description_MAX_incident).
// Внимание: оба description-поля обязаны быть Text (long) в Strapi —
// short (VARCHAR 255) даёт 500 на 256-м символе.
async function savePostMeta({ jwt, urlStrapi, midDocId, mids, postText, incidentMids, incidentPostText }) {
  const put = async (data) => {
    try {
      await axios.put(`${urlStrapi}/api/teh-narusheniyas/${midDocId}`, { data }, {
        headers: { Authorization: `Bearer ${jwt}` },
        timeout: 15000,
      });
      return null;
    } catch (se) {
      const body = se?.response?.data ? JSON.stringify(se.response.data).slice(0, 200) : se?.message;
      console.error(
        `[tnmax] Strapi PUT failed (fields=${Object.keys(data).join(",")}, doc=${midDocId}): HTTP ${se?.response?.status} ${body}`
      );
      return se?.response?.status || se?.message;
    }
  };

  let midError = null;
  if (mids) midError = await put({ mid_MAX_operativnayObstanovka: mids });
  let incidentMidError = null;
  if (incidentMids) incidentMidError = await put({ mid_MAX_incident: incidentMids });
  let textError = null;
  if (postText) textError = await put({ description_MAX_operativnayObstanovka: postText });
  let incidentTextError = null;
  if (incidentPostText) incidentTextError = await put({ description_MAX_incident: incidentPostText });

  return { midError, incidentMidError, textError, incidentTextError };
}

async function sendWithRetry(payload, label, sentMids, sentUrls, target) {
  let result = null;
  for (let attempt = 1; attempt <= MAX_SEND_ATTEMPTS; attempt += 1) {
    try {
      result = await sendToChannel({ ...payload, target });
      break;
    } catch (se) {
      const code = se?.response?.data?.code;
      if (code === "attachment.not.ready" && attempt < MAX_SEND_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, RETRY_PAUSE_MS));
        continue;
      }
      throw se;
    }
  }
  const mid = result?.message?.body?.mid || "";
  if (mid) sentMids.push(mid);
  if (result?.message?.url) sentUrls.push(result.message.url);
  console.log(`[tnmax] ✓ ${label}: mid=${mid || "-"} url=${result?.message?.url || "-"}`);
  return result;
}

// Публикация поста. Возвращает результат для stage-логера Этапа 8:
// { ok, message } — ok=false → islg.fail, ok=true → islg.success.
async function publishTnPost({ jwt, guid, raw, midDocId, urlStrapi }) {
  const sendOo = tnSend("POST", "MAX_OO");
  const sendI = tnSend("POST", "MAX_I");
  if (!sendOo && !sendI) {
    return { ok: true, message: "пропущено: TN_POST_MAX_OO/I=false" };
  }
  let postText = guid;
  // sequenceNumber нужен и ветке группы И ниже — вне try-блока (иначе ReferenceError).
  let sequenceNumber = null;
  try {
    sequenceNumber = await calcSequenceNumber({ jwt, urlStrapi });
    postText = buildMaxPostText(raw, { sequenceNumber }) || guid;
  } catch (te) {
    console.warn(`[tnmax] Шаблон текста не собрался (guid=${guid}), отправляю guid:`, te?.message);
  }

  // ── СТАРЫЙ ФОРМАТ (ROLLBACK — не удалять): 2 PNG + текст ОДНИМ сообщением ──
  // Перенесён из routers/modus.js. Для отката: раскомментировать здесь и
  // закомментировать «НОВЫЙ ФОРМАТ» ниже; require-ы uploadImage/generateTablesPngs
  // добавить в tnMaxChannel/pdf и сюда.
  // let attachments = [];
  // let tablesNote = "";
  // try {
  //   const pngs = await generateTablesPngs({ jwt });
  //   console.log(
  //     `[tnmax] Таблицы сформированы для guid=${guid}: ${pngs.length} PNG (${pngs.map((p) => `${p.name}:${p.buffer.length}б`).join(", ")}), загружаю в MAX...`
  //   );
  //   for (const png of pngs) {
  //     const mediaToken = await uploadImage(png.buffer, png.name);
  //     attachments.push({ type: "image", payload: { token: mediaToken } });
  //   }
  //   tablesNote = ` таблиц=${attachments.length}`;
  // } catch (te) {
  //   attachments = [];
  //   tablesNote = ` таблицы НЕ отправлены: ${te?.message}`;
  //   console.warn(`[tnmax] Таблицы не сформированы для guid=${guid}:`, te?.message);
  // }
  // try {
  //   let maxResult = null;
  //   for (let attempt = 1; attempt <= 3; attempt++) {
  //     try {
  //       maxResult = await sendToChannel({ text: postText, attachments });
  //       break;
  //     } catch (se) {
  //       const code = se?.response?.data?.code;
  //       if (code === "attachment.not.ready" && attempt < 3) {
  //         await new Promise((r) => setTimeout(r, 1200));
  //         continue;
  //       }
  //       throw se;
  //     }
  //   }
  //   const mid = maxResult?.message?.body?.mid || "";
  //   const url = maxResult?.message?.url || "-";
  //   const { midError } = mid
  //     ? await savePostMeta({ jwt, urlStrapi, midDocId, mids: mid, postText: null })
  //     : { midError: null };
  //   if (midError) {
  //     return { ok: false, message: `отправлено (mid=${mid}), но mid не сохранён в Strapi: ${midError}` };
  //   }
  //   return {
  //     ok: true,
  //     message: `guid=${guid} mid=${mid || "-"} url=${url}${tablesNote}` +
  //       (mid ? "; mid сохранён в Strapi" : "; mid отсутствует в ответе MAX"),
  //   };
  // } catch (e) {
  //   return { ok: false, message: e?.response?.data?.message || e?.message };
  // }
  // ── КОНЕЦ СТАРОГО ФОРМАТА ──

  // ── НОВЫЙ ФОРМАТ: текст → PDF#1 → PDF#2 (3 отдельных сообщения) ──
  let pdfs = [];
  let tablesNote = "";
  try {
    pdfs = await generateTablesPdfs({ jwt });
    console.log(
      `[tnmax] PDF сформированы для guid=${guid}: ${pdfs.map((p) => `${p.name}:${p.buffer.length}б`).join(", ")}, загружаю в MAX...`
    );
  } catch (te) {
    pdfs = [];
    tablesNote = ` таблицы НЕ отправлены: ${te?.message}`;
    console.warn(`[tnmax] PDF не сформированы для guid=${guid}:`, te?.message);
  }

  const sentMids = [];
  const sentUrls = [];

  try {
    // 1) Текст (рич-шаблон, fallback guid) — жирные лейблы через HTML.
    // Длинный текст (адреса) режем чанками как в press: лимит MAX 4000.
    if (!sendOo) {
      console.log(`[tnmax] канал ОО пропущен (TN_POST_MAX_OO=false, guid=${guid})`);
    } else {
    const htmlText = postText === guid ? guid : boldifyForMax(postText);
    const chunks = splitPressText(htmlText);
    for (let i = 0; i < chunks.length; i += 1) {
      const textPayload = postText === guid ? { text: chunks[i] } : { text: chunks[i], format: "html" };
      await sendWithRetry(
        textPayload,
        chunks.length > 1 ? `текст ${i + 1}/${chunks.length}` : "текст",
        sentMids,
        sentUrls
      );
      if (i < chunks.length - 1) await new Promise((r) => setTimeout(r, SEND_PAUSE_MS));
    }
    await new Promise((r) => setTimeout(r, SEND_PAUSE_MS));

    // 2–3) PDF-файлы — по одному file-вложению на сообщение (лимит MAX)
    for (let i = 0; i < pdfs.length; i += 1) {
      const pdf = pdfs[i];
      try {
        const fileToken = await uploadFile(pdf.buffer, pdf.name);
        await sendWithRetry(
          { attachments: [{ type: "file", payload: { token: fileToken } }] },
          pdf.name,
          sentMids,
          sentUrls
        );
      } catch (fe) {
        tablesNote += ` ${pdf.name} НЕ отправлен: ${fe?.response?.data?.message || fe?.message};`;
        console.warn(`[tnmax] ${pdf.name} не отправлен (guid=${guid}):`, fe?.message);
      }
      if (i < pdfs.length - 1) await new Promise((r) => setTimeout(r, SEND_PAUSE_MS));
    }
    } // /sendOo

    // ── Группа И: зеркало первого поста (только текст, без PDF) ──
    // Малая ТН (≤1000 чел., нет СЗО) без ПЭС — в группу И не шлём (юзер, 2026-10-19).
    // Длинный текст режем чанками (лимит MAX 4000), как в канале ОО.
    let incidentMid = "";       // все mid через запятую — в mid_MAX_incident
    let firstIncidentMid = "";  // первый чанк — reply для поста-закрытия
    let incidentNote = "";
    let incidentText = "";
    if (!sendI) {
      incidentNote = "; группа И: пропущено (TN_POST_MAX_I=false)";
    } else if (skipIncidentFirstPost(raw)) {
      incidentNote = "; группа И: пропущено (малая ТН без ПЭС — для инцидентов неактуально)";
    } else {
      try {
        incidentText = buildMaxPostText(raw, { sequenceNumber }) || guid;
        const incidentHtml = incidentText === guid ? guid : boldifyForMax(incidentText);
        const incidentChunks = splitPressText(incidentHtml);
        const incidentMids = [];
        for (let i = 0; i < incidentChunks.length; i += 1) {
          const incidentPayload =
            incidentText === guid
              ? { text: incidentChunks[i] }
              : { text: incidentChunks[i], format: "html" };
          const incidentResult = await sendWithRetry(
            incidentPayload,
            incidentChunks.length > 1
              ? `группа И: текст ${i + 1}/${incidentChunks.length}`
              : "группа И: текст",
            [],
            [],
            "i"
          );
          const imid = incidentResult?.message?.body?.mid || "";
          if (imid) incidentMids.push(imid);
          if (i < incidentChunks.length - 1) await new Promise((r) => setTimeout(r, SEND_PAUSE_MS));
        }
        incidentMid = incidentMids.join(",");
        firstIncidentMid = incidentMids[0] || "";
        incidentNote = incidentMid
          ? `; группа И mid=${incidentMid}`
          : "; группа И: mid отсутствует";
      } catch (ie) {
        incidentNote = `; группа И: НЕ отправлен — ${ie?.response?.data?.message || ie?.message}`;
        console.warn(`[tnmax] Группа И: текст не отправлен (guid=${guid}):`, ie?.response?.status || ie?.message);
      }
    }

    const midField = sentMids.join(",");
    const url = sentUrls[0] || "-";
    const { midError, incidentMidError, textError, incidentTextError } = await savePostMeta({
      jwt, urlStrapi, midDocId,
      mids: sendOo ? midField : null,
      postText: sendOo ? postText : null,
      incidentMids: incidentMid || null,
      incidentPostText: incidentMid ? incidentText : null,
    });
    if (incidentMidError) {
      incidentNote += `; mid группы И не сохранён: ${incidentMidError}`;
    }
    if (incidentTextError) {
      incidentNote += `; текст группы И не сохранён: ${incidentTextError}`;
    }

    const savedNote = midError
      ? `mid НЕ сохранён: ${midError}`
      : midField
        ? "mid сохранён"
        : "mid отсутствует в ответе MAX";
    const textNote = postText
      ? textError
        ? `, текст НЕ сохранён: ${textError} (проверь, что поле Text (long) в Strapi)`
        : ", текст сохранён"
      : "";

    // ── ТН пришла одним POST уже в финальном статусе (репликация МОДУСа каждые
    // 5 минут: короткая ТН целиком попадает в одну сессию) — отправляем пост-
    // закрытия сразу за первым постом. Согласовано с заказчиком (20.10.2026).
    const finalStatus = String(raw?.STATUS_NAME || "").trim().toLowerCase();
    let closeNote = "";
    if (["закрыта", "запитана"].includes(finalStatus)) {
      try {
        const closeResult = await publishClosePost({
          jwt,
          guid,
          raw,
          firstDescription: postText === guid ? null : postText,
          firstMid: sentMids[0] || null,
          firstIncidentMid: firstIncidentMid || null,
          phase: "POST",
        });
        closeNote = closeResult.ok
          ? `; ТН пришла уже «${finalStatus}» — пост-закрытия отправлен`
          : `; ТН пришла уже «${finalStatus}», но пост-закрытия НЕ отправлен: ${closeResult.message}`;
        if (!closeResult.ok) {
          console.warn(`[tnmax] ТН уже «${finalStatus}», пост-закрытия не отправлен (guid=${guid}): ${closeResult.message}`);
        }
      } catch (ce) {
        closeNote = `; ТН пришла уже «${finalStatus}», пост-закрытия упал: ${ce?.message}`;
        console.warn(`[tnmax] Пост-закрытия для ТН, пришедшей уже «${finalStatus}», упал (guid=${guid}):`, ce?.message);
      }
    }

    if (midError) {
      return {
        ok: false,
        message: `отправлено (mid=${midField || "-"}), но ${savedNote}${textNote}${incidentNote}${closeNote}`,
      };
    }
    if (textError) {
      // mid есть — это главное для гашения; текст добьём после правки типа поля
      return {
        ok: true,
        message: `guid=${guid} mid=${midField || "-"} url=${url} сообщений=${sentMids.length}${tablesNote}; ${savedNote}${textNote}${incidentNote}${closeNote}`,
      };
    }
    return {
      ok: true,
      message: `guid=${guid} mid=${midField || "-"} url=${url} сообщений=${sentMids.length}${tablesNote}; ${savedNote}${textNote}${incidentNote}${closeNote}`,
    };
  } catch (e) {
    // Текст мог уйти до падения PDF — сохраним хотя бы его mid + текст
    if (sentMids.length) {
      await savePostMeta({ jwt, urlStrapi, midDocId, mids: sentMids.join(","), postText });
    }
    return {
      ok: false,
      message: `guid=${guid} mid=${sentMids.join(",") || "-"}: ${e?.response?.data?.message || e?.message}`,
    };
  }
}

// Пост-закрытие/запитка: текст (reply на первый пост) + 2 актуальных PDF в канал ОО.
// mid не сохраняем. Группа И — только текст, без PDF.
// Ссылка на первый пост — через link {type: "reply", mid}; при 4xx/5xx от MAX
// повторяем без link (доки не раскрывают схему NewMessageLink — эмпирика).
// firstIncidentMid — mid первого поста в группе И (для reply там; из mid_MAX_incident).
async function publishClosePost({ jwt, guid, raw, firstDescription, firstMid, firstIncidentMid, phase = "PUT" }) {
  const p = phase === "POST" ? "POST" : "PUT";
  const sendOo = tnSend(p, "MAX_OO");
  const sendI = tnSend(p, "MAX_I");
  if (!sendOo && !sendI) {
    return { ok: true, message: `пропущено: TN_${p}_MAX_OO/I=false` };
  }
  let postText;
  try {
    postText = buildClosePostText(raw, {
      firstDescription,
      // Заказчик (06.11.2026): время закрытия из F81_070; фолбэк на F81_290
      recoveryAt: raw.F81_070_RESTOR_SUPPLAYDATETIME || raw.F81_290_RECOVERYDATETIME,
      reason: raw.DAMAGE_DESCRIPTION,
    });
  } catch (te) {
    console.warn(`[tnmax] Шаблон закрытия не собрался (guid=${guid}):`, te?.message);
    return { ok: false, message: `шаблон закрытия не собрался: ${te?.message}` };
  }
  if (!postText) {
    return { ok: false, message: "пустой текст поста закрытия" };
  }

  // Актуальные таблицы на момент закрытия (как на открытии — Этап 8)
  let pdfs = [];
  let tablesNote = "";
  try {
    pdfs = await generateTablesPdfs({ jwt });
    console.log(
      `[tnmax] PDF для закрытия сформированы (guid=${guid}): ${pdfs.map((p) => `${p.name}:${p.buffer.length}б`).join(", ")}`
    );
  } catch (te) {
    pdfs = [];
    tablesNote = ` таблицы НЕ отправлены: ${te?.message}`;
    console.warn(`[tnmax] PDF для закрытия не сформированы (guid=${guid}):`, te?.message);
  }

  let mid = "-";
  let url = "-";
  // На уровне функции: финальный return читает payload.link, а else-блок ниже
  // его не переживает (блок scope) — иначе ReferenceError на каждом закрытии.
  const payload = { text: postText };
  if (!sendOo) {
    tablesNote += " канал ОО пропущен (MAX_OO=false);";
    console.log(`[tnmax] закрытие ОО пропущено (TN_${p}_MAX_OO=false, guid=${guid})`);
  } else {
  if (firstMid) {
    payload.link = { type: "reply", mid: firstMid };
    console.log(`[tnmax] пост закрытия: ссылка-ответ на mid=${firstMid}`);
  }

  let result = null;
  try {
    result = await sendWithRetry(payload, "закрытие", [], []);
  } catch (le) {
    if (payload.link) {
      console.warn(
        `[tnmax] Ответ-ссылка не принята (guid=${guid}), повторяю без link:`,
        le?.response?.status || le?.message
      );
      delete payload.link;
      try {
        result = await sendWithRetry(payload, "закрытие (без link)", [], []);
      } catch (e2) {
        return {
          ok: false,
          message: `пост закрытия не отправлен: ${e2?.response?.data?.message || e2?.message}`,
        };
      }
    } else {
      return {
        ok: false,
        message: `пост закрытия не отправлен: ${le?.response?.data?.message || le?.message}`,
      };
    }
  }

  mid = result?.message?.body?.mid || "-";
  url = result?.message?.url || "-";
  console.log(`[tnmax] ✓ пост закрытия guid=${guid} mid=${mid} url=${url}`);

  // 2 PDF следом за текстом закрытия (только канал ОО; лимит — 1 file на сообщение)
  for (let i = 0; i < pdfs.length; i += 1) {
    const pdf = pdfs[i];
    try {
      const fileToken = await uploadFile(pdf.buffer, pdf.name);
      await sendWithRetry(
        { attachments: [{ type: "file", payload: { token: fileToken } }] },
        `закрытие: ${pdf.name}`,
        [],
        []
      );
    } catch (fe) {
      tablesNote += ` ${pdf.name} НЕ отправлен: ${fe?.response?.data?.message || fe?.message};`;
      console.warn(`[tnmax] Закрытие: ${pdf.name} не отправлен (guid=${guid}):`, fe?.message);
    }
    if (i < pdfs.length - 1) await new Promise((r) => setTimeout(r, SEND_PAUSE_MS));
  }
  } // /sendOo

  // ── Группа И: зеркало поста-закрытия (только текст) ──
  // Если первый пост в группу И не отправлялся (малая ТН без ПЭС / ошибка) —
  // закрытие тоже не шлём: reply не на что, контекста нет.
  let incidentNote = "";
  if (!sendI) {
    incidentNote = "; группа И: пропущено (MAX_I=false)";
  } else if (!firstIncidentMid) {
    incidentNote = "; группа И: пропущено (первый пост в группу И не отправлялся)";
  } else {
    const incidentPayload = { text: postText };
    incidentPayload.link = { type: "reply", mid: firstIncidentMid };
    try {
      let incidentResult = null;
      try {
        incidentResult = await sendWithRetry(incidentPayload, "группа И: закрытие", [], [], "i");
      } catch (le2) {
        if (incidentPayload.link) {
          delete incidentPayload.link;
          incidentResult = await sendWithRetry(incidentPayload, "группа И: закрытие (без link)", [], [], "i");
        } else {
          throw le2;
        }
      }
      const incidentMid = incidentResult?.message?.body?.mid || "-";
      incidentNote = `; группа И mid=${incidentMid}`;
    } catch (ie) {
      incidentNote = `; группа И: НЕ отправлен — ${ie?.response?.data?.message || ie?.message}`;
      console.warn(`[tnmax] Группа И: пост закрытия не отправлен (guid=${guid}):`, ie?.response?.status || ie?.message);
    }
  }

  return {
    ok: true,
    message: `закрытие guid=${guid} mid=${mid} url=${url} pdf=${pdfs.length}${payload.link ? " (ответ на первый пост)" : ""}${tablesNote}${incidentNote}`,
  };
}

module.exports = {
  publishTnPost,
  publishClosePost,
  savePostMeta,
  calcSequenceNumber,
  operationalWindowStart,
};
