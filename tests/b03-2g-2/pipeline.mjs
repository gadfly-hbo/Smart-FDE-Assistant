// B03-2G-2（09B-2）· 场景 C 实件接入编排（验收侧，不随插件分发）。
// 把 08B 的实际原料经唯一转换入口形成事实，经 08C 当地裁决选择与适用性检查，再交给 09B-1 唯一精算，
// 同一会话内由报告与问答两个入口消费同一实际返回。本模块只做顺序、门控、按请求∩许可的访问/披露限制与按裁决投影，
// 不清洗、不裁决、不计算金额、不读预期。runC1Pipeline 保持独立原路径不读 08D/08E；
// runC1JointPipeline（08E-1 联合入口）在同一内部链路插入 08D 共享投影门控（先限域事实与当次裁决 → 约束门控 → 精算/缓存/双端消费）。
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
  MACHINE_CHECKED_CONSTRAINT_IDS,
  evaluateSemanticProjection,
  validateConstraintSet,
} from "../b03-2d/c/semantic-check.mjs";
import {
  COMPUTE_VERSION,
  ComputeError,
  canonical,
  isIsoDate,
  isPlainObject,
  scopeFactsForRequest,
  sha256Hex,
  UNIT,
  validateRequest,
} from "../b03-2g-1/lab/compute.mjs";
import {
  CONSUMPTION_OVERLAY,
  authorizationCheck,
  createComputeSession,
  effectiveAuthorization,
  isSessionIssuedConsumptionAt,
  lookupConsumptionRecord,
  sessionIssuedRecordCount,
} from "../b03-2g-1/lab/session.mjs";
import { runReport } from "../b03-2g-1/lab/report.mjs";
import { runAsk } from "../b03-2g-1/lab/ask.mjs";
import { verifySharedConsumption } from "../b03-2g-1/lab/verify-shared.mjs";

