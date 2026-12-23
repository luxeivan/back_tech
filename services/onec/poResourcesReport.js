// Уровень 2 дашборда (ПО) из отчёта 1С «РесурсыДляВыполненияАВР.Плоская» → Strapi tn-pos.
// Осн.ресурс/ОВБ по группам ПО; уровень 1 (филиал) считает resourceReport и НЕ трогается,
// уровень 3 (округа) из 1С не заполняется вовсе.
//
// Правила свода (юзер 21.12.2026, «гвоздями по указанию») живут в FILIAL_RULES —
// пофилиальный реестр: новое правило филиала = дописать запись, ядро не менять:
//   - «Строительно-монтажный участок» без Корня в Домодедовском → числами в «Подольское ПО»
//     (строкой не показывается);
//   - службы-корни / любые структуры без Корня (в т.ч. «служба механизации и транспорта»)
//     → считаются ТОЛЬКО на уровне 1, в уровень 2 не попадают: группа пишется в tn-pos
//     только при совпадении имени с реальной строкой tn-pos, иначе — skipped (L1-only);
//   - новые сироты впредь получают то же поведение автоматически;
//   - линки-фантомы (округ без tn_po) по L1_LINK_RULES получают числа уровня 1
//     соответствующего филиала — см. writePoTotalsToLinks.

const axios = require("axios");
require("dotenv").config();
const { getJwt } = require("../modus/strapi");
const {
  ORG_TO_STRAPI_FILIAL,
  OSN_RESOURCE_COLUMNS,
  OVB_COLUMN,
  normalizeOrgName,
  parseCellValue,
  pivotReportCells,
  fetchReportFromBase,
  getMsUntilNextSync,
} = require("./resourceReport");

const ZERO_GUID = "00000000-0000-0000-0000-000000000000";
const PO_COLLECTION = "tn-pos";
// Дашборд /dashboard-oo берёт ресурсы L2/L3 не из tn-pos, а из tn-po-okrug-links
// (operationalDistrictsPanel.utils.js: getPoResourceMapFromLinks перекрывает tn-pos),
// поэтому значения ПО дублируем в линки — иначе на дашборде остаются старые числа.
const LINKS_COLLECTION = "tn-po-okrug-links";

// --- Реестр правил по филиалам (orgKey = normalizeOrgName(Организация 1С)) ---
// foldIntoPo: значение узла с именем orphan → числа прибавляются к группе ПО
//             (только числа, строкой не показывается). Работает и для сирот, и для
//             узлов-родителей: в fold уходит всё поддерево узла, КРОМЕ детей,
//             резолвящихся в собственное ПО (ПУ → «X производственное отделение»
//             → свои ПО, fold'ом не съедаются);
// splitRows:  строки группы orphan растаскиваются по своим ПО по явной карте
//             map[canonName(Подразделение)] → into (строка группы = одна единица,
//             её осн/ОВБ прибавляются к целевому ПО); без совпадения в карте —
//             skipped (только L1);
// l1Only:     имена групп, которые НИКОГДА не пишутся в tn-pos, даже при совпадении
//             имени, — поддерево целиком считается только на уровне 1 (филиал).
// Будущие появления структур вне Корня в этих филиалах и в остальных НЕ требуют
// правок: сироты по умолчанию уходят в skipped (только L1).
// Правила филиалов с несколькими orgKey в 1С (один филиал — два+ написания
// «Организации»): общие объекты, чтобы правка для одного ключа действовала на все.
const OREHOVO_RULES = {
  l1Only: [
    "административно-хозяйственный отдел",
    "служба механизации и транспорта",
    "оперативно-диспетчерская служба",
    "служба учета электрической энергии",
    "служба технического обслуживания и ремонтов воздушных линий электропередачи",
    "служба по техническому обслуживанию и ремонту кабельных линий электропередачи и оборудования подстанций электрических сетей",
  ],
};
const SERGIEVO_RULES = {
  foldIntoPo: [
    { orphan: "служба учета электрической энергии", into: "сергиево посадское" },
    { orphan: "оперативно-диспетчерская служба", into: "сергиево посадское" },
  ],
  l1Only: [
    "строительно-монтажный участок",
    "служба механизации и транспорта",
  ],
};
const SHCHELKOVO_RULES = {
  foldIntoPo: [
    { orphan: "служба учета электрической энергии", into: "щелковское" },
    { orphan: "строительно-монтажный участок", into: "фрязинское" },
    { orphan: "мобильная бригада по обслуживанию систем отопления", into: "ногинское" },
  ],
  l1Only: ["служба механизации и транспорта"],
};

