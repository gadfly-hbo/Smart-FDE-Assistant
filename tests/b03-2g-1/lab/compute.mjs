// B03-2G-1（09B-1）验收侧隔离小样 · 唯一精确计算。
// 只读已核事实对象与已确认规则对象，按当地日输出门店净额与退货展示（单位：分）。
// 性质：仅验收侧使用，不随插件、Skill 或教学资料分发；不读取预期文件；不是企业口径。
// 输入形状（C1 约定，字段名与值大小写固定，附加元数据允许）：
//   事实 {scope,batch,factVersion,currency,events:[{id,revision,store,date,type,amountMinor,originalSaleDate}],issues:[]}
//   规则 {scope,ruleVersion,status:"confirmed"|"pending",effectiveFrom,effectiveTo,netBasis,returnBasis}
import { createHash } from "node:crypto";

export const COMPUTE_VERSION = "b03-2g-1-daily-net-v1";
export const UNIT = "minor";
export const SUPPORTED_NET_BASIS = ["eventDate"];
export const SUPPORTED_RETURN_BASIS = ["eventDate", "originalSaleDate"];
const EVENT_FIELDS = ["id", "revision", "store", "date", "type", "amountMinor", "originalSaleDate"];
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIG = BigInt(Number.MIN_SAFE_INTEGER);
const DAY_MS = 86_400_000;

export class ComputeError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "ComputeError";
    this.code = code;
    this.details = details;
  }
}

export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

export function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function fail(code, message, details) {
  throw new ComputeError(code, message, details);
}

function toSafeMinor(bigValue) {
  if (bigValue > MAX_SAFE_BIG || bigValue < MIN_SAFE_BIG) {
    fail("AMOUNT_OVERFLOW", "累计金额超出安全整数分范围，拒绝输出舍入后的金额");
  }
  return Number(bigValue);
}

function absBig(value) {
  const big = BigInt(value);
  return big < 0n ? -big : big;
}

function pickEventFields(event) {
  return Object.fromEntries(EVENT_FIELDS.map((field) => [field, event[field]]));
}

/** 事实对象：缺失、类型、符号与冲突都在计算前拒绝；字节级相同的同 id 同修订重发只计一次并计数。 */
export function validateFacts(facts) {
  if (!isPlainObject(facts)) fail("FACTS_INVALID", "事实对象必须是普通 JSON 对象");
  for (const field of ["scope", "batch", "factVersion"]) {
    if (typeof facts[field] !== "string" || facts[field].length === 0) {
      fail("FACTS_FIELD_INVALID", `事实对象缺少字符串字段 ${field}`, { field });
    }
  }
  if (typeof facts.currency !== "string" || !/^[A-Z]{3}$/.test(facts.currency)) {
    fail("FACTS_CURRENCY_INVALID", "币种必须是三位大写字母", { currency: facts.currency });
  }
  if (!Array.isArray(facts.events)) fail("FACTS_EVENTS_INVALID", "events 必须是数组；缺失不是空");
  if (!Array.isArray(facts.issues)) fail("FACTS_ISSUES_INVALID", "issues 必须是数组；缺失不是无限制");

  const unique = new Map();
  let collapsedDuplicates = 0;
  facts.events.forEach((event, index) => {
    if (!isPlainObject(event)) fail("EVENT_INVALID", `events[${index}] 不是对象`, { index });
    if (typeof event.id !== "string" || event.id.length === 0) fail("EVENT_ID_INVALID", `events[${index}] 缺少稳定字符串 id`, { index });
    if (typeof event.revision !== "string" || event.revision.length === 0) {
      fail("EVENT_REVISION_INVALID", `事件 ${event.id} 缺少字符串 revision`, { id: event.id });
    }
    if (typeof event.store !== "string" || event.store.length === 0) fail("EVENT_STORE_INVALID", `事件 ${event.id} 缺少门店`, { id: event.id });
    if (!isIsoDate(event.date)) fail("EVENT_DATE_INVALID", `事件 ${event.id} 的 date 不是 ISO 日期`, { id: event.id, date: event.date });
    if (event.type !== "sale" && event.type !== "return") fail("EVENT_TYPE_INVALID", `事件 ${event.id} 的 type 只能是 sale/return`, { id: event.id });
    if (typeof event.amountMinor !== "number" || !Number.isSafeInteger(event.amountMinor)) {
      fail("EVENT_AMOUNT_INVALID", `事件 ${event.id} 的金额必须是带符号安全整数分`, { id: event.id });
    }
    if (event.type === "sale" && event.amountMinor < 0) fail("EVENT_SIGN_INVALID", `销售事件 ${event.id} 金额不得为负`, { id: event.id });
    if (event.type === "return" && event.amountMinor > 0) fail("EVENT_SIGN_INVALID", `退货事件 ${event.id} 按负数计`, { id: event.id });
    if (!(event.originalSaleDate === null || isIsoDate(event.originalSaleDate))) {
      fail("EVENT_ORIGINAL_DATE_INVALID", `事件 ${event.id} 的原销售日必须是 ISO 日期或 null`, { id: event.id });
    }
    const previous = unique.get(event.id);
    if (!previous) {
      unique.set(event.id, { revision: event.revision, fields: pickEventFields(event), event });
      return;
    }
    const sameRevision = previous.revision === event.revision;
    const sameContent = JSON.stringify(canonical(previous.fields)) === JSON.stringify(canonical(pickEventFields(event)));
    if (!sameRevision || !sameContent) {
      fail("EVENT_CONFLICT", `事件 ${event.id} 存在冲突版本；不取最后一行、不覆盖`, { id: event.id, revisions: [previous.revision, event.revision] });
    }
    collapsedDuplicates += 1;
  });

  return {
    events: [...unique.values()].map((item) => item.event),
    collapsedDuplicates,
  };
}

