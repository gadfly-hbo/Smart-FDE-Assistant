// E01 隔离教学：合成会员月事实的最小转换。只处理身份、粒度、覆盖、严格键与隔离，
// 不计算净额、知识规则或任何企业默认口径。输入可替换；原始输入保持不变。
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const E01_FORMAT = "sfde-e01-teaching-input";
export const E01_FORMAT_VERSION = 1;
export const STRICT_MEMBER_KEY = /^M[0-9]{4}$/;
export const MONTH_KEY = /^20[0-9]{2}-(0[1-9]|1[0-2])$/;
export const ISO_DATE = /^20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;

export class E01InputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "E01InputError";
    this.code = code;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function mergeInput(base, patch) {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = mergeInput(out[k], v);
    else out[k] = v;
  }
  return out;
}

/** 读取并解析 E01 输入；extends 只做对象深合并，数组整体替换。 */
export function loadInput(path, seen = new Set()) {
  const abs = resolve(path);
  if (seen.has(abs)) throw new E01InputError("INPUT_EXTENDS_CYCLE", `输入继承成环：${abs}`);
  seen.add(abs);
  let raw;
  try {
    raw = JSON.parse(readFileSync(abs, "utf8"));
  } catch (err) {
    throw new E01InputError("INPUT_UNREADABLE", `无法读取输入 ${abs}：${err.message}`);
  }
  if (!isPlainObject(raw)) throw new E01InputError("INPUT_INVALID", "输入必须是 JSON 对象");
  if (typeof raw.extends === "string") {
    const parent = loadInput(resolve(dirname(abs), raw.extends), seen);
    const { extends: _ignored, ...rest } = raw;
    return mergeInput(parent, rest);
  }
  return raw;
}

export function monthRange(from, to) {
  if (!MONTH_KEY.test(from ?? "") || !MONTH_KEY.test(to ?? "")) {
    throw new E01InputError("INPUT_INVALID", `coverage.from/to 必须是 YYYY-MM：${from}..${to}`);
  }
  const [fy, fm] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  const out = [];
  for (let y = fy, m = fm; y < ty || (y === ty && m <= tm); m += 1) {
    if (m > 12) {
      m = 1;
      y += 1;
    }
    out.push(`${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}`);
  }
  return out;
}