const FILIAL_RULES = {
  // Домодедовский — первые «гвозди» (21.12.2026).
  "домодедовские электрические сети": {
    foldIntoPo: [
      { orphan: "строительно-монтажный участок", into: "подольское" },
    ],
  },
  // Коломенский (21.12.2026): две службы → в Воскресенское ПО; четыре имени — только L1.
  "коломенские электрические сети": {
    foldIntoPo: [
      { orphan: "служба распределительных сетей напряжением 35 кв и выше", into: "воскресенское" },
      { orphan: "служба релейной защиты и автоматики", into: "воскресенское" },
    ],
    l1Only: [
      "строительно-монтажный участок",
      "служба учета электрической энергии",
      "служба механизации и транспорта",
      "производственно-техническая служба",
    ],
  },
  // Красногорский (21.12.2026): ОДС и СМУ → в Красногорское ПО.
  "красногорские электрические сети": {
    foldIntoPo: [
      { orphan: "оперативно-диспетчерская служба", into: "красногорское" },
      { orphan: "строительно-монтажный участок", into: "красногорское" },
    ],
  },
  // Мытищинский (22.12.2026): СМУ и ОДС → в Мытищинское ПО;
  // учет/мех/АХО — только L1 (у учета и мех есть УИНК-дети — уходят в L1 вместе с узлом).
  "мытищинские электрические сети": {
    foldIntoPo: [
      { orphan: "строительно-монтажный участок", into: "мытищинское" },
      { orphan: "оперативно-диспетчерская служба", into: "мытищинское" },
    ],
    l1Only: [
      "служба учета электрической энергии",
      "служба механизации и транспорта",
      "административно-хозяйственный отдел",
    ],
  },
  // Одинцовский (22.12.2026): наружное освещение и АВС → в Одинцовское ПО;
  // ОХО и служба изоляции → в Наро-Фоминское ПО; ПУ (свой узел 1) → в Голицынское ПО,
  // его ПО-дети (Краснознаменское/Голицынское производственные отделения) идут своим ходом;
  // СМУ/мех/учет — только L1.
  // ОДС (23.12.2026, Рита): 6 ОДГ растаскиваются по своим ПО (splitRows), из l1Only убрана.
  "одинцовские электрические сети": {
    foldIntoPo: [
      { orphan: "служба по эксплуатации и ремонту наружного освещения", into: "одинцовское" },
      { orphan: "аварийно-восстановительная служба", into: "одинцовское" },
      { orphan: "отдел хозяйственного обслуживания", into: "наро-фоминское" },
      { orphan: "служба изоляции и защиты от перенапряжений", into: "наро-фоминское" },
      { orphan: "голицынское производственное управление", into: "голицынское" },
    ],
    splitRows: [
      {
        orphan: "оперативно-диспетчерская служба",
        map: {
          "одинцовская оперативно диспетчерская группа": "одинцовское",
          "голицынская оперативно диспетчерская группа": "голицынское",
          "звенигородская оперативно диспетчерская группа": "звенигородское",
          "наро фоминская оперативно диспетчерская группа": "наро-фоминское",
          "рузская оперативно диспетчерская группа": "рузское",
          "краснознаменская оперативно диспетчерская группа": "краснознаменское",
        },
      },
    ],
    l1Only: [
      "строительно-монтажный участок",
      "служба механизации и транспорта",
      "служба учета электрической энергии",
    ],
  },
  // Орехово-Зуевский (22.12.2026): ПО в филиале нет — всё только на уровне филиала.
  // Дефолт сирот и так ведёт в L1; явный список — на случай будущих совпадений с tn-pos.
  // В дампе приходит orgKey с АО; второй ключ — на случай другого написания.
  "орехово-зуевский филиал": OREHOVO_RULES,
  "орехово-зуевский филиал ао \"мособлэнерго\"": OREHOVO_RULES,
  // Павлово-Посадский (22.12.2026): изоляция → Павлово-Посадское ПО;
  // СМУ и «Орехово-Зуевское производственное отделение» → Орехово-Зуевское ПО
  // (с детьми — они входят в то же ПО); ОДС/мех — только L1.
  "павлово-посадские электрические сети": {
    foldIntoPo: [
      { orphan: "служба изоляции и защиты от перенапряжений", into: "павлово-посадское" },
      { orphan: "строительно-монтажный участок", into: "орехово-зуевское" },
      { orphan: "орехово-зуевское производственное отделение", into: "орехово-зуевское" },
    ],
    l1Only: [
      "оперативно-диспетчерская служба",
      "служба механизации и транспорта",
    ],
  },
  // Раменский (22.12.2026): пять значений → Раменское ПО (мех — с детьми);
  // новые сироты по дефолту уходят только на L1.
  "раменские электрические сети": {
    foldIntoPo: [
      { orphan: "служба механизации и транспорта", into: "раменское" },
      { orphan: "строительно-монтажный участок", into: "раменское" },
      { orphan: "служба учета электрической энергии", into: "раменское" },
      { orphan: "служба изоляции и защиты от перенапряжений", into: "раменское" },
      { orphan: "оперативно-диспетчерская служба", into: "раменское" },
    ],
  },
  // Сергиево-Посадский (22.12.2026): учет и ОДС → Сергиево-Посадское ПО;
  // СМУ/мех — только L1. В дампе orgKey с пробелом после дефиса.
  "сергиево- посадские электрические сети": SERGIEVO_RULES,
  "сергиево-посадские электрические сети": SERGIEVO_RULES,
  // Щелковский (22.12.2026): учет → Щелковское ПО, СМУ → Фрязинское ПО,
  // мобильная бригада отопления → Ногинское ПО; мех — только L1.
  "щелковский филиал": SHCHELKOVO_RULES,
  "щелковский филиал ао \"мособлэнерго\"": SHCHELKOVO_RULES,
};