/** 规则对象：形状、状态、生效区间与日期基准；未决或撤回的规则不得进入正式计算。 */
export function validateRule(rule) {
  if (!isPlainObject(rule)) fail("RULE_INVALID", "规则对象必须是普通 JSON 对象");
  for (const field of ["scope", "ruleVersion"]) {
    if (typeof rule[field] !== "string" || rule[field].length === 0) fail("RULE_FIELD_INVALID", `规则缺少字符串字段 ${field}`, { field });
  }
  if (!["confirmed", "pending", "revoked"].includes(rule.status)) {
    fail("RULE_STATUS_INVALID", "规则 status 只能是 confirmed/pending/revoked", { status: rule.status });
  }
  if (!isIsoDate(rule.effectiveFrom) || !isIsoDate(rule.effectiveTo)) {
    fail("RULE_RANGE_INVALID", "规则生效区间必须是 ISO 日期闭区间", { effectiveFrom: rule.effectiveFrom, effectiveTo: rule.effectiveTo });
  }
  if (rule.effectiveFrom > rule.effectiveTo) fail("RULE_RANGE_INVALID", "规则生效区间起日不得晚于止日");
  if (!SUPPORTED_NET_BASIS.includes(rule.netBasis)) fail("BASIS_UNSUPPORTED", `不支持的净额日期基准 ${String(rule.netBasis)}`, { netBasis: rule.netBasis });
  if (!SUPPORTED_RETURN_BASIS.includes(rule.returnBasis)) {
    fail("BASIS_UNSUPPORTED", `不支持的退货展示日期基准 ${String(rule.returnBasis)}`, { returnBasis: rule.returnBasis });
  }
  return rule;
}

export function validateRequest(request) {
  if (!isPlainObject(request)) fail("REQUEST_INVALID", "请求必须是普通 JSON 对象");
  if (typeof request.scope !== "string" || request.scope.length === 0) fail("REQUEST_INVALID", "请求缺少 scope");
  for (const field of ["stores", "dates"]) {
    if (!Array.isArray(request[field])) fail("REQUEST_INVALID", `请求 ${field} 必须是数组；缺失不是全部`);
    if (request[field].length === 0) fail("REQUEST_EMPTY", `请求 ${field} 显式为空，拒绝而不继承默认范围`, { field });
    for (const value of request[field]) {
      if (typeof value !== "string" || value.length === 0) fail("REQUEST_INVALID", `请求 ${field} 含非字符串值`, { field });
    }
    if (new Set(request[field]).size !== request[field].length) fail("REQUEST_INVALID", `请求 ${field} 含重复值`, { field });
  }
  for (const date of request.dates) {
    if (!isIsoDate(date)) fail("REQUEST_INVALID", `请求日期 ${String(date)} 不是 ISO 日期`);
  }
  return request;
}

/**
 * 只把请求门店/请求日期（以及 originalSaleDate 规则下获准事件日期内的退货）投影给后续校验与累计。
 * 范围外事件不进金额校验、冲突校验、计数与限制金额，避免其改动影响获准展示或经错误/issues 泄漏。
 * 只有门店为规范非空字符串且明确不在请求门店内才算“明确外店”而排除；门店缺失、null、空字符串、
 * 纯空白或带首尾空白时无法证明其属于获准门店，保留给无标识受控拒绝，不得当作外店静默丢弃。
 * 非对象、缺日期等无法判明范围的条目同样保留给受控报错（错误文本不含金额/门店值）。
 */
