// Гейты рассылки ТН из МОДУСа (.env, конец файла).
// Флаг не задан/пусто = true (прод без новых ключей продолжает слать).
// true/1/yes/on — включено; иначе — выключено.
function tnSend(flag) {
  const v = process.env[`TN_SEND_${flag}`];
  if (v === undefined || v === null || String(v).trim() === "") return true;
  return ["1", "true", "yes", "on"].includes(String(v).trim().toLowerCase());
}

module.exports = { tnSend };