// Канон-ключи tn-pos, к которым тянется имя группы из 1С (варианты/опечатки в Strapi).
const PO_KEY_ALIASES = {
  "долгопрудненское": "долгопруднинское",
  "талдомский сетевой участок": "талдомский участок",
};

const log = (message, details) => {
  if (details === undefined) {
    console.error(`[onec-po-resources] ${message}`);
    return;
  }
  console.error(`[onec-po-resources] ${message}`, details);
};

// Канонизация имени для сопоставления «X производственное отделение» ↔ «X ПО».
// ЛОВУШКА: /\bпо\b/ НЕ работает с кириллицей (\b считает только [A-Za-z0-9_]) —
// «по» вырезаем фильтром слова после разбивки.
const canonName = (value) =>
  String(value || "")
    .toLocaleLowerCase("ru-RU")
    .replace(/ё/g, "е")
    .replace(/производственное отделение/g, " ")
    .replace(/[^а-яa-z0-9]+/g, " ")
    .split(" ")
    .filter((word) => word && word !== "по")
    .join(" ")
    .trim();

const isZeroGuid = (value) => !value || value === ZERO_GUID;

// --- Парсинг отчёта → плоские строки с именованными полями ---
const parseReportRows = (report) => {
  const { columnByIndex, rows } = pivotReportCells(report);
  const columnByTitle = new Map(
    [...columnByIndex.entries()].map(([index, title]) => [title, index]),
  );

  const requiredTitles = [
    "Организация",
    "Корень",
    "УИНК",
    "Подразделение",
    "УИНП",
    OVB_COLUMN,
    ...OSN_RESOURCE_COLUMNS,
  ];
  const missing = requiredTitles.filter((title) => !columnByTitle.has(title));
  if (missing.length) {
    throw new Error(`В шапке отчёта нет колонок: ${missing.join(", ")}`);
  }

  const parsed = [];
  rows.forEach((cells) => {
    const org = String(cells.get(columnByTitle.get("Организация")) || "").trim();
    if (!org) return;
    const orgKey = normalizeOrgName(org);
    if (!ORG_TO_STRAPI_FILIAL[orgKey]) return;

    let osn = 0;
    OSN_RESOURCE_COLUMNS.forEach((title) => {
      osn += parseCellValue(cells.get(columnByTitle.get(title)));
    });

    parsed.push({
      org,
      orgKey,
      koren: String(cells.get(columnByTitle.get("Корень")) || "").trim(),
      uink: String(cells.get(columnByTitle.get("УИНК")) || "").trim(),
      uinp: String(cells.get(columnByTitle.get("УИНП")) || "").trim(),
      name: String(cells.get(columnByTitle.get("Подразделение")) || "").trim(),
      osn,
      ovb: parseCellValue(cells.get(columnByTitle.get(OVB_COLUMN))),
    });
  });
  return parsed;
};

// --- Группировка: родитель по УИНП==УИНК ребёнка; иначе синтетическая группа по Корню ---
const buildGroups = (rows) => {
  const byUinp = new Map();
  rows.forEach((row) => {
    if (!isZeroGuid(row.uinp) && !byUinp.has(row.uinp)) byUinp.set(row.uinp, row);
  });

  const parentOf = (row) => {
    if (isZeroGuid(row.uink)) return null;
    const parent = byUinp.get(row.uink);
    return parent && parent !== row && parent.orgKey === row.orgKey ? parent : null;
  };

  const topAncestor = (row) => {
    let current = row;
    let guard = 0;
    for (;;) {
      const parent = parentOf(current);
      if (!parent || guard++ > 50) return current;
      current = parent;
    }
  };

  const childrenByParent = new Map();
  rows.forEach((row) => {
    const parent = parentOf(row);
    if (!parent) return;
    if (!childrenByParent.has(parent)) childrenByParent.set(parent, []);
    childrenByParent.get(parent).push(row);
  });

  const groups = new Map();
  rows.forEach((row) => {
    const ancestor = topAncestor(row);
    const key = ancestor.koren
      ? `K:${row.orgKey}:${ancestor.koren}`
      : `P:${row.orgKey}:${ancestor.uinp || ancestor.name}`;
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        orgKey: row.orgKey,
        anchor: ancestor,
        name: ancestor.koren || ancestor.name,
        rows: [],
      });
    }
    groups.get(key).rows.push(row);
  });

  return { groups: [...groups.values()], childrenByParent };
};