export function scopeFactsForRequest(facts, request, rule, authorization) {
  if (!isPlainObject(facts) || !Array.isArray(facts.events) || !isPlainObject(request)) return facts;
  const reqStores = new Set(Array.isArray(request.stores) ? request.stores : []);
  const reqDates = new Set(Array.isArray(request.dates) ? request.dates : []);
  const authDates = authorization && isPlainObject(authorization) && Array.isArray(authorization.dates) ? new Set(authorization.dates) : null;
  const crossDayReturn = isPlainObject(rule) && rule.returnBasis === "originalSaleDate";
  const filtered = facts.events.filter((event) => {
    if (!isPlainObject(event)) return true;
    if (isProvableStore(event) && !reqStores.has(event.store)) return false;
    if (reqDates.has(event.date)) return true;
    if (!isIsoDate(event.date)) return true;
    if (crossDayReturn && event.type === "return") {
      return authDates ? authDates.has(event.date) : isIsoDate(event.date);
    }
    return false;
  });
  return { ...facts, events: filtered };
}

/** 门店可证明：非空字符串且无首尾空白；否则无法判断其是否属于请求/许可门店。 */
function isProvableStore(event) {
  return typeof event.store === "string" && event.store.length > 0 && event.store === event.store.trim();
}

/**
 * 投影后仍留在范围内却日期无法判明的事件：无法证明其在获准期间内，受控拒绝且不回显其 ID/日期/金额等明细。
 * 返回码沿用 EVENT_DATE_INVALID，只给出计数；范围外门店的坏日期不会进入这里。
 */
function assertScopedDatesProvable(scopedFacts) {
  if (!isPlainObject(scopedFacts) || !Array.isArray(scopedFacts.events)) return;
  const unprovable = scopedFacts.events.filter((event) => isPlainObject(event) && !isIsoDate(event.date)).length;
  if (unprovable > 0) {
    fail("EVENT_DATE_INVALID", "获准门店下存在日期无法判明的事件，无法证明其在获准期间内；未读取其明细，请修正事实对象后重试", { count: unprovable });
  }
}

/**
 * 投影后仍留在范围内却门店无法判明的事件（缺失、null、空字符串、纯空白或带首尾空白）：
 * 无法证明其属于获准门店，受控拒绝且不回显其 ID/金额/日期等明细。
 * 返回码沿用 EVENT_STORE_INVALID，只给出计数；明确外店已在投影时排除，不会进入这里。
 */
function assertScopedStoresProvable(scopedFacts) {
  if (!isPlainObject(scopedFacts) || !Array.isArray(scopedFacts.events)) return;
  const unprovable = scopedFacts.events.filter((event) => isPlainObject(event) && !isProvableStore(event)).length;
  if (unprovable > 0) {
    fail("EVENT_STORE_INVALID", "获准范围内存在门店无法判明的事件，无法证明其属于获准门店；未读取其明细，请修正事实对象后重试", { count: unprovable });
  }
}

function coversAttributionWindow(startDate, effectiveTo, authDates) {
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${effectiveTo}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
  for (let t = start; t <= end; t += DAY_MS) {
    const date = new Date(t).toISOString().slice(0, 10);
    if (!authDates.has(date)) return false;
  }
  return true;
}

/**
 * 唯一精确计算：所有金额累计使用 BigInt，仅在输出时转为安全整数；超安全范围明确 AMOUNT_OVERFLOW。
 * - 无已核事件的门店日：净额 null（missing），不是 0。
 * - 无归集到当天的退货行：展示 null（empty，留空）；有零退货：0（observed）。
 * - returnBasis=originalSaleDate 且退货缺原单关联：该店展示完整性待核（incomplete，展示留空），
 *   净额保留，限制中记录获准范围内的局部金额与待核金额。
 * - 跨日归因所需事件日期超出 authorization.dates：相关行限用（incomplete/limited，展示留空），不以局部和冒充完整。
 */
