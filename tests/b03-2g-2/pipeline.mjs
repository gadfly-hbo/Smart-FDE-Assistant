// B03-2G-2（09B-2）· 场景 C 实件接入编排（验收侧，不随插件分发）。
// 把 08B 的实际原料经唯一转换入口形成事实，经 08C 当地裁决选择与适用性检查，再交给 09B-1 唯一精算，
// 同一会话内由报告与问答两个入口消费同一实际返回。本模块只做顺序、门控、按请求∩许可的访问/披露限制与按裁决投影，
// 不清洗、不裁决、不计算金额、不读预期、不读 08D/08E。
// 顺序：请求形状与许可同核（撤权必须被会话观察到；未获准或请求无效均不读原料与规则，且惰性取值）
//   → 按请求门店限制原料行访问（外店行不进清洗/按 id 冲突合并，避免外店改号/重号冲突污染已准门店）
//   → 08B transformC1Facts → 事实 scope 与请求一致门控
//   → 按请求∩许可日期范围投影事实与上游 issues（复用 09B-1 scopeFactsForRequest，保留合法跨日归因）
//   → 事实 pending 门控 → 08C 裁决（仅作用域内事实）→ 整批停止不算
//   → 核 basis → 按裁决 computable 投影 → 09B-1 唯一精算（同一 session 内、冻结前叠加 08C 裁决限制计划）
//   → verifySharedConsumption + 裁决限制可见性核验。
import { transformC1Facts } from "../b03-2b/c1/transform-facts.mjs";
import { resolveApplicableRule, selectRule, RuleError } from "../b03-2c/c/local-rules.mjs";
import {
  COMPUTE_VERSION,
  ComputeError,
  canonical,
  isIsoDate,
  isPlainObject,
  scopeFactsForRequest,
  sha256Hex,
  validateRequest,
} from "../b03-2g-1/lab/compute.mjs";
import { CONSUMPTION_OVERLAY, authorizationCheck, createComputeSession } from "../b03-2g-1/lab/session.mjs";
import { runReport } from "../b03-2g-1/lab/report.mjs";
import { runAsk } from "../b03-2g-1/lab/ask.mjs";
import { verifySharedConsumption } from "../b03-2g-1/lab/verify-shared.mjs";

export const PIPELINE_VERSION = "b03-2g-2-c1-pipeline-v1";
export const ENTRY_POINTS = Object.freeze({
  facts: "tests/b03-2b/c1/transform-facts.mjs#transformC1Facts",
  rules: "tests/b03-2c/c/local-rules.mjs#resolveApplicableRule",
  session: "tests/b03-2g-1/lab/session.mjs#createComputeSession",
  report: "tests/b03-2g-1/lab/report.mjs#runReport",
  ask: "tests/b03-2g-1/lab/ask.mjs#runAsk",
  verify: "tests/b03-2g-1/lab/verify-shared.mjs#verifySharedConsumption",
  compute: `tests/b03-2g-1/lab/compute.mjs#${COMPUTE_VERSION}`,
});

function emptyEntry(kind, status, code, message) {
  const base = {
    kind,
    status,
    code,
    message,
    teachingScope: "synthetic-acceptance-sample",
    callId: null,
    computeDigest: null,
  };
  return kind === "report" ? { ...base, rows: null, normalized: null, html: null } : { ...base, rows: null, answer: null };
}

function issueCodes(issues) {
  return Array.isArray(issues) ? issues.map((issue) => (isPlainObject(issue) ? issue.code : String(issue))) : [];
}

function decisionSummary(decision) {
  return {
    ok: decision.ok,
    status: decision.status,
    ruleVersion: decision.ruleVersion,
    ruleStatus: decision.ruleStatus,
    factVersion: decision.factVersion,
    basis: decision.basis,
    effective: decision.effective,
    computable: { net: [...decision.computable.net], returnDisplay: [...decision.computable.returnDisplay] },
    stopped: decision.stopped.map((item) => ({
      scope: item.scope,
      code: item.code,
      ...(item.column ? { column: item.column } : {}),
      eventIds: [...item.eventIds],
      ...(item.candidates ? { candidates: item.candidates } : {}),
    })),
    issueCodes: issueCodes(decision.issues),
    limited: decision.limited,
    batchStopped: decision.batchStopped,
    displayComplete: decision.displayComplete,
  };
}

function factSummary(facts) {
  return {
    status: facts.status,
    scope: facts.scope,
    batch: facts.batch,
    factVersion: facts.factVersion,
    currency: facts.currency,
    eventCount: Array.isArray(facts.events) ? facts.events.length : null,
    eventIds: Array.isArray(facts.events) ? facts.events.map((event) => event.id) : [],
    reconciliation: isPlainObject(facts.reconciliation) ? { ...facts.reconciliation } : null,
    issueCodes: issueCodes(facts.issues),
    complete: isPlainObject(facts.reconciliation) ? facts.reconciliation.complete === true : null,
  };
}

function visibleHtmlText(html) {
  return typeof html === "string" ? html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "") : "";
}

function isProvableStore(value) {
  return typeof value === "string" && value.length > 0 && value === value.trim();
}

/**
 * 与 08B transformC1Facts 的 resolveDate 同口径：ISO 本身，或 dateMapping 映射到合法 ISO 日期。
 * 缺失、空串、未映射或映射目标非 ISO 均不可证日期。
 */
function resolveRawDateForScope(rawRow, rawInput) {
  if (!isPlainObject(rawRow)) return { provable: false };
  const value = rawRow.date;
  if (value === null || value === undefined || value === "") return { provable: false };
  if (isIsoDate(value)) return { provable: true, date: value };
  const mapping = isPlainObject(rawInput) && isPlainObject(rawInput.dateMapping) ? rawInput.dateMapping : null;
  if (mapping && Object.prototype.hasOwnProperty.call(mapping, value) && isIsoDate(mapping[value])) {
    return { provable: true, date: mapping[value] };
  }
  return { provable: false };
}