const collectSubtree = (root, childrenByParent) => {
  const out = [];
  const walk = (node) => {
    out.push(node);
    (childrenByParent.get(node) || []).forEach(walk);
  };
  walk(root);
  return out;
};

const groupTotals = (rows) =>
  rows.reduce(
    (acc, row) => ({ osn: acc.osn + row.osn, ovb: acc.ovb + row.ovb }),
    { osn: 0, ovb: 0 },
  );

// --- Расчёт итогов уровня 2 (чистая функция; knownPoKeys — canon-ключи реальных tn-pos) ---
const computePoTotals = (reports, { knownPoKeys } = {}) => {
  const rows = reports.flatMap(parseReportRows);
  const { groups, childrenByParent } = buildGroups(rows);

  const byPoKey = new Map(); // canonKey tn-pos → { osn, ovb, sources[] }
  const skipped = [];
  const folds = [];
  const pendingFolds = [];

  const addToPo = (poKey, totals, source, orgKey) => {
    const current = byPoKey.get(poKey) || { osn: 0, ovb: 0, sources: [] };
    if (current.sources.length && !current.sources.some((s) => s.startsWith(`${orgKey} /`))) {
      log(`ПО-ключ «${poKey}» получен из двух филиалов — суммирую`, source);
    }
    current.osn += totals.osn;
    current.ovb += totals.ovb;
    current.sources.push(source);
    byPoKey.set(poKey, current);
  };

  const resolvePoKey = (groupName) => {
    const canon = canonName(groupName);
    if (!canon) return null;
    const key = PO_KEY_ALIASES[canon] || canon;
    if (knownPoKeys && !knownPoKeys.has(key)) return null;
    return key;
  };

  const isL1Only = (orgKey, name) =>
    (FILIAL_RULES[orgKey]?.l1Only || []).some(
      (item) => canonName(item) === canonName(name),
    );

  const evalGroup = (group) => {
    const anchor = group.anchor;
    const totals = groupTotals(group.rows);
    const children = childrenByParent.get(anchor) || [];
    const isLoneOrphan = !anchor.koren && children.length === 0;

    // Fold-правило филиала (любой узел с именем из списка, не только сирота):
    // во fold уходит всё поддерево узла, кроме детей с собственным ПО —
    // такие дети резолвятся отдельно и не съедаются fold'ом (ПУ-дети).
    const rules = FILIAL_RULES[group.orgKey];
    const fold = (rules?.foldIntoPo || []).find(
      (item) => canonName(item.orphan) === canonName(group.name),
    );
    if (fold) {
      const foldTotals = { osn: totals.osn, ovb: totals.ovb };
      const ownPoChildren = [];
      children.forEach((child) => {
        if (resolvePoKey(child.name || child.koren)) {
          const childTotals = groupTotals(collectSubtree(child, childrenByParent));
          foldTotals.osn -= childTotals.osn;
          foldTotals.ovb -= childTotals.ovb;
          ownPoChildren.push(child);
        }
      });
      const targetKey = resolvePoKey(fold.into);
      if (targetKey) {
        folds.push({
          orgKey: group.orgKey,
          orphan: group.name,
          into: fold.into,
          osn: foldTotals.osn,
          ovb: foldTotals.ovb,
        });
        pendingFolds.push({
          targetKey,
          totals: foldTotals,
          orgKey: group.orgKey,
          source: `${group.orgKey} / ${group.name} (fold→${fold.into})`,
        });
      } else {
        skipped.push({
          orgKey: group.orgKey,
          name: group.name,
          reason: `fold-цель «${fold.into}» не найдена`,
          ...foldTotals,
        });
      }
      ownPoChildren.forEach((child) => {
        evalGroup({
          key: `child:${child.uinp}`,
          orgKey: group.orgKey,
          anchor: child,
          // у детей узла-родителя Корень = имя родителя, резолвить по Подразделению
          name: child.name || child.koren,
          rows: collectSubtree(child, childrenByParent),
        });
      });
      return;
    }

    // splitRows: каждая строка группы идёт в своё ПО по явной карте (без совпадения — L1).
    const split = (rules?.splitRows || []).find(
      (item) => canonName(item.orphan) === canonName(group.name),
    );
    if (split) {
      group.rows.forEach((row) => {
        const into = split.map[canonName(row.name)];
        const targetKey = into && resolvePoKey(into);
        if (targetKey) {
          addToPo(
            targetKey,
            { osn: row.osn, ovb: row.ovb },
            `${group.orgKey} / ${row.name} (split→${into})`,
            group.orgKey,
          );
          return;
        }
        skipped.push({
          orgKey: group.orgKey,
          name: row.name,
          reason: into
            ? `splitRows: цель «${into}» не найдена → только L1`
            : "splitRows: нет карты для строки → только L1",
          osn: row.osn,
          ovb: row.ovb,
        });
      });
      return;
    }

    // Сирота (пустой Корень, без детей): L1-only или дефолт «только L1».
    if (isLoneOrphan) {
      if (isL1Only(group.orgKey, group.name)) {
        skipped.push({
          orgKey: group.orgKey,
          name: group.name,
          reason: "l1Only-правило филиала → только L1",
          ...totals,
        });
        return;
      }
      skipped.push({
        orgKey: group.orgKey,
        name: group.name,
        reason: "сирота без Корня → только L1",
        ...totals,
      });
      return;
    }

    // Явный запрет филиала (даже при совпадении имени с tn-pos) — поддерево целиком.
    if (isL1Only(group.orgKey, group.name)) {
      skipped.push({
        orgKey: group.orgKey,
        name: group.name,
        reason: "l1Only-правило филиала → только L1",
        ...totals,
      });
      return;
    }

    const poKey = resolvePoKey(group.name);
    if (poKey) {
      addToPo(poKey, totals, `${group.orgKey} / ${group.name}`, group.orgKey);
      return;
    }

    // Имя группы не совпало с tn-pos (службы-корни, ПУ без fold-правила и т.п.):
    // родитель-сирота с детьми → пробуем детей как отдельные единицы
    // (ПУ → его ПО-дети); детские подразделения при несовпадении — L1-only.
    if (children.length > 0) {
      if (anchor.osn || anchor.ovb) {
        skipped.push({
          orgKey: group.orgKey,
          name: group.name,
          reason: "имя узла не совпало с tn-pos → только L1 (свое значение узла)",
          osn: anchor.osn,
          ovb: anchor.ovb,
        });
      }
      children.forEach((child) => {
        evalGroup({
          key: `child:${child.uinp}`,
          orgKey: group.orgKey,
          anchor: child,
          // у детей ПУ-родителя Корень = имя ПУ, резолвить надо по Подразделению
          name: child.name || child.koren,
          rows: collectSubtree(child, childrenByParent),
        });
      });
      return;
    }

    skipped.push({
      orgKey: group.orgKey,
      name: group.name,
      reason: "нет строки tn-pos → только L1",
      ...totals,
    });
  };

  groups.forEach(evalGroup);

  // Fold-правила: значение узла → целевая группа ПО (только числа, строки нет).
  pendingFolds.forEach((fold) => {
    let target = byPoKey.get(fold.targetKey);
    if (!target) {
      // Целевой ПО-группы среди строк отчёта нет (fold сам её и порождал —
      // напр. «Орехово-Зуевское производственное отделение»): создаём запись,
      // ключ уже проверен resolvePoKey по tn-pos.
      target = { osn: 0, ovb: 0, sources: [] };
      byPoKey.set(fold.targetKey, target);
    }
    target.osn += fold.totals.osn;
    target.ovb += fold.totals.ovb;
    target.sources.push(fold.source);
  });

  const poWrites = [...byPoKey.entries()]
    .map(([poKey, value]) => ({
      poKey,
      mainResource: value.osn,
      ovb: value.ovb,
      sources: value.sources,
    }))
    .sort((a, b) => a.poKey.localeCompare(b.poKey, "ru"));

  return { poWrites, skipped, folds, rowCount: rows.length };
};

