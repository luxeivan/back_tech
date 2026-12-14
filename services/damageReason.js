// Причина аварии из нового поля DAMAGE_DESCRIPTION (диспетчеры МОДУСа).
// Пусто / "null" / "—" → значение по умолчанию (ТЗ 14.12.2026, задача из Битрикса).
const DEFAULT_DAMAGE_REASON = "Электропробой";

function resolveDamageReason(...sources) {
  for (const s of sources) {
    if (s === undefined || s === null) continue;
    const v = String(s).trim();
    if (!v || v === "—" || v.toLowerCase() === "null") continue;
    return v;
  }
  return DEFAULT_DAMAGE_REASON;
}

module.exports = { DEFAULT_DAMAGE_REASON, resolveDamageReason };
