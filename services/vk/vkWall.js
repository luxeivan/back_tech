// Транспорт VK: публикация/удаление записей на стене сообщества press
// (аналог tnMaxChannel для MAX). Гейт включения — VK_PRESS_ENABLED_LOCAL (как PRESS_MAX_BOT_ENABLED_LOCAL).
// Картинка: VK не принимает внешние ссылки как photo (ссылки-аттачи не
// рендерятся) — прикрепляем НАСТОЯЩЕЕ фото альбома сообщества: по id из реестра
// vk_photo_id (tn-okruga) или загрузкой uploadWallPhoto (photos.* — только
// user-токен, для токена сообщества закрыты).
const axios = require("axios");
const FormData = require("form-data");

const VK_API_BASE = "https://api.vk.com/method";
const VK_API_VERSION = "5.199";
// Лимит текста записи на стене ~20000 символов — режем с запасом.
const VK_TEXT_LIMIT = 19000;
const VK_SEND_PAUSE_MS = 600;

function getVkConfig() {
  return {
    token: String(process.env.VK_PRESS_BOT_TOKEN || "").trim(),
    userToken: String(process.env.VK_PRESS_USER_TOKEN || "").trim(),
    groupId: String(process.env.VK_PRESS_GROUP_ID || "").trim(),
  };
}

function isVkPressEnabled(phase = "POST") {
  // TN_POST_VK / TN_PUT_VK — гейты рассылки (services/tnSendFlags.js)
  const p = String(phase).toUpperCase() === "PUT" ? "PUT" : "POST";
  const v = process.env[`TN_${p}_VK`];
  if (v !== undefined && v !== null && String(v).trim() !== "") {
    if (!["1", "true", "yes", "on"].includes(String(v).trim().toLowerCase())) {
      return false;
    }
  }
  return String(process.env.VK_PRESS_ENABLED_LOCAL || "").toLowerCase() === "true";
}

// В vk_photo_id можно вставлять что угодно из VK: полную ссылку
// (vk.ru/...?z=photo-243608996_456239021%2F...), photo-243608996_456239021
// или голый id (456239021) — вернём только id фото, иначе null.
function extractVkPhotoId(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const fromRef = raw.match(/photo-?\d+_(\d+)/i);
  if (fromRef) return fromRef[1];
  if (/^\d+$/.test(raw)) return raw;
  return null;
}

async function vkApi(method, params, token = getVkConfig().token) {
  if (!token) throw new Error("Не задан VK_PRESS_BOT_TOKEN");

  const body = new URLSearchParams({ ...params, access_token: token, v: VK_API_VERSION });
  const { data } = await axios.post(`${VK_API_BASE}/${method}`, body, { timeout: 30000 });

  if (data?.error) {
    const err = new Error(data.error.error_msg || `Ошибка VK ${method}`);
    err.vk = data.error;
    throw err;
  }
  return data?.response;
}

// HTML press-шаблонов → плоский текст стены VK (VK через API — plain text).
function htmlToVkText(html) {
  let text = String(html || "");
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<\/(p|div|h[1-6]|li|tr|blockquote)>/gi, "\n");
  text = text.replace(/<[^>]+>/g, "");
  text = text
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

// Текст длиннее лимита стены → чанки по переводам строк.
function splitVkText(text) {
  const chunks = [];
  let rest = String(text || "");
  while (rest.length > VK_TEXT_LIMIT) {
    let cut = rest.lastIndexOf("\n", VK_TEXT_LIMIT);
    if (cut < VK_TEXT_LIMIT / 2) cut = VK_TEXT_LIMIT;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest) chunks.push(rest);
  return chunks;
}

async function postToWall(message) {
  const { groupId } = getVkConfig();
  if (!groupId) throw new Error("Не задан VK_PRESS_GROUP_ID");

  const text = String(message || "").trim();
  if (!text) throw new Error("Пустой текст поста");

  const postId = await vkApi("wall.post", {
    owner_id: `-${groupId}`,
    message: text,
  }).then((r) => r?.post_id);

  return {
    ok: true,
    post_id: postId,
    url: postId ? `https://vk.com/wall-${groupId}_${postId}` : null,
  };
}