// --- Strapi: чтение tn-pos и PUT изменений ---
const buildTnPosIndex = async (jwt, baseUrl) => {
  const response = await axios.get(`${baseUrl}/api/${PO_COLLECTION}`, {
    headers: { Authorization: `Bearer ${jwt}` },
    params: {
      "pagination[pageSize]": 100,
      "fields[0]": "name",
      "fields[1]": "documentId",
      "fields[2]": "osn_resours",
      "fields[3]": "ovb",
    },
    timeout: 30000,
  });

  const rows = Array.isArray(response?.data?.data) ? response.data.data : [];
  const index = new Map();
  rows.forEach((row) => {
    const name = String(row?.name || "");
    if (name.includes("/")) return; // комбо-строки («A ПО/Б ПО/В ПО») не трогаем
    const key = canonName(name);
    if (!key) return;
    if (index.has(key)) {
      log(`Дубль canon-ключа tn-pos «${key}» (${name}) — оставляю первый`);
      return;
    }
    index.set(key, row);
  });
  return index;
};

const toNumberString = (value) => String(Math.round(Number(value) || 0));

const writePoTotalsToStrapi = async (poWrites, tnPosIndex, jwt) => {
  const updated = [];
  const unchanged = [];
  const unmatched = [];
  const failed = [];

  const baseUrl = String(process.env.URL_STRAPI || "").replace(/\/$/, "");

  for (const write of poWrites) {
    const row = tnPosIndex.get(write.poKey);
    if (!row?.documentId) {
      unmatched.push({ poKey: write.poKey, reason: "нет строки tn-pos" });
      continue;
    }

    const nextOsn = toNumberString(write.mainResource);
    const nextOvb = toNumberString(write.ovb);
    if (
      String(row.osn_resours ?? "").trim() === nextOsn &&
      String(row.ovb ?? "").trim() === nextOvb
    ) {
      unchanged.push({ name: row.name, osn_resours: nextOsn, ovb: nextOvb });
      continue;
    }

    try {
      await axios.put(
        `${baseUrl}/api/${PO_COLLECTION}/${row.documentId}`,
        { data: { osn_resours: nextOsn, ovb: nextOvb } },
        { headers: { Authorization: `Bearer ${jwt}` }, timeout: 30000 },
      );
      updated.push({
        name: row.name,
        osn_resours: nextOsn,
        ovb: nextOvb,
        previous: { osn_resours: row.osn_resours, ovb: row.ovb },
        sources: write.sources,
      });
    } catch (error) {
      failed.push({ name: row.name, error: error?.response?.data || error?.message });
      log(`Strapi PUT tn-pos ${row.name}: ошибка`, error?.message);
    }
  }

  return { updated, unchanged, unmatched, failed };
};

