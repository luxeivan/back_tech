// Smoke-тест расчёта уровня 2 (ПО) из отчёта 1С: фикстуры дампа → computePoTotals.
// Запуск: node services/onec/_smoke.poResources.test.js (без сети, без Strapi).
// Фикстуры: ONEC_FIXTURE_DIR (default /tmp/onec_cmp) + ONEC_FIXTURE_TAG (default 1221),
// файлы onec_ZUP1_<tag>.json / onec_ZUP2_<tag>.json — дампы из /tmp/onec_cmp/tree.js.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { computePoTotals, canonName, FILIAL_RULES } = require("./poResourcesReport");

const FIX_DIR = process.env.ONEC_FIXTURE_DIR || "/tmp/onec_cmp";
const TAG = process.env.ONEC_FIXTURE_TAG || "1221";

const fixturePaths = ["ZUP1", "ZUP2"]
  .map((base) => path.join(FIX_DIR, `onec_${base}_${TAG}.json`))
  .filter((p) => fs.existsSync(p));

assert.ok(
  fixturePaths.length > 0,
  `нет фикстур в ${FIX_DIR} (onec_ZUP*_${TAG}.json) — задайте ONEC_FIXTURE_DIR/TAG`,
);

const reports = fixturePaths.map((p) => JSON.parse(fs.readFileSync(p, "utf8")));

// Реальные canon-ключи tn-pos (40 чистых ПО; 2 комбо-строки «A/Б/В» не участвуют).
const EXPECTED = {
  дзержинское: [28, 26],
  домодедовское: [24, 11],
  подольское: [63, 14], // 48 ПО + 15 fold «Строительно-монтажный участок»
  чеховское: [15, 7],
  воскресенское: [48, 14],
  каширское: [43, 18],
  коломенское: [49, 11],
  луховицкое: [40, 12],
  серпуховское: [50, 23],
  ступинское: [17, 7],
  долгопруднинское: [15, 5], // алиас «долгопрудненское»
  истринское: [42, 26],
  клинское: [38, 21],
  красногорское: [37, 19],
  химкинское: [40, 12],
  королевское: [8, 0],
  мытищинское: [28, 0],
  пушкинское: [21, 0],
  звенигородское: [17, 0],
  "наро фоминское": [28, 0],
  одинцовское: [35, 0],
  рузское: [11, 0],
  голицынское: [27, 0], // ПУ-родитель (1) остаётся в L1, пишутся только ПО-дети
  краснознаменское: [9, 0],
  "павлово посадское": [37, 16],
  шатурское: [39, 16],
  электростальское: [25, 5],
  егорьевское: [38, 10],
  "орехово зуевское": [39, 16],
  люберецкое: [43, 11],
  раменское: [27, 13],
  гжельское: [24, 10],
  ильинское: [26, 19],
  дубненское: [17, 20],
  "сергиево посадское": [27, 21],
  "талдомский участок": [5, 11], // алиас «талдомский сетевой участок»
  балашихинское: [76, 15],
  ногинское: [29, 15],
  фрязинское: [37, 28],
  щелковское: [42, 10],
};

const knownPoKeys = new Set(Object.keys(EXPECTED));
const { poWrites, skipped, folds, rowCount } = computePoTotals(reports, { knownPoKeys });

assert.strictEqual(rowCount, 276, `строк в дампе 21.12 = 276, получено ${rowCount}`);
assert.strictEqual(
  poWrites.length,
  Object.keys(EXPECTED).length,
  `ПО-групп=${Object.keys(EXPECTED).length}, получено ${poWrites.length}: ${poWrites.map((w) => w.poKey).join(", ")}`,
);

const byKey = new Map(poWrites.map((w) => [w.poKey, w]));
for (const [key, [osn, ovb]] of Object.entries(EXPECTED)) {
  const write = byKey.get(key);
  assert.ok(write, `нет ПО-группы «${key}»`);
  assert.strictEqual(write.mainResource, osn, `осн «${key}»: ждали ${osn}, получили ${write.mainResource}`);
  assert.strictEqual(write.ovb, ovb, `ОВБ «${key}»: ждали ${ovb}, получили ${write.ovb}`);
}

// Fold-правило Домодедовского: сирота СМУ → только числа в «Подольское ПО».
assert.strictEqual(folds.length, 1, `fold должен быть ровно один, получено ${folds.length}`);
assert.strictEqual(canonName(folds[0].orphan), "строительно монтажный участок");
assert.strictEqual(canonName(folds[0].into), "подольское");
assert.strictEqual(folds[0].osn, 15);

// Сирота СМУ не должна уйти в skipped как L1-only (она свёрнута в ПО).
const smuSkipped = skipped.filter(
  (s) => canonName(s.name) === "строительно монтажный участок" && s.orgKey === "домодедовские электрические сети",
);
assert.strictEqual(smuSkipped.length, 0, "сирота СМУ Домодедовского не должна быть в skipped");

// Служба мех. Домодедовского — только L1.
const mechSkipped = skipped.filter(
  (s) =>
    s.orgKey === "домодедовские электрические сети" &&
    canonName(s.name) === "служба механизации и транспорта",
);
assert.strictEqual(mechSkipped.length, 1, "служба мех. Домодедовского должна быть в skipped (L1-only)");
assert.strictEqual(mechSkipped[0].osn, 54);

// Ни одна запись не должна называться службой/сиротой.
poWrites.forEach((w) => {
  assert.ok(!w.poKey.includes("служба"), `служба не должна писаться в tn-pos: ${w.poKey}`);
  assert.ok(!w.poKey.includes("строительно монтажный"), `СМУ не должна писаться строкой: ${w.poKey}`);
});

// Другие филиалы: их сироты СМУ остаются в skipped (правило только для Домодедовского).
const otherSmu = skipped.filter(
  (s) => canonName(s.name) === "строительно монтажный участок" && s.orgKey !== "домодедовские электрические сети",
);
assert.ok(otherSmu.length >= 5, `чужие СМУ-сироты должны остаться в skipped, найдено ${otherSmu.length}`);

// Реестр правил на месте (точка расширения для следующих филиалов).
assert.ok(FILIAL_RULES["домодедовские электрические сети"]);

console.log("poResources smoke: ALL OK");
console.log(`  ПО-групп: ${poWrites.length}, skipped: ${skipped.length}, folds: ${folds.length}`);
console.log(`  подольское (с fold): ${byKey.get("подольское").mainResource}/${byKey.get("подольское").ovb}`);