function nextMonth(month) {
  const [y, m] = month.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

export function monthsBetween(from, to) {
  const out = [];
  for (let m = from; m <= to; m = nextMonth(m)) out.push(m);
  return out;
}

function validateBasics(input) {
  if (!isPlainObject(input)) throw new E01InputError("INPUT_INVALID", "输入必须是对象");
  if (input.format !== E01_FORMAT) throw new E01InputError("INPUT_FORMAT", `format 必须为 ${E01_FORMAT}`);
  if (input.formatVersion !== E01_FORMAT_VERSION) throw new E01InputError("INPUT_VERSION", `formatVersion 必须为 ${E01_FORMAT_VERSION}`);
  if (input.teachingScope !== "synthetic-teaching") throw new E01InputError("INPUT_SCOPE", "teachingScope 必须为 synthetic-teaching");
  if (typeof input.datasetId !== "string" || input.datasetId.length === 0) throw new E01InputError("INPUT_INVALID", "datasetId 不能为空");
  if (!MONTH_KEY.test(input.baseline ?? "")) throw new E01InputError("INPUT_INVALID", "baseline 必须是 YYYY-MM");
  if (!MONTH_KEY.test(input.analysisMonth ?? "")) throw new E01InputError("INPUT_INVALID", "analysisMonth 必须是 YYYY-MM");
  if (!MONTH_KEY.test(input.cohortMonth ?? "")) throw new E01InputError("INPUT_INVALID", "cohortMonth 必须是 YYYY-MM");
  if (!isPlainObject(input.coverage)) throw new E01InputError("INPUT_INVALID", "coverage 必须是对象");
  if (!isPlainObject(input.authorization)) throw new E01InputError("INPUT_INVALID", "authorization 必须是对象");
  if (input.authorization.status !== "granted") throw new E01InputError("AUTHORIZATION_DENIED", "当次授权不是 granted，停止正式输出");
  for (const key of ["from", "to"]) {
    const v = input.authorization[key];
    if (v !== undefined && (typeof v !== "string" || !MONTH_KEY.test(v))) {
      throw new E01InputError("INPUT_INVALID", `authorization.${key} 必须是 YYYY-MM`);
    }
  }
  if (input.authorization.from && input.authorization.to && input.authorization.from > input.authorization.to) {
    throw new E01InputError("INPUT_INVALID", "authorization.from 不能晚于 authorization.to");
  }
}

function monthOfDate(date) {
  return typeof date === "string" && ISO_DATE.test(date) ? date.slice(0, 7) : null;
}

function isMonthAuthorized(input, denied, month) {
  if (typeof month !== "string") return true;
  if (denied.has(month)) return false;
  const from = input.authorization.from;
  const to = input.authorization.to;
  if (typeof from === "string" && month < from) return false;
  if (typeof to === "string" && month > to) return false;
  return true;
}

/** 权威替代须 status=valid、带非空 factId 与非空白版本、显式 rows 数组且每行严格键与月份合规；显式 rows:[] 为已核空集。 */
function isUsableAuthoritativeForMonth(fact, month) {
  if (!isPlainObject(fact) || fact.status !== "valid") return false;
  if (!Array.isArray(fact.months) || !fact.months.includes(month)) return false;
  // 缺 factId 或空白版本不能追溯与替代：既不能引用，也不能证明该月已被完整核过。
  if (typeof fact.factId !== "string" || fact.factId.trim().length === 0) return false;
  if (typeof fact.version !== "string" || fact.version.trim().length === 0) return false;
  if (!Array.isArray(fact.rows)) return false;
  return fact.rows.every(
    (row) =>
      isPlainObject(row) &&
      typeof row.memberId === "string" &&
      STRICT_MEMBER_KEY.test(row.memberId) &&
      typeof row.month === "string" &&
      MONTH_KEY.test(row.month) &&
      fact.months.includes(row.month),
  );
}

function buildCoverage(input) {
  const months = monthRange(input.coverage.from, input.coverage.to);
  const missing = new Set(Array.isArray(input.coverage.missingMonths) ? input.coverage.missingMonths : []);
  const denied = new Set(Array.isArray(input.authorization.deniedMonths) ? input.authorization.deniedMonths : []);
  const facts = Array.isArray(input.authoritativeFacts) ? input.authoritativeFacts : [];
  const coverage = {};
  const authoritativeByMonth = new Map();
  // 同一 factId 以数组中最后一条声明为准：后补的 invalid 正式更正会撤回同 factId 的旧 valid 版本，不绕过更正。
  const latestByFactId = new Map();
  facts.forEach((fact, index) => {
    if (!isPlainObject(fact)) return;
    const key = typeof fact.factId === "string" && fact.factId.length > 0 ? `id:${fact.factId}` : `idx:${index}`;
    latestByFactId.set(key, { fact, index });
  });
  const factEntries = [...latestByFactId.values()];
  for (const month of months) {
    // 先核当次授权 from/to 与拒绝月：无权月份直接判 unauthorized，不再查替代，也不被失效叠加降级。
    if (!isMonthAuthorized(input, denied, month)) {
      coverage[month] = { status: "unauthorized", source: "none" };
      continue;
    }
    const candidates = factEntries.filter((x) => Array.isArray(x.fact.months) && x.fact.months.includes(month));
    const usable = candidates.filter((x) => isUsableAuthoritativeForMonth(x.fact, month));
    if (usable.length > 0) {
      const chosen = usable[usable.length - 1];
      coverage[month] = { status: "present", source: "authoritative" };
      authoritativeByMonth.set(month, chosen.fact);
      continue;
    }
    if (missing.has(month)) {
      if (candidates.length > 0) {
        coverage[month] = { status: "invalid", source: "authoritative-invalid" };
      } else {
        coverage[month] = { status: "missing", source: "none" };
      }
      continue;
    }
    coverage[month] = { status: "present", source: "raw" };
  }
  return { coverage, authoritativeByMonth };
}

function storeLookup(storeMaster) {
  return (storeCode, month) => {
    if (typeof storeCode !== "string" || storeCode.length === 0) return null;
    const candidates = (Array.isArray(storeMaster) ? storeMaster : []).filter(
      (s) => s && s.storeCode === storeCode && s.effectiveFrom <= `${month}-01` && s.effectiveTo >= `${month}-01`,
    );
    return candidates.length > 0 ? candidates[0].storeName ?? null : null;
  };
}

/**
 * 构建可靠事实。返回 facts（会员月粒度）、quarantine（被隔离的输入行）、coverage（逐月有效覆盖）。
 * 不写净额、知识规则或企业默认口径。
 */
export function buildFacts(input) {
  validateBasics(input);
  const { coverage, authoritativeByMonth } = buildCoverage(input);
  const denied = new Set(Array.isArray(input.authorization.deniedMonths) ? input.authorization.deniedMonths : []);
  const resolveStore = storeLookup(input.storeMaster);
  const facts = [];
  const quarantine = [];
  const byKey = new Map();
  // 原片月份中因严格键被隔离的行数：有隔离行的月份不能证明覆盖完整（隔离行可能是任意成员）。
  const quarantinedRawMonths = new Map();

  const addRow = (row, source, rowIndex) => {
    if (!isPlainObject(row)) {
      quarantine.push({ source, rowIndex, reason: "ROW_NOT_OBJECT" });
      return;
    }
    const month = row.month;
    // 先核当次授权：拒绝月或授权范围外行既不进入事实，也不把会员信息写入隔离回显。
    if (!isMonthAuthorized(input, denied, month)) return;
    const memberId = row.memberId;
    if (typeof memberId !== "string" || !STRICT_MEMBER_KEY.test(memberId)) {
      quarantine.push({ source, rowIndex, memberId: memberId ?? null, reason: "INVALID_MEMBER_KEY" });
      if (source === "raw" && typeof month === "string" && MONTH_KEY.test(month)) {
        quarantinedRawMonths.set(month, (quarantinedRawMonths.get(month) ?? 0) + 1);
      }
      return;
    }
    if (typeof month !== "string" || !MONTH_KEY.test(month)) {
      quarantine.push({ source, rowIndex, memberId, month: month ?? null, reason: "INVALID_MONTH" });
      return;
    }
    const storeCode = row.storeCode;
    const storeName = resolveStore(storeCode, month);
    const key = `${memberId}|${month}`;
    const existing = byKey.get(key);
    if (existing) {
      if (storeCode && !existing.stores.includes(storeCode)) existing.stores.push(storeCode);
      if (storeName && !existing.storeNames.includes(storeName)) existing.storeNames.push(storeName);
      existing.duplicateRows += 1;
      return;
    }
    const fact = {
      memberId,
      month,
      stores: storeCode ? [storeCode] : [],
      storeNames: storeName ? [storeName] : [],
      storeMatched: storeName !== null,
      sources: [source],
      duplicateRows: 0,
    };
    byKey.set(key, fact);
    facts.push(fact);
  };

  (Array.isArray(input.memberMonths) ? input.memberMonths : []).forEach((row, i) => {
    const m = isPlainObject(row) ? row.month : undefined;
    // 已被权威替代事实覆盖的月份，旧原片残留行不混入替代结果；
    // 标为缺片、更正失效或无权的月份，残留原片行同样不是有效证据，不进入事实也不回显。
    if (typeof m === "string" && authoritativeByMonth.has(m)) return;
    if (typeof m === "string" && coverage[m] && coverage[m].status !== "present") return;
    addRow(row, "raw", i + 1);
  });
  for (const [month, fact] of authoritativeByMonth) {
    fact.rows.filter((row) => row.month === month).forEach((row, i) => {
      addRow(row, `authoritative:${fact.factId ?? "unknown"}:${fact.version ?? "unknown"}`, i + 1);
    });
  }

  const firstOrders = new Map();
  (Array.isArray(input.firstOrders) ? input.firstOrders : []).forEach((row, i) => {
    // 先核当次授权：拒绝月（deniedMonths）的首单证据既不进入事实，也不把会员信息写入隔离回显。
    // authorization.from/to 只限定会员月覆盖窗口；窗口前的首单日期仍是已持有的首单证据（如起点前首单）。
    const firstOrderMonth = isPlainObject(row) ? monthOfDate(row.firstOrderDate) : null;
    if (typeof firstOrderMonth === "string" && denied.has(firstOrderMonth)) return;
    if (!isPlainObject(row) || typeof row.memberId !== "string" || !STRICT_MEMBER_KEY.test(row.memberId)) {
      quarantine.push({ source: "firstOrders", rowIndex: i + 1, memberId: row && row.memberId, reason: "INVALID_MEMBER_KEY" });
      return;
    }
    const date = row.firstOrderDate;
    if (date !== null && (typeof date !== "string" || !ISO_DATE.test(date))) {
      quarantine.push({ source: "firstOrders", rowIndex: i + 1, memberId: row.memberId, reason: "INVALID_FIRST_ORDER_DATE" });
      return;
    }
    if (row.status !== "verified" && row.status !== "missing") {
      quarantine.push({ source: "firstOrders", rowIndex: i + 1, memberId: row.memberId, reason: "INVALID_FIRST_ORDER_STATUS" });
      return;
    }
    firstOrders.set(row.memberId, { firstOrderDate: date, status: row.status });
  });

  // 原片月份若有严格键行被隔离，只能证明“看到的行”，不能证明该月覆盖完整：降为 incomplete，不当作完整连续证据。
  for (const [month, count] of quarantinedRawMonths) {
    if (coverage[month]?.status === "present" && coverage[month]?.source === "raw") {
      coverage[month] = { status: "incomplete", source: "raw", quarantinedRows: count };
    }
  }
  facts.sort((a, b) => a.memberId.localeCompare(b.memberId) || a.month.localeCompare(b.month));
  return {
    inputMeta: {
      datasetId: input.datasetId,
      baseline: input.baseline,
      analysisMonth: input.analysisMonth,
      cohortMonth: input.cohortMonth,
      coverageWindow: { from: input.coverage.from, to: input.coverage.to },
    },
    facts,
    firstOrders,
    quarantine,
    coverage,
  };
}

function monthsInHalfOpen(fromInclusive, toExclusive) {
  const out = [];
  if (typeof fromInclusive !== "string" || typeof toExclusive !== "string") return out;
  for (let m = fromInclusive; m < toExclusive; m = nextMonth(m)) out.push(m);
  return out;
}

function attributionFor(memberId, built, input) {
  const prior = built.facts.filter((f) => f.memberId === memberId && f.month < input.analysisMonth).sort((a, b) => a.month.localeCompare(b.month));
  const first = built.firstOrders.get(memberId);
  const earliestPriorMonth = prior.length > 0 ? prior[0].month : null;
  if (!first || first.status !== "verified" || !first.firstOrderDate) {
    return { memberId, group: "pending", priorMonth: null, reason: "FIRST_ORDER_MISSING" };
  }
  if (earliestPriorMonth && monthOfDate(first.firstOrderDate) > earliestPriorMonth) {
    return { memberId, group: "conflict", priorMonth: null, reason: "FIRST_ORDER_CONFLICT", firstOrderMonth: monthOfDate(first.firstOrderDate), earliestPriorMonth };
  }
  // 只使用统计起点（baseline）至分析月前的区间内活跃判定“归最近活跃月”；起点改月后旧区间外月份不再直接沿用。
  const inBaselinePrior = prior.filter((f) => f.month >= input.baseline);
  if (inBaselinePrior.length > 0) {
    const candidateMonth = inBaselinePrior[inBaselinePrior.length - 1].month;
    // 候选月之后到分析月之间若有缺片/失效/无权，不能断言该月就是最近活跃月（如十月缺片不确定归四月）。
    const gaps = monthsInHalfOpen(nextMonth(candidateMonth), input.analysisMonth).filter((m) => built.coverage[m]?.status !== "present");
    if (gaps.length > 0) {
      return { memberId, group: "pending", priorMonth: null, reason: "PRIOR_COVERAGE_GAP", gapMonths: gaps };
    }
    return { memberId, group: "prior-month", priorMonth: candidateMonth, reason: "PRIOR_ACTIVITY" };
  }
  // 区间内无已核更早活跃时，首单月份（不早于 baseline）之后覆盖须完整，才能区分起点前、纯新与缺证。
  const windowStart = input.baseline > monthOfDate(first.firstOrderDate) ? input.baseline : monthOfDate(first.firstOrderDate);
  const windowGaps = monthsInHalfOpen(windowStart, input.analysisMonth).filter((m) => built.coverage[m]?.status !== "present");
  if (windowGaps.length > 0) {
    return { memberId, group: "pending", priorMonth: null, reason: "PRIOR_COVERAGE_GAP", gapMonths: windowGaps };
  }
  if (first.firstOrderDate < `${input.baseline}-01`) {
    return { memberId, group: "before-baseline", priorMonth: null, reason: "FIRST_ORDER_BEFORE_BASELINE" };
  }
  return { memberId, group: "new", priorMonth: null, reason: "NO_PRIOR_ACTIVITY" };
}

/**
 * 十一月分母与归属。pendingAllowed=false 时，待核或冲突成员阻断正式表并保留异常说明。
 * 分析月原片有严格键行被隔离（incomplete）时仍出诊断表供核对，但入口按隔离异常拒绝写出；无覆盖、失效或无权时阻断。
 */
export function analyzeNovember(input, built, options = {}) {
  const pendingAllowed = options.pendingAllowed !== false;
  const analysisCoverageStatus = built.coverage[input.analysisMonth]?.status ?? "missing";
  if (analysisCoverageStatus !== "present" && analysisCoverageStatus !== "incomplete") {
    const reason =
      analysisCoverageStatus === "unauthorized"
        ? "UNAUTHORIZED"
        : analysisCoverageStatus === "invalid"
          ? "AUTHORITATIVE_INVALID"
          : "RAW_SHARD_MISSING";
    return {
      status: "limited",
      blocked: true,
      reason,
      anomalies: [],
      denominator: null,
      sharePercent: null,
      rows: null,
      coverageStatus: analysisCoverageStatus,
    };
  }
  const november = built.facts.filter((f) => f.month === input.analysisMonth);
  const unique = new Map();
  for (const f of november) if (!unique.has(f.memberId)) unique.set(f.memberId, f);
  const rows = [...unique.keys()].sort().map((memberId) => attributionFor(memberId, built, input));
  const pending = rows.filter((r) => r.group === "pending" || r.group === "conflict");
  const share = (n) => Math.round((10000 / n) / 100);
  if (!pendingAllowed && pending.length > 0) {
    return {
      status: "blocked",
      blocked: true,
      reason: "PENDING_NOT_ALLOWED",
      anomalies: pending.map((r) => ({ memberId: r.memberId, group: r.group, reason: r.reason })),
      denominator: null,
      sharePercent: null,
      rows: null,
    };
  }
  const denominator = rows.length;
  return {
    status: "ok",
    blocked: false,
    reason: null,
    anomalies: pending.map((r) => ({ memberId: r.memberId, group: r.group, reason: r.reason })),
    denominator,
    sharePercent: denominator > 0 ? share(denominator) : null,
    rows: rows.map((r) => ({ ...r, sharePercent: denominator > 0 ? share(denominator) : null })),
  };
}

function gapReason(gaps) {
  if (gaps.some((g) => g.status === "unauthorized")) return "UNAUTHORIZED";
  if (gaps.some((g) => g.status === "invalid")) return "AUTHORITATIVE_INVALID";
  if (gaps.some((g) => g.status === "incomplete")) return "RAW_SHARD_INCOMPLETE";
  return "RAW_SHARD_MISSING";
}

/** 逐问核证所需的最少补证说明；缺证、失效、无权与原片不完整分别说明，不把缺证当零。 */
function gapEvidence(reason) {
  if (reason === "UNAUTHORIZED") return "恢复缺失月份的访问授权后，按当前有效事实重新核验；不直接恢复上次结论。";
  if (reason === "RAW_SHARD_INCOMPLETE") {
    return "修复或补证该月被隔离的严格键行后重新核验，或提供获准的同用途、同粒度、同身份、同版本权威事实。";
  }
  return "补缺失月份的会员月事实，或提供获准的同用途、同粒度、同身份、同版本权威事实。";
}

/**
 * 四月人群与两问，逐问核证。人群起点月与分析月决定集合边界；第一问只需两月完整有效覆盖，
 * 第二问需要人群起点月至分析月完整有效覆盖。起点月无有效覆盖时人群本身不可枚举，cohortSize 为 null 而非 0。
 */
export function analyzeCohort(input, built) {
  const cohortFacts = built.facts.filter((f) => f.month === input.cohortMonth);
  const cohort = [...new Set(cohortFacts.map((f) => f.memberId))].sort();
  const novemberMembers = new Set(built.facts.filter((f) => f.month === input.analysisMonth).map((f) => f.memberId));
  const q1Members = cohort.filter((m) => !novemberMembers.has(m));
  const cohortStatus = built.coverage[input.cohortMonth]?.status ?? "missing";
  const analysisStatus = built.coverage[input.analysisMonth]?.status ?? "missing";
  const cohortKnown = cohortStatus === "present";
  const q1Covered = cohortStatus === "present" && analysisStatus === "present";
  // 两月状态都核：无权优先于失效，失效优先于原片不完整，与第二问的缺口原因保持同一优先级。
  const q1Statuses = [cohortStatus, analysisStatus];
  const q1Reason = q1Covered
    ? null
    : q1Statuses.includes("unauthorized")
      ? "UNAUTHORIZED"
      : q1Statuses.includes("invalid")
        ? "AUTHORITATIVE_INVALID"
        : q1Statuses.includes("incomplete")
          ? "RAW_SHARD_INCOMPLETE"
          : "COHORT_OR_ANALYSIS_MONTH_NOT_COVERED";
  const range = monthsBetween(input.cohortMonth, input.analysisMonth);
  const gapMap = new Map(
    range.filter((m) => built.coverage[m]?.status !== "present").map((m) => [m, { month: m, status: built.coverage[m]?.status ?? "missing" }]),
  );
  if (!q1Covered) {
    for (const [m, st] of [[input.cohortMonth, cohortStatus], [input.analysisMonth, analysisStatus]]) {
      if (st !== "present" && !gapMap.has(m)) gapMap.set(m, { month: m, status: st });
    }
  }
  const gaps = [...gapMap.values()].sort((a, b) => a.month.localeCompare(b.month));
  let q2;
  if (gaps.length > 0) {
    const reason = gapReason(gaps);
    q2 = {
      status: "limited",
      count: null,
      memberIds: null,
      reason,
      gapMonths: gaps.map((g) => g.month),
      minimalEvidence: gapEvidence(reason),
    };
  } else {
    const activeAfterApril = new Set(built.facts.filter((f) => f.month > input.cohortMonth && f.month <= input.analysisMonth).map((f) => f.memberId));
    const members = cohort.filter((m) => !activeAfterApril.has(m));
    q2 = { status: "ok", count: members.length, memberIds: members, reason: null, gapMonths: [], minimalEvidence: null };
  }
  return {
    cohortMonth: input.cohortMonth,
    cohortSize: cohortKnown ? cohort.length : null,
    cohortMemberIds: cohortKnown ? cohort : null,
    aprilCameButNovemberNot: {
      status: q1Covered ? "ok" : "limited",
      count: q1Covered ? q1Members.length : null,
      memberIds: q1Covered ? q1Members : null,
      reason: q1Reason,
    },
    cohortStatus,
    aprilOnwardNeverCame: q2,
  };
}

/** 只有月合计、没有会员月身份时，指出缺口，不承诺正式供给。 */
export function assessSufficiency(input, built) {
  const hasMemberRows = Array.isArray(input.memberMonths) && input.memberMonths.length > 0;
  const hasTotalsOnly = Array.isArray(input.monthTotals) && input.monthTotals.length > 0 && !hasMemberRows;
  if (hasTotalsOnly) {
    return {
      status: "insufficient",
      code: "MONTH_TOTAL_ONLY",
      missing: ["会员月身份", "首单证据", "跨月关联或原端集合能力"],
      formalSupply: "not-promised",
      note: "月合计不能还原跨月身份，也不能替代十一月对象级归属；未承诺正式供给。",
    };
  }
  if (built.facts.length === 0) {
    return {
      status: "insufficient",
      code: "NO_MEMBER_MONTH_FACTS",
      missing: ["会员月事实"],
      formalSupply: "not-promised",
      note: "没有可用会员月事实，不能构造正式人群或分母。",
    };
  }
  return { status: "sufficient", code: null, missing: [], formalSupply: "analysis-only", note: null };
}
