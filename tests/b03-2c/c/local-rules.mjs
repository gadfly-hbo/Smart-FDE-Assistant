// B03-2C (08C) · 场景 C 当地裁决的唯一维护入口（验收侧材料，不随包分发）。
// 只管规则：构造、加载、形状校验、适用裁决、撤回/失效/恢复。
// 不做清洗、不去重、不算金额、不读独立预期。事实由 08B 维护，公共计算由 09B 维护。
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const SCOPE = "C";
export const CURRENCY = "CNY";
export const RULE_STATUSES = ["pending", "confirmed", "withdrawn"];
export const NET_BASES = ["eventDate"];
export const RETURN_BASES = ["eventDate", "originalSaleDate"];
export const CORE_FIELDS = ["scope", "ruleVersion", "status", "effectiveFrom", "effectiveTo", "netBasis", "returnBasis"];
export const META_FIELDS = ["currency", "adjudicator", "decidedOn", "evidence", "display", "note", "history"];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
// 本目录内已知合成材料：未决轮材料只作背景，不构成确认依据；裁决材料登记其裁决的关键定义与适用范围。
// 只做白名单比对，不读取任意证据路径、不访问企业原件或验收侧独立预期。
const PENDING_MATERIALS = new Set(["rounds/round-1-unadjudicated.md", "rules/r0-pending.json"]);
const ADJUDICATION_MATERIALS = new Map([
  ["rounds/round-2-confirmed-r1.md", Object.freeze({ scope: "C", currency: "CNY", effectiveFrom: "2026-01-31", effectiveTo: "2026-02-01", netBasis: "eventDate", returnBasis: "eventDate" })],
  ["rounds/round-3-local-variant-r2.md", Object.freeze({ scope: "C", currency: "CNY", effectiveFrom: "2026-01-31", effectiveTo: "2026-02-01", netBasis: "eventDate", returnBasis: "originalSaleDate" })],
]);
const RULE_DIR = join(dirname(fileURLToPath(import.meta.url)), "rules");

export class RuleError extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.name = "RuleError";
    this.code = code;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isIsoDate(v) {
  return typeof v === "string" && ISO_DATE.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
}

function within(date, from, to) {
  return isIsoDate(date) && isIsoDate(from) && isIsoDate(to) && from <= to && date >= from && date <= to;
}