// --- Дубликация значений ПО в tn-po-okrug-links (источник дашборда L2/L3) ---
const relationFirst = (relation) => {
  if (!relation) return null;
  if (Array.isArray(relation)) return relation[0] || null;
  if (relation.data) {
    return relation.data.attributes
      ? { ...relation.data.attributes, id: relation.data.id }
      : relation.data;
  }
  return relation;
};

// canon-ключ ПО → все его линки (чистая функция, тестируется на выгрузке).
const buildLinksByPoIndex = (linkRows) => {
  const byPo = new Map();
  (Array.isArray(linkRows) ? linkRows : []).forEach((link) => {
    const po = relationFirst(link?.tn_po);
    const name = String(po?.name || "");
    if (!name || name.includes("/")) return;
    const key = canonName(name);
    if (!key) return;
    if (!byPo.has(key)) byPo.set(key, []);
    byPo.get(key).push(link);
  });
  return byPo;
};

const fetchLinkRows = async (jwt, baseUrl) => {
  const rows = [];
  let page = 1;
  let pageCount = 1;
  do {
    const { data } = await axios.get(`${baseUrl}/api/${LINKS_COLLECTION}`, {
      headers: { Authorization: `Bearer ${jwt}` },
      params: {
        "fields[0]": "osn_resours",
        "fields[1]": "ovb",
        "populate[tn_po][fields][0]": "name",
        "populate[tn_okrug][fields][0]": "name",
        "pagination[page]": page,
        "pagination[pageSize]": 100,
      },
      timeout: 30000,
    });
    rows.push(...(Array.isArray(data?.data) ? data.data : []));
    pageCount = Number(data?.meta?.pagination?.pageCount || 1);
    page += 1;
  } while (page <= pageCount);
  return rows;
};

// Линки-фантомы: округ без привязанного tn_po (ПО удалено/не существует).
// Дашборд подставляет имя ПО из округа и берёт числа из линка — без правила
// там остаются замороженные значения (октябрьские 24/7 у «Орехово-Зуево»).
// Правило: каждый синк писать в такой линк значения уровня 1 (филиала).
// okrug — canonName имени округа; применяется только к линкам без tn_po.
const L1_LINK_RULES = [
  { okrug: "орехово зуево", filial: "Орехово-Зуевский филиал" },
];