/** 与 09B-1 scopeFactsForRequest 的期间投影同口径（可证 ISO 日期前提）：请求日，或 crossDay 下获准事件日期内的退货。 */
function isPeriodInScope(date, rowType, request, ruleCandidate, authorization) {
  if (!Array.isArray(request.dates)) return false;
  if (request.dates.includes(date)) return true;
  const crossDay = isPlainObject(ruleCandidate) && ruleCandidate.returnBasis === "originalSaleDate";
  const authDates = isPlainObject(authorization) && Array.isArray(authorization.dates) ? authorization.dates : null;
  if (crossDay && rowType === "return") return authDates ? authDates.includes(date) : true;
  return false;
}

/**
 * 冲突与修订合并前的访问/披露边界：按可证实际门店、解析后日期及请求∩许可先限域。
 * - 可证明外店或可证在获准期间外的行：不进 08B 清洗/同号冲突/修订合并，避免跨日同号或高修订改写已准净额；
 * - 可证明在本请求范围内的行：保留交 08B 唯一转换与合并（含合法 dateMapping 与获准跨日退货）；
 * - 门店/日期归属不明或非对象行：08B 在同 id 分组前已隔离，仅进入受控隔离并只输出脱敏诊断，不进入冲突/修订合并。
 */
function filterRawRowsForScope(rows, request, ruleCandidate, authorization, rawInput) {
  if (!Array.isArray(rows)) return rows;
  const reqStores = new Set(request.stores);
  return rows.filter((row) => {
    if (!isPlainObject(row)) return true;
    if (!isProvableStore(row.store)) return true;
    if (!reqStores.has(row.store)) return false;
    const resolved = resolveRawDateForScope(row, rawInput);
    if (!resolved.provable) return true;
    return isPeriodInScope(resolved.date, row.type, request, ruleCandidate, authorization);
  });
}

function resolveScopeDateLocal(value, rawInput) {
  if (typeof value !== "string" || value.length === 0) return null;
  if (isIsoDate(value)) return value;
  const mapping = isPlainObject(rawInput) && isPlainObject(rawInput.dateMapping) ? rawInput.dateMapping : null;
  if (mapping && Object.prototype.hasOwnProperty.call(mapping, value) && isIsoDate(mapping[value])) return mapping[value];
  return null;
}

/** 与 08B planSupplement 的范围/包字段解析同口径，仅用于判定“旧批是否真会被替代”，不复制合并或清洗。 */
function replacementPlanParams(rawInput) {
  const rawScope =
    rawInput.replacementScope ??
    rawInput.replaceScope ??
    rawInput.replacesScope ??
    rawInput.replacementRange ??
    rawInput.replaceRange ??
    (isPlainObject(rawInput.replaces) ? rawInput.replaces : undefined);
  let datesInput = null;
  let fromInput = null;
  let toInput = null;
  let newPackagesInput = null;
  let replacesPackagesInput = null;
  if (Array.isArray(rawScope)) datesInput = rawScope;
  else if (typeof rawScope === "string") datesInput = [rawScope];
  else if (rawScope && typeof rawScope === "object") {
    if (Array.isArray(rawScope.dates)) datesInput = rawScope.dates;
    fromInput = rawScope.from ?? rawScope.dateFrom ?? rawScope.start ?? null;
    toInput = rawScope.to ?? rawScope.dateTo ?? rawScope.end ?? null;
    newPackagesInput = rawScope.packages ?? (rawScope.package !== undefined ? [rawScope.package] : null);
    replacesPackagesInput = rawScope.replacesPackages ?? (rawScope.replacesPackage !== undefined ? [rawScope.replacesPackage] : null);
  }
  datesInput ??= Array.isArray(rawInput.replacementDates) ? rawInput.replacementDates : Array.isArray(rawInput.replacesDates) ? rawInput.replacesDates : null;
  newPackagesInput ??= rawInput.replacementPackage !== undefined ? [rawInput.replacementPackage] : null;
  let dates = null;
  let dateBounds = null;
  let invalidScope = false;
  if (datesInput !== null) {
    const resolved = datesInput.map((d) => resolveScopeDateLocal(d, rawInput));
    if (resolved.length === 0 || resolved.some((d) => d === null)) invalidScope = true;
    else dates = new Set(resolved);
  }
  if (fromInput !== null || toInput !== null) {
    const f = resolveScopeDateLocal(fromInput, rawInput);
    const t = resolveScopeDateLocal(toInput, rawInput);
    if (!f || !t || f > t) invalidScope = true;
    else dateBounds = { from: f, to: t };
  }
  const newPackages = Array.isArray(newPackagesInput) && newPackagesInput.length > 0 ? new Set(newPackagesInput) : null;
  const replacesPackages = Array.isArray(replacesPackagesInput) && replacesPackagesInput.length > 0 ? new Set(replacesPackagesInput) : null;
  return { dates, dateBounds, newPackages, replacesPackages, invalidScope, hasDateScope: dates !== null || dateBounds !== null };
}

/** 统一构建限域后的转换输入：所有可能参与合并/替代的集合使用同一门店、映射日期与请求∩许可口径。 */
function scopeRawCollectionsForMerge(rawInput, request, ruleCandidate, authorization) {
  const filterList = (list) => filterRawRowsForScope(list, request, ruleCandidate, authorization, rawInput);
  const rawForTransform = { ...rawInput, rows: filterList(rawInput.rows) };
  for (const key of ["newRows", "baseRows", "priorRows"]) {
    if (Array.isArray(rawInput[key])) rawForTransform[key] = filterList(rawInput[key]);
  }
  const pool = [];
  for (const key of ["rows", "newRows", "baseRows", "priorRows"]) {
    const arr = rawForTransform[key];
    if (!Array.isArray(arr)) continue;
    for (const row of arr) if (!pool.includes(row)) pool.push(row);
  }
  const originalRows = [];
  for (const key of ["rows", "newRows", "baseRows", "priorRows"]) {
    if (Array.isArray(rawInput[key])) originalRows.push(...rawInput[key]);
  }
  return { rawForTransform, pool, originalRows };
}

