// B03-2D（08D）· 场景 C 最小语义检查（验收侧材料，不随包分发；08E 经 evaluateSemanticProjection 复用同一判定实现）。
// 只做：C 身份与日期绑定、角色/规则版本合法并存、同一身份互斥归属、事实字段与知识修订双锚点、
// 实际加载核对（不信自报标记）、同名不兼容与演进影响/恢复。
// 只读复用：08B 转换（tests/b03-2b/c1）形成事实，08C 裁决（tests/b03-2c/c）加载规则与适用裁决。
// 不做：清洗去重、规则裁决、金额/件数计算、两端消费；结构通过不替代计算与消费验收。
import { createHash, randomBytes } from "node:crypto";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { transformC1Facts } from "../../b03-2b/c1/transform-facts.mjs";
import { RuleError, checkFactShape, loadRules, resolveApplicableRule, selectRule, validateRule } from "../../b03-2c/c/local-rules.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_RULES_DIR = join(HERE, "../../b03-2c/c/rules");
export const DEFAULT_CONSTRAINTS_PATH = join(HERE, "constraints/semantic-c1.json");
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ROLES = ["net", "returnDisplay"];
const ASPECTS = ["netBasis", "returnBasis"];
const IDENTITY_SOURCES = ["scope", "eventId", "revision", "role", "ruleVersion", "basis"];
// 08C 规则里的依据名 → 08B 事件里的实际日期字段（这是"日期绑定"的落点，不是类型相同就算匹配）
const BASIS_FIELD = Object.freeze({ eventDate: "date", originalSaleDate: "originalSaleDate" });
const NOT_PROVED = [
  "金额与件数计算未在本检查范围（由 09B 公共计算负责）",
  "报告与问答两端是否消费同一返回未在本检查范围",
  "真实宿主行为与陌生领域迁移 NOT_PROVED",
];