export function computeDailyNet(args = {}) {
  const { facts, rule, request, authorization } = isPlainObject(args) ? args : {};
  validateRequest(request);
  validateRule(rule);
  if (rule.status === "pending") fail("RULE_PENDING", `规则 ${rule.ruleVersion} 未决，不得正式计算`, { ruleVersion: rule.ruleVersion });
  if (rule.status === "revoked") fail("RULE_REVOKED", `规则 ${rule.ruleVersion} 已撤回`, { ruleVersion: rule.ruleVersion });

  // 先核有效范围：事实对象形状与事实/规则/请求 scope 不一致时，在读取任何事件明细前受控拒绝，错误不带事件 ID/金额/日期。
  if (!isPlainObject(facts)) fail("FACTS_INVALID", "事实对象必须是普通 JSON 对象");
  if (typeof facts.scope !== "string" || facts.scope.length === 0) fail("FACTS_FIELD_INVALID", "事实对象缺少字符串字段 scope", { field: "scope" });
  if (facts.scope !== rule.scope || rule.scope !== request.scope) {
    fail("SCOPE_MISMATCH", "事实、规则与请求的范围不一致，不按默认成功", { scope: request.scope });
  }

  const scopedFacts = scopeFactsForRequest(facts, request, rule, authorization);
  assertScopedDatesProvable(scopedFacts);
  assertScopedStoresProvable(scopedFacts);
  const { events, collapsedDuplicates } = validateFacts(scopedFacts);
  for (const date of request.dates) {
    if (date < rule.effectiveFrom || date > rule.effectiveTo) {
      fail("DATE_OUT_OF_RULE_RANGE", `请求日 ${date} 不在规则 ${rule.ruleVersion} 的生效闭区间内`, { date });
    }
  }

  const authDates = authorization && isPlainObject(authorization) && Array.isArray(authorization.dates) ? new Set(authorization.dates) : null;
  const limitations = [];
  if (facts.issues.length > 0) {
    limitations.push({ code: "FACTS_ISSUES", message: "事实对象带受限说明，结果不可当作全量", issueCount: facts.issues.length });
  }

  const netByKey = new Map();
  const displayByKey = new Map();
  const unlinkedByStore = new Map();
  for (const event of events) {
    const netKey = `${event.store}\\u0000${event.date}`;
    netByKey.set(netKey, (netByKey.get(netKey) ?? 0n) + BigInt(event.amountMinor));
    if (event.type !== "return") continue;
    const displayDate = rule.returnBasis === "originalSaleDate" ? event.originalSaleDate : event.date;
    const returnMinor = absBig(event.amountMinor);
    if (displayDate === null) {
      const entry = unlinkedByStore.get(event.store) ?? { store: event.store, events: [], pendingBig: 0n };
      entry.events.push(event.id);
      entry.pendingBig += returnMinor;
      unlinkedByStore.set(event.store, entry);
      continue;
    }
    const displayKey = `${event.store}\\u0000${displayDate}`;
    displayByKey.set(displayKey, (displayByKey.get(displayKey) ?? 0n) + returnMinor);
  }

  const rows = [];
  for (const store of request.stores) {
    const unlinked = unlinkedByStore.get(store);
    const scopeLimitedDates = new Set();
    if (rule.returnBasis === "originalSaleDate" && authDates !== null) {
      for (const date of request.dates) {
        if (!coversAttributionWindow(date, rule.effectiveTo, authDates)) scopeLimitedDates.add(date);
      }
    }
    for (const date of request.dates) {
      const netKey = `${store}\\u0000${date}`;
      const hasNet = netByKey.has(netKey);
      const scopeLimited = scopeLimitedDates.has(date);
      const attributed = displayByKey.get(netKey);
      const row = {
        store,
        date,
        netMinor: hasNet ? toSafeMinor(netByKey.get(netKey)) : null,
        netState: hasNet ? "observed" : "missing",
        returnDisplayMinor: null,
        returnDisplayState: "empty",
      };
      if (scopeLimited || unlinked) {
        row.returnDisplayMinor = null;
        row.returnDisplayState = "incomplete";
      } else if (attributed !== undefined) {
        row.returnDisplayMinor = toSafeMinor(attributed);
        row.returnDisplayState = "observed";
      }
      rows.push(row);
    }
    if (scopeLimitedDates.size > 0) {
      limitations.push({
        code: "RETURN_ATTRIBUTION_SCOPE_LIMITED",
        message: "退货跨日归因的事件日期超出获准范围，相关展示限用留空，不以局部值冒充完整",
        store,
        dates: request.dates.filter((date) => scopeLimitedDates.has(date)),
      });
    }
    if (unlinked) {
      const attributable = {};
      for (const date of request.dates) {
        if (scopeLimitedDates.has(date)) continue;
        const value = displayByKey.get(`${store}\\u0000${date}`);
        if (value !== undefined) attributable[date] = toSafeMinor(value);
      }
      limitations.push({
        code: "RETURN_ORIGINAL_LINK_MISSING",
        message: "退货缺原单关联，退货展示完整性待核；净额保留，只给有依据的局部金额",
        store,
        eventIds: [...unlinked.events],
        pendingReturnMinor: toSafeMinor(unlinked.pendingBig),
        attributableReturnMinorByDate: attributable,
      });
    }
  }

  const result = {
    status: limitations.length > 0 ? "limited" : "ok",
    computeVersion: COMPUTE_VERSION,
    unit: UNIT,
    currency: facts.currency,
    scope: facts.scope,
    batch: facts.batch,
    factVersion: facts.factVersion,
    ruleVersion: rule.ruleVersion,
    netBasis: rule.netBasis,
    returnBasis: rule.returnBasis,
    ruleEffective: { from: rule.effectiveFrom, to: rule.effectiveTo },
    stores: [...request.stores],
    dates: [...request.dates],
    eventsApplied: events.length,
    collapsedDuplicateEvents: collapsedDuplicates,
    rows,
    limitations,
  };
  result.computeDigest = sha256Hex(JSON.stringify(canonical(result)));
  return result;
}