/**
 * full-replacement 防“伪已核空替代/伪包到齐”门控：
 * - 仅当新批原本非空、限域后变空且限域后旧批确有行落入声明替代范围时，才受控停止（避免筛除被当成已核空替代清掉已准旧批）；
 * - 混合包隐式 “补包” 约定若其行全部被限域排除，08B 按过滤后包标签重算会漏掉未到包判定，受控停止而非当作已核替代；
 * - 原本就显式给出 newRows: [] 的已核空替代、范围外旧批不被替代、显式包名未到齐由 08B 原生 limited 表达的情形均不拦截。
 */
function checkReplacementScopeBeforeTransform(rawInput, rawForTransform) {
  if (!isPlainObject(rawInput) || rawInput.supplementNature !== "full-replacement" || !Array.isArray(rawInput.rows)) return null;
  const params = replacementPlanParams(rawInput);
  const priorSourceRaw = Array.isArray(rawInput.baseRows) ? rawInput.baseRows : Array.isArray(rawInput.priorRows) ? rawInput.priorRows : null;
  const explicitNew = Array.isArray(rawInput.newRows);
  if (priorSourceRaw !== null || explicitNew) {
    const origNewBatch = explicitNew ? rawInput.newRows : rawInput.rows;
    const filteredNewBatch = explicitNew ? rawForTransform.newRows : rawForTransform.rows;
    const filteredPriorAll =
      priorSourceRaw !== null
        ? Array.isArray(rawInput.baseRows)
          ? rawForTransform.baseRows
          : rawForTransform.priorRows
        : rawForTransform.rows;
    const inDateScope = (d) => (params.dates ? params.dates.has(d) : false) || (params.dateBounds ? d >= params.dateBounds.from && d <= params.dateBounds.to : false);
    const scopeValidForPrior = !params.invalidScope && (params.hasDateScope || params.replacesPackages !== null);
    const replacesSomeFilteredPrior =
      scopeValidForPrior &&
      Array.isArray(filteredPriorAll) &&
      filteredPriorAll.some((row) => {
        if (!isPlainObject(row)) return false;
        const rowPkgMatch = params.replacesPackages ? params.replacesPackages.has(row.package) : true;
        if (params.hasDateScope) {
          const resolved = resolveRawDateForScope(row, rawInput);
          return rowPkgMatch && resolved.provable && inDateScope(resolved.date);
        }
        return rowPkgMatch;
      });
    if (Array.isArray(origNewBatch) && origNewBatch.length > 0 && Array.isArray(filteredNewBatch) && filteredNewBatch.length === 0 && replacesSomeFilteredPrior) {
      return {
        code: "REPLACEMENT_SCOPE_UNVERIFIED",
        message: "整段替代新批在获准范围内无可确认行，而旧批仍有行落入声明替代范围；不能将筛除后的空集当作已核空替代，已受控停止且未计算",
      };
    }
    return null;
  }
  if (!params.newPackages) {
    const pkgLabels = new Set(rawInput.rows.map((r) => (isPlainObject(r) && typeof r.package === "string" ? r.package : null)).filter((p) => p !== null));
    if (pkgLabels.size > 1 && pkgLabels.has("补包")) {
      const received = new Set((Array.isArray(rawForTransform.rows) ? rawForTransform.rows : []).map((r) => (isPlainObject(r) ? r.package : undefined)));
      if (!received.has("补包")) {
        return {
          code: "REPLACEMENT_PACKAGE_NOT_RECEIVED",
          message: "混合包约定的补包在获准门店与日期范围内未收到可确认行，已受控停止；未排除原行、未按空替代处理",
        };
      }
    }
  }
  return null;
}

/**
 * 日期/期间披露范围：复用 09B-1 scopeFactsForRequest 的投影语义（请求门店、请求日期，
 * 以及 originalSaleDate 规则下获准事件日期内可归因的跨日退货），并对 08B 的 issues 同步限域：
 * 范围外问题与冲突候选不回显也不触发已准结果限用；归属不明行的上游隔离问题只保留无明细代码。
 */