export class SemanticCheckError extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.name = "SemanticCheckError";
    this.code = code;
  }
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isIsoDate(v) {
  return typeof v === "string" && ISO_DATE.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (isPlainObject(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
  return JSON.stringify(value ?? null);
}

// 机器检查自身的锚点契约：声明的侧面须与本检查实际依赖的知识依据一致，声明字段须覆盖实际读取字段。
// S1/S3/S4 的身份与冲突判定不依赖退货依据取值，两种侧面都可作为知识锚点；S2 针对退货展示依据归属；S5 的绑定差异由 returnBasis 决定（netBasis 恒为 eventDate）。
const MACHINE_CHECK_ANCHORS = Object.freeze({
  "S1-unique-contribution": { aspects: ASPECTS, consumesBinding: false, requiredFields: () => ["id", "revision"] },
  "S2-exclusive-binding": { aspects: ["returnBasis"], consumesBinding: false, requiredFields: () => ["id", "revision"] },
  "S3-role-distinct": { aspects: ASPECTS, consumesBinding: false, requiredFields: () => ["id", "revision"] },
  "S4-version-distinct": { aspects: ASPECTS, consumesBinding: false, requiredFields: () => ["id", "revision"] },
  "S5-date-binding": { aspects: ["returnBasis"], consumesBinding: true, requiredFields: (objs) => [...new Set(objs.map((o) => o.dateBinding.field))] },
});
export const MACHINE_CHECKED_CONSTRAINT_IDS = Object.freeze(Object.keys(MACHINE_CHECK_ANCHORS));

function readJsonFile(path, label) {
  const st = lstatSync(path);
  if (st.isSymbolicLink() || !st.isFile()) throw new SemanticCheckError("INPUT_NOT_REGULAR_FILE", `${label} 须为普通文件: ${path}`);
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new SemanticCheckError("INPUT_NOT_JSON", `${label} 不是合法 JSON: ${err.message}`);
  }
}

/** 声明式约束集的最小形状检查：错误即抛，不默认成功。 */
export function validateConstraintSet(c) {
  const errors = [];
  if (!isPlainObject(c)) return ["CONSTRAINT_SET_NOT_OBJECT"];
  if (typeof c.constraintSetId !== "string" || c.constraintSetId === "") errors.push("CONSTRAINT_SET_ID_INVALID");
  if (typeof c.scope !== "string" || c.scope === "") errors.push("CONSTRAINT_SCOPE_INVALID");
  if (!Array.isArray(c.objectTypes) || c.objectTypes.length === 0) errors.push("OBJECT_TYPES_MISSING");
  else {
    const seen = new Set();
    for (const ot of c.objectTypes) {
      if (!isPlainObject(ot)) { errors.push("OBJECT_TYPE_NOT_OBJECT"); continue; }
      if (typeof ot.objectType !== "string" || seen.has(ot.objectType)) errors.push(`OBJECT_TYPE_INVALID_OR_DUPLICATE:${String(ot.objectType)}`);
      seen.add(ot.objectType);
      if (!ROLES.includes(ot.role)) errors.push(`ROLE_INVALID:${String(ot.role)}`);
      if (!Array.isArray(ot.identity) || !["scope", "eventId", "revision"].every((f) => ot.identity.includes(f))) errors.push(`IDENTITY_INCOMPLETE:${ot.objectType}`);
      if (Array.isArray(ot.identity)) {
        for (const f of ot.identity) if (!IDENTITY_SOURCES.includes(f)) errors.push(`IDENTITY_FIELD_UNKNOWN:${ot.objectType}:${f}`);
        if (ot.role === "net" && ot.identity.includes("basis")) errors.push(`IDENTITY_BASIS_ON_NET:${ot.objectType}`);
      }
      if (!isPlainObject(ot.factAnchor) || !Array.isArray(ot.factAnchor.fields) || ot.factAnchor.fields.length === 0) errors.push(`FACT_ANCHOR_INVALID:${ot.objectType}`);
      if (!isPlainObject(ot.knowledgeAnchor) || !ASPECTS.includes(ot.knowledgeAnchor.aspect)) errors.push(`KNOWLEDGE_ANCHOR_INVALID:${ot.objectType}`);
      else if ((ot.role === "net") !== (ot.knowledgeAnchor.aspect === "netBasis")) errors.push(`KNOWLEDGE_ANCHOR_ASPECT_ROLE_MISMATCH:${ot.objectType}`);
      if (ot.knowledgeAnchor?.binding !== "followRule" && ot.knowledgeAnchor?.binding !== "fixed") errors.push(`BINDING_MODE_INVALID:${ot.objectType}`);
      if (ot.knowledgeAnchor?.binding === "fixed" && !["eventDate", "originalSaleDate"].includes(ot.knowledgeAnchor.expected)) errors.push(`BINDING_EXPECTED_INVALID:${ot.objectType}`);
    }
  }
  if (!Array.isArray(c.constraints) || c.constraints.length === 0) errors.push("CONSTRAINTS_MISSING");
  else {
    for (const k of c.constraints) {
      if (!isPlainObject(k) || typeof k.id !== "string" || k.id === "") { errors.push("CONSTRAINT_ENTRY_INVALID"); continue; }
      if (!isPlainObject(k.knowledgeAnchor) || !ASPECTS.includes(k.knowledgeAnchor.aspect)) errors.push(`CONSTRAINT_KNOWLEDGE_ANCHOR_INVALID:${k.id}`);
      if (k.knowledgeAnchor && k.knowledgeAnchor.ruleVersion !== "followRule" && (typeof k.knowledgeAnchor.ruleVersion !== "string" || k.knowledgeAnchor.ruleVersion === "")) errors.push(`CONSTRAINT_ANCHOR_VERSION_INVALID:${k.id}`);
    }
  }
  return errors;
}

function validateInlineRules(rules) {
  if (!Array.isArray(rules)) throw new RuleError("RULES_INVALID", "规则集合须为数组");
  const seen = new Set();
  const loaded = rules.map((r) => {
    const c = validateRule(r);
    if (!c.ok) throw new RuleError("RULE_SHAPE_INVALID", c.errors.join("; "));
    return r;
  });
  for (const r of loaded) {
    if (seen.has(r.ruleVersion)) throw new RuleError("RULE_VERSION_DUPLICATE", r.ruleVersion);
    seen.add(r.ruleVersion);
  }
  return loaded;
}

function identityValue(field, ctx) {
  switch (field) {
    case "scope": return ctx.scope;
    case "eventId": return ctx.event.id;
    case "revision": return ctx.event.revision;
    case "role": return ctx.role;
    case "ruleVersion": return ctx.ruleVersion;
    case "basis": return ctx.basis;
    default: return undefined;
  }
}

// 展示键保留既有 "C|a|1|net|r2" 形式；对值内的 % 与 | 转义，避免 P|Q/1 与 P/Q|1 在展示串上混同。
function escapeKeyPart(v) {
  if (v === undefined || v === null) return "";
  return String(v).replace(/%/g, "%25").replace(/\|/g, "%7C");
}

function objectKey(identity, preferredFields = Object.keys(identity)) {
  return preferredFields.map((f) => escapeKeyPart(identity[f])).join("|");
}

// 匹配、分组与去重一律用规范身份键：按字段名排序、带字段名与值类型，与 JSON 键顺序无关，改名或换类型不等价。
function canonicalIdentityKey(identity) {
  return JSON.stringify(Object.keys(identity).sort().map((k) => {
    const v = identity[k];
    return [k, v === null ? "null" : typeof v, v === undefined ? null : v];
  }));
}

/**
 * 最小语义检查。输入：08B 原料（经 transformC1Facts）、08C 规则（目录或数组）、显式规则版本列表、
 * 声明式约束集、可选候选对象（另一系统自报）、可选上次报告（演进对照）。输出报告，不写文件。
 */
export function runSemanticCheck({ factsInput, rules = null, rulesDir = null, ruleVersions, constraints, candidates = [], priorReport = null }) {
  if (!Array.isArray(ruleVersions) || ruleVersions.length === 0) throw new SemanticCheckError("RULE_VERSIONS_REQUIRED", "须显式给出规则版本列表；[null] 表示不指定并观察歧义");
  const constraintErrors = validateConstraintSet(constraints);
  if (constraintErrors.length) throw new SemanticCheckError("CONSTRAINT_SET_INVALID", constraintErrors.join("; "));
  if (!Array.isArray(candidates)) throw new SemanticCheckError("CANDIDATES_INVALID", "candidates 须为数组");

  const checks = [];
  const add = (id, verdict, detail, evidence = []) => checks.push({ id, verdict, detail, evidence });
  const selfReportedClaimsNotTrusted = { constraints: isPlainObject(constraints.claims) ? constraints.claims : null, candidates: [] };

  // ── 实际加载：08B 事实 ───────────────────────────────────────────────
  const facts = transformC1Facts(factsInput);
  const shapeErrors = checkFactShape(facts);
  add("S0-facts-shape", shapeErrors.length ? "reject" : "pass", shapeErrors.length ? `08B 事实形状不兼容: ${shapeErrors.join("; ")}` : `08B 事实形状兼容，事实版本 ${facts.factVersion}`, shapeErrors);
  const scopeOk = facts.scope === constraints.scope && (constraints.batch === undefined || facts.batch === constraints.batch);
  add("S0-scope-binding", scopeOk ? "pass" : "reject", scopeOk ? `事实范围 ${facts.scope}/${facts.batch} 与约束集一致` : `事实范围 ${facts.scope}/${facts.batch} 与约束集 ${constraints.scope}/${constraints.batch ?? "-"} 不一致`);

  // ── 实际加载：08C 规则（目录逐文件摘要或内联数组逐版本摘要）────────
  let loadedRules = [];
  let ruleDigests = {};
  let fileDigests = null;
  let rulesSource = rulesDir ?? DEFAULT_RULES_DIR;
  try {
    if (Array.isArray(rules)) {
      rulesSource = "inline";
      loadedRules = validateInlineRules(rules);
    } else {
      fileDigests = {};
      for (const f of readdirSync(rulesDir ?? DEFAULT_RULES_DIR).filter((n) => /^r[0-9]+.*\.json$/.test(n)).sort()) {
        fileDigests[f] = sha256(readFileSync(join(rulesDir ?? DEFAULT_RULES_DIR, f)));
      }
      loadedRules = loadRules(rulesDir ?? DEFAULT_RULES_DIR);
    }
    for (const r of loadedRules) ruleDigests[r.ruleVersion] = sha256(JSON.stringify(r));
    add("S0-rules-load", "pass", `实际加载 ${loadedRules.length} 个规则版本`, loadedRules.map((r) => `${r.ruleVersion}:${r.status}`));
  } catch (err) {
    add("S0-rules-load", "reject", `${err.code ?? "RULES_LOAD_FAILED"}: ${err.message}`, []);
    loadedRules = [];
  }
  const rulesLoaded = loadedRules.length > 0 && checks.at(-1).verdict === "pass";

  const uniqueRequested = [...new Set(ruleVersions)];
  const repeatedRuleRequests = ruleVersions.length - uniqueRequested.length;
  const selections = uniqueRequested.map((requested) => {
    if (!rulesLoaded) return { requested, res: null, rule: null };
    const res = resolveApplicableRule(loadedRules, facts, { ruleVersion: requested });
    return { requested, res, rule: loadedRules.find((r) => r.ruleVersion === res.ruleVersion) ?? null };
  });
  return finishSemanticEvaluation({
    facts,
    inputSha256: sha256(JSON.stringify(factsInput)),
    constraints,
    candidates,
    priorReport,
    checks,
    selfReportedClaimsNotTrusted,
    loadedRules,
    ruleDigests,
    rulesSource,
    fileDigests,
    rulesLoaded,
    repeatedRuleRequests,
    selections,
  });
}

/**
 * 供 08E 联合编排调用的共享投影：输入已完成限域的事实（非原料）、实际加载规则与本次实际选中的 08C 裁决。
 * 不重新 transformC1Facts、不重新选版；传入 decision/rule 时原样采用当次裁决，避免二次裁决口径漂移。
 * 与 runSemanticCheck 共用对象物化、双锚点、并存/互斥、候选和演进判定；报告仍恒标 computationVerified/consumptionVerified = false。
 */
export function evaluateSemanticProjection({
  facts,
  rules,
  requested = null,
  asOf = null,
  decision = null,
  rule = null,
  constraints,
  candidates = [],
  priorReport = null,
  scopeContext = null,
}) {
  const constraintErrors = validateConstraintSet(constraints);
  if (constraintErrors.length) throw new SemanticCheckError("CONSTRAINT_SET_INVALID", constraintErrors.join("; "));
  if (!isPlainObject(facts) || !Array.isArray(facts.events)) throw new SemanticCheckError("FACTS_REQUIRED", "共享投影须传入已限域的 08B 事实对象");
  if (!Array.isArray(candidates)) throw new SemanticCheckError("CANDIDATES_INVALID", "candidates 须为数组");
  if (decision !== null && (!isPlainObject(decision) || decision.factVersion !== facts.factVersion || decision.scope !== facts.scope)) {
    throw new SemanticCheckError("DECISION_FACT_MISMATCH", "传入裁决不属于本次限域事实，禁止跨事实拼接");
  }
  if (rule !== null && (!isPlainObject(rule) || (decision !== null && rule.ruleVersion !== decision.ruleVersion))) {
    throw new SemanticCheckError("RULE_DECISION_MISMATCH", "传入规则与当次裁决选中版本不一致");
  }

  const checks = [];
  const add = (id, verdict, detail, evidence = []) => checks.push({ id, verdict, detail, evidence });
  const selfReportedClaimsNotTrusted = { constraints: isPlainObject(constraints.claims) ? constraints.claims : null, candidates: [] };

  const shapeErrors = checkFactShape(facts);
  add("S0-facts-shape", shapeErrors.length ? "reject" : "pass", shapeErrors.length ? `08B 事实形状不兼容: ${shapeErrors.join("; ")}` : `08B 事实形状兼容，事实版本 ${facts.factVersion}`, shapeErrors);
  const scopeOk = facts.scope === constraints.scope && (constraints.batch === undefined || facts.batch === constraints.batch);
  add("S0-scope-binding", scopeOk ? "pass" : "reject", scopeOk ? `事实范围 ${facts.scope}/${facts.batch} 与约束集一致` : `事实范围 ${facts.scope}/${facts.batch} 与约束集 ${constraints.scope}/${constraints.batch ?? "-"} 不一致`);

  let loadedRules = [];
  const ruleDigests = {};
  try {
    loadedRules = validateInlineRules(rules);
    for (const r of loadedRules) ruleDigests[r.ruleVersion] = sha256(JSON.stringify(r));
    add("S0-rules-load", "pass", `实际加载 ${loadedRules.length} 个规则版本`, loadedRules.map((r) => `${r.ruleVersion}:${r.status}`));
  } catch (err) {
    add("S0-rules-load", "reject", `${err.code ?? "RULES_LOAD_FAILED"}: ${err.message}`, []);
    loadedRules = [];
  }
  const rulesLoaded = loadedRules.length > 0 && checks.at(-1).verdict === "pass";
  const res = rulesLoaded ? (decision ?? resolveApplicableRule(loadedRules, facts, { ruleVersion: requested, asOf })) : null;
  const selectedRule = res ? (rule ?? loadedRules.find((r) => r.ruleVersion === res.ruleVersion) ?? null) : null;
  return finishSemanticEvaluation({
    facts,
    inputSha256: sha256(JSON.stringify(facts)),
    constraints,
    candidates,
    priorReport,
    checks,
    selfReportedClaimsNotTrusted,
    loadedRules,
    ruleDigests,
    rulesSource: "inline",
    fileDigests: null,
    rulesLoaded,
    repeatedRuleRequests: 0,
    selections: [{ requested, res, rule: selectedRule }],
    scopeContext,
  });
}

function finishSemanticEvaluation({
  facts,
  inputSha256,
  constraints,
  candidates,
  priorReport,
  checks,
  selfReportedClaimsNotTrusted,
  loadedRules,
  ruleDigests,
  rulesSource,
  fileDigests,
  rulesLoaded,
  repeatedRuleRequests,
  selections,
  scopeContext = null,
}) {
  const add = (id, verdict, detail, evidence = []) => checks.push({ id, verdict, detail, evidence });
  // ── 按显式规则版本：08C 适用裁决 → 从实际事实与实际规则推导对象 ─────
  // 同一规则版本重复请求不重复物化对象（同键同内容按重发只计一次）。
  const objects = [];
  const objectByCanonical = new Map();
  const duplicateResends = [];
  const limitedObjects = [];
  const selected = [];
  const byId = new Map(facts.events.map((e) => [e.id, e]));
  for (const { requested, res, rule: loadedRule } of selections) {
    if (!rulesLoaded || !res) {
      selected.push({ requested, ruleVersion: null, status: "stopped", batchStopped: true, stopped: [{ scope: "rule", code: "RULES_NOT_LOADED", eventIds: [] }], basis: null, effective: null });
      add(`S6-rule:${requested ?? "auto"}`, "reject", "规则未加载，不能推导对象");
      continue;
    }
    selected.push({
      requested,
      ruleVersion: res.ruleVersion,
      ruleStatus: res.ruleStatus,
      status: res.status,
      batchStopped: res.batchStopped,
      basis: res.basis,
      effective: res.effective,
      stopped: res.stopped.map((s) => ({ scope: s.scope, code: s.code, eventIds: s.eventIds, column: s.column ?? null })),
    });
    if (res.batchStopped || !res.basis || !res.ruleVersion || !loadedRule) {
      add(`S6-rule:${requested ?? "auto"}`, "reject", `没有可用的已确认规则版本: ${res.stopped.map((s) => s.code).join(",") || res.status}`, res.stopped.flatMap((s) => s.candidates ?? []));
      continue;
    }
    const rule = loadedRule;
    add(`S6-rule:${res.ruleVersion}`, "pass", `实际选中 ${res.ruleVersion}（${res.ruleStatus}），净额依据 ${res.basis.net}，退货展示依据 ${res.basis.returnDisplay}`, [`effective ${res.effective.from}..${res.effective.to}`, `rules digest ${ruleDigests[res.ruleVersion].slice(0, 12)}`]);

    for (const ot of constraints.objectTypes) {
      const ids = ot.role === "net" ? res.computable.net : res.computable.returnDisplay;
      const basisName = ot.role === "net" ? rule.netBasis : rule.returnBasis;
      const bindingField = BASIS_FIELD[basisName];
      const basisValue = ot.role === "returnDisplay" ? basisName : undefined;
      if (ot.knowledgeAnchor.binding === "fixed" && ot.knowledgeAnchor.expected !== basisName) {
        add(`S5-binding:${ot.objectType}@${res.ruleVersion}`, "reject", `对象类型 ${ot.objectType} 声明固定绑定 ${ot.knowledgeAnchor.expected}，实际加载规则 ${res.ruleVersion} 的依据为 ${basisName}（字段 ${bindingField}）；声明不替代实际加载`, [`${ids.length} 个对象未按该声明物化`]);
        continue;
      }
      if (ot.knowledgeAnchor.binding === "followRule" && ot.knowledgeAnchor.expected !== undefined && ot.knowledgeAnchor.expected !== basisName) {
        add(`S5-binding:${ot.objectType}@${res.ruleVersion}`, "reject", `对象类型 ${ot.objectType} 跟随规则声明 ${ot.knowledgeAnchor.aspect}=${ot.knowledgeAnchor.expected}，实际加载规则 ${res.ruleVersion} 的依据为 ${basisName}（字段 ${bindingField}）；声明不替代实际加载`, [`${ids.length} 个对象未按该声明物化`]);
        continue;
      }
      if (!bindingField || !Array.isArray(ot.factAnchor.fields) || !ot.factAnchor.fields.includes(bindingField)) {
        add(`S7-fact-anchor-binding:${ot.objectType}@${res.ruleVersion}`, "reject", `对象类型 ${ot.objectType} 声明事实锚点字段 [${(ot.factAnchor.fields ?? []).join(",")}] 不含实际日期绑定字段 ${bindingField ?? "?"}（实际规则 ${res.ruleVersion} 依据 ${basisName}）；对象双锚点与实际加载不符，不物化该类型对象`, [`${ids.length} 个对象未按不完整锚点物化`]);
        continue;
      }
      for (const id of ids) {
        const event = byId.get(id);
        const bindingValue = event[bindingField];
        const identity = {};
        for (const f of ot.identity) identity[f] = identityValue(f, { scope: facts.scope, event, role: ot.role, ruleVersion: res.ruleVersion, basis: basisValue });
        const key = objectKey(identity);
        if (!isIsoDate(bindingValue) || bindingValue < res.effective.from || bindingValue > res.effective.to) {
          add(`S5-date:${key}`, "reject", `对象 ${key} 的日期绑定字段 ${bindingField}=${String(bindingValue)} 无效或不在生效区间`, []);
          continue;
        }
        const missing = ot.factAnchor.fields.filter((f) => !(f in event));
        if (missing.length) {
          add(`S7-fact-anchor:${key}`, "reject", `对象 ${key} 缺事实锚点字段 ${missing.join(",")}`, []);
          continue;
        }
        const obj = {
          key,
          objectType: ot.objectType,
          identity,
          factAnchor: Object.fromEntries(ot.factAnchor.fields.map((f) => [f, event[f]])),
          knowledgeAnchor: { ruleVersion: res.ruleVersion, status: rule.status, aspect: ot.knowledgeAnchor.aspect, value: basisName },
          dateBinding: { field: bindingField, value: bindingValue },
        };
        const ck = canonicalIdentityKey(identity);
        const prev = objectByCanonical.get(ck);
        if (prev) {
          if (stableStringify([prev.objectType, prev.factAnchor, prev.dateBinding, prev.knowledgeAnchor]) === stableStringify([obj.objectType, obj.factAnchor, obj.dateBinding, obj.knowledgeAnchor])) {
            duplicateResends.push(key);
            continue;
          }
        }
        objectByCanonical.set(ck, obj);
        objects.push(obj);
      }
    }
    for (const s of res.stopped) {
      limitedObjects.push({ ruleVersion: res.ruleVersion, scope: s.scope, code: s.code, eventIds: s.eventIds, column: s.column ?? null, message: s.message });
      add(s.scope === "column" ? `S5-column:${res.ruleVersion}:${s.eventIds.join(",")}` : `S5-row:${res.ruleVersion}:${s.eventIds.join(",")}`, "limited", `${res.ruleVersion}: ${s.message}`, s.eventIds);
    }
  }

  // ── 约束级双锚点：逐条约束核对声明锚点与实际作用对象、角色、当前加载字段及适用知识修订 ──
  // 缺依据（无机器检查、缺 factAnchor、字段未加载、字段未覆盖实际读取）→ limited；与实际加载矛盾（侧面不符、固定版本未应用、expected 不符）→ reject。
  const appliedVersions = [...new Set(selected.filter((s) => s.status !== "stopped" && s.ruleVersion).map((s) => s.ruleVersion))];
  for (const k of constraints.constraints) {
    const rejects = [];
    const limits = [];
    const evidence = [];
    const spec = MACHINE_CHECK_ANCHORS[k.id];
    if (!spec) limits.push(`本检查器无对应机器检查，不能只凭声明判通过`);
    const ka = k.knowledgeAnchor;
    const faFields = isPlainObject(k.factAnchor) && Array.isArray(k.factAnchor.fields) && k.factAnchor.fields.every((f) => typeof f === "string" && f !== "") ? k.factAnchor.fields : null;
    if (faFields) {
      const absent = faFields.filter((f) => !facts.events.some((e) => f in e));
      if (absent.length) limits.push(`声明事实锚点字段未在当前加载事实中出现：${absent.join(",")}（缺依据）`);
      if (spec) {
        const missingRequired = spec.requiredFields(objects).filter((f) => !faFields.includes(f));
        if (missingRequired.length) limits.push(`声明事实锚点未覆盖本检查实际读取字段：${missingRequired.join(",")}（缺依据）`);
      }
    } else {
      limits.push("缺事实锚点字段依据 factAnchor.fields，缺依据不判通过");
    }
    if (!rulesLoaded) {
      rejects.push(`规则未加载，约束 ${k.id} 的知识锚点 ${ka.ruleVersion} 无法解析`);
    } else if (ka.ruleVersion === "followRule") {
      if (spec && !spec.aspects.includes(ka.aspect)) {
        rejects.push(`约束 ${k.id} 声明知识锚点侧面 ${ka.aspect}，与本检查实际依赖的知识依据 ${spec.aspects.join("/")} 不符`);
      } else {
        for (const v of appliedVersions) {
          const r = loadedRules.find((x) => x.ruleVersion === v);
          const val = r ? r[ka.aspect] : null;
          if (val === undefined || val === null) limits.push(`实际应用规则 ${v} 的 ${ka.aspect} 未决/缺失`);
          else {
            evidence.push(`${v}.${ka.aspect}=${val}`);
            if (spec?.consumesBinding && faFields) {
              const bf = BASIS_FIELD[val];
              if (bf && !faFields.includes(bf)) rejects.push(`跟随实际规则 ${v} 的 ${ka.aspect}=${val} 需绑定字段 ${bf}，声明事实锚点未包含`);
            }
          }
          if (ka.expected !== undefined && val !== ka.expected) {
            rejects.push(`约束 ${k.id} 声明 ${ka.aspect}=${ka.expected}，实际加载的 ${v} 为 ${val ?? "未决/缺失"}`);
          }
        }
      }
    } else {
      const sel = selectRule(loadedRules, { scope: constraints.scope, ruleVersion: ka.ruleVersion });
      if (!sel.ok) {
        rejects.push(`约束 ${k.id} 的知识锚点 ${ka.ruleVersion} 不可用: ${sel.code}`);
        if (sel.candidates) evidence.push(...sel.candidates);
      } else {
        if (ka.expected !== undefined && sel.rule[ka.aspect] !== ka.expected) {
          rejects.push(`约束 ${k.id} 声明 ${ka.aspect}=${ka.expected}，实际加载的 ${ka.ruleVersion} 为 ${sel.rule[ka.aspect]}`);
        }
        if (appliedVersions.length > 0 && !appliedVersions.includes(ka.ruleVersion)) {
          rejects.push(`约束 ${k.id} 固定知识锚点 ${ka.ruleVersion} 未在本次实际应用（实际应用 ${appliedVersions.join(",")}），${ka.ruleVersion} 材料不能支持 ${appliedVersions.join("/")} 结论`);
        } else if (appliedVersions.length > 1) {
          limits.push(`固定知识锚点 ${ka.ruleVersion} 只覆盖部分实际应用版本（${appliedVersions.join(",")}）`);
        }
        if (spec && !spec.aspects.includes(ka.aspect)) {
          rejects.push(`约束 ${k.id} 声明知识锚点侧面 ${ka.aspect}，与本检查实际依赖的知识依据 ${spec.aspects.join("/")} 不符`);
        }
        evidence.push(`${ka.ruleVersion}.${ka.aspect}=${sel.rule[ka.aspect] ?? sel.rule.status}`, `effective ${sel.rule.effectiveFrom}..${sel.rule.effectiveTo}`);
      }
    }
    const verdict = rejects.length ? "reject" : limits.length ? "limited" : "pass";
    const summary = rejects.length ? rejects.join("；") : limits.length ? limits.join("；") : ka.ruleVersion === "followRule" ? `约束 ${k.id} 的双锚点与实际作用对象、当前加载字段及实际选中版本一致（${evidence.join("，") || "跟随实际规则"}）` : `约束 ${k.id} 的知识锚点 ${ka.ruleVersion} 已确认且为实际应用版本`;
    const evidenceAll = verdict === "reject" ? [...rejects, ...limits, ...evidence] : limits.length ? [...limits, ...evidence] : evidence;
    add(`S6-anchor:${k.id}`, verdict, summary, evidenceAll);
  }

  // ── 并存与互斥：同一身份键下的角色、版本与内容 ───────────────────────
  const groups = new Map();
  for (const o of objects) {
    const ck = canonicalIdentityKey(o.identity);
    groups.set(ck, [...(groups.get(ck) ?? []), o]);
  }
  const roleCollisions = [];
  const versionCollisions = [];
  const uniqueConflicts = [];
  const resends = [];
  for (const [, arr] of groups) {
    const key = arr[0].key;
    if (arr.length < 2) continue;
    const roles = new Set(arr.map((o) => o.identity.role ?? o.objectType));
    const versions = new Set(arr.map((o) => o.identity.ruleVersion ?? o.knowledgeAnchor.ruleVersion));
    const contents = new Set(arr.map((o) => stableStringify([o.objectType, o.factAnchor, o.dateBinding, o.knowledgeAnchor])));
    if (roles.size > 1) roleCollisions.push({ key, objects: arr.map((o) => o.objectType) });
    if (versions.size > 1) versionCollisions.push({ key, versions: [...versions] });
    if (contents.size > 1) uniqueConflicts.push({ key, count: arr.length });
    else resends.push(key);
  }
  add("S3-role-distinct", roleCollisions.length ? "reject" : "pass", roleCollisions.length ? `身份键漏掉角色，不同角色对象碰撞: ${roleCollisions.map((c) => c.key).join(",")}` : "不同角色对象身份互不碰撞，可合法并存", roleCollisions);
  add("S4-version-distinct", versionCollisions.length ? "reject" : "pass", versionCollisions.length ? `身份键漏掉规则版本，不同版本对象碰撞: ${versionCollisions.map((c) => c.key).join(",")}` : `不同规则版本对象身份互不碰撞（${selected.filter((s) => s.status !== "stopped").map((s) => s.ruleVersion).join(",") || "-"}）`, versionCollisions);
  add("S1-unique-contribution", uniqueConflicts.length ? "reject" : "pass", uniqueConflicts.length ? `同键异内容冲突，不覆盖: ${uniqueConflicts.map((c) => c.key).join(",")}` : `同键同内容重发只计一次（同键重发 ${resends.length} 组，去重 ${duplicateResends.length + repeatedRuleRequests} 次未重复计入），无同键异内容`, [...uniqueConflicts, ...resends]);

  // ── 事实锚点状态：08B 已拦截的异常原样带入，受限不冒充全量 ────────────
  const upstreamInterception = facts.issues.map((i) => ({ code: i.code, id: i.id ?? null, reason: i.reason ?? null }));
  add("S7-fact-status", facts.status === "ok" ? "pass" : "limited", `08B 事实状态 ${facts.status}，${facts.events.length} 个事件进入当前视图${facts.issues.length ? `，${facts.issues.length} 项已由上游拦截/隔离` : ""}`, upstreamInterception.map((u) => `${u.code}${u.id ? `:${u.id}` : ""}`));

  // ── 候选对象（另一系统自报）：只认实际加载与实际推导，不认自报标记 ──────
  const derivedByCanonical = new Map(objects.map((o) => [canonicalIdentityKey(o.identity), o]));
  const candidateResults = [];
  const byIdentityNoBasis = new Map();
  for (const c of candidates) {
    const ot = isPlainObject(c) && typeof c.objectType === "string" ? constraints.objectTypes.find((o) => o.objectType === c.objectType) : undefined;
    const orderFields = ot ? ot.identity : isPlainObject(c?.identity) ? Object.keys(c.identity).sort() : [];
    const r = {
      objectType: isPlainObject(c) ? (c.objectType ?? null) : null,
      key: isPlainObject(c) && isPlainObject(c.identity) ? objectKey(c.identity, orderFields) : null,
      factVersion: isPlainObject(c) ? (c.factVersion ?? null) : null,
      verdict: "reject",
      problems: [],
    };
    if (!isPlainObject(c)) { r.problems.push("CANDIDATE_MALFORMED"); candidateResults.push(r); continue; }
    if (c.verified !== undefined) { selfReportedClaimsNotTrusted.candidates.push({ key: r.key, flag: "verified", value: c.verified }); }
    if (typeof c.objectType !== "string" || c.objectType === "") r.problems.push("CANDIDATE_OBJECT_TYPE_MISSING");
    if (!isPlainObject(c.identity)) {
      r.problems.push("CANDIDATE_MALFORMED");
      candidateResults.push(r);
      continue;
    }
    if (typeof c.factVersion !== "string" || c.factVersion === "") r.problems.push("CANDIDATE_FACT_VERSION_MISSING");
    else if (c.factVersion !== facts.factVersion) r.problems.push(`CANDIDATE_FACT_VERSION_MISMATCH:${c.factVersion}!=${facts.factVersion}`);
    if (c.dateBinding === undefined) r.problems.push("CANDIDATE_DATE_BINDING_MISSING");
    else if (!isIsoDate(c.dateBinding)) r.problems.push(`CANDIDATE_DATE_BINDING_INVALID:${String(c.dateBinding)}`);
    if (!ot) {
      r.problems.push(`CANDIDATE_OBJECT_TYPE_UNKNOWN:${String(c.objectType)}`);
    } else {
      const own = new Set(Object.keys(c.identity));
      for (const f of ot.identity) if (!own.has(f)) r.problems.push(`CANDIDATE_IDENTITY_FIELD_MISSING:${f}`);
      for (const f of own) if (!ot.identity.includes(f)) r.problems.push(`CANDIDATE_IDENTITY_FIELD_UNKNOWN:${f}`);
      if ("role" in c.identity && c.identity.role !== ot.role) r.problems.push(`CANDIDATE_ROLE_MISMATCH:${String(c.identity.role)}!=${ot.role}`);
      for (const f of ot.identity) {
        if (f in c.identity && (typeof c.identity[f] !== "string" || c.identity[f] === "")) r.problems.push(`CANDIDATE_IDENTITY_VALUE_INVALID:${f}`);
      }
    }
    const claimedVersion = c.identity.ruleVersion;
    if (claimedVersion !== undefined && !selected.some((s) => s.ruleVersion === claimedVersion && s.status !== "stopped")) r.problems.push(`CANDIDATE_VERSION_NOT_LOADED:${String(claimedVersion)}`);
    const derived = ot ? derivedByCanonical.get(canonicalIdentityKey(c.identity)) : undefined;
    if (!derived) r.problems.push("CANDIDATE_UNMATCHED");
    else {
      for (const f of ot.identity) {
        if (c.identity[f] !== derived.identity[f] || typeof c.identity[f] !== typeof derived.identity[f]) r.problems.push(`CANDIDATE_IDENTITY_VALUE_MISMATCH:${f}`);
      }
      if (typeof c.dateBinding === "string" && isIsoDate(c.dateBinding) && c.dateBinding !== derived.dateBinding.value) r.problems.push(`BINDING_MISMATCH:${String(c.dateBinding)}!=${derived.dateBinding.value}`);
    }
    if (typeof c.identity.basis === "string" && c.identity.basis !== "" && typeof c.identity.ruleVersion === "string" && c.identity.ruleVersion !== "") {
      const withoutBasis = Object.fromEntries(Object.entries(c.identity).filter(([k]) => k !== "basis"));
      const ck = canonicalIdentityKey(withoutBasis);
      const prev = byIdentityNoBasis.get(ck);
      const bases = prev ? prev.bases : [];
      if (!bases.includes(c.identity.basis)) bases.push(c.identity.basis);
      const display = objectKey({ ...c.identity, basis: undefined }, ot ? ot.identity : [...Object.keys(withoutBasis).sort(), "basis"]);
      byIdentityNoBasis.set(ck, { key: prev?.key ?? display, bases });
    }
    r.verdict = r.problems.length ? "reject" : "pass";
    candidateResults.push(r);
  }
  const exclusiveViolations = [...byIdentityNoBasis.values()].filter((v) => v.bases.length > 1).map((v) => ({ key: v.key, bases: v.bases }));
  add("S2-exclusive-binding", exclusiveViolations.length ? "reject" : "pass", exclusiveViolations.length ? `同一身份出现互斥归属，拒绝且不覆盖: ${exclusiveViolations.map((v) => `${v.key}→${v.bases.join("/")}`).join(";")}` : "同一身份至多一个归属", exclusiveViolations);
  const candidateRejects = candidateResults.filter((r) => r.verdict === "reject");
  add("S8-candidates", candidateRejects.length ? "reject" : "pass", candidates.length === 0 ? "无候选对象" : candidateRejects.length ? `候选对象 ${candidateRejects.length}/${candidates.length} 与实际加载不一致` : `候选对象 ${candidates.length} 个均与实际推导一致，自报标记未作为依据`, candidateRejects.map((r) => `${r.key}:${r.problems.join("|")}`));

  // ── 演进：与上次报告比较实际加载的有效事实内容（含同修订内容、绑定字段、金额）、规则摘要、上游拦截与对象内容 ──
  const eventDigestOf = (e) => sha256(stableStringify([e.id, e.revision, e.store, e.date, e.type, e.amountMinor, e.originalSaleDate]));
  const curEventDigests = Object.fromEntries(facts.events.map((e) => [e.id, eventDigestOf(e)]));
  const issueDigest = sha256(stableStringify(upstreamInterception));
  const objDigest = (o) => sha256(stableStringify([o.objectType, o.factAnchor, o.dateBinding, o.knowledgeAnchor, o.identity]));
  let evolution = null;
  if (priorReport) {
    const pf = isPlainObject(priorReport) && isPlainObject(priorReport.loaded) ? priorReport.loaded.facts : null;
    const priorScope = isPlainObject(pf) ? pf.evaluationScope : null;
    const constraintsSha = sha256(stableStringify(constraints));
    const scopeComparable =
      scopeContext !== null &&
      isPlainObject(priorScope) &&
      stableStringify(priorScope) === stableStringify(scopeContext);
    if (scopeContext !== null && !scopeComparable) {
      // 联合路径：历史报告未携带同版有效范围凭据，或有效投影域（请求门店/日期、许可日期、跨日基准）与本次不一致。
      // 不读取也不输出 prior 的事件键、摘要键、对象键或越域计数，不把限域裁剪当成业务删除，仅标证据不足需重验；
      // 当次计算仍按本次实际限域输入继续，不由历史对照阻断。
      const pr = isPlainObject(priorReport.loaded) && isPlainObject(priorReport.loaded.rules) ? priorReport.loaded.rules : null;
      const priorStatus = typeof priorReport.status === "string" ? priorReport.status : null;
      evolution = {
        priorFactVersion: isPlainObject(pf) && typeof pf.factVersion === "string" ? pf.factVersion : null,
        currentFactVersion: facts.factVersion,
        sameNames: { scope: isPlainObject(pf) && pf.scope === facts.scope, batch: isPlainObject(pf) && pf.batch === facts.batch },
        changedEvents: [],
        newEvents: [],
        removedEvents: [],
        rulesChanged: stableStringify(pr?.ruleDigests ?? null) !== stableStringify(ruleDigests),
        constraintsChanged: priorReport.loaded?.constraints?.sha256 !== constraintsSha,
        factVersionChanged: (isPlainObject(pf) ? pf.factVersion ?? null : null) !== facts.factVersion,
        issuesChanged: isPlainObject(pf) && typeof pf.issueDigest === "string" ? pf.issueDigest !== issueDigest : true,
        missingPriorDigestEvents: [],
        newObjects: [],
        removedObjects: [],
        changedObjects: [],
        unchangedObjectKeys: [],
        requiresRevalidation: true,
        compatibilityBasis: "insufficient-prior-evidence-rederived",
        evidenceIncomplete: true,
        scopeComparable: false,
        priorStatus,
      };
      add(
        "S9-evolution",
        "pass",
        "历史证据与当前有效范围不可证同域，不据此判定事件或对象增删；当前结果已按本次实际限域输入重新推导，需重验且旧结论不自动沿用",
        [],
      );
    } else {
      const pr = priorReport.loaded?.rules;
      const priorDigests = isPlainObject(pf?.eventDigests) ? pf.eventDigests : null;
      const prevEntries = (Array.isArray(pf?.eventKeys) ? pf.eventKeys : []).map((k) => { const s = String(k); const i = s.lastIndexOf("@"); return i > 0 ? [s.slice(0, i), s.slice(i + 1)] : null; }).filter(Boolean);
      const prevRev = new Map(prevEntries);
      const curKeys = new Map(facts.events.map((e) => [e.id, e.revision]));
      const hasPriorDigest = (id) => Boolean(priorDigests && typeof priorDigests[id] === "string" && priorDigests[id] !== "");
      const missingPriorDigestEvents = [...prevRev.keys()].filter((id) => !hasPriorDigest(id)).sort();
      const evidenceComplete = isPlainObject(pf) && Array.isArray(pf.eventKeys) && priorDigests !== null && missingPriorDigestEvents.length === 0 && typeof pf.issueDigest === "string" && pf.issueDigest !== "" && Array.isArray(priorReport.objects) && typeof priorReport.status === "string";
      const missingDigestSet = new Set(missingPriorDigestEvents);
      const changedEvents = [...curKeys.keys()].filter((id) => prevRev.has(id) && (prevRev.get(id) !== curKeys.get(id) || (hasPriorDigest(id) && priorDigests[id] !== curEventDigests[id]))).sort();
      const newEvents = [...curKeys.keys()].filter((id) => !prevRev.has(id)).sort();
      const removedEvents = [...prevRev.keys()].filter((id) => !curKeys.has(id)).sort();
      const rulesChanged = stableStringify(pr?.ruleDigests ?? null) !== stableStringify(ruleDigests);
      const constraintsChanged = priorReport.loaded?.constraints?.sha256 !== constraintsSha;
      const factVersionChanged = (pf?.factVersion ?? null) !== facts.factVersion;
      const issuesChanged = pf?.issueDigest !== issueDigest;
      const priorObjByCk = new Map((Array.isArray(priorReport.objects) ? priorReport.objects : []).map((o) => [canonicalIdentityKey(o.identity ?? {}), { key: o.key, digest: objDigest(o), eventId: o.identity?.eventId }]));
      const curObjByCk = new Map(objects.map((o) => [canonicalIdentityKey(o.identity), { key: o.key, digest: objDigest(o), eventId: o.identity?.eventId }]));
      const newObjects = [...curObjByCk.entries()].filter(([k]) => !priorObjByCk.has(k)).map(([, v]) => v.key).sort();
      const removedObjects = [...priorObjByCk.entries()].filter(([k]) => !curObjByCk.has(k)).map(([, v]) => v.key).sort();
      const changedObjects = [...curObjByCk.entries()].filter(([k, v]) => priorObjByCk.has(k) && priorObjByCk.get(k).digest !== v.digest).map(([, v]) => v.key).sort();
      const canCertifyUnchanged = Array.isArray(priorReport.objects) && Array.isArray(pf?.eventKeys) && priorDigests !== null;
      const unchangedObjectKeys = canCertifyUnchanged
        ? [...curObjByCk.entries()].filter(([k, v]) => priorObjByCk.has(k) && priorObjByCk.get(k).digest === v.digest && !missingDigestSet.has(String(v.eventId))).map(([, v]) => v.key).sort()
        : [];
      const priorStatus = priorReport.status ?? null;
      const priorNotPass = priorStatus !== "pass";
      const requiresRevalidation = !evidenceComplete || changedEvents.length + newEvents.length + removedEvents.length > 0 || changedObjects.length + newObjects.length + removedObjects.length > 0 || rulesChanged || constraintsChanged || factVersionChanged || issuesChanged || priorNotPass;
      evolution = {
        priorFactVersion: pf?.factVersion ?? null,
        currentFactVersion: facts.factVersion,
        sameNames: { scope: pf?.scope === facts.scope, batch: pf?.batch === facts.batch },
        changedEvents,
        newEvents,
        removedEvents,
        rulesChanged,
        constraintsChanged,
        factVersionChanged,
        issuesChanged,
        missingPriorDigestEvents,
        newObjects,
        removedObjects,
        changedObjects,
        unchangedObjectKeys,
        requiresRevalidation,
        compatibilityBasis: evidenceComplete ? "rederived-from-actual-load" : "insufficient-prior-evidence-rederived",
        evidenceIncomplete: !evidenceComplete,
        priorStatus,
      };
      add("S9-evolution", "pass", requiresRevalidation ? `检测到变化或上次证据不足（事件 ${changedEvents.length + newEvents.length + removedEvents.length}，缺上次摘要事件 ${missingPriorDigestEvents.length}${missingPriorDigestEvents.length ? ":" + missingPriorDigestEvents.join("/") : ""}，同键对象内容/绑定变 ${changedObjects.length}，规则 ${rulesChanged ? "变" : "未变"}，对象 +${newObjects.length}/-${removedObjects.length}${evidenceComplete ? "" : "，上次报告证据不全保守重验"}），已按当前实际输入重新推导；同名不等于兼容，旧结论不自动沿用` : `事实内容、绑定、规则、约束与对象集合均未变化（未变对象 ${unchangedObjectKeys.length} 个）`, [`prior ${pf?.factVersion ?? "?"} status ${priorStatus ?? "?"}`]);
    }
  }

  const status = checks.some((c) => c.verdict === "reject") ? "rejected" : checks.some((c) => c.verdict === "limited") ? "limited" : "pass";
  return {
    status,
    constraintSetId: constraints.constraintSetId,
    loaded: {
      facts: {
        scope: facts.scope,
        batch: facts.batch,
        factVersion: facts.factVersion,
        currency: facts.currency,
        status: facts.status,
        eventCount: facts.events.length,
        eventKeys: facts.events.map((e) => `${e.id}@${e.revision}`),
        eventDigests: curEventDigests,
        issueDigest,
        inputSha256,
        reconciliation: facts.reconciliation ?? null,
        ...(scopeContext !== null ? { evaluationScope: scopeContext } : {}),
      },
      rules: {
        source: rulesSource,
        fileDigests,
        ruleDigests,
        loaded: loadedRules.map((r) => ({ ruleVersion: r.ruleVersion, status: r.status, netBasis: r.netBasis, returnBasis: r.returnBasis, effectiveFrom: r.effectiveFrom, effectiveTo: r.effectiveTo })),
        selected,
        repeatedRuleRequests,
      },
      constraints: { sha256: sha256(stableStringify(constraints)), objectTypes: constraints.objectTypes.map((o) => o.objectType), constraintIds: constraints.constraints.map((k) => k.id) },
    },
    objects,
    limitedObjects,
    checks,
    candidates: candidateResults,
    upstreamInterception,
    selfReportedClaimsNotTrusted,
    evolution,
    computationVerified: false,
    consumptionVerified: false,
    notProved: NOT_PROVED,
  };
}

// ── R06 通用来源归属示例的最小独立身份检查（M18～M20） ─────────────────────
// 独立于场景 C 金额事件：使用方法论/R06 的“分析月份、统计起点、主体标识”合成归属样例，
// 事实、对象类型、角色、实际规则版本与摘要固定，仅变 statisticalStarts；归属由事实与规则参数实算，不查预期表。
const START_IDENTITY_FIELDS = ["scope", "subjectId", "analysisMonth", "statisticalStart", "role", "ruleVersion"];
const START_FACT_READ_FIELDS = ["subjectId", "activeMonths", "firstActiveMonth"];

function isMonthString(v) {
  return typeof v === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
}

function deriveOriginAttribution(subject, analysisMonth, statisticalStart, rule) {
  if (!isPlainObject(subject) || typeof subject.subjectId !== "string" || subject.subjectId === "") return { ok: false, code: "SUBJECT_ID_INVALID" };
  if (!Array.isArray(subject.activeMonths) || !subject.activeMonths.every(isMonthString) || !isMonthString(subject.firstActiveMonth)) {
    return { ok: false, code: "FACT_MONTH_FIELD_MISSING_OR_INVALID" };
  }
  if (!subject.activeMonths.includes(analysisMonth)) return null;
  const earlier = [...new Set(subject.activeMonths.filter((m) => m < analysisMonth))].sort();
  const inWindow = earlier.filter((m) => m >= statisticalStart);
  let attribution;
  if (inWindow.length > 0) attribution = inWindow[inWindow.length - 1];
  else if (earlier.length > 0 || subject.firstActiveMonth < statisticalStart) attribution = rule.preStartLabel;
  else attribution = rule.pureNewLabel;
  if (typeof attribution !== "string" || attribution === "") return { ok: false, code: "RULE_LABEL_MISSING" };
  return { ok: true, attribution };
}

/**
 * 最小独立可执行身份检查（纯函数，不写文件、不读预期）：
 * 同一 factsInput、同一 constraints.objectType/role、同一已加载 rules/ruleVersion（摘要实算），
 * 仅对 statisticalStarts 中每个起点按事实与规则参数推导归属；同起点互斥拒绝且不覆盖已推导对象，同键同内容重发去重。
 */
export function runStartIdentityCheck({ factsInput, rules = [], ruleVersion, constraints, statisticalStarts, candidates = [] }) {
  if (!isPlainObject(constraints) || typeof constraints.objectType !== "string" || constraints.objectType === "" || typeof constraints.role !== "string" || constraints.role === "") {
    throw new SemanticCheckError("START_CONSTRAINTS_INVALID", "constraints 须含非空 objectType 与 role");
  }
  if (!Array.isArray(constraints.identity) || constraints.identity.length === 0 || constraints.identity.some((f) => !START_IDENTITY_FIELDS.includes(f)) || new Set(constraints.identity).size !== constraints.identity.length) {
    throw new SemanticCheckError("START_CONSTRAINTS_INVALID", `constraints.identity 只能取 ${START_IDENTITY_FIELDS.join(",")} 且不重复`);
  }
  if (!Array.isArray(rules)) throw new SemanticCheckError("START_RULES_INVALID", "rules 须为已加载规则数组");
  if (typeof ruleVersion !== "string" || ruleVersion === "") throw new SemanticCheckError("START_RULE_VERSION_REQUIRED", "须显式给出 ruleVersion");
  if (!Array.isArray(statisticalStarts) || statisticalStarts.length === 0) throw new SemanticCheckError("STARTS_REQUIRED", "须显式给出非空 statisticalStarts");
  if (!Array.isArray(candidates)) throw new SemanticCheckError("CANDIDATES_INVALID", "candidates 须为数组");

  const checks = [];
  const add = (id, verdict, detail, evidence = []) => checks.push({ id, verdict, detail, evidence });
  const selfReportedClaimsNotTrusted = { candidates: [] };
  const factsShapeOk = isPlainObject(factsInput) && typeof factsInput.scope === "string" && factsInput.scope !== "" && typeof factsInput.factVersion === "string" && factsInput.factVersion !== "" && isMonthString(factsInput.analysisMonth) && Array.isArray(factsInput.subjects);
  add("I0-facts-shape", factsShapeOk ? "pass" : "reject", factsShapeOk ? `来源归属事实形状有效，分析月 ${factsInput.analysisMonth}、事实版本 ${factsInput.factVersion}` : "来源归属事实缺少 scope/factVersion/analysisMonth/subjects 或形状不符", []);

  const ruleIssues = [];
  const loadedRulesList = [];
  const seenRuleVersions = new Set();
  for (const r of rules) {
    if (!isPlainObject(r) || typeof r.ruleVersion !== "string" || r.ruleVersion === "") { ruleIssues.push("RULE_ENTRY_INVALID"); continue; }
    if (seenRuleVersions.has(r.ruleVersion)) { ruleIssues.push(`RULE_VERSION_DUPLICATE:${r.ruleVersion}`); continue; }
    seenRuleVersions.add(r.ruleVersion);
    if (typeof r.status !== "string" || typeof r.effectiveFrom !== "string" || typeof r.effectiveTo !== "string" || typeof r.ruleValue !== "string" || typeof r.preStartLabel !== "string" || r.preStartLabel === "" || typeof r.pureNewLabel !== "string" || r.pureNewLabel === "") {
      ruleIssues.push(`RULE_SHAPE_INVALID:${r.ruleVersion}`);
    }
    loadedRulesList.push(r);
  }
  const ruleDigests = {};
  for (const r of loadedRulesList) ruleDigests[r.ruleVersion] = sha256(stableStringify(r));
  const selectedRule = ruleIssues.length === 0 ? loadedRulesList.find((r) => r.ruleVersion === ruleVersion) ?? null : null;
  const selectedRuleDigest = selectedRule ? ruleDigests[selectedRule.ruleVersion] : null;

  const starts = [...new Set(statisticalStarts)];
  const badStarts = starts.filter((s) => !isMonthString(s));
  add("I0-starts-shape", badStarts.length === 0 ? "pass" : "reject", badStarts.length === 0 ? `本次显式统计起点：${starts.join(",")}` : `统计起点格式须为 YYYY-MM：${badStarts.join(",")}`, badStarts);

  // 事实锚点：声明字段须真实存在于事实主体，且覆盖本检查实际读取的三个主体字段。
  const fa = isPlainObject(constraints.factAnchor) ? constraints.factAnchor : null;
  const faFields = fa && Array.isArray(fa.fields) && fa.fields.length > 0 && fa.fields.every((f) => typeof f === "string" && f !== "") ? fa.fields : null;
  const factLimits = [];
  if (!faFields) factLimits.push("缺事实锚点字段依据 factAnchor.fields");
  else if (factsShapeOk) {
    const absent = faFields.filter((f) => !factsInput.subjects.every((s) => isPlainObject(s) && f in s));
    if (absent.length) factLimits.push(`声明事实锚点字段未在当前事实主体中出现：${absent.join(",")}`);
    const uncovered = START_FACT_READ_FIELDS.filter((f) => !faFields.includes(f));
    if (uncovered.length) factLimits.push(`声明事实锚点未覆盖实际读取字段：${uncovered.join(",")}`);
  }

  // 知识锚点：固定到实际加载的 ruleVersion、状态 confirmed、生效区间覆盖分析月及规则定义值；自报版本不作数。
  const ka = isPlainObject(constraints.knowledgeAnchor) ? constraints.knowledgeAnchor : {};
  const knowledgeRejects = [];
  const knowledgeLimits = [];
  if (ruleIssues.length) knowledgeRejects.push(...ruleIssues);
  if (!isPlainObject(factsInput) || !isMonthString(factsInput.analysisMonth)) knowledgeLimits.push("分析月缺失或非法，知识生效区间无法核对");
  else if (!selectedRule) knowledgeRejects.push(`规则 ${ruleVersion} 未实际加载或不可用`);
  else {
    if (ka.ruleVersion !== selectedRule.ruleVersion) knowledgeRejects.push(`声明知识锚点版本 ${String(ka.ruleVersion)} 与实际加载规则 ${selectedRule.ruleVersion} 不符`);
    if (selectedRule.status === "pending") knowledgeLimits.push(`知识修订 ${selectedRule.ruleVersion} 未裁决（pending），约束不生效`);
    else if (selectedRule.status !== "confirmed") knowledgeRejects.push(`知识修订 ${selectedRule.ruleVersion} 状态为 ${selectedRule.status}，不是 confirmed`);
    if (typeof selectedRule.effectiveFrom === "string" && typeof selectedRule.effectiveTo === "string" && isMonthString(factsInput.analysisMonth)) {
      if (factsInput.analysisMonth < selectedRule.effectiveFrom.slice(0, 7) || factsInput.analysisMonth > selectedRule.effectiveTo.slice(0, 7)) {
        knowledgeRejects.push(`分析月 ${factsInput.analysisMonth} 不在规则 ${selectedRule.ruleVersion} 生效区间 ${selectedRule.effectiveFrom}..${selectedRule.effectiveTo}`);
      }
    }
    if (ka.ruleValue !== undefined && ka.ruleValue !== selectedRule.ruleValue) knowledgeRejects.push(`声明规则值 ${ka.ruleValue} 与实际规则定义 ${selectedRule.ruleValue} 不符`);
  }
  const factVerdict = factLimits.length ? "limited" : "pass";
  const knowledgeVerdict = knowledgeRejects.length ? "reject" : knowledgeLimits.length ? "limited" : "pass";

  const canMaterialize = factsShapeOk && badStarts.length === 0 && Boolean(selectedRule) && ruleIssues.length === 0 && knowledgeVerdict === "pass";
  const objects = [];
  const derivedByCk = new Map();
  const identityCollisions = [];
  const limitedDerivations = [];
  let derivedResends = 0;

  if (canMaterialize) {
    for (const start of starts) {
      for (const subject of factsInput.subjects) {
        const der = deriveOriginAttribution(subject, factsInput.analysisMonth, start, selectedRule);
        if (der === null) continue;
        if (!der.ok) {
          limitedDerivations.push({ subjectId: isPlainObject(subject) ? (subject.subjectId ?? null) : null, statisticalStart: start, code: der.code });
          continue;
        }
        const identity = {};
        for (const f of constraints.identity) {
          if (f === "scope") identity[f] = factsInput.scope;
          else if (f === "subjectId") identity[f] = subject.subjectId;
          else if (f === "analysisMonth") identity[f] = factsInput.analysisMonth;
          else if (f === "statisticalStart") identity[f] = start;
          else if (f === "role") identity[f] = constraints.role;
          else if (f === "ruleVersion") identity[f] = selectedRule.ruleVersion;
        }
        const pickedFact = isPlainObject(subject) ? Object.fromEntries(Object.entries(subject).filter(([k]) => (faFields ?? START_FACT_READ_FIELDS).includes(k))) : {};
        const obj = {
          key: objectKey(identity, constraints.identity),
          objectType: constraints.objectType,
          identity,
          attribution: der.attribution,
          factVersion: factsInput.factVersion,
          factAnchor: pickedFact,
          knowledgeAnchor: { ruleVersion: selectedRule.ruleVersion, status: selectedRule.status, sha256: selectedRuleDigest, basis: selectedRule.ruleValue },
        };
        const ck = canonicalIdentityKey(identity);
        const prev = derivedByCk.get(ck);
        if (prev) {
          if (stableStringify([prev.objectType, prev.attribution, prev.factAnchor]) === stableStringify([obj.objectType, obj.attribution, obj.factAnchor])) {
            derivedResends += 1;
          } else {
            identityCollisions.push({ key: prev.key, statisticalStart: start, attributions: [...new Set([prev.attribution, obj.attribution])] });
          }
          continue;
        }
        derivedByCk.set(ck, obj);
        objects.push(obj);
      }
    }
  }

  if (!factLimits.length && limitedDerivations.length) {
    for (const d of limitedDerivations) factLimits.push(`主体 ${String(d.subjectId)} 起点 ${d.statisticalStart} 事实字段不足：${d.code}`);
  }
  add("I3-fact-anchor", factLimits.length ? "limited" : "pass", factLimits.length ? factLimits.join("；") : `事实锚点字段齐全且覆盖实际读取字段（${START_FACT_READ_FIELDS.join("/")}）`, factLimits);
  const knowledgeEvidence = selectedRule ? [`${selectedRule.ruleVersion}.status=${selectedRule.status}`, `rule sha256=${selectedRuleDigest}`, `effective ${selectedRule.effectiveFrom}..${selectedRule.effectiveTo}`] : [];
  add("I5-knowledge-anchor", knowledgeVerdict, knowledgeVerdict === "pass" ? `知识锚点与实际加载已确认规则 ${selectedRule.ruleVersion}（摘要 ${selectedRuleDigest.slice(0, 12)}）一致` : [...knowledgeRejects, ...knowledgeLimits].join("；"), [...knowledgeRejects, ...knowledgeLimits, ...knowledgeEvidence]);

  if (!canMaterialize) {
    add("I1-start-identity-distinct", "limited", "事实或知识依据不足，未物化正式归属对象", []);
  } else if (identityCollisions.length > 0) {
    add("I1-start-identity-distinct", "reject", `身份维度不足导致碰撞（如漏掉 statisticalStart），拒绝且不覆盖先推导原件: ${identityCollisions.map((c) => c.key).join(",")}`, identityCollisions.map((c) => `${c.key} -> ${c.attributions.join("/")}`));
  } else if (!constraints.identity.includes("statisticalStart")) {
    add("I1-start-identity-distinct", "limited", "身份未包含 statisticalStart，未碰撞不代表跨起点兼容已证明", []);
  } else {
    add("I1-start-identity-distinct", "pass", `统计起点在身份内，${starts.length} 个起点共 ${objects.length} 个合法对象身份互不碰撞`, objects.map((o) => o.key));
  }

  // 候选归属声明：只认实际加载规则与实算归属；同键互斥拒绝、原件保留，同键同内容重发去重。
  const candidateResults = [];
  const claimGroups = new Map();
  const addClaim = (ck, key, attribution) => {
    const g = claimGroups.get(ck) ?? { key, attributions: [] };
    if (!g.attributions.includes(attribution)) g.attributions.push(attribution);
    claimGroups.set(ck, g);
  };
  for (const o of objects) addClaim(canonicalIdentityKey(o.identity), o.key, o.attribution);

  for (const c of candidates) {
    const r = {
      objectType: isPlainObject(c) ? (c.objectType ?? null) : null,
      key: isPlainObject(c) && isPlainObject(c.identity) ? objectKey(c.identity, constraints.identity) : null,
      attribution: isPlainObject(c) ? (c.attribution ?? null) : null,
      factVersion: isPlainObject(c) ? (c.factVersion ?? null) : null,
      verdict: "reject",
      problems: [],
      resend: false,
    };
    if (!isPlainObject(c)) { r.problems.push("CANDIDATE_MALFORMED"); candidateResults.push(r); continue; }
    if (c.verified !== undefined) selfReportedClaimsNotTrusted.candidates.push({ key: r.key, flag: "verified", value: c.verified });
    if (c.objectType !== constraints.objectType) r.problems.push(`CANDIDATE_OBJECT_TYPE_MISMATCH:${String(c.objectType)}`);
    if (!isPlainObject(c.identity)) {
      r.problems.push("CANDIDATE_MALFORMED");
      candidateResults.push(r);
      continue;
    }
    const own = Object.keys(c.identity);
    for (const f of constraints.identity) if (!own.includes(f)) r.problems.push(`CANDIDATE_IDENTITY_FIELD_MISSING:${f}`);
    for (const f of own) if (!constraints.identity.includes(f)) r.problems.push(`CANDIDATE_IDENTITY_FIELD_UNKNOWN:${f}`);
    let identityValuesOk = own.length === constraints.identity.length && r.problems.length === 0;
    for (const f of constraints.identity) {
      if (!(f in c.identity)) continue;
      const v = c.identity[f];
      if (typeof v !== "string" || v === "") { r.problems.push(`CANDIDATE_IDENTITY_VALUE_INVALID:${f}`); identityValuesOk = false; }
      else if ((f === "statisticalStart" || f === "analysisMonth") && !isMonthString(v)) { r.problems.push(`CANDIDATE_IDENTITY_MONTH_INVALID:${f}`); identityValuesOk = false; }
    }
    if ("scope" in c.identity && c.identity.scope !== factsInput?.scope) r.problems.push(`CANDIDATE_SCOPE_MISMATCH:${String(c.identity.scope)}`);
    if ("role" in c.identity && c.identity.role !== constraints.role) r.problems.push(`CANDIDATE_ROLE_MISMATCH:${String(c.identity.role)}`);
    if ("analysisMonth" in c.identity && c.identity.analysisMonth !== factsInput?.analysisMonth) r.problems.push(`CANDIDATE_ANALYSIS_MONTH_MISMATCH:${String(c.identity.analysisMonth)}`);
    if ("ruleVersion" in c.identity && (!selectedRule || c.identity.ruleVersion !== selectedRule.ruleVersion)) r.problems.push(`CANDIDATE_RULE_VERSION_MISMATCH:${String(c.identity.ruleVersion)}`);
    if (c.factVersion !== factsInput?.factVersion || typeof c.factVersion !== "string") r.problems.push(`CANDIDATE_FACT_VERSION_MISMATCH:${String(c.factVersion)}`);
    if (typeof c.attribution !== "string" || c.attribution === "") r.problems.push("CANDIDATE_ATTRIBUTION_MISSING");

    const ck = canonicalIdentityKey(c.identity);
    const derived = canMaterialize ? derivedByCk.get(ck) : undefined;
    if (identityValuesOk) addClaim(ck, derived?.key ?? r.key, typeof c.attribution === "string" ? c.attribution : String(c.attribution));
    if (canMaterialize) {
      if (!derived) r.problems.push("CANDIDATE_UNMATCHED");
      else if (typeof c.attribution === "string" && c.attribution !== derived.attribution) r.problems.push(`CANDIDATE_ATTRIBUTION_MISMATCH:${c.attribution}!=${derived.attribution}`);
    } else {
      r.problems.push("CANDIDATE_ANCHOR_EVIDENCE_INSUFFICIENT");
    }
    r.verdict = r.problems.length ? "reject" : "pass";
    candidateResults.push(r);
  }

  const exclusiveConflicts = [...claimGroups.values()].filter((g) => g.attributions.length > 1).map((g) => ({ key: g.key, attributions: g.attributions }));
  add("I2-exclusive-attribution", exclusiveConflicts.length ? "reject" : "pass", exclusiveConflicts.length ? `同一身份出现互斥归属，拒绝且不覆盖已推导原件: ${exclusiveConflicts.map((c) => `${c.key}→${c.attributions.join("/")}`).join(", ")}` : "同一身份归属唯一；不同起点身份各自归属互不覆盖", exclusiveConflicts.map((c) => `${c.key}:${c.attributions.join("/")}`));

  const seenPassCk = new Set();
  let candidateResends = 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const r = candidateResults[i];
    if (r.verdict !== "pass" || !isPlainObject(candidates[i]) || !isPlainObject(candidates[i].identity)) continue;
    const ck = canonicalIdentityKey(candidates[i].identity);
    if (seenPassCk.has(ck)) { candidateResends += 1; r.resend = true; }
    else seenPassCk.add(ck);
  }
  const candidateRejects = candidateResults.filter((r) => r.verdict === "reject");
  add("I6-candidates", candidateRejects.length ? "reject" : "pass", candidates.length === 0 ? `无外部候选声明；推导对象 ${objects.length} 个（重发去重 ${derivedResends}）` : candidateRejects.length ? `候选归属 ${candidateRejects.length}/${candidates.length} 与实际加载/推导不符` : `候选归属 ${candidates.length} 个均与实际推导一致；同键重发去重 ${candidateResends} 次，自报 verified 不作依据`, candidateRejects.map((r) => `${r.key}:${r.problems.join("|")}`));

  const status = checks.some((c) => c.verdict === "reject") ? "rejected" : checks.some((c) => c.verdict === "limited") ? "limited" : "pass";
  return {
    status,
    objectType: constraints.objectType,
    role: constraints.role,
    loaded: {
      facts: { scope: factsInput?.scope ?? null, batch: factsInput?.batch ?? null, factVersion: factsInput?.factVersion ?? null, analysisMonth: factsInput?.analysisMonth ?? null, sha256: sha256(stableStringify(factsInput ?? null)) },
      rule: selectedRule ? { ruleVersion: selectedRule.ruleVersion, status: selectedRule.status, sha256: selectedRuleDigest, effectiveFrom: selectedRule.effectiveFrom, effectiveTo: selectedRule.effectiveTo, ruleValue: selectedRule.ruleValue } : null,
      rules: loadedRulesList.map((r) => ({ ruleVersion: r.ruleVersion, status: r.status, sha256: ruleDigests[r.ruleVersion] })),
      statisticalStarts: starts,
    },
    objects,
    candidates: candidateResults,
    checks,
    exclusiveConflicts,
    limitedDerivations,
    resends: { derived: derivedResends, candidates: candidateResends },
    selfReportedClaimsNotTrusted,
    computationVerified: false,
    consumptionVerified: false,
    notProved: [
      "本检查只证明来源归属身份、事实锚点与知识锚点的一致性，不证明企业真实来源口径或数值计算",
      "真实宿主行为与陌生领域迁移 NOT_PROVED",
    ],
  };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") { out.json = true; continue; }
    if (!a.startsWith("--")) throw new SemanticCheckError("ARGS_INVALID", `未知参数 ${a}`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new SemanticCheckError("ARGS_INVALID", `${a} 缺少取值`);
    out[a.slice(2)] = v;
    i++;
  }
  return out;
}