export const PIPELINE_VERSION = "b03-2g-2-c1-pipeline-v1";
export const JOINT_VERSION = "b03-2e-1-joint-v1";
export const ENTRY_POINTS = Object.freeze({
  facts: "tests/b03-2b/c1/transform-facts.mjs#transformC1Facts",
  rules: "tests/b03-2c/c/local-rules.mjs#resolveApplicableRule",
  session: "tests/b03-2g-1/lab/session.mjs#createComputeSession",
  report: "tests/b03-2g-1/lab/report.mjs#runReport",
  ask: "tests/b03-2g-1/lab/ask.mjs#runAsk",
  verify: "tests/b03-2g-1/lab/verify-shared.mjs#verifySharedConsumption",
  compute: `tests/b03-2g-1/lab/compute.mjs#${COMPUTE_VERSION}`,
});
export const JOINT_ENTRY_POINTS = Object.freeze({
  ...ENTRY_POINTS,
  semantic: "tests/b03-2d/c/semantic-check.mjs#evaluateSemanticProjection",
  joint: "tests/b03-2g-2/pipeline.mjs#runC1JointPipeline",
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
function buildOverlayPlan(decision, attributionStores, requestDates, allScopedEvents, extraLimitations = []) {
  if ((!decision || !decision.limited) && attributionStores.length === 0 && extraLimitations.length === 0) return null;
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
    ...(extraLimitations.length > 0 ? { extraLimitations: structuredClone(extraLimitations) } : {}),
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
  for (const item of Array.isArray(plan.extraLimitations) ? plan.extraLimitations : []) {
    if (!existing.some((l) => l.code === item.code) && !extra.some((l) => l.code === item.code)) extra.push(item);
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

function visibleDecisionProblems(entries, decision, attributionStores, renderAvailable, extraCodes = []) {
  const problems = [];
  const codes = [
    ...new Set([
      ...(decision ? decision.stopped.map((item) => item.code) : []),
      ...(attributionStores.length > 0 ? ["RETURN_ATTRIBUTION_SCOPE_LIMITED"] : []),
      ...extraCodes,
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

// ── 08E-1 联合门控辅助（只在 runC1JointPipeline 调用；runC1Pipeline 独立入口不进入以下判定）─────

/** 08D 局部限用项：08C 行/列级停算与 08B 已隔离上游问题；其余 limited（如 S6-anchor 缺依据）属必要依据不足。 */
function isLocalSemanticLimitId(id) {
  return id === "S7-fact-status" || (typeof id === "string" && (id.startsWith("S5-column:") || id.startsWith("S5-row:")));
}

/**
 * 联合 required 模式对约束集完整性的最小要求（不改动 08D 独立 validateConstraintSet 口径）：
 * 两个计算角色都有对象类型、身份含 ruleVersion、声明批次锚点、声明 08D 全部 5 项机器约束，防止删列/删检查降级绕过。
 */
function jointConstraintCoverageErrors(constraints) {
  const errors = [];
  if (typeof constraints.batch !== "string" || constraints.batch.trim() === "") errors.push("BATCH_ANCHOR_MISSING");
  for (const role of ["net", "returnDisplay"]) {
    if (!constraints.objectTypes.some((ot) => ot.role === role)) errors.push(`OBJECT_ROLE_MISSING:${role}`);
  }
  for (const ot of constraints.objectTypes) {
    if (!Array.isArray(ot.identity) || !ot.identity.includes("ruleVersion")) {
      errors.push(`IDENTITY_RULE_VERSION_MISSING:${ot.objectType}`);
    }
  }
  for (const id of MACHINE_CHECKED_CONSTRAINT_IDS) {
    if (!constraints.constraints.some((k) => k.id === id)) errors.push(`MACHINE_CONSTRAINT_UNDECLARED:${id}`);
  }
  return errors;
}

/** 由本次共享投影报告中的上游拦截生成可见限制项（按码聚合、只含限域内事件 ID），便于两端看到准确原因而非笼统 FACTS_ISSUES。 */
function semanticExtraLimitations(report) {
  const byCode = new Map();
  for (const item of Array.isArray(report?.upstreamInterception) ? report.upstreamInterception : []) {
    if (!isPlainObject(item) || typeof item.code !== "string" || item.code === "") continue;
    if (!byCode.has(item.code)) byCode.set(item.code, new Set());
    if (typeof item.id === "string" && item.id !== "") byCode.get(item.code).add(item.id);
  }
  return [...byCode.keys()].sort().map((code) => {
    const eventIds = [...byCode.get(code)].sort();
    return {
      code,
      ...(eventIds.length > 0 ? { eventIds } : {}),
      message: `上游事实问题已隔离/排除（${eventIds.length > 0 ? `范围内事件 ${eventIds.join("、")}` : "无范围内事件标识"}），未把冲突或异常值送入精算，结果仅保留可核部分、不作全量`,
    };
  });
}

const JOINT_RETURN_GUARD_VERSION = "b03-2e-1-return-guard-v1";
const JOINT_RETURN_INVALID_CODE = "JOINT_COMPUTE_RETURN_INVALID";

// R03 当次消费归属：09B-1 每次真实 session.consume 成功都在会话内部 records 末尾新追加一条本端 record（命中精算缓存亦然）。
// 联合层在每端消费前后通过 session 只读接口核新增位置与该位置实际 record 身份，识别包装 consume 回交历史载荷或从未交回载荷。

const NATIVE_LIMITATION_SHAPES = Object.freeze({
  FACTS_ISSUES: Object.freeze({
    keys: ["code", "message", "issueCount"],
    message: "事实对象带受限说明，结果不可当作全量",
  }),
  RETURN_ATTRIBUTION_SCOPE_LIMITED: Object.freeze({
    keys: ["code", "message", "store", "dates"],
    message: "退货跨日归因的事件日期超出获准范围，相关展示限用留空，不以局部值冒充完整",
  }),
  RETURN_ORIGINAL_LINK_MISSING: Object.freeze({
    keys: ["code", "message", "store", "eventIds", "pendingReturnMinor", "attributableReturnMinorByDate"],
    message: "退货缺原单关联，退货展示完整性待核；净额保留，只给有依据的局部金额",
  }),
});

function buildJointScopeContext(request, authorization, rule) {
  const asSortedUnique = (list) => [...new Set(list)].sort();
  const authDates = isPlainObject(authorization) && Array.isArray(authorization.dates) ? asSortedUnique(authorization.dates) : null;
  return {
    scope: request.scope,
    requestStores: asSortedUnique(request.stores),
    requestDates: asSortedUnique(request.dates),
    authDates,
    crossDayReturn: rule.returnBasis === "originalSaleDate",
  };
}

function netRowStateValid(row) {
  if (row.netState === "observed") return Number.isSafeInteger(row.netMinor);
  if (row.netState === "missing") return row.netMinor === null;
  return false;
}

function displayRowStateValid(row) {
  if (row.returnDisplayState === "observed") {
    return Number.isSafeInteger(row.returnDisplayMinor) && row.returnDisplayMinor >= 0;
  }
  if (row.returnDisplayState === "empty" || row.returnDisplayState === "incomplete") {
    return row.returnDisplayMinor === null;
  }
  return false;
}

function hasExactOwnKeys(obj, keys) {
  if (Object.keys(obj).length !== keys.length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(obj, key));
}

function sameStringSetExact(list, expectedSet) {
  if (!Array.isArray(list) || list.length !== expectedSet.size) return false;
  const seen = new Set();
  for (const value of list) {
    if (typeof value !== "string" || !expectedSet.has(value) || seen.has(value)) return false;
    seen.add(value);
  }
  return seen.size === expectedSet.size;
}

function isInScopeDateList(list, reqDateSet) {
  if (!Array.isArray(list) || list.length === 0) return false;
  const seen = new Set();
  for (const value of list) {
    if (typeof value !== "string" || !reqDateSet.has(value) || seen.has(value)) return false;
    seen.add(value);
  }
  return true;
}

function canonicalKeySafe(value) {
  try {
    return JSON.stringify(canonical(value));
  } catch {
    return null;
  }
}

/**
 * 原生 limitations 按 09B-1 computeDailyNet 既有三种固定结构核验供给归属（不解析自由文本、不重算金额）：
 * 字段集合与固定原生 message 必须精确匹配（防夹带 store/eventIds/关联门店/额外范围字段及篡改说明）；
 * 门店须在请求有效集合内，日期列表须在请求日期集合内且无重复，
 * 缺原单 eventIds 须为本店本次计算范围内真实缺原销售日的退货事件（授权跨日/被排除项由对应原生或 overlay 来源各自核验）；
 * attributableReturnMinorByDate 的日期键集合须与本店本次限域事实按实际规则可归因到请求日且未跨日限用的退货键集合精确一致（不算金额）。
 */
function isNativeLimitationValid(item, limContext) {
  if (!isPlainObject(item) || typeof item.code !== "string") return false;
  const shape = NATIVE_LIMITATION_SHAPES[item.code];
  if (!shape || !hasExactOwnKeys(item, shape.keys) || item.message !== shape.message) return false;
  if (item.code === "FACTS_ISSUES") {
    return Number.isSafeInteger(item.issueCount) && item.issueCount >= 0 && item.issueCount === limContext.factsIssueCount;
  }
  if (item.code === "RETURN_ATTRIBUTION_SCOPE_LIMITED") {
    if (typeof item.store !== "string" || !limContext.reqStoreSet.has(item.store)) return false;
    return isInScopeDateList(item.dates, limContext.reqDateSet);
  }
  if (item.code === "RETURN_ORIGINAL_LINK_MISSING") {
    if (typeof item.store !== "string" || !limContext.reqStoreSet.has(item.store)) return false;
    if (!Array.isArray(item.eventIds) || item.eventIds.length === 0) return false;
    const allowedIds = limContext.unlinkedIdsByStore.get(item.store);
    if (!allowedIds || allowedIds.size === 0) return false;
    const seenIds = new Set();
    for (const id of item.eventIds) {
      if (typeof id !== "string" || !allowedIds.has(id) || seenIds.has(id)) return false;
      seenIds.add(id);
    }
    if (!Number.isSafeInteger(item.pendingReturnMinor) || item.pendingReturnMinor < 0) return false;
    if (!isPlainObject(item.attributableReturnMinorByDate)) return false;
    const supportedKeys = limContext.attributableKeysByStore.get(item.store) ?? new Set();
    const mappingEntries = Object.entries(item.attributableReturnMinorByDate);
    if (mappingEntries.length !== supportedKeys.size) return false;
    for (const [dateKey, amount] of mappingEntries) {
      if (!supportedKeys.has(dateKey) || !Number.isSafeInteger(amount) || amount < 0) return false;
    }
    return true;
  }
  return false;
}

/**
 * 只核真实返回的元数据绑定、有效门店/日期集合、规则生效窗口、限用归属、单位与结果粒度/身份约束，
 * 不重算金额、不读预期金额、不回显行值或越域门店/日期/事件/金额。
 * includePipelineOverlay=false 用于 session 冻结前（原生 compute 返回，尚未叠加管线裁决限制）；
 * includePipelineOverlay=true 用于冻结后凭据复核（额外允许与本次 overlayPlan 精确同构的管线局部补充项）。
 */
function inspectJointComputeReturn(candidate, context, includePipelineOverlay = false) {
  const problems = [];
  const push = (code) => {
    if (!problems.includes(code)) problems.push(code);
  };
  if (!isPlainObject(candidate)) return ["RETURN_NOT_OBJECT"];
  if (candidate.status !== "ok" && candidate.status !== "limited") push("RETURN_STATUS_INVALID");
  if (candidate.scope !== context.facts.scope || candidate.scope !== context.request.scope) push("SCOPE_MISMATCH");
  if (candidate.batch !== context.facts.batch) push("BATCH_MISMATCH");
  if (candidate.factVersion !== context.facts.factVersion) push("FACT_VERSION_MISMATCH");
  if (candidate.ruleVersion !== context.rule.ruleVersion) push("RULE_VERSION_MISMATCH");
  if (candidate.netBasis !== context.rule.netBasis || candidate.returnBasis !== context.rule.returnBasis) push("BASIS_MISMATCH");
  if (candidate.unit !== UNIT) push("UNIT_MISMATCH");
  if (candidate.currency !== context.facts.currency) push("CURRENCY_MISMATCH");

  const reqStores = Array.isArray(context.request.stores) ? context.request.stores : [];
  const reqDates = Array.isArray(context.request.dates) ? context.request.dates : [];
  const reqStoreSet = new Set(reqStores);
  const reqDateSet = new Set(reqDates);
  if (!sameStringSetExact(candidate.stores, reqStoreSet)) push("STORES_SET_MISMATCH");
  if (!sameStringSetExact(candidate.dates, reqDateSet)) push("DATES_SET_MISMATCH");
  if (
    !isPlainObject(candidate.ruleEffective) ||
    candidate.ruleEffective.from !== context.rule.effectiveFrom ||
    candidate.ruleEffective.to !== context.rule.effectiveTo
  ) {
    push("RULE_EFFECTIVE_MISMATCH");
  }

  if (!Array.isArray(candidate.limitations)) {
    push("LIMITATIONS_INVALID");
  } else {
    const unlinkedIdsByStore = new Map();
    const attributableKeysByStore = new Map();
    let eventsForCompute = [];
    try {
      const scopedForCompute = scopeFactsForRequest(context.facts, context.request, context.rule, context.authorization);
      if (isPlainObject(scopedForCompute) && Array.isArray(scopedForCompute.events)) eventsForCompute = scopedForCompute.events;
    } catch {
      eventsForCompute = [];
    }
    if (context.rule && context.rule.returnBasis === "originalSaleDate") {
      for (const event of eventsForCompute) {
        if (!isPlainObject(event) || event.type !== "return" || event.originalSaleDate !== null) continue;
        if (typeof event.store !== "string" || !reqStoreSet.has(event.store) || typeof event.id !== "string" || event.id.length === 0) continue;
        if (!unlinkedIdsByStore.has(event.store)) unlinkedIdsByStore.set(event.store, new Set());
        unlinkedIdsByStore.get(event.store).add(event.id);
      }
    }
    // R02 归属键：本店 type=return 按实际规则取 displayDate（originalSaleDate 规则核实原日，否则发生日），
    // 须落在请求日期内且不属于许可窗口未覆盖的跨日限用日；与映射键做精确集合相等核对，不读也不重算金额。
    const authDates = isPlainObject(context.authorization) && Array.isArray(context.authorization.dates) ? new Set(context.authorization.dates) : null;
    const scopeLimitedDates = new Set();
    if (context.rule && context.rule.returnBasis === "originalSaleDate" && authDates !== null) {
      for (const date of reqDates) {
        if (!coversWindowTo(date, context.rule.effectiveTo, authDates)) scopeLimitedDates.add(date);
      }
    }
    for (const store of reqStoreSet) attributableKeysByStore.set(store, new Set());
    for (const event of eventsForCompute) {
      if (!isPlainObject(event) || event.type !== "return" || typeof event.store !== "string" || !reqStoreSet.has(event.store)) continue;
      const displayDate = context.rule && context.rule.returnBasis === "originalSaleDate" ? event.originalSaleDate : event.date;
      if (typeof displayDate !== "string" || !reqDateSet.has(displayDate) || scopeLimitedDates.has(displayDate)) continue;
      attributableKeysByStore.get(event.store).add(displayDate);
    }
    const limContext = {
      reqStoreSet,
      reqDateSet,
      unlinkedIdsByStore,
      attributableKeysByStore,
      factsIssueCount: isPlainObject(context.facts) && Array.isArray(context.facts.issues) ? context.facts.issues.length : 0,
    };
    const overlayKeys = new Set();
    if (includePipelineOverlay && isPlainObject(context.overlayPlan)) {
      const plan = context.overlayPlan;
      const addOverlay = (item) => {
        const key = canonicalKeySafe(item);
        if (key !== null) overlayKeys.add(key);
      };
      if (isPlainObject(plan.decision)) {
        for (const item of decisionLimitations(plan.decision)) addOverlay(item);
      }
      const planStores = Array.isArray(plan.attributionStores) ? plan.attributionStores : [];
      const planDates = Array.isArray(plan.requestDates) ? plan.requestDates : [];
      for (const item of attributionLimitations(planStores, planDates)) addOverlay(item);
      if (Array.isArray(plan.extraLimitations)) {
        for (const item of plan.extraLimitations) addOverlay(item);
      }
    }
    for (const item of candidate.limitations) {
      if (isNativeLimitationValid(item, limContext)) continue;
      const key = includePipelineOverlay ? canonicalKeySafe(item) : null;
      if (key !== null && overlayKeys.has(key)) continue;
      push("LIMITATION_SUPPLY_INVALID");
    }
  }

  if (!Array.isArray(candidate.rows)) {
    push("ROWS_INVALID");
    return problems;
  }

  const expectedPairs = reqStores.length * reqDates.length;
  const seenPairs = new Set();
  let rowShapeBad = false;
  let netBad = false;
  let displayBad = false;
  let outOfScopeStore = false;
  let outOfScopeDate = false;
  let duplicatePair = false;

  for (const row of candidate.rows) {
    if (!isPlainObject(row)) {
      rowShapeBad = true;
      continue;
    }
    const storeOk = typeof row.store === "string" && reqStoreSet.has(row.store);
    const dateOk = typeof row.date === "string" && reqDateSet.has(row.date);
    if (!storeOk) outOfScopeStore = true;
    if (!dateOk) outOfScopeDate = true;
    if (storeOk && dateOk) {
      const pairKey = `${row.store}\u0000${row.date}`;
      if (seenPairs.has(pairKey)) duplicatePair = true;
      seenPairs.add(pairKey);
    }
    if (!netRowStateValid(row)) netBad = true;
    if (!displayRowStateValid(row)) displayBad = true;
  }

  if (rowShapeBad) push("ROW_SHAPE_INVALID");
  if (outOfScopeStore) push("OUT_OF_SCOPE_STORE");
  if (outOfScopeDate) push("OUT_OF_SCOPE_DATE");
  if (duplicatePair) push("STORE_DATE_KEY_CONFLICT");
  if (candidate.rows.length !== expectedPairs || seenPairs.size !== expectedPairs) push("STORE_DATE_SET_INCOMPLETE");
  if (netBad) push("NET_VALUE_STATE_INVALID");
  if (displayBad) push("DISPLAY_VALUE_STATE_INVALID");
  return problems;
}

function makeJointReturnOverlay(overlayPlan, context) {
  const planKey = overlayPlan ? sha256Hex(JSON.stringify(canonical(overlayPlan))) : "base";
  const key = sha256Hex(`${JOINT_RETURN_GUARD_VERSION}:${planKey}`);
  return {
    key,
    apply: (base) => {
      const problems = inspectJointComputeReturn(base, context);
      if (problems.length > 0) {
        throw new ComputeError(JOINT_RETURN_INVALID_CODE, `联合计算返回未通过本次供给与粒度核验（${problems.join(",")}），未冻结、未写入有效缓存、未产生消费凭据`);
      }
      return overlayPlan ? applyOverlayPlanToResult(base, overlayPlan) : base;
    },
  };
}

function jointReceiptNeedsRejection(output, kind, session, context) {
  const record = lookupConsumptionRecord(output);
  if (!record) return true;
  if (record.session !== session) return true;
  if (record.revoked) return true;
  if (record.consumer !== kind) return true;
  if (output.callId !== record.callId) return true;
  if (output.computeDigest !== record.computeDigest) return true;
  return inspectJointComputeReturn(record.result, context, true).length > 0;
}

function buildRejectedJointEntry(kind, output) {
  const msg = "冻结返回或消费凭据未通过本次联合核验，已阻止展示与写出";
  const safe = emptyEntry(kind, "error", JOINT_RETURN_INVALID_CODE, msg);
  const prov = Object.assign({}, output.provenance);
  prov.stage = "compute";
  prov.returnGuardRejected = true;
  safe.provenance = prov;
  return safe;
}

function pushJointIssue(list, code, kind, message) {
  const item = {};
  item.code = code;
  item.message = message;
  if (kind) item.kind = kind;
  list.push(item);
}

function evaluateJointConsumptionState(result, session, jointPlan, request, expectedCalls, visibleProblems, consumersBefore, context, reusedReceiptEntries) {
  const kinds = Array.isArray(result.consumers) ? result.consumers : [];
  const reusedEntries = reusedReceiptEntries instanceof Set ? reusedReceiptEntries : new Set();
  const bothEndsRequested = kinds.includes("report") && kinds.includes("ask");
  const shared = verifyJointShared(result, session, expectedCalls);
  const loadedInfo = result.semantic && result.semantic.loaded ? result.semantic.loaded : null;
  const loadedConstraints = loadedInfo ? loadedInfo.constraints : null;
  const currentSha = loadedConstraints ? loadedConstraints.sha256 : null;
  const requiredMode = jointPlan.mode === "required";
  const expectedSetId = requiredMode && jointPlan.constraints ? (jointPlan.constraints.constraintSetId || null) : null;
  const newLogs = session.metrics().consumers.slice(consumersBefore);
  const displayIssues = [];
  const bindingIssues = [];
  for (const kind of ["report", "ask"]) {
    if (!kinds.includes(kind)) continue;
    const entry = result.entries[kind];
    let shown = false;
    if (kind === "report" && entry && typeof entry.html === "string" && entry.html.trim().length > 0) shown = true;
    if (kind === "ask" && entry && typeof entry.answer === "string" && entry.answer.trim().length > 0) shown = true;
    if (!shown) {
      const msg = kind === "report" ? "报告未产生可见渲染 HTML，不能认定报告已展示" : "问答未产生可见回答文本，不能认定问答已展示";
      pushJointIssue(displayIssues, "JOINT_DISPLAY_MISSING", kind, msg);
    }
    if (!entry || (entry.status !== "ok" && entry.status !== "limited")) {
      pushJointIssue(bindingIssues, "JOINT_ENTRY_NOT_OK", kind, `${kind} 未返回可用消费结果`);
      continue;
    }
    if (jointReceiptNeedsRejection(entry, kind, session, context)) {
      pushJointIssue(bindingIssues, "JOINT_RECEIPT_INVALID", kind, `${kind} 消费凭据或冻结返回无效`);
      continue;
    }
    const record = lookupConsumptionRecord(entry);
    let hasFreshLog = false;
    for (const log of newLogs) {
      if (!log) continue;
      if (log.consumer !== kind) continue;
      if (log.callId === record.callId && log.computeDigest === record.computeDigest) hasFreshLog = true;
    }
    if (!hasFreshLog || reusedEntries.has(entry)) {
      pushJointIssue(bindingIssues, "JOINT_RECEIPT_NOT_CURRENT", kind, `${kind} 消费凭据并非本次调用新产生`);
    }
    const prov = entry.provenance || {};
    const res = record.result || {};
    let bound = true;
    if (prov.constraintMode !== jointPlan.mode) bound = false;
    if (prov.constraintSetId !== expectedSetId) bound = false;
    if (prov.constraintsSha256 !== currentSha) bound = false;
    if (prov.batch !== context.facts.batch) bound = false;
    if (prov.ruleVersion !== context.rule.ruleVersion) bound = false;
    if (res.batch !== context.facts.batch) bound = false;
    if (res.factVersion !== context.facts.factVersion) bound = false;
    if (res.ruleVersion !== context.rule.ruleVersion) bound = false;
    if (!bound) {
      pushJointIssue(bindingIssues, "JOINT_CONSTRAINT_BINDING_MISMATCH", kind, `${kind} 消费返回或溯源与本次约束、批次、规则版本不一致`);
    }
  }
  if (!bothEndsRequested) {
    pushJointIssue(bindingIssues, "JOINT_DOUBLE_END_REQUIRED", null, "本次未同时请求报告与问答双端，不形成双端联合通过结论");
  }
  const merged = [];
  if (Array.isArray(shared.issues)) merged.push(...shared.issues);
  for (const message of visibleProblems) merged.push({ code: "DECISION_NOT_VISIBLE", message });
  merged.push(...displayIssues, ...bindingIssues);
  const seenKeys = new Set();
  const issues = [];
  for (const item of merged) {
    const key = JSON.stringify(item);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    issues.push(item);
  }
  const jointOk = Boolean(shared.ok) && visibleProblems.length === 0 && displayIssues.length === 0 && bindingIssues.length === 0;
  const verification = Object.assign({}, shared);
  verification.ok = jointOk;
  verification.issues = issues;
  result.verification = verification;
  const hasErrorEntry = Object.values(result.entries).some((e) => Boolean(e && e.status === "error"));
  const summary = {};
  summary.gate = jointOk ? "computed" : hasErrorEntry ? "error" : "incomplete";
  summary.sharedConsumptionOk = Boolean(shared.ok);
  summary.displayOk = displayIssues.length === 0;
  summary.bindingOk = bindingIssues.length === 0 && bothEndsRequested;
  return summary;
}

function verifyJointShared(result, session, expectedCalls) {
  return verifySharedConsumption({
    session,
    expectedCalls,
    outputs: [result.entries.report || null, result.entries.ask || null],
  });
}

function summarizeConsumption(entry) {
  const record = lookupConsumptionRecord(entry);
  if (!record) return null;
  return {
    consumer: record.consumer,
    scope: record.scope,
    callId: record.callId,
    computeDigest: record.computeDigest,
    revoked: record.revoked,
    frozen: Object.isFrozen(record.result),
  };
}

function consumptionEvidence(entries) {
  const reportRec = lookupConsumptionRecord(entries.report);
  const askRec = lookupConsumptionRecord(entries.ask);
  return {
    report: summarizeConsumption(entries.report),
    ask: summarizeConsumption(entries.ask),
    distinctReceipts: Boolean(reportRec && askRec && reportRec !== askRec),
    sharedFrozenObject: reportRec && askRec ? reportRec.result === askRec.result && Object.isFrozen(reportRec.result) : null,
  };
}

function checkSummaryItems(checks, predicate) {
  return (Array.isArray(checks) ? checks : [])
    .filter((c) => predicate(c))
    .map((c) => ({ id: c.id, verdict: c.verdict, detail: c.detail }));
}

export function runC1Pipeline(input = {}) {
  return runC1PipelineInternal(input, false);
}

/**
 * 08E-1 显式联合入口（复用 runC1Pipeline 同一条 08B 转换 → 08C 裁决 → 09B-1 会话/精算 → 报告问答 → verifySharedConsumption 链路）：
 * - 请求与许可先核，未获准/撤权/请求无效不读 raw/rules/constraints（撤权仍先通知 session 失效旧返回与凭据）；
 * - 默认 requiresConstraints !== false 必须给完整有效约束；缺件/形状无效在读原料前停止；约束/候选矛盾或不兼容、必要锚点依据不足在精算与缓存读取前整批阻断；
 * - 只有显式 requiresConstraints: false 且给出非空 constraintNotRequiredReason 时才走合法无约束说明分支（M17）；
 * - 局部限用（行/列停算、已隔离上游问题）只保留裁决可算部分并在两端可见文本披露准确原因；08D 报告自身仍不宣称计算/消费已验。
 */
export function runC1JointPipeline(input = {}) {
  return runC1PipelineInternal(input, true);
}

function runC1PipelineInternal(input = {}, jointMode = false) {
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
  let jointPlan = null;
  if (jointMode) {
    result.entryPoints = JOINT_ENTRY_POINTS;
    result.semantic = null;
    result.joint = { version: JOINT_VERSION, entryPoint: JOINT_ENTRY_POINTS.joint, gate: "not-computed" };
  }
  const put = (output) => {
    result.entries[output.kind] = output;
    return output;
  };
  const finishStopped = (code, message, stage, extra = {}) => {
    if (jointMode) {
      result.joint = {
        version: JOINT_VERSION,
        entryPoint: JOINT_ENTRY_POINTS.joint,
        ...(result.joint ?? {}),
        gate: "stopped",
        stage,
        code,
        semanticStatus: result.semantic?.status ?? null,
      };
    }
    for (const kind of kinds) {
      put({
        ...emptyEntry(kind, "stopped", code, message),
        provenance: {
          pipelineVersion: PIPELINE_VERSION,
          stage,
          entryPoints: jointMode ? JOINT_ENTRY_POINTS : ENTRY_POINTS,
          rawTouched: stage !== "request" && stage !== "authorization",
          ...(jointMode ? { jointVersion: JOINT_VERSION, semanticStatus: result.semantic?.status ?? null } : {}),
          ...extra,
        },
      });
    }
    return result;
  };
  const finishError = (err, stage, extra = {}) => {
    const code = err instanceof ComputeError || err instanceof RuleError ? err.code : "PIPELINE_INPUT_INVALID";
    const message = err && typeof err.message === "string" ? err.message : "编排输入无效";
    if (jointMode) {
      result.joint = {
        version: JOINT_VERSION,
        entryPoint: JOINT_ENTRY_POINTS.joint,
        ...(result.joint ?? {}),
        gate: "error",
        stage,
        code,
        semanticStatus: result.semantic?.status ?? null,
      };
    }
    for (const kind of kinds) {
      put({
        ...emptyEntry(kind, "error", code, message),
        provenance: {
          pipelineVersion: PIPELINE_VERSION,
          stage,
          entryPoints: jointMode ? JOINT_ENTRY_POINTS : ENTRY_POINTS,
          rawTouched: false,
          rulesTouched: false,
          ...(jointMode ? { jointVersion: JOINT_VERSION, semanticStatus: result.semantic?.status ?? null } : {}),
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
    if (jointMode) result.joint = { ...result.joint, gate: "denied", stage: "authorization" };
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

  // 1b. 08E 联合前置门控：只在许可与请求均通过后读取约束选项；缺件/形状无效不读原料与规则、不读缓存。
  if (jointMode) {
    const requiresConstraints = options.requiresConstraints !== false;
    if (!requiresConstraints) {
      const reason = typeof options.constraintNotRequiredReason === "string" ? options.constraintNotRequiredReason.trim() : "";
      if (!reason) {
        result.semantic = { status: "not-required", required: false, valid: false, computationVerified: false, consumptionVerified: false };
        return finishStopped(
          "CONSTRAINT_NOT_REQUIRED_REASON_MISSING",
          "声明无需必要语义约束时必须给出非空 constraintNotRequiredReason，拒绝无说明降级为无约束计算",
          "constraints",
          { rawTouched: false, rulesTouched: false, constraintMode: "not-required" },
        );
      }
      jointPlan = { mode: "not-required", reason };
      result.semantic = { status: "not-required", required: false, reason, computationVerified: false, consumptionVerified: false };
      result.joint = { ...result.joint, mode: "not-required", necessityReason: reason, constraintSetId: null, constraintsSha256: null };
    } else {
      const constraints = options.constraints;
      if (!isPlainObject(constraints)) {
        result.semantic = { status: "invalid", required: true, code: "SEMANTIC_CONSTRAINTS_MISSING", computationVerified: false, consumptionVerified: false };
        return finishStopped(
          "SEMANTIC_CONSTRAINTS_MISSING",
          "联合请求默认需要必要语义约束，未提供约束集（缺件不得降级为无约束计算）",
          "constraints",
          { rawTouched: false, rulesTouched: false, constraintMode: "required" },
        );
      }
      const shapeErrors = validateConstraintSet(constraints);
      if (shapeErrors.length > 0) {
        result.semantic = {
          status: "invalid",
          required: true,
          code: "SEMANTIC_CONSTRAINTS_INVALID",
          errors: shapeErrors,
          computationVerified: false,
          consumptionVerified: false,
        };
        return finishStopped("SEMANTIC_CONSTRAINTS_INVALID", `必要语义约束形状无效：${shapeErrors.join("; ")}`, "constraints", {
          rawTouched: false,
          rulesTouched: false,
          constraintMode: "required",
        });
      }
      const candidatesOpt = options.candidates;
      const candidates = candidatesOpt === undefined ? [] : candidatesOpt;
      if (!Array.isArray(candidates)) {
        result.semantic = {
          status: "invalid",
          required: true,
          code: "SEMANTIC_CANDIDATES_OR_PRIOR_INVALID",
          errors: ["CANDIDATES_INVALID"],
          computationVerified: false,
          consumptionVerified: false,
        };
        return finishStopped("SEMANTIC_CANDIDATES_OR_PRIOR_INVALID", "必要语义约束输入无效：CANDIDATES_INVALID", "constraints", {
          rawTouched: false,
          rulesTouched: false,
          constraintMode: "required",
        });
      }
      const priorReportOpt = options.priorReport;
      const priorReport = priorReportOpt === undefined ? null : priorReportOpt;
      if (priorReport !== null && !isPlainObject(priorReport)) {
        result.semantic = {
          status: "invalid",
          required: true,
          code: "SEMANTIC_CANDIDATES_OR_PRIOR_INVALID",
          errors: ["PRIOR_REPORT_INVALID"],
          computationVerified: false,
          consumptionVerified: false,
        };
        return finishStopped("SEMANTIC_CANDIDATES_OR_PRIOR_INVALID", "必要语义约束输入无效：PRIOR_REPORT_INVALID", "constraints", {
          rawTouched: false,
          rulesTouched: false,
          constraintMode: "required",
        });
      }
      jointPlan = { mode: "required", constraints, candidates, priorReport };
      result.semantic = {
        status: "not-evaluated",
        required: true,
        constraintSetId: constraints.constraintSetId ?? null,
        computationVerified: false,
        consumptionVerified: false,
      };
      result.joint = { ...result.joint, mode: "required", constraintSetId: constraints.constraintSetId ?? null };
    }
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
  // 5b. 必要语义约束：在同一 scopedFacts 与本次实际 decision/rule 上做 08D 共享投影，先于 computeFacts 投影与任何 session.consume。
  let extraLimitations = [];
  if (jointMode && jointPlan.mode === "required") {
    let report;
    try {
      report = evaluateSemanticProjection({
        facts: scopedFacts,
        rules: rulesInput,
        requested: ruleVersion,
        asOf,
        decision,
        rule,
        constraints: jointPlan.constraints,
        candidates: jointPlan.candidates,
        priorReport: jointPlan.priorReport,
        scopeContext: buildJointScopeContext(request, authorization, rule),
      });
    } catch (err) {
      result.semantic = {
        status: "error",
        required: true,
        code: err?.code ?? "SEMANTIC_CHECK_FAILED",
        message: err?.message ?? String(err),
        computationVerified: false,
        consumptionVerified: false,
      };
      return finishStopped(
        "SEMANTIC_CHECK_FAILED",
        `必要语义约束执行失败，整批停止且未触发计算或缓存读取：${err?.message ?? String(err)}`,
        "constraints",
        { rawTouched: true, rulesTouched: true, factTransform: factLineage, ruleDecision: decisionLineage },
      );
    }
    result.semantic = report;
    const coverageErrors = jointConstraintCoverageErrors(jointPlan.constraints);
    const rejectChecks = checkSummaryItems(report.checks, (c) => c.verdict === "reject");
    const insufficientChecks = checkSummaryItems(
      report.checks,
      (c) => c.verdict === "limited" && !isLocalSemanticLimitId(c.id),
    );
    if (rejectChecks.length > 0 || coverageErrors.length > 0 || insufficientChecks.length > 0) {
      const code =
        rejectChecks.length > 0
          ? "SEMANTIC_CONSTRAINT_REJECTED"
          : coverageErrors.length > 0
            ? "SEMANTIC_CONSTRAINTS_INCOMPLETE"
            : "SEMANTIC_BASIS_INSUFFICIENT";
      const reasonSummary =
        rejectChecks.length > 0
          ? rejectChecks.slice(0, 3).map((c) => `${c.id}: ${c.detail}`).join("；")
          : coverageErrors.length > 0
            ? coverageErrors.join("；")
            : insufficientChecks.slice(0, 3).map((c) => `${c.id}: ${c.detail}`).join("；");
      result.joint = {
        ...result.joint,
        constraintSetId: report.constraintSetId ?? null,
        constraintsSha256: report.loaded?.constraints?.sha256 ?? null,
        coverageErrors,
        rejectChecks,
        insufficientChecks,
      };
      return finishStopped(
        code,
        `必要语义约束${code === "SEMANTIC_BASIS_INSUFFICIENT" ? "必要依据不足" : code === "SEMANTIC_CONSTRAINTS_INCOMPLETE" ? "声明不完整" : "矛盾/不兼容"}，整批阻断，未消费、未读取缓存：${reasonSummary}`,
        "constraints",
        {
          rawTouched: true,
          rulesTouched: true,
          factTransform: factLineage,
          ruleDecision: decisionLineage,
          constraintSetId: report.constraintSetId ?? null,
          constraintsSha256: report.loaded?.constraints?.sha256 ?? null,
          semanticStatus: report.status,
          coverageErrors,
        },
      );
    }
    if (report.status === "limited") extraLimitations = semanticExtraLimitations(report);
  }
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
  const overlayPlan = buildOverlayPlan(decision, attributionStores, request.dates, scopedFacts.events, extraLimitations);
  const hasLimits = decision.limited || attributionStores.length > 0 || extraLimitations.length > 0;
  const guardContext = {
    facts: computeFacts,
    rule,
    request: { ...request, stores: [...request.stores], dates: [...request.dates] },
    authorization,
    overlayPlan,
  };
  let factsForSession = computeFacts;
  if (jointMode) {
    factsForSession = { ...computeFacts, [CONSUMPTION_OVERLAY]: makeJointReturnOverlay(overlayPlan, guardContext) };
  } else if (overlayPlan) {
    const planKey = sha256Hex(JSON.stringify(canonical(overlayPlan)));
    factsForSession = {
      ...computeFacts,
      [CONSUMPTION_OVERLAY]: { key: planKey, apply: (base) => applyOverlayPlanToResult(base, overlayPlan) },
    };
  }
  const consumersBefore = session.metrics().consumers.length;
  const reusedReceiptEntries = new Set();
  let jointReturnGuardAborted = false;
  const putGuardSkippedJointEntry = (targetKind) => {
    const skipped = emptyEntry(targetKind, "error", JOINT_RETURN_INVALID_CODE, "本次联合计算返回未通过核验，同批次其余入口不再消费或展示");
    skipped.provenance = { stage: "compute", entryPoints: JOINT_ENTRY_POINTS, returnGuardRejected: true };
    put(skipped);
  };
  // 7. 同一 session 两端消费同一冻结返回（report 与 ask 各自真实 consume 同一缓存项）；可见说明同步裁决限制。
  for (const kind of kinds) {
    if (jointMode && jointReturnGuardAborted) {
      putGuardSkippedJointEntry(kind);
      continue;
    }
    const issuedCountBefore = jointMode ? sessionIssuedRecordCount(session) : -1;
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
      entryPoints: jointMode ? JOINT_ENTRY_POINTS : ENTRY_POINTS,
      rawTouched: true,
      rulesTouched: true,
      ruleVersionRequested: ruleVersion,
      asOf,
      factTransform: factLineage,
      ruleDecision: decisionLineage,
      computeInput: { eventIds: computeFacts.events.map((event) => event.id), excludedByDecision },
      computeCalls: session.metrics().computeCalls,
    };
    if (jointMode) {
      output.provenance.jointVersion = JOINT_VERSION;
      output.provenance.constraintMode = jointPlan.mode;
      output.provenance.constraintSetId = jointPlan.mode === "required" ? (jointPlan.constraints.constraintSetId ?? null) : null;
      output.provenance.constraintsSha256 = result.semantic?.loaded?.constraints?.sha256 ?? null;
      output.provenance.semanticStatus = result.semantic?.status ?? null;
      output.provenance.batch = scopedFacts.batch;
      output.provenance.ruleVersion = rule.ruleVersion;
      output.provenance.basis = { net: rule.netBasis, returnDisplay: rule.returnBasis };
    }
    if (jointMode) {
      if (
        (output.status === "ok" || output.status === "limited") &&
        !isSessionIssuedConsumptionAt(session, output, kind, issuedCountBefore)
      ) {
        reusedReceiptEntries.add(output);
      }
      if (output.status === "error" && output.code === JOINT_RETURN_INVALID_CODE) jointReturnGuardAborted = true;
      if (output.status === "ok" || output.status === "limited") {
        if (jointReceiptNeedsRejection(output, kind, session, guardContext)) {
          put(buildRejectedJointEntry(kind, output));
          jointReturnGuardAborted = true;
          continue;
        }
      }
    }
    put(output);
  }
  // 8. 同源核验 + 裁决限制实际可见性核验。
  const visibleProblems = visibleDecisionProblems(
    result.entries,
    decision,
    attributionStores,
    render !== null,
    extraLimitations.map((item) => item.code),
  );
  if (!jointMode) {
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
  }
  const jointState = jointMode ? evaluateJointConsumptionState(result, session, jointPlan, request, expectedCalls, visibleProblems, consumersBefore, guardContext, reusedReceiptEntries) : null;
  if (jointMode) {
    result.joint = {
      ...result.joint,
      version: JOINT_VERSION,
      entryPoint: JOINT_ENTRY_POINTS.joint,
      gate: jointState.gate,
      mode: jointPlan.mode,
      necessityReason: jointPlan.mode === "not-required" ? jointPlan.reason : null,
      purpose: authorization.purpose ?? null,
      scope: request.scope,
      stores: [...request.stores],
      dates: [...request.dates],
      effectiveAuthorization: effectiveAuthorization(authorization),
      batch: scopedFacts.batch,
      factVersion: scopedFacts.factVersion,
      rule: {
        ruleVersion: rule.ruleVersion,
        ruleStatus: rule.status,
        basis: decision.basis ? { ...decision.basis } : null,
        effective: decision.effective ? { ...decision.effective } : null,
        sha256: result.semantic?.loaded?.rules?.ruleDigests?.[rule.ruleVersion] ?? sha256Hex(JSON.stringify(canonical(rule))),
        evidence: Array.isArray(rule.evidence) ? [...rule.evidence] : [],
        adjudicator: typeof rule.adjudicator === "string" ? rule.adjudicator : null,
        decidedOn: typeof rule.decidedOn === "string" ? rule.decidedOn : null,
      },
      inputEventKeys: computeFacts.events.map((e) => `${e.id}@${e.revision}`),
      inputEventIds: computeFacts.events.map((e) => e.id),
      excluded: {
        byDecision: [...excludedByDecision],
        stops: decision.stopped.map((s) => ({ scope: s.scope, code: s.code, column: s.column ?? null, eventIds: [...(s.eventIds ?? [])] })),
        upstreamInterception: result.semantic?.upstreamInterception
          ? result.semantic.upstreamInterception.map((u) => ({ code: u.code, id: u.id ?? null, reason: u.reason ?? null }))
          : scopedFacts.issues.map((i) => ({ code: i.code, id: i.id ?? null })),
        attributionScopeLimitedStores: [...attributionStores],
      },
      constraints: result.semantic?.loaded?.constraints
        ? {
            constraintSetId: result.semantic.constraintSetId ?? null,
            sha256: result.semantic.loaded.constraints.sha256,
            content: {
              objectTypes: structuredClone(jointPlan.constraints.objectTypes),
              constraints: structuredClone(jointPlan.constraints.constraints),
            },
            checkedObjectKeys: result.semantic.objects.map((o) => o.key),
            checkedObjectCount: result.semantic.objects.length,
            semanticStatus: result.semantic.status,
            nonPassChecks: checkSummaryItems(result.semantic.checks, (c) => c.verdict !== "pass"),
            evolution: result.semantic.evolution ?? null,
          }
        : { mode: "not-required", reason: jointPlan.reason },
      consumption: consumptionEvidence(result.entries),
      sharedConsumptionOk: jointState.sharedConsumptionOk,
      displayOk: jointState.displayOk,
      bindingOk: jointState.bindingOk,
      verificationOk: result.verification ? result.verification.ok : null,
      semanticSelfClaim: result.semantic?.loaded?.constraints
        ? { computationVerified: result.semantic.computationVerified, consumptionVerified: result.semantic.consumptionVerified }
        : null,
    };
    result.joint.binding = {
      mode: jointPlan.mode,
      constraintSetId: jointPlan.mode === "required" ? (jointPlan.constraints.constraintSetId ?? null) : null,
      constraintsSha256: result.semantic?.loaded?.constraints?.sha256 ?? null,
      scope: request.scope,
      stores: [...request.stores],
      dates: [...request.dates],
      batch: scopedFacts.batch,
      factVersion: scopedFacts.factVersion,
      ruleVersion: rule.ruleVersion,
      reportReceipt: summarizeConsumption(result.entries.report),
      askReceipt: summarizeConsumption(result.entries.ask),
      ok: jointState.bindingOk && jointState.sharedConsumptionOk,
    };
  }
  return result;
}
