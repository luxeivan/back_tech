// Гейты рассылки ТН из МОДУСа (.env, конец файла).
// tnSend(phase, channel):
//   phase  — "POST" (создание) | "PUT" (обновление/закрытие)
//   channel — MAX_OO | MAX_I | MAX_PRESS | BOT | VK | EDDS | MES
// Ключ env: TN_<phase>_<channel>, напр. TN_POST_MAX_OO, TN_PUT_EDDS.
// Флаг не задан/пусто = true (прод без новых ключей продолжает слать).
// true/1/yes/on — включено; иначе — выключено.
function tnSend(phase, channel) {
  const p = String(phase || "").trim().toUpperCase();
  const c = String(channel || "").trim().toUpperCase();
  if (p !== "POST" && p !== "PUT") {
    throw new Error(`tnSend: phase должна быть POST|PUT, получено "${phase}"`);
  }
  const v = process.env[`TN_${p}_${c}`];
  if (v === undefined || v === null || String(v).trim() === "") return true;
  return ["1", "true", "yes", "on"].includes(String(v).trim().toLowerCase());
}

module.exports = { tnSend };