// 解析到最近已存在祖先的真实路径：先把未折叠 .. 的原字符串交给 realpathSync 由内核按符号链接顺序解析
// （如 nested/../input，nested→data/child 时内核落在 data/input），仅在末端不存在时按目录层级退到已存在祖先再拼后缀。
// 禁止先 path.resolve 预折叠 ..，否则符号链接与 .. 组合会偏离实际读取/写入身份。
function canonicalTargetPath(target) {
  let cursor = String(target);
  const suffix = [];
  for (let hop = 0; hop < 128; hop += 1) {
    try {
      const real = realpathSync.native(cursor);
      return suffix.length ? join(real, ...suffix.slice().reverse()) : real;
    } catch {
      const parent = dirname(cursor);
      const base = basename(cursor);
      if (parent === cursor || base === "" || base === ".") {
        try {
          const real = realpathSync.native(parent === cursor ? cursor : ".");
          const rest = suffix.slice().reverse().filter((s) => s !== "");
          return rest.length ? join(real, ...rest) : real;
        } catch {
          return resolve(target);
        }
      }
      suffix.push(base);
      cursor = parent;
    }
  }
  return resolve(target);
}

function fileIdentity(target) {
  const raw = String(target);
  const realPath = canonicalTargetPath(raw);
  const caseKey = realPath.normalize("NFC").toLowerCase();
  try {
    const st = statSync(realPath);
    return { target: realPath, original: raw, realPath, caseKey, dev: st.dev, ino: st.ino, exists: true, isDirectory: st.isDirectory() };
  } catch {
    return { target: realPath, original: raw, realPath, caseKey, dev: null, ino: null, exists: false, isDirectory: false };
  }
}