const writePoTotalsToLinks = async (poWrites, jwt, baseUrl, filialTotals = new Map()) => {
  const updated = [];
  const unchanged = [];
  const withoutLinks = [];
  const failed = [];
  const l1Links = { updated: [], unchanged: [], failed: [] };

  const linkRows = await fetchLinkRows(jwt, baseUrl);
  const byPo = buildLinksByPoIndex(linkRows);

  for (const write of poWrites) {
    const links = byPo.get(write.poKey) || [];
    if (!links.length) {
      // Без линков дашборд откатывается на tn-pos — там значения уже есть, это не ошибка.
      withoutLinks.push(write.poKey);
      continue;
    }

    const nextOsn = toNumberString(write.mainResource);
    const nextOvb = toNumberString(write.ovb);

    for (const link of links) {
      if (!link?.documentId) continue;
      if (
        String(link.osn_resours ?? "").trim() === nextOsn &&
        String(link.ovb ?? "").trim() === nextOvb
      ) {
        unchanged.push({ poKey: write.poKey, documentId: link.documentId });
        continue;
      }
      try {
        await axios.put(
          `${baseUrl}/api/${LINKS_COLLECTION}/${link.documentId}`,
          { data: { osn_resours: nextOsn, ovb: nextOvb } },
          { headers: { Authorization: `Bearer ${jwt}` }, timeout: 30000 },
        );
        updated.push({
          poKey: write.poKey,
          documentId: link.documentId,
          osn_resours: nextOsn,
          ovb: nextOvb,
          previous: { osn_resours: link.osn_resours, ovb: link.ovb },
        });
      } catch (error) {
        failed.push({
          poKey: write.poKey,
          documentId: link.documentId,
          error: error?.response?.data || error?.message,
        });
        log(`Strapi PUT ${LINKS_COLLECTION} ${write.poKey}: ошибка`, error?.message);
      }
    }
  }

  // Линки-фантомы по L1_LINK_RULES: значения = итог филиала из тех же отчётов.
  for (const rule of L1_LINK_RULES) {
    const totals = filialTotals.get(rule.filial);
    if (!totals) {
      l1Links.failed.push({ okrug: rule.okrug, error: `нет данных филиала «${rule.filial}»` });
      continue;
    }
    const targets = linkRows.filter((link) => {
      if (relationFirst(link?.tn_po)) return false; // с привязанным ПО — обычная логика
      const okrug = relationFirst(link?.tn_okrug);
      const name = String(okrug?.name || okrug?.source_name || "");
      return canonName(name) === rule.okrug;
    });
    const nextOsn = toNumberString(totals.osn);
    const nextOvb = toNumberString(totals.ovb);
    for (const link of targets) {
      if (!link?.documentId) continue;
      if (
        String(link.osn_resours ?? "").trim() === nextOsn &&
        String(link.ovb ?? "").trim() === nextOvb
      ) {
        l1Links.unchanged.push({ okrug: rule.okrug, documentId: link.documentId });
        continue;
      }
      try {
        await axios.put(
          `${baseUrl}/api/${LINKS_COLLECTION}/${link.documentId}`,
          { data: { osn_resours: nextOsn, ovb: nextOvb } },
          { headers: { Authorization: `Bearer ${jwt}` }, timeout: 30000 },
        );
        l1Links.updated.push({
          okrug: rule.okrug,
          filial: rule.filial,
          documentId: link.documentId,
          osn_resours: nextOsn,
          ovb: nextOvb,
          previous: { osn_resours: link.osn_resours, ovb: link.ovb },
        });
      } catch (error) {
        l1Links.failed.push({
          okrug: rule.okrug,
          documentId: link.documentId,
          error: error?.response?.data || error?.message,
        });
        log(`Strapi PUT ${LINKS_COLLECTION} (L1-линк ${rule.okrug}): ошибка`, error?.message);
      }
    }
  }

  return { updated, unchanged, withoutLinks, failed, l1Links, total: linkRows.length };
};

// --- Синхронизация (обе базы ЗУП → расчёт → Strapi) ---
let poSyncInFlight = null;
let lastPoResult = null;

const fetchAllReports = async () => {
  const login = process.env.SERVER_1C_LOGIN || "obmen_dashbord_tn";
  const password = process.env.SERVER_1C_PASSWORD || "";
  const bases = [
    { name: "ЗУП1", url: process.env.SERVER_1C_ZUP1_URL },
    { name: "ЗУП2", url: process.env.SERVER_1C_ZUP2_URL },
  ];

  const reports = [];
  const baseResults = [];
  for (const base of bases) {
    if (!base.url) {
      log(`${base.name}: URL не задан — пропускаю`);
      baseResults.push({ base: base.name, ok: false, error: "URL не задан" });
      continue;
    }
    try {
      const report = await fetchReportFromBase({ url: base.url, login, password });
      reports.push(report);
      baseResults.push({
        base: base.name,
        ok: true,
        rows: Number(report?.КоличествоСтрок || 0),
        generatedAt: report?.ДатаФормирования || null,
      });
      log(`${base.name}: ok, строк=${report?.КоличествоСтрок}`);
    } catch (error) {
      const message =
        error?.response?.data?.slice?.(0, 200) || error?.message || "unknown error";
      log(`${base.name}: ошибка — ${message}`);
      baseResults.push({ base: base.name, ok: false, error: message });
    }
  }

  if (!reports.length) {
    const detail = baseResults
      .map((item) => `${item.base}: ${item.error || "нет данных"}`)
      .join("; ");
    throw new Error(`Нет данных ни из одной базы 1С. ${detail}`);
  }
  return { reports, baseResults };
};