function normalizeEvidenceRef(ref) {
  return ref.trim().replace(/^\.\//, "");
}

function adjudicationMatches(rule, def) {
  return def.scope === rule.scope
    && def.currency === rule.currency
    && def.effectiveFrom === rule.effectiveFrom
    && def.effectiveTo === rule.effectiveTo
    && def.netBasis === rule.netBasis
    && def.returnBasis === rule.returnBasis;
}

/** 已知裁决材料及其关键定义（只读副本）；仅本目录合成材料，不读取任意路径。 */
export function adjudicationMaterials() {
  return [...ADJUDICATION_MATERIALS.entries()].map(([ref, def]) => ({ ref, ...def }));
}

/**
 * 确认依据核对：引用必须是本目录已知材料（去空白、去前导 ./ 后精确匹配）；
 * 未决轮材料只作背景；至少一份被引用的裁决材料须与当前 scope、币种、生效区间、净额与退货口径一致。
 * 材料内版本名不要求与规则版本同名，故未决规则可引用匹配裁决确认。
 */
function checkEvidence(rule) {
  const errors = [];
  const refs = rule.evidence.map(normalizeEvidenceRef);
  const unknown = refs.filter((r) => !PENDING_MATERIALS.has(r) && !ADJUDICATION_MATERIALS.has(r));
  if (unknown.length > 0) errors.push(`EVIDENCE_UNKNOWN_MATERIAL:${unknown.join(",")}`);
  const cited = refs.filter((r) => ADJUDICATION_MATERIALS.has(r));
  if (cited.length === 0) {
    errors.push(refs.every((r) => PENDING_MATERIALS.has(r)) ? "EVIDENCE_ONLY_PENDING_MATERIAL" : "EVIDENCE_NOT_ADJUDICATION");
  } else if (!cited.some((r) => adjudicationMatches(rule, ADJUDICATION_MATERIALS.get(r)))) {
    errors.push("EVIDENCE_DEFINITIONS_MISMATCH");
  }
  return errors;
}

function hasValidTransitionHistory(history) {
  return Array.isArray(history) && history.every((h) =>
    isPlainObject(h)
      && RULE_STATUSES.includes(h.from)
      && RULE_STATUSES.includes(h.to)
      && typeof h.by === "string" && h.by.trim() !== ""
      && isIsoDate(h.at)
      && typeof h.reason === "string" && h.reason.trim() !== "");
}

/** 形状校验：字段名与取值大小写固定；未知字段、未决却带口径、已确认却缺裁决人均视为不兼容。 */
export function validateRule(rule) {
  const errors = [];
  if (!isPlainObject(rule)) return { ok: false, errors: ["RULE_NOT_OBJECT"] };
  for (const k of Object.keys(rule)) {
    if (!CORE_FIELDS.includes(k) && !META_FIELDS.includes(k)) errors.push(`UNKNOWN_FIELD:${k}`);
  }
  for (const k of CORE_FIELDS) if (!(k in rule)) errors.push(`MISSING_FIELD:${k}`);
  if (errors.length) return { ok: false, errors };
  if (rule.scope !== SCOPE) errors.push(`SCOPE_NOT_C:${String(rule.scope)}`);
  if (typeof rule.ruleVersion !== "string" || !/^r[0-9]+$/.test(rule.ruleVersion)) errors.push("RULE_VERSION_INVALID");
  if (!RULE_STATUSES.includes(rule.status)) errors.push(`STATUS_INVALID:${String(rule.status)}`);
  if (rule.status === "pending") {
    for (const k of ["effectiveFrom", "effectiveTo", "netBasis", "returnBasis"]) {
      if (rule[k] !== null) errors.push(`PENDING_MUST_BE_NULL:${k}`);
    }
  } else {
    if (!isIsoDate(rule.effectiveFrom) || !isIsoDate(rule.effectiveTo)) errors.push("EFFECTIVE_WINDOW_INVALID");
    else if (rule.effectiveFrom > rule.effectiveTo) errors.push("EFFECTIVE_WINDOW_REVERSED");
    if (!NET_BASES.includes(rule.netBasis)) errors.push(`NET_BASIS_INVALID:${String(rule.netBasis)}`);
    if (!RETURN_BASES.includes(rule.returnBasis)) errors.push(`RETURN_BASIS_INVALID:${String(rule.returnBasis)}`);
    if (rule.currency !== CURRENCY) errors.push(`CURRENCY_INVALID:${String(rule.currency)}`);
    if (typeof rule.adjudicator !== "string" || rule.adjudicator.trim() === "") errors.push("ADJUDICATOR_MISSING");
    if (!isIsoDate(rule.decidedOn)) errors.push("DECIDED_ON_INVALID");
    if (!Array.isArray(rule.evidence) || rule.evidence.length === 0 || rule.evidence.some((e) => typeof e !== "string" || e.trim() === "")) {
      errors.push("EVIDENCE_MISSING");
    } else {
      errors.push(...checkEvidence(rule));
    }
    const d = rule.display;
    if (!isPlainObject(d) || d.returnAbsolute !== true || d.noReturn !== "blank" || d.zeroReturn !== 0) errors.push("DISPLAY_CONVENTION_INVALID");
  }
  if (rule.note !== undefined && (typeof rule.note !== "string" || rule.note.trim() === "")) errors.push("NOTE_INVALID");
  if (rule.history !== undefined) {
    if (!Array.isArray(rule.history)) errors.push("HISTORY_INVALID");
    else if (!hasValidTransitionHistory(rule.history)) errors.push("HISTORY_ENTRY_INVALID");
  }
  return { ok: errors.length === 0, errors };
}

/** 可构造上述规则对象的明确入口。返回字段顺序固定的新对象，不修改输入。 */
export function buildRule(input) {
  const ordered = {};
  for (const k of CORE_FIELDS) ordered[k] = input[k];
  for (const k of META_FIELDS) if (k in input) ordered[k] = input[k];
  for (const k of Object.keys(input)) if (!CORE_FIELDS.includes(k) && !META_FIELDS.includes(k)) ordered[k] = input[k];
  const check = validateRule(ordered);
  if (!check.ok) throw new RuleError("RULE_SHAPE_INVALID", check.errors.join("; "));
  return ordered;
}

/** 从目录加载全部规则实件（r*.json），逐个校验；任何一个不兼容整体拒绝，不按默认成功。 */
export function loadRules(dir = RULE_DIR) {
  const files = readdirSync(dir).filter((f) => /^r[0-9]+.*\.json$/.test(f)).sort();
  if (files.length === 0) throw new RuleError("RULES_DIR_EMPTY", dir);
  const seen = new Set();
  return files.map((f) => {
    const raw = JSON.parse(readFileSync(join(dir, f), "utf8"));
    const check = validateRule(raw);
    if (!check.ok) throw new RuleError("RULE_SHAPE_INVALID", `${f}: ${check.errors.join("; ")}`);
    if (seen.has(raw.ruleVersion)) throw new RuleError("RULE_VERSION_DUPLICATE", raw.ruleVersion);
    seen.add(raw.ruleVersion);
    return raw;
  });
}

/** 兼容性检查：只核 08B 事实对象与本入口约定的形状，不改事实。 */
export function checkFactShape(fact) {
  const errors = [];
  if (!isPlainObject(fact)) return ["FACT_NOT_OBJECT"];
  for (const k of ["scope", "batch", "factVersion", "currency"]) if (typeof fact[k] !== "string" || fact[k] === "") errors.push(`FACT_FIELD_INVALID:${k}`);
  if (!Array.isArray(fact.events)) errors.push("FACT_EVENTS_NOT_ARRAY");
  else {
    const ids = new Set();
    fact.events.forEach((e, i) => {
      const p = `events[${i}]`;
      if (!isPlainObject(e)) return errors.push(`${p}:NOT_OBJECT`);
      if (typeof e.id !== "string" || e.id === "") errors.push(`${p}:ID_INVALID`);
      else if (ids.has(e.id)) errors.push(`${p}:ID_DUPLICATE:${e.id}`);
      else ids.add(e.id);
      if (typeof e.revision !== "string" || e.revision === "") errors.push(`${p}:REVISION_INVALID`);
      if (typeof e.store !== "string" || e.store === "") errors.push(`${p}:STORE_INVALID`);
      if (!isIsoDate(e.date)) errors.push(`${p}:DATE_INVALID`);
      if (e.type !== "sale" && e.type !== "return") errors.push(`${p}:TYPE_INVALID`);
      if (!Number.isSafeInteger(e.amountMinor)) errors.push(`${p}:AMOUNT_NOT_SAFE_INTEGER`);
      if (!(e.originalSaleDate === null || isIsoDate(e.originalSaleDate))) errors.push(`${p}:ORIGINAL_SALE_DATE_INVALID`);
      if (e.type === "sale" && e.originalSaleDate !== null) errors.push(`${p}:SALE_WITH_ORIGINAL_SALE_DATE`);
    });
  }
  if (!Array.isArray(fact.issues)) errors.push("FACT_ISSUES_NOT_ARRAY");
  return errors;
}

/** 选规则：显式版本优先；否则唯一已确认且覆盖 asOf 的版本；多个或零个都停，不按默认成功。asOf 与规则均须通过真实日期和形状校验。 */
export function selectRule(rules, { scope = SCOPE, ruleVersion = null, asOf = null } = {}) {
  if (!Array.isArray(rules)) return { ok: false, code: "RULES_INVALID", candidates: [] };
  const inScope = rules.filter((r) => isPlainObject(r) && r.scope === scope);
  if (inScope.length === 0) return { ok: false, code: "SCOPE_MISMATCH", candidates: [] };
  const candidates = () => inScope.map((r) => `${r.ruleVersion}:${r.status}`);
  const fail = (code) => ({ ok: false, code, candidates: candidates() });
  if (asOf !== null && !isIsoDate(asOf)) return fail("AS_OF_INVALID");
  const versions = new Set();
  for (const r of inScope) {
    if (versions.has(r.ruleVersion)) return fail("RULE_VERSION_DUPLICATE");
    versions.add(r.ruleVersion);
  }
  if (inScope.some((r) => !validateRule(r).ok)) return fail("RULE_SHAPE_INVALID");
  const stopWith = (rule, code) => ({ ok: false, code, rule, candidates: candidates() });
  if (ruleVersion !== null) {
    const rule = inScope.find((r) => r.ruleVersion === ruleVersion);
    if (!rule) return fail("RULE_UNKNOWN");
    if (rule.status === "pending") return stopWith(rule, "RULE_PENDING");
    if (rule.status === "withdrawn") return stopWith(rule, "RULE_WITHDRAWN");
    if (rule.status !== "confirmed") return fail("RULE_SHAPE_INVALID");
    if (asOf !== null && !within(asOf, rule.effectiveFrom, rule.effectiveTo)) return stopWith(rule, "OUT_OF_WINDOW");
    return { ok: true, rule };
  }
  const confirmed = inScope.filter((r) => r.status === "confirmed" && (asOf === null || within(asOf, r.effectiveFrom, r.effectiveTo)));
  if (confirmed.length === 0) return fail("NO_CONFIRMED_RULE");
  if (confirmed.length > 1) return { ok: false, code: "AMBIGUOUS_RULE", candidates: confirmed.map((r) => r.ruleVersion) };
  return { ok: true, rule: confirmed[0] };
}

/**
 * 适用裁决：输出"哪条规则、哪一列按什么依据、哪些行可算、哪里停"，不输出金额。
 * 规则级问题停整批（status=stopped、batchStopped=true、不可算）；行级（出窗口）停该行、列级（退货缺原销售日）只停该行展示列，均为局部受限（status=limited）。
 * issues 非空同样只标受限（status=limited、batchStopped=false、displayComplete=false），保留 computable 子集，不假装全量。
 */
export function resolveApplicableRule(rules, fact, { ruleVersion = null, asOf = null } = {}) {
  const isFact = isPlainObject(fact);
  const out = {
    ok: false,
    status: "stopped",
    scope: isFact ? fact.scope ?? null : null,
    factVersion: isFact ? fact.factVersion ?? null : null,
    ruleVersion: null,
    ruleStatus: null,
    basis: null,
    effective: null,
    computable: { net: [], returnDisplay: [] },
    stopped: [],
    issues: isFact && Array.isArray(fact.issues) ? fact.issues.map((i) => ({ ...i })) : [],
    limited: false,
    batchStopped: false,
    displayComplete: false,
  };
  const allIds = isFact && Array.isArray(fact.events) ? fact.events.map((e) => (isPlainObject(e) ? e.id : null)) : [];
  const stopAll = (code, message, extra = {}) => {
    out.stopped.push({ scope: "rule", code, message, eventIds: allIds, ...extra });
    out.ok = false;
    out.status = "stopped";
    out.limited = false;
    out.batchStopped = true;
    out.displayComplete = false;
    out.basis = null;
    out.computable = { net: [], returnDisplay: [] };
  };
  const shapeErrors = checkFactShape(fact);
  if (shapeErrors.length) {
    stopAll("FACT_SHAPE_INCOMPATIBLE", "事实对象形状与本入口约定不兼容", { detail: shapeErrors });
    return out;
  }
  const selected = selectRule(rules, { scope: fact.scope, ruleVersion, asOf });
  if (!selected.ok) {
    out.ruleVersion = selected.rule ? selected.rule.ruleVersion : ruleVersion;
    out.ruleStatus = selected.rule ? selected.rule.status : null;
    stopAll(selected.code, "没有可用的已确认当地规则", { candidates: selected.candidates });
    return out;
  }
  const rule = selected.rule;
  out.ruleVersion = rule.ruleVersion;
  out.ruleStatus = rule.status;
  out.effective = { from: rule.effectiveFrom, to: rule.effectiveTo };
  out.basis = { net: rule.netBasis, returnDisplay: rule.returnBasis };
  if (fact.currency !== rule.currency) {
    stopAll("CURRENCY_MISMATCH", `事实币种 ${fact.currency} 与规则币种 ${rule.currency} 不一致`);
    return out;
  }
  for (const e of fact.events) {
    if (!within(e.date, rule.effectiveFrom, rule.effectiveTo)) {
      out.stopped.push({ scope: "row", code: "OUT_OF_WINDOW", eventIds: [e.id], message: `事件 ${e.id} 发生日 ${e.date} 不在生效区间内` });
      continue;
    }
    out.computable.net.push(e.id);
    if (e.type === "sale") continue;
    if (rule.returnBasis === "originalSaleDate") {
      if (e.originalSaleDate === null) {
        out.stopped.push({ scope: "column", code: "MISSING_ORIGINAL_SALE_DATE", column: "returnDisplay", eventIds: [e.id], message: `退货 ${e.id} 缺已核原销售日，只停该行展示列，净额仍可算` });
        continue;
      }
      if (!within(e.originalSaleDate, rule.effectiveFrom, rule.effectiveTo)) {
        out.stopped.push({ scope: "column", code: "ORIGINAL_SALE_DATE_OUT_OF_WINDOW", column: "returnDisplay", eventIds: [e.id], message: `退货 ${e.id} 原销售日 ${e.originalSaleDate} 不在生效区间内，只停该行展示列` });
        continue;
      }
    }
    out.computable.returnDisplay.push(e.id);
  }
  const hasColumnStop = out.stopped.some((s) => s.scope === "column");
  out.batchStopped = false;
  out.limited = fact.issues.length > 0 || out.stopped.length > 0;
  out.status = out.limited ? "limited" : "applicable";
  out.ok = out.status === "applicable";
  out.displayComplete = !hasColumnStop && fact.issues.length === 0;
  return out;
}

function ruleIndices(rules, ruleVersion) {
  if (!Array.isArray(rules)) throw new RuleError("RULES_INVALID", "规则集合须为数组");
  const matches = [];
  rules.forEach((r, i) => { if (isPlainObject(r) && r.ruleVersion === ruleVersion) matches.push(i); });
  return matches;
}

function uniqueRuleIndex(rules, ruleVersion) {
  const matches = ruleIndices(rules, ruleVersion);
  if (matches.length === 0) throw new RuleError("RULE_UNKNOWN", ruleVersion);
  if (matches.length > 1) throw new RuleError("RULE_VERSION_DUPLICATE", ruleVersion);
  return matches[0];
}

function validateTransitionMeta(meta) {
  if (!isPlainObject(meta)) throw new RuleError("TRANSITION_META_MISSING", "meta");
  for (const k of ["by", "at", "reason"]) {
    if (typeof meta[k] !== "string" || meta[k].trim() === "") throw new RuleError("TRANSITION_META_MISSING", k);
  }
  if (!isIsoDate(meta.at)) throw new RuleError("TRANSITION_DATE_INVALID", `at 不是有效日历日期: ${meta.at}`);
}

function assertTransitionChronology(rule, at) {
  let latestHistory = null;
  for (const h of Array.isArray(rule.history) ? rule.history : []) {
    if (isPlainObject(h) && isIsoDate(h.at) && (latestHistory === null || h.at > latestHistory)) latestHistory = h.at;
  }
  for (const floor of [rule.decidedOn, latestHistory]) {
    if (isIsoDate(floor) && at < floor) throw new RuleError("INVALID_TRANSITION", `操作日期 ${at} 早于前序日期 ${floor}`);
  }
}

function transition(rules, ruleVersion, from, to, meta) {
  const idx = uniqueRuleIndex(rules, ruleVersion);
  const rule = rules[idx];
  if (rule.status !== from) throw new RuleError("INVALID_TRANSITION", `${ruleVersion} 当前 ${rule.status}，不能从 ${from} 变为 ${to}`);
  validateTransitionMeta(meta);
  assertTransitionChronology(rule, meta.at);
  const entry = { from, to, by: meta.by, at: meta.at, reason: meta.reason };
  const next = { ...rule, status: to, history: [...(rule.history ?? []).map((h) => ({ ...h })), entry] };
  const check = validateRule(next);
  if (!check.ok) throw new RuleError("RULE_SHAPE_INVALID", check.errors.join("; "));
  return [...rules.slice(0, idx), next, ...rules.slice(idx + 1)];
}

/** 撤回：已确认 → withdrawn。返回新数组，原数组与磁盘实件不变，历史单独追加。 */
export function withdrawRule(rules, ruleVersion, meta) {
  return transition(rules, ruleVersion, "confirmed", "withdrawn", meta);
}

/** 恢复：withdrawn → confirmed。恢复后需重新核验依赖范围，不自动沿用旧结论。 */
export function restoreRule(rules, ruleVersion, meta) {
  return transition(rules, ruleVersion, "withdrawn", "confirmed", meta);
}

/** 确认：未决 → 已确认，必须给出完整定义与非未决轮依据；当前说明取 definition.note 或由确认元数据生成，不沿用未决旧说明，历史独立追加。 */
export function confirmRule(rules, ruleVersion, definition, meta) {
  const idx = uniqueRuleIndex(rules, ruleVersion);
  const pending = rules[idx];
  if (pending.status !== "pending") throw new RuleError("INVALID_TRANSITION", `${ruleVersion} 当前 ${pending.status}，不是未决`);
  validateTransitionMeta(meta);
  if (!isPlainObject(definition)) throw new RuleError("RULE_SHAPE_INVALID", "definition 须为对象");
  if (definition.ruleVersion !== undefined && definition.ruleVersion !== ruleVersion) {
    throw new RuleError("RULE_VERSION_CONFLICT", `definition.ruleVersion ${definition.ruleVersion} 与目标 ${ruleVersion} 不一致`);
  }
  if (definition.scope !== undefined && definition.scope !== pending.scope) {
    throw new RuleError("SCOPE_MISMATCH", `definition.scope ${definition.scope} 与规则范围 ${pending.scope} 不一致`);
  }
  const input = {
    scope: pending.scope,
    ruleVersion: pending.ruleVersion,
    status: "confirmed",
    effectiveFrom: definition.effectiveFrom,
    effectiveTo: definition.effectiveTo,
    netBasis: definition.netBasis,
    returnBasis: definition.returnBasis,
    currency: definition.currency,
    adjudicator: definition.adjudicator,
    decidedOn: definition.decidedOn,
    evidence: definition.evidence,
    display: definition.display,
    history: [...(pending.history ?? []).map((h) => ({ ...h })), { from: "pending", to: "confirmed", by: meta.by, at: meta.at, reason: meta.reason }],
  };
  input.note = definition.note !== undefined ? definition.note : `由 ${meta.by} 于 ${meta.at} 确认：${meta.reason}`;
  const next = buildRule(input);
  assertTransitionChronology({ decidedOn: next.decidedOn, history: pending.history }, meta.at);
  return [...rules.slice(0, idx), next, ...rules.slice(idx + 1)];
}