// Загрузка фото в альбом стены сообщества (photos.getWallUploadServer →
// POST файла → photos.saveWallPhoto). Нужен VK_PRESS_USER_TOKEN (scope photos).
// Возвращает голый id фото — для mirrorToWall/attachments=photo-<gid>_<id>.
async function uploadWallPhoto(buffer, filename = "photo.jpeg") {
  const { groupId, userToken } = getVkConfig();
  if (!groupId) throw new Error("Не задан VK_PRESS_GROUP_ID");
  if (!userToken) throw new Error("Не задан VK_PRESS_USER_TOKEN (photos.* только user-токеном)");

  const srv = await vkApi("photos.getWallUploadServer", { group_id: groupId }, userToken);
  if (!srv?.upload_url) throw new Error("photos.getWallUploadServer: нет upload_url");

  const form = new FormData();
  form.append("photo", buffer, {
    filename,
    contentType: /\.png$/i.test(filename) ? "image/png" : "image/jpeg",
  });
  const up = await axios.post(srv.upload_url, form, {
    headers: form.getHeaders(),
    timeout: 60000,
  });
  const saved = await vkApi(
    "photos.saveWallPhoto",
    {
      server: up.data.server,
      photo: up.data.photo,
      hash: up.data.hash,
      group_id: groupId,
    },
    userToken
  );
  const ph = Array.isArray(saved) ? saved[0] : saved;
  if (!ph?.id) throw new Error(`photos.saveWallPhoto: нет id фото (${JSON.stringify(saved).slice(0, 200)})`);
  console.log(`[vk] фото загружено на стену: photo-${groupId}_${ph.id}`);
  return String(ph.id);
}

// Зеркало press-поста: HTML → текст; картинка — нативное фото альбома по
// vkPhotoId (photo-<gid>_<id>), нет id → текст без картинки.
async function mirrorToWall({ html, vkPhotoId } = {}) {
  const { groupId, token } = getVkConfig();
  if (!groupId) throw new Error("Не задан VK_PRESS_GROUP_ID");
  if (!token) throw new Error("Не задан VK_PRESS_BOT_TOKEN");

  const text = htmlToVkText(html);
  if (!text) throw new Error("Пустой текст поста");

  const photoId = extractVkPhotoId(vkPhotoId);
  const attachment = photoId ? `photo-${groupId}_${photoId}` : "";

  const chunks = splitVkText(text);
  const postIds = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const params = {
      owner_id: `-${groupId}`,
      message: chunks[i],
    };
    if (attachment) params.from_group = 1;
    if (i === 0 && attachment) params.attachments = attachment;
    const resp = await vkApi("wall.post", params, token);
    if (!resp?.post_id) throw new Error("VK wall.post: нет post_id в ответе");
    postIds.push(resp.post_id);
    if (i < chunks.length - 1) {
      await new Promise((r) => setTimeout(r, VK_SEND_PAUSE_MS));
    }
  }

  const postId = postIds[0];
  return {
    ok: Boolean(postId),
    post_id: postId,
    post_ids: postIds,
    url: postId ? `https://vk.com/wall-${groupId}_${postId}` : null,
    attachment: attachment || null,
  };
}

async function deleteWallPost(postId) {
  const id = Number(postId);
  if (!id) return { ok: false, reason: "нет post_id" };

  const { groupId, userToken } = getVkConfig();
  if (userToken && !groupId) throw new Error("Не задан VK_PRESS_GROUP_ID");
  const params = { post_id: id };
  if (userToken) params.owner_id = `-${groupId}`;
  const resp = await vkApi("wall.delete", params, userToken || undefined);
  return { ok: resp === 1 || resp === true };
}

module.exports = {
  postToWall,
  mirrorToWall,
  deleteWallPost,
  uploadWallPhoto,
  htmlToVkText,
  isVkPressEnabled,
  extractVkPhotoId,
};