const syncPoResourcesFrom1C = async ({ reason = "manual" } = {}) => {
  if (poSyncInFlight) {
    log(`Синхронизация ПО уже идёт, подключаюсь (${reason})`);
    return poSyncInFlight;
  }

  poSyncInFlight = (async () => {
    const startedAt = Date.now();
    log(`Старт синхронизации ПО, причина: ${reason}`);

    const jwt = await getJwt();
    if (!jwt) throw new Error("Не удалось получить JWT Strapi");
    const baseUrl = String(process.env.URL_STRAPI || "").replace(/\/$/, "");
    if (!baseUrl) throw new Error("URL_STRAPI не задан");

    const tnPosIndex = await buildTnPosIndex(jwt, baseUrl);
    const knownPoKeys = new Set(tnPosIndex.keys());

    const { reports, baseResults } = await fetchAllReports();
    const { poWrites, skipped, folds } = computePoTotals(reports, { knownPoKeys });
    const writeResult = await writePoTotalsToStrapi(poWrites, tnPosIndex, jwt);

    // Итоги уровней 1 по филиалам (из тех же отчётов) — для линков-фантомов.
    const filialTotals = new Map();
    reports.flatMap(parseReportRows).forEach((row) => {
      const filial = ORG_TO_STRAPI_FILIAL[row.orgKey];
      if (!filial) return;
      const current = filialTotals.get(filial) || { osn: 0, ovb: 0 };
      current.osn += row.osn;
      current.ovb += row.ovb;
      filialTotals.set(filial, current);
    });

    const linksResult = await writePoTotalsToLinks(poWrites, jwt, baseUrl, filialTotals);

    lastPoResult = {
      ok:
        writeResult.failed.length === 0 &&
        writeResult.unmatched.length === 0 &&
        linksResult.failed.length === 0 &&
        linksResult.l1Links.failed.length === 0,
      reason,
      calculatedAt: new Date().toISOString(),
      ms: Date.now() - startedAt,
      bases: baseResults,
      computed: poWrites.length,
      folds,
      skipped,
      strapi: writeResult,
      links: linksResult,
      l1Links: linksResult.l1Links,
    };

    log(
      `Готово: ПО-групп=${poWrites.length}, tn-pos обновлено=${writeResult.updated.length}, линков обновлено=${linksResult.updated.length}, L1-линков обновлено=${linksResult.l1Links.updated.length}, линков без ПО=${linksResult.withoutLinks.length}, ошибок=${writeResult.failed.length + linksResult.failed.length + linksResult.l1Links.failed.length}, fold=${folds.length}, skipped=${skipped.length}, ${lastPoResult.ms} мс`,
    );
    return lastPoResult;
  })();

  try {
    return await poSyncInFlight;
  } finally {
    poSyncInFlight = null;
  }
};

const getLastPoSyncResult = () => lastPoResult;

// --- Планировщик: те же окна, что и L1 (09/11/13 МСК) ---
let poRefreshTimer = null;

const scheduleNextPoSync = () => {
  const delayMs = getMsUntilNextSync();
  poRefreshTimer = setTimeout(() => {
    syncPoResourcesFrom1C({ reason: "schedule" })
      .catch((error) => log("Ошибка плановой синхронизации ПО", error?.message))
      .finally(scheduleNextPoSync);
  }, delayMs);
};

const startPoResourcesScheduler = () => {
  if (poRefreshTimer) return;
  log("Планировщик ресурсов ПО 1С: окна 09/11/13 МСК (плюс один прогон при старте)");
  syncPoResourcesFrom1C({ reason: "startup" }).catch((error) =>
    log("Ошибка стартовой синхронизации ПО", error?.message),
  );
  scheduleNextPoSync();
};

module.exports = {
  FILIAL_RULES,
  PO_KEY_ALIASES,
  canonName,
  parseReportRows,
  computePoTotals,
  buildLinksByPoIndex,
  syncPoResourcesFrom1C,
  getLastPoSyncResult,
  startPoResourcesScheduler,
};