function scopeFactsForDisclosure(fullFacts, rawRowsFiltered, supplementNature, request, ruleCandidate, authorization, rawInput, rowPool = rawRowsFiltered, originalRows = null) {
  const scopedEvents = scopeFactsForRequest(fullFacts, request, ruleCandidate, authorization).events;
  const reqDates = new Set(request.dates);
  const crossDay = isPlainObject(ruleCandidate) && ruleCandidate.returnBasis === "originalSaleDate";
  const reliableIndex = supplementNature !== "full-replacement";
  const pool = Array.isArray(rowPool) ? rowPool : [];
  const rowInPeriodScope = (row) => {
    if (!isPlainObject(row) || !isProvableStore(row.store)) return false;
    const resolved = resolveRawDateForScope(row, rawInput);
    if (!resolved.provable) return false;
    return isPeriodInScope(resolved.date, row.type, request, ruleCandidate, authorization);
  };
  const isUnprovableRow = (row) => !isPlainObject(row) || !isProvableStore(row.store) || !resolveRawDateForScope(row, rawInput).provable;
  const rowOfRef = (ref) => {
    if (!isPlainObject(ref)) return null;
    if (reliableIndex && Number.isInteger(ref.index) && ref.index >= 0 && ref.index < rawRowsFiltered.length) {
      const candidate = rawRowsFiltered[ref.index];
      if (!isPlainObject(candidate)) return candidate;
      if (ref.id === null || ref.id === undefined || candidate.id === ref.id) return candidate;
    }
    // full-replacement 的 ref.index 指向 08B pipelineRows 而非 input.rows；引用按 id/package/显式 lineNo 在限域行池核对，绝不按 id 取首行猜归属。
    let matches = pool.filter((row) => {
      if (!isPlainObject(row)) return false;
      const rowId = row.id === undefined ? null : row.id;
      const refId = ref.id === undefined ? null : ref.id;
      return rowId === refId && (row.package ?? null) === (ref.package ?? null);
    });
    if (matches.length > 1 && typeof ref.lineNo === "number") {
      const byLine = matches.filter((row) => row.lineNo === ref.lineNo);
      if (byLine.length > 0) matches = byLine;
    }
    if (matches.length === 0) return null;
    const first = matches[0];
    const sameClass = matches.every((row) => rowInPeriodScope(row) === rowInPeriodScope(first) && isUnprovableRow(row) === isUnprovableRow(first));
    return sameClass ? first : null;
  };
  const scopedEventIds = new Set(scopedEvents.map((event) => event.id));
  // 期间裁剪若剔除了原销售日落入请求日期的跨日退货（发生日在获准期间外），不能把剩余子集当作完整展示：
  // 标记受影响门店的展示限用（不回显被剔除事件的 ID/日期/金额），与 09B-1 RETURN_ATTRIBUTION_SCOPE_LIMITED 同口径。
  const attributionStores = new Set();
  if (crossDay) {
    for (const event of Array.isArray(fullFacts.events) ? fullFacts.events : []) {
      if (!isPlainObject(event) || event.type !== "return" || scopedEventIds.has(event.id)) continue;
      if (!reqStoresHas(request, event.store)) continue;
      if (event.originalSaleDate === null || reqDates.has(event.originalSaleDate)) attributionStores.add(event.store);
    }
    // 前置限域在 08B 合并前排除了许可事件日之外的行；其中原销售日指向请求日期（或缺失）的退货，
    // 即使发生日超出 rule.effectiveTo 导致 computeDailyNet 的 coversAttributionWindow 判为覆盖，也仍说明展示可能不完整。
    // 此处只读取门店/类型/日期/原销售日归属字段，不读取或回显被排除行的 ID 与金额，不影响已准金额与未准金额摘要。
    const keptRows = new Set(pool);
    const rawRows = Array.isArray(originalRows) ? originalRows : isPlainObject(rawInput) && Array.isArray(rawInput.rows) ? rawInput.rows : [];
    for (const row of rawRows) {
      if (!isPlainObject(row) || !isProvableStore(row.store) || !reqStoresHas(request, row.store)) continue;
      if (keptRows.has(row)) continue;
      const resolved = resolveRawDateForScope(row, rawInput);
      if (!resolved.provable || row.type !== "return") continue;
      if (row.originalSaleDate === null || reqDates.has(row.originalSaleDate)) attributionStores.add(row.store);
    }
  }
  const issues = [];
  for (const issue of Array.isArray(fullFacts.issues) ? fullFacts.issues : []) {
    if (!isPlainObject(issue)) {
      issues.push(issue);
      continue;
    }
    // 批次级问题（无 ref 且无 id，如 SOURCE_NOT_CONFIRMED / SUPPLEMENT_NATURE_UNVERIFIED）保留。
    if (!issue.ref && !Object.prototype.hasOwnProperty.call(issue, "id")) {
      issues.push({ ...issue });
      continue;
    }
    if (issue.code === "SAME_REVISION_CONFLICT" && Array.isArray(issue.candidates)) {
      const kept = issue.candidates.filter((candidate) => {
        const ev = isPlainObject(candidate) && isPlainObject(candidate.event) ? candidate.event : null;
        if (ev && isProvableStore(ev.store) && isIsoDate(ev.date)) {
          return reqStoresHas(request, ev.store) && isPeriodInScope(ev.date, ev.type, request, ruleCandidate, authorization);
        }
        const row = rowOfRef(candidate && candidate.ref);
        return row !== null && rowInPeriodScope(row);
      });
      if (kept.length > 0) issues.push({ ...issue, candidates: kept.map((c) => structuredClone(c)) });
      continue;
    }
    const row = rowOfRef(issue.ref);
    if (row !== null && row !== undefined) {
      if (!isPlainObject(row) || !isProvableStore(row.store) || !resolveRawDateForScope(row, rawInput).provable) {
        issues.push({ code: issue.code, redacted: true });
      } else if (rowInPeriodScope(row)) {
        issues.push({ ...issue });
      }
      continue;
    }
    if (typeof issue.id === "string" && scopedEventIds.has(issue.id)) issues.push({ ...issue });
    else if (issue.ref) issues.push({ code: issue.code, redacted: true });
  }
  const narrowed =
    scopedEvents.length !== (Array.isArray(fullFacts.events) ? fullFacts.events.length : 0) ||
    issues.length !== (Array.isArray(fullFacts.issues) ? fullFacts.issues.length : 0);
  const status = fullFacts.status === "pending" ? "pending" : issues.length > 0 ? "limited" : "ok";
  return {
    facts: {
      ...fullFacts,
      events: scopedEvents.map((event) => ({ ...event })),
      issues,
      status,
      reconciliation: narrowed ? null : isPlainObject(fullFacts.reconciliation) ? { ...fullFacts.reconciliation } : null,
    },
    attributionStores: [...attributionStores],
  };
}

function reqStoresHas(request, store) {
  return typeof store === "string" && Array.isArray(request.stores) && request.stores.includes(store);
}

function attributionLimitations(stores, requestDates) {
  return stores.map((store) => ({
    code: "RETURN_ATTRIBUTION_SCOPE_LIMITED",
    store,
    dates: [...requestDates],
    message: "退货跨日归因的事件日期超出获准范围，相关展示限用留空，不以局部值冒充完整",
  }));
}