function sameIdentity(a, b) {
  if (a.realPath === b.realPath || a.caseKey === b.caseKey) return true;
  return a.dev !== null && b.dev !== null && a.dev === b.dev && a.ino === b.ino;
}

function assertOutputAllowed(outPath, protectedIdentities, rulesDirAbs) {
  const outId = fileIdentity(outPath);
  for (const p of protectedIdentities) {
    if (sameIdentity(outId, p)) {
      throw new SemanticCheckError("OUTPUT_ALIAS_INPUT", `--out 与本次读取的原件相同或互为别名，拒绝覆盖: ${outId.realPath} ↔ ${p.realPath}`);
    }
  }
  const ruleDirList = Array.isArray(rulesDirAbs) ? rulesDirAbs : [rulesDirAbs];
  for (const dir of ruleDirList) {
    const rulesReal = canonicalTargetPath(dir);
    if (outId.realPath === rulesReal || outId.realPath.startsWith(`${rulesReal}${sep}`)) {
      throw new SemanticCheckError("OUTPUT_ALIAS_INPUT", `--out 不得写入本次读取或默认的规则目录内部（防污染规则目录及原件）: ${outId.realPath}`);
    }
  }
  let lst = null;
  try { lst = lstatSync(outPath); } catch { lst = null; }
  if ((lst && (lst.isSymbolicLink() || lst.isDirectory())) || (outId.exists && outId.isDirectory)) {
    throw new SemanticCheckError("OUTPUT_WRITE_FAILED", `--out 目标是符号链接或目录，拒绝写入: ${outPath}`);
  }
  return outId;
}

