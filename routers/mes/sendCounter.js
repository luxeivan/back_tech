// Счётчик отправок в СУВК по каждой ТН (ТЗ АИ-15/АИ-16):
// id_registry_ext = <VIOLATION_GUID_STR>_<n>, n растёт при каждой повторной отправке.
const fs = require("fs");
const path = require("path");

const FILE = path.join(__dirname, "../../data/mesSendCounter.json");

function load() {
  try {
    return JSON.parse(fs.readFileSync(FILE, "utf8"));
  } catch (_) {
    return {};
  }
}

function peekSeq(externalId) {
  const key = String(externalId || "mosoblenergo");
  return (Number(load()[key]) || 0) + 1;
}

function nextSeq(externalId) {
  const key = String(externalId || "mosoblenergo");
  const db = load();
  const n = (Number(db[key]) || 0) + 1;
  db[key] = n;
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(db, null, 2));
  } catch (e) {
    console.warn("[МосЭнергоСбыт] не удалось сохранить счётчик отправок:", e?.message);
  }
  return n;
}

module.exports = { nextSeq, peekSeq };