const DAY_MS = 86_400_000;
function coversWindowTo(date, effectiveTo, authDates) {
  const start = Date.parse(`${date}T00:00:00Z`);
  const end = Date.parse(`${effectiveTo}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
  for (let t = start; t <= end; t += DAY_MS) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (!authDates.has(d)) return false;
  }
  return true;
}

/**
 * attributionStores 中哪些门店 computeDailyNet 无法原生把全部请求行标为 incomplete：
 * 09B-1 原生 incomplete 仅来自 scopeLimited（authDates 覆盖窗口不完整）或 unlinked（退货原销售日为 null）。
 * 对原生已覆盖的窄许可情形继续 limited 保留净额；原生覆盖不了（如需扩围到更晚发生日）则交由上层受控停止，不伪造或事后改冻结行。
 */
function attributionStoresWithoutNativeIncomplete(attributionStores, computeEvents, request, rule, authorization) {
  if (!Array.isArray(attributionStores) || attributionStores.length === 0) return [];
  const authDates = isPlainObject(authorization) && Array.isArray(authorization.dates) ? new Set(authorization.dates) : null;
  return attributionStores.filter((store) => {
    if (rule.returnBasis !== "originalSaleDate") return true;
    const unlinked = computeEvents.some((e) => e.store === store && e.type === "return" && e.originalSaleDate === null);
    if (unlinked) return false;
    if (authDates === null) return true;
    return !request.dates.every((date) => !coversWindowTo(date, rule.effectiveTo, authDates));
  });
}

function selectRuleForScoping(rules, scope, ruleVersion, asOf) {
  try {
    const selected = selectRule(rules, { scope, ruleVersion, asOf });
    return selected && selected.rule ? selected.rule : null;
  } catch {
    return null;
  }
}

/** 由 08C 裁决停止项生成限制条目：代码、影响范围、受影响事件与原因。 */
function decisionLimitations(decision) {
  const groups = new Map();
  for (const item of decision.stopped) {
    const key = `${item.code}\u0000${item.scope}\u0000${item.column ?? ""}`;
    if (!groups.has(key)) {
      groups.set(key, { code: item.code, level: item.scope, column: item.column ?? null, ids: [], reason: item.message ?? item.code });
    }
    const group = groups.get(key);
    for (const id of item.eventIds ?? []) {
      if (!group.ids.includes(id)) group.ids.push(id);
    }
  }
  return [...groups.values()].map((g) => ({
    code: g.code,
    scope: g.level,
    ...(g.column ? { column: g.column } : {}),
    affectedEventIds: [...g.ids],
    message:
      `${g.level === "column" ? `列 ${g.column ?? "returnDisplay"} 受限` : g.level === "row" ? "行越窗停算" : "裁决受限"}` +
      `：影响 ${g.ids.length} 个范围内事件（${g.ids.join("、")}）；${g.reason}；净额按裁决可算部分保留，结果不得当作全量`,
  }));
}

/**
 * 由本次 08C 裁决构造自包含覆盖计划（纯 JSON 字段，供 compute 当次调用使用，不跨调用闭包保存状态）。
 */
function buildOverlayPlan(decision, attributionStores, requestDates, allScopedEvents) {
  if ((!decision || !decision.limited) && attributionStores.length === 0) return null;
  const incompleteStores = new Set(attributionStores);
  const eventStore = new Map((Array.isArray(allScopedEvents) ? allScopedEvents : []).map((e) => [e.id, e.store]));
  for (const item of (decision && decision.stopped) || []) {
    if (item.scope === "column" && (item.column === "returnDisplay" || !item.column)) {
      for (const id of item.eventIds ?? []) {
        if (eventStore.has(id)) incompleteStores.add(eventStore.get(id));
      }
    }
  }
  return {
    decision: decision && decision.limited ? decision : null,
    attributionStores: [...attributionStores],
    requestDates: [...requestDates],
    incompleteStores: [...incompleteStores],
  };
}

/**
 * 纯函数结果覆盖：只依赖当次 plan 与同一 session 自身 compute 的结果 base，不读闭包可变状态。
 * - 追加裁决限制码/范围/原因；status 置 limited；
 * - 列级退货展示受限或归因期间未覆盖的门店：展示置 incomplete 留空，净额列原样保留（局部可用）；
 * - 重算 computeDigest 使摘要对应真实结果；无 plan 时不附加覆盖，冻结结果与纯 computeDailyNet 完全一致。
 */
function applyOverlayPlanToResult(base, plan) {
  if (!base || !plan) return base;
  const existing = base.limitations ?? [];
  const extra = (plan.decision ? decisionLimitations(plan.decision) : []).filter((item) => !existing.some((l) => l.code === item.code));
  for (const item of attributionLimitations(plan.attributionStores, plan.requestDates)) {
    if (!existing.some((l) => l.code === item.code && (l.store === item.store || !l.store))) extra.push(item);
  }
  const columnStores = new Set(plan.incompleteStores);
  const rows = base.rows.map((row) =>
    columnStores.has(row.store) ? { ...row, returnDisplayMinor: null, returnDisplayState: "incomplete" } : { ...row },
  );
  const next = {
    ...base,
    status: "limited",
    rows,
    limitations: [...(base.limitations ?? []), ...extra],
  };
  const { computeDigest: _omit, ...rest } = next;
  next.computeDigest = sha256Hex(JSON.stringify(canonical(rest)));
  return next;
}

function formatFrozenLimitationText(item) {
  if (!isPlainObject(item)) return String(item);
  const message = item.message ?? item.code;
  const subject = [];
  if (typeof item.store === "string" && item.store.length > 0) subject.push(`${item.store}店`);
  if (Array.isArray(item.eventIds) && item.eventIds.length > 0) subject.push(`事件 ${item.eventIds.join("、")}`);
  if (Array.isArray(item.dates) && item.dates.length > 0) subject.push(`日期 ${item.dates.join("、")}`);
  return subject.length > 0 ? `${item.code}：${subject.join("，")}；${message}` : `${item.code}：${message}`;
}

function formatDecisionStopText(item) {
  const message = item.message ?? item.code;
  const level =
    item.scope === "column" ? `列 ${item.column ?? "returnDisplay"} 受限` : item.scope === "row" ? "行受限" : `范围 ${item.scope ?? "rule"} 受限`;
  return `${item.code}：${level}；${message}`;
}

/**
 * 可见限制文本只整理一次，不改动冻结返回：
 * - 裁决停止按 decision.stopped 原项展示（每项对应一个范围内事件，message 自带事件 ID），保留同码不同事件各自的原因与 ID，
 *   不再同时展示冻结结果中按 code/scope/column 聚合的决策限制副本；
 * - 其余冻结限制逐项保留（不按 code 去重），列出其门店、事件 ID 或日期对象信息；
 * - 末尾只追加一次计数与总体必要说明，不重抄代码、原因或事件清单。
 */
function limitationDisplayBlock(limitations, decision) {
  const nativeTexts = (Array.isArray(limitations) ? limitations : [])
    .filter((item) => !isPlainObject(item) || !(typeof item.scope === "string" && Array.isArray(item.affectedEventIds)))
    .map(formatFrozenLimitationText);
  const stops = decision && Array.isArray(decision.stopped) ? decision.stopped : [];
  const texts = [...nativeTexts, ...stops.map(formatDecisionStopText)];
  if (stops.length > 0) {
    texts.push(`共 ${stops.length} 项裁决停算未进入或仅部分进入计算，可算净额按裁决保留，结果不得当作全量`);
  }
  return { label: stops.length > 0 ? "适用裁决限制" : "限制说明", texts };
}

function applyOverlayToAskAnswer(answer, limitations, decision) {
  if (typeof answer !== "string") return answer;
  const { label, texts } = limitationDisplayBlock(limitations, decision);
  if (texts.length === 0) return answer;
  const lines = answer.split("\n");
  // runAsk 原生的末行限制与上面同源；替换为同一组逐项说明，避免限制段叠限制段。
  if (lines.at(-1) && /^(?:限制|适用裁决限制|限制说明)：/.test(lines.at(-1))) lines.pop();
  lines.push(`${label}：${texts.join("；")}`);
  return lines.join("\n");
}

/**
 * 同一冻结返回的可见限制说明同步：rows/excluded/computeBasis/limitations 保持 normalizeForRender(fr) 原值，
 * 10A 只把 normalized.scope 渲染进可见 meta（limitations 仅进 script JSON），故在 scope 末尾以单一格式列出一次可读原因与对象。
 * 重渲染仍走同一 render；同源核验继续按冻结返回逐列核对表格。
 */
function applyOverlayToExternalReport(normalized, limitations, decision, render, ruleVersion) {
  const next = { ...normalized, status: "limited", limitations: [...(normalized.limitations ?? [])] };
  const statusText = "受限（limited）";
  const baseScope = typeof next.scope === "string" ? next.scope : "";
  const withStatus = baseScope.includes("状态：")
    ? baseScope.replace(/状态：[^｜]*/, `状态：${statusText}`)
    : `规则版本：${ruleVersion ?? ""}｜状态：${statusText}`;
  const { label, texts } = limitationDisplayBlock(limitations, decision);
  next.scope = texts.length > 0 ? `${withStatus}｜${label}：${texts.join("；")}` : withStatus;
  return typeof render === "function" ? { normalized: next, html: render(next) } : { normalized: next, html: null };
}

function visibleDecisionProblems(entries, decision, attributionStores, renderAvailable) {
  const problems = [];
  const codes = [
    ...new Set([
      ...(decision ? decision.stopped.map((item) => item.code) : []),
      ...(attributionStores.length > 0 ? ["RETURN_ATTRIBUTION_SCOPE_LIMITED"] : []),
    ]),
  ];
  const needLimited = Boolean(decision && decision.limited) || attributionStores.length > 0;
  for (const entry of Object.values(entries)) {
    if (!entry || (entry.status !== "ok" && entry.status !== "limited")) continue;
    if (needLimited) {
      if (entry.status !== "limited") problems.push(`${entry.kind} 裁决 limited 但入口 status 非 limited`);
      if (entry.kind === "report" && entry.normalized && entry.normalized.status !== "limited") {
        problems.push("报告 normalized.status 不是 limited");
      }
    }
    if (entry.kind === "report" && renderAvailable && typeof entry.html === "string") {
      const text = visibleHtmlText(entry.html);
      if (needLimited && !text.includes("受限（limited）")) problems.push("报告可见 HTML 未显示受限状态");
      for (const code of codes) {
        if (!text.includes(code)) problems.push(`报告可见 HTML 缺少裁决限制码 ${code}`);
      }
    }
    if (entry.kind === "ask" && typeof entry.answer === "string") {
      for (const code of codes) {
        if (!entry.answer.includes(code)) problems.push(`问答可见文本缺少裁决限制码 ${code}`);
      }
    }
  }
  return problems;
}

export function runC1Pipeline(input = {}) {
  const options = isPlainObject(input) ? input : {};
  // 只先取请求、许可与纯标量选项；raw/rules 在请求与许可门控通过后惰性读取（防 getter 提前读取原料）。
  const request = options.request;
  const authorization = options.authorization;
  const ruleVersion = options.ruleVersion ?? null;
  const asOf = options.asOf ?? null;
  const render = typeof options.render === "function" ? options.render : null;
  const question = options.question ?? null;
  const expectedCalls = options.expectedCalls;
  const kinds =
    options.consumers === "report" || options.consumers === "ask"
      ? [options.consumers]
      : Array.isArray(options.consumers) && options.consumers.length > 0
        ? [...new Set(options.consumers.filter((k) => k === "report" || k === "ask"))]
        : ["report", "ask"];

  const callerSession = options.session ?? null;
  // 全程唯一会话：调用方传入则用调用方会话，否则自建一个默认精算会话；覆盖计划经 CONSUMPTION_OVERLAY 在该会话内冻结前生效，
  // 绝不另建桥接会话、不替换 result.session、不转发凭据。
  const session = callerSession ?? createComputeSession();
  const result = {
    pipelineVersion: PIPELINE_VERSION,
    entryPoints: ENTRY_POINTS,
    ruleVersionRequested: ruleVersion,
    asOf,
    consumers: kinds,
    entries: {},
    facts: null,
    decision: null,
    rule: null,
    computeFacts: null,
    verification: null,
    session,
  };
  const put = (output) => {
    result.entries[output.kind] = output;
    return output;
  };
  const finishStopped = (code, message, stage, extra = {}) => {
    for (const kind of kinds) {
      put({
        ...emptyEntry(kind, "stopped", code, message),
        provenance: {
          pipelineVersion: PIPELINE_VERSION,
          stage,
          entryPoints: ENTRY_POINTS,
          rawTouched: stage !== "request" && stage !== "authorization",
          ...extra,
        },
      });
    }
    return result;
  };
  const finishError = (err, stage, extra = {}) => {
    const code = err instanceof ComputeError || err instanceof RuleError ? err.code : "PIPELINE_INPUT_INVALID";
    const message = err && typeof err.message === "string" ? err.message : "编排输入无效";
    for (const kind of kinds) {
      put({
        ...emptyEntry(kind, "error", code, message),
        provenance: {
          pipelineVersion: PIPELINE_VERSION,
          stage,
          entryPoints: ENTRY_POINTS,
          rawTouched: false,
          rulesTouched: false,
          ...extra,
        },
      });
    }
    return result;
  };

  // 1. 请求形状与许可同核：两者均不读原料/规则。撤权优先走会话观察（即使请求无效或无合法消费端）。
  let requestError = null;
  try {
    validateRequest(request);
  } catch (err) {
    requestError = err;
  }
  let preliminary;
  try {
    preliminary = authorizationCheck(authorization, request);
  } catch {
    preliminary = { ok: false, code: "AUTHORIZATION_INVALID" };
  }
  if (!preliminary.ok) {
    if (kinds.length === 0) {
      try {
        session.consume({ facts: undefined, rule: undefined, request, authorization, consumer: "report" });
      } catch {
        // 仅触发会话撤权观察；不生成消费输出。
      }
      return result;
    }
    for (const kind of kinds) {
      const consumed =
        kind === "report"
          ? runReport({ session, facts: undefined, rule: undefined, request, authorization, render: null })
          : runAsk({ session, facts: undefined, rule: undefined, request, authorization, question });
      put({
        ...consumed,
        provenance: {
          pipelineVersion: PIPELINE_VERSION,
          stage: "authorization",
          entryPoints: ENTRY_POINTS,
          rawTouched: false,
          rulesTouched: false,
          ruleVersionRequested: ruleVersion,
          asOf,
        },
      });
    }
    return result;
  }
  if (requestError) {
    return finishError(requestError, "request");
  }

  // 2. 门控通过后才读取原料与规则。原料先按可证门店、解析日期与请求∩许可限域（在冲突/修订合并前），再由 08B 唯一转换。
  const rawInput = options.raw;
  const rulesInput = options.rules;
  const rawScope = isPlainObject(rawInput) ? (rawInput.scope ?? "C") : "C";
  const ruleCandidate = selectRuleForScoping(rulesInput, rawScope, ruleVersion, asOf);
  const scopedRaw = isPlainObject(rawInput)
    ? scopeRawCollectionsForMerge(rawInput, request, ruleCandidate, authorization)
    : { rawForTransform: rawInput, pool: [], originalRows: [] };
  const rawForTransform = scopedRaw.rawForTransform;
  if (isPlainObject(rawInput)) {
    const replacementBlock = checkReplacementScopeBeforeTransform(rawInput, rawForTransform);
    if (replacementBlock) {
      return finishStopped(replacementBlock.code, replacementBlock.message, "facts", { rawTouched: true, rulesTouched: true });
    }
  }
  let facts;
  try {
    facts = transformC1Facts(rawForTransform);
  } catch (err) {
    return finishError(new ComputeError("RAW_INPUT_INVALID", `原料无法转换：${err instanceof Error ? err.message : String(err)}`), "facts", {
      rawTouched: true,
      rulesTouched: false,
    });
  }
  if (!isPlainObject(facts) || facts.scope !== request.scope) {
    return finishStopped("SCOPE_MISMATCH", "事实范围与请求范围不一致，不按默认成功", "facts", { rawTouched: true, rulesTouched: false });
  }
  const scopedBundle = scopeFactsForDisclosure(
    facts,
    Array.isArray(rawForTransform?.rows) ? rawForTransform.rows : [],
    isPlainObject(rawInput) ? rawInput.supplementNature : undefined,
    request,
    ruleCandidate,
    authorization,
    rawInput,
    scopedRaw.pool,
    scopedRaw.originalRows,
  );
  const scopedFacts = scopedBundle.facts;
  const attributionStores = scopedBundle.attributionStores;
  const factLineage = factSummary(scopedFacts);
  // 披露范围门控通过后才暴露事实摘要；scope 不匹配等提前失败不携带事实明细。
  result.facts = scopedFacts;
  // 3. 事实状态门控：来源未确认（pending）只供调查，不正式计算。
  if (scopedFacts.status === "pending") {
    return finishStopped("FACTS_PENDING", "事实来源未确认（pending），只供调查，不正式计算", "facts", {
      rawTouched: true,
      rulesTouched: false,
      factTransform: factLineage,
    });
  }
  // 4. 08C 唯一裁决入口（只作用域内事实）。
  let decision;
  try {
    decision = resolveApplicableRule(rulesInput, scopedFacts, { ruleVersion, asOf });
  } catch (err) {
    return finishError(err, "rules", { rawTouched: true, rulesTouched: true, factTransform: factLineage });
  }
  result.decision = decision;
  const decisionLineage = decisionSummary(decision);
  if (decision.batchStopped) {
    const first = decision.stopped[0];
    return finishStopped(first?.code ?? "RULE_STOPPED", first?.message ?? "没有可用的已确认当地规则，整批不计算", "rules", {
      rawTouched: true,
      rulesTouched: true,
      factTransform: factLineage,
      ruleDecision: decisionLineage,
    });
  }
  // 5. 取回裁决选定的规则对象并核 basis。
  const rule = (Array.isArray(rulesInput) ? rulesInput : []).find(
    (item) => isPlainObject(item) && item.scope === facts.scope && item.ruleVersion === decision.ruleVersion,
  );
  if (!rule || !decision.basis || decision.basis.net !== rule.netBasis || decision.basis.returnDisplay !== rule.returnBasis) {
    return finishError(new ComputeError("RULE_DECISION_MISMATCH", "裁决选定的规则与 basis 不一致，停止计算"), "rules", {
      rawTouched: true,
      rulesTouched: true,
    });
  }
  result.rule = rule;
  // 6. 按裁决 computable 投影（只筛选不改值）。
  const computableIds = new Set([...decision.computable.net, ...decision.computable.returnDisplay]);
  if (computableIds.size === 0) {
    return finishStopped("NOTHING_COMPUTABLE", "裁决范围内没有可算事件，整批不计算", "rules", {
      rawTouched: true,
      rulesTouched: true,
      factTransform: factLineage,
      ruleDecision: decisionLineage,
    });
  }
  const computeFacts = { ...scopedFacts, events: scopedFacts.events.filter((event) => computableIds.has(event.id)) };
  const attributionBeyondNativeScope = attributionStoresWithoutNativeIncomplete(attributionStores, computeFacts.events, request, rule, authorization);
  if (attributionBeyondNativeScope.length > 0) {
    // 确需扩围读取许可外发生日才能核完整，受控停止；不回显受影响门店外明细、不回显被排除行 ID/日期/金额、不触发精算。
    return finishStopped(
      "RETURN_ATTRIBUTION_SCOPE_LIMITED",
      "存在可归因至请求日但发生日超出获准期间的退货，本范围内无法证明退货展示完整且需扩围，受控停止而不以局部值冒充完整",
      "scope",
      { rawTouched: true, rulesTouched: true, factTransform: factLineage, ruleDecision: decisionLineage },
    );
  }
  const excludedByDecision = scopedFacts.events.filter((event) => !computableIds.has(event.id)).map((event) => event.id);
  result.computeFacts = computeFacts;
  // 真实缺失与已知越窗严格区分：computeFacts 保留真实 originalSaleDate（仅真实缺失为 null，不置 null 伪造越窗），
  // 由会话自身 compute（默认 computeDailyNet，或调用方注入 compute）原生只对真实缺原单产出 RETURN_ORIGINAL_LINK_MISSING；
  // 已知越窗与当次裁决限制经 overlayPlan 在同一 session 内、冻结与缓存前叠加（planKey 入会话缓存键）。
  const overlayPlan = buildOverlayPlan(decision, attributionStores, request.dates, scopedFacts.events);
  const hasLimits = decision.limited || attributionStores.length > 0;
  let factsForSession = computeFacts;
  if (overlayPlan) {
    const planKey = sha256Hex(JSON.stringify(canonical(overlayPlan)));
    factsForSession = {
      ...computeFacts,
      [CONSUMPTION_OVERLAY]: { key: planKey, apply: (base) => applyOverlayPlanToResult(base, overlayPlan) },
    };
  }
  // 7. 同一 session 两端消费同一冻结返回（report 与 ask 各自真实 consume 同一缓存项）；可见说明同步裁决限制。
  for (const kind of kinds) {
    const output =
      kind === "report"
        ? runReport({ session, facts: factsForSession, rule, request, authorization, render })
        : runAsk({ session, facts: factsForSession, rule, request, authorization, question });
    if (output.status === "ok" || output.status === "limited") {
      if (hasLimits) {
        output.status = "limited";
        if (kind === "ask") output.answer = applyOverlayToAskAnswer(output.answer, output.limitations, decision);
        if (kind === "report" && output.normalized) {
          const overlaid = applyOverlayToExternalReport(output.normalized, output.limitations, decision, render, rule.ruleVersion);
          output.normalized = overlaid.normalized;
          output.html = overlaid.html;
        }
      }
    }
    output.provenance = {
      pipelineVersion: PIPELINE_VERSION,
      stage: output.status === "ok" || output.status === "limited" ? "computed" : "compute",
      entryPoints: ENTRY_POINTS,
      rawTouched: true,
      rulesTouched: true,
      ruleVersionRequested: ruleVersion,
      asOf,
      factTransform: factLineage,
      ruleDecision: decisionLineage,
      computeInput: { eventIds: computeFacts.events.map((event) => event.id), excludedByDecision },
      computeCalls: session.metrics().computeCalls,
    };
    put(output);
  }
  // 8. 同源核验 + 裁决限制实际可见性核验。
  const visibleProblems = visibleDecisionProblems(result.entries, decision, attributionStores, render !== null);
  if (kinds.includes("report") && kinds.includes("ask")) {
    const shared = verifySharedConsumption({
      session,
      expectedCalls,
      outputs: [result.entries.report, result.entries.ask],
    });
    result.verification = visibleProblems.length
      ? { ...shared, ok: false, issues: [...shared.issues, ...visibleProblems.map((message) => ({ code: "DECISION_NOT_VISIBLE", message }))] }
      : shared;
  } else if (visibleProblems.length > 0) {
    result.verification = { ok: false, issues: visibleProblems.map((message) => ({ code: "DECISION_NOT_VISIBLE", message })) };
  }
  return result;
}