/**
 * 单目标安全写出：预检→同目录 open(wx) 独占创建并立刻 fstat 记 {dev,ino}→同 fd 写全→提交前复核目标与暂存真实身份→原子重命名。
 * 失败只清理 dev/ino 与本次暂存身份一致的普通文件，以及本次逐个 mkdir 成功且仍为同 inode 的空目录；
 * 旧目标、受保护原件、预占同名文件（EEXIST）、重命名或写中途被换入的他方替换文件与旁件一律不动，随后可用新暂存名重试。
 */
function writeOutputAtomic(outPath, text, protectedPaths, rulesDirAbs) {
  const protectedIds = protectedPaths.map(fileIdentity);
  const targetId = assertOutputAllowed(outPath, protectedIds, rulesDirAbs);
  const outReal = targetId.realPath;
  const parent = dirname(outReal);
  const createdDirs = [];
  const missing = [];
  let cursor = parent;
  for (;;) {
    try {
      const st = lstatSync(cursor);
      if (!st.isDirectory()) throw new SemanticCheckError("OUTPUT_WRITE_FAILED", `--out 父路径不是目录: ${cursor}`);
      break;
    } catch (err) {
      if (err instanceof SemanticCheckError) throw err;
      missing.push(cursor);
      const up = dirname(cursor);
      if (up === cursor) throw new SemanticCheckError("OUTPUT_WRITE_FAILED", `--out 无可用父目录: ${parent}`);
      cursor = up;
    }
  }
  const tmp = join(parent, `.${basename(outReal)}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  let fd = null;
  let tmpIdentity = null;
  let committed = false;
  try {
    // 自最外层缺失目录起逐个非递归 mkdir：只把本进程 mkdir 成功的目录记为己有，并发他方所建目录不入账。
    for (const d of missing.reverse()) {
      try {
        mkdirSync(d);
        const st = lstatSync(d);
        createdDirs.push({ path: d, dev: st.dev, ino: st.ino });
      } catch (err) {
        if (err?.code === "EEXIST" && statSync(d).isDirectory()) continue;
        throw err;
      }
    }
    assertOutputAllowed(outReal, protectedIds, rulesDirAbs);
    fd = openSync(tmp, "wx");
    const st = fstatSync(fd);
    tmpIdentity = { dev: st.dev, ino: st.ino };
    const buf = Buffer.from(text, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      const n = writeSync(fd, buf, offset, buf.length - offset, null);
      if (n <= 0) throw Object.assign(new Error("暂存写入返回 0 字节"), { code: "ENOSPC" });
      offset += n;
    }
    closeSync(fd);
    fd = null;
    // 提交前再次按原始 --out 字符串与真实目标核对归属，避免预检后路径被替换为原件别名。
    assertOutputAllowed(outPath, protectedIds, rulesDirAbs);
    // 提交前核实 tmp 路径仍是本次 open('wx') 创建的同一普通文件（lstat 不跟随符号链接），
    // 被替换、删除或换为别名/他方硬链接时拒绝提交；随后 catch 仅按同一身份清理，不误删新占位或已搬走件。
    const tmpNow = lstatSync(tmp);
    if (!tmpNow.isFile() || tmpNow.isSymbolicLink() || tmpNow.dev !== tmpIdentity.dev || tmpNow.ino !== tmpIdentity.ino) {
      throw new SemanticCheckError("OUTPUT_WRITE_FAILED", `--out 暂存文件提交前身份已改变（非本次创建的同一普通文件），拒绝提交: ${tmp}`);
    }
    renameSync(tmp, outReal);
    committed = true;
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* fd 可能已关闭 */ }
      fd = null;
    }
    if (!committed && tmpIdentity !== null) {
      try {
        const st = lstatSync(tmp);
        if (st.isFile() && !st.isSymbolicLink() && st.dev === tmpIdentity.dev && st.ino === tmpIdentity.ino) unlinkSync(tmp);
      } catch {
        // 不存在、不可读或已是替换后的他方文件：均不删除。
      }
    }
    for (let i = createdDirs.length - 1; i >= 0; i -= 1) {
      const d = createdDirs[i];
      try {
        const st = lstatSync(d.path);
        if (st.isDirectory() && !st.isSymbolicLink() && st.dev === d.dev && st.ino === d.ino) rmdirSync(d.path);
      } catch { /* 非空、不存在或已被替换的自建目录均不强行处理 */ }
    }
    if (err instanceof SemanticCheckError) throw err;
    throw new SemanticCheckError("OUTPUT_WRITE_FAILED", `--out 写入失败，原件与既有文件未改动: ${err.message}`);
  }
}

function cliMain(argv) {
  const args = parseArgs(argv);
  if (!args.input) throw new SemanticCheckError("ARGS_INVALID", "须提供 --input <08B 原料 JSON>");
  if (!args["rule-version"]) throw new SemanticCheckError("ARGS_INVALID", "须提供 --rule-version r1,r2（或 auto 观察歧义）");
  // 读取路径与保护身份共用同一物理路径解析结果（不按字符串预折叠 ..），保证保护的就是实际读取的 inode/文件。
  const inputPath = canonicalTargetPath(args.input);
  const constraintsPath = canonicalTargetPath(args.constraints ?? DEFAULT_CONSTRAINTS_PATH);
  const rulesDirAbs = canonicalTargetPath(args.rules ?? DEFAULT_RULES_DIR);
  const candidatesPath = args.candidates ? canonicalTargetPath(args.candidates) : null;
  const priorPath = args.prior ? canonicalTargetPath(args.prior) : null;
  const defaultConstraintsPath = canonicalTargetPath(DEFAULT_CONSTRAINTS_PATH);
  const defaultRulesDir = canonicalTargetPath(DEFAULT_RULES_DIR);
  // 本次显式/默认读取件与内置默认约束、默认规则目录一并保护，显式指定其他路径时也不误写默认规则/约束实件。
  const protectedPaths = [...new Set([inputPath, constraintsPath, defaultConstraintsPath])];
  if (candidatesPath) protectedPaths.push(candidatesPath);
  if (priorPath) protectedPaths.push(priorPath);
  const rulesDirs = [...new Set([rulesDirAbs, defaultRulesDir])];
  for (const dir of rulesDirs) {
    try {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        try {
          const st = statSync(full);
          if (st.isFile()) protectedPaths.push(fileIdentity(full).realPath);
        } catch { /* 单项不可读不影响整体加载报错 */ }
      }
    } catch { /* 规则目录加载错误由后续 loadRules/S0 报告 */ }
  }
  const uniqueProtected = [...new Set(protectedPaths)];
  const protectedIds = uniqueProtected.map(fileIdentity);
  if (args.out) assertOutputAllowed(args.out, protectedIds, rulesDirs);
  const factsInput = readJsonFile(inputPath, "--input");
  const constraints = readJsonFile(constraintsPath, "--constraints");
  const candidates = candidatesPath ? readJsonFile(candidatesPath, "--candidates") : [];
  const priorReport = priorPath ? readJsonFile(priorPath, "--prior") : null;
  const ruleVersions = String(args["rule-version"]).split(",").map((s) => (s === "auto" ? null : s.trim()));
  const report = runSemanticCheck({ factsInput, rulesDir: args.rules ? rulesDirAbs : null, ruleVersions, constraints, candidates, priorReport });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (args.out) {
    if (report.status !== "pass") {
      process.stderr.write(`NOT_WRITTEN: status=${report.status}，只有 pass 才写 --out\n`);
      process.stdout.write(text);
      return report.status === "limited" ? 3 : 2;
    }
    writeOutputAtomic(args.out, text, uniqueProtected, rulesDirs);
  }
  process.stdout.write(text);
  return report.status === "pass" ? 0 : report.status === "limited" ? 3 : 2;
}

if (process.argv[1] && (resolve(process.argv[1]) === fileURLToPath(import.meta.url) || canonicalTargetPath(process.argv[1]) === canonicalTargetPath(fileURLToPath(import.meta.url)))) {
  try {
    process.exitCode = cliMain(process.argv.slice(2));
  } catch (err) {
    // 错误也以单个 JSON 输出到 stdout，便于调用方按同一方式读取；退出码 2
    process.stdout.write(`${JSON.stringify({ ok: false, status: "error", code: err.code ?? "SEMANTIC_CHECK_FAILED", message: err.message })}\n`);
    process.exitCode = 2;
  }
}
