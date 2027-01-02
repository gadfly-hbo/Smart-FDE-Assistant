// B03-2G-1（09B-1）验收侧 · 共享计算会话。
// 先核当次许可与请求形状（拒绝前不读取 facts，也不计算 batchKey）；获准后只在请求/许可范围内投影事实。
// 同一获准范围投影 + 规则 + 请求 + 有效许可在本会话只算一次；缓存内部深冻结，向调用方返回隔离副本。
// 有效许可进入缓存键：许可变化（如日期覆盖从两天缩到一天）即使投影相同也不得复用旧返回，须重算并按新许可限用。
// 撤权被会话观察到后，该 scope 内所有跨请求/规则旧返回与旧消费凭据一并失效；恢复许可需重算。
// 这是最小验收替身，不是缓存或授权平台。
import { computeDailyNet, ComputeError, isPlainObject, sha256Hex, canonical, validateRequest, scopeFactsForRequest } from "./compute.mjs";
export const CONSUMPTION_TOKEN = Symbol("b03-2g-1-consumption-token");
// 可选纯结果覆盖契约（向后兼容扩展，供验收编排把当次外部裁决限制放进同一会话的冻结前结果）：
// facts[CONSUMPTION_OVERLAY] = { key: string, apply: (computed) => nextResult }。
// - compute 仍调用本会话自身配置的 compute（默认 computeDailyNet 或调用方注入），且收到剔除该 Symbol 的干净 facts，不绕过自定义计算；
// - 仅在缓存未命中时对 compute 返回值执行一次纯函数 apply，再统一 deepFreeze、计数与缓存；缓存键混入 key 防止不同裁决共用同键串缓存；
// - 不传该 Symbol 时键、入参对象与冻结流程与原契约完全一致。
export const CONSUMPTION_OVERLAY = Symbol("b03-2g-1-consumption-overlay");
const tokenRecords = new WeakMap();
const sessionRecordLists = new WeakMap();
export function lookupConsumptionRecord(output) {
  if (!output || (typeof output !== "object" && typeof output !== "function")) return null;
  const token = output[CONSUMPTION_TOKEN];
  return token ? tokenRecords.get(token) ?? null : null;
}
/** R03 只读支持：返回本会话内部实际签发记录数（整数），不暴露内部记录、token 或可变字段；非本会话实例返回 -1。 */
export function sessionIssuedRecordCount(session) {
  const records = sessionRecordLists.get(session);
  return records ? records.length : -1;
}
/**
 * R03 只读核验：output 凭据对应的内部 record 须为本次消费唯一新增（位于 previousCount 位置）、本端且未撤销的签发记录。
 * 仅返回布尔结论，不向外暴露 token 或可变内部记录。
 */
export function isSessionIssuedConsumptionAt(session, output, consumer, previousCount) {
  const records = sessionRecordLists.get(session);
  if (!records || !Number.isInteger(previousCount) || previousCount < 0) return false;
  if (records.length !== previousCount + 1) return false;
  const issued = records[previousCount];
  if (!issued || issued.session !== session || issued.consumer !== consumer || issued.revoked) return false;
  return lookupConsumptionRecord(output) === issued;
}
export function attachConsumptionReceipt(output, consumed) {
  const token = consumed && consumed[CONSUMPTION_TOKEN];
  if (token) Object.defineProperty(output, CONSUMPTION_TOKEN, { value: token, enumerable: false });
  return output;
}
function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Reflect.ownKeys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}
function deniedResult(code) {
  return { status: "denied", code, callId: null, computeDigest: null, result: null };
}
function errorResult(code, message) {
  return { status: "error", code, message, callId: null, computeDigest: null, result: null };
}
export function authorizationCheck(authorization, request) {
  if (!isPlainObject(authorization)) return { ok: false, code: "AUTHORIZATION_MISSING" };
  if (authorization.status === "revoked") return { ok: false, code: "SCOPE_REVOKED" };
  if (authorization.status !== "granted") return { ok: false, code: "SCOPE_DENIED" };
  if (typeof authorization.scope !== "string" || authorization.scope.length === 0) return { ok: false, code: "SCOPE_DENIED" };
  if (authorization.purpose !== "daily-net") return { ok: false, code: "PURPOSE_NOT_ALLOWED" };
  if (!isPlainObject(request)) return { ok: false, code: "REQUEST_INVALID" };
  if (authorization.scope !== request.scope) return { ok: false, code: "SCOPE_DENIED" };
  if (authorization.stores !== undefined) {
    if (!Array.isArray(authorization.stores) || authorization.stores.length === 0 || !authorization.stores.every((s) => typeof s === "string" && s.length > 0)) {
      return { ok: false, code: "OBJECT_NOT_COVERED" };
    }
    if (!Array.isArray(request.stores) || !request.stores.every((store) => authorization.stores.includes(store))) {
      return { ok: false, code: "OBJECT_NOT_COVERED" };
    }
  }
  if (authorization.dates !== undefined) {
    if (!Array.isArray(authorization.dates) || authorization.dates.length === 0 || !authorization.dates.every((d) => typeof d === "string" && d.length > 0)) {
      return { ok: false, code: "PERIOD_NOT_COVERED" };
    }
    if (!Array.isArray(request.dates) || !request.dates.every((date) => authorization.dates.includes(date))) {
      return { ok: false, code: "PERIOD_NOT_COVERED" };
    }
  }
  return { ok: true };
}
/** 进入缓存键的有效许可：只取 authorizationCheck 会解释的字段，数组视为集合；其余元数据不改变等价范围。 */
export function effectiveAuthorization(authorization) {
  if (!isPlainObject(authorization)) return null;
  const asSet = (list) => (Array.isArray(list) ? [...new Set(list)].sort() : null);
  return {
    status: authorization.status ?? null,
    scope: authorization.scope ?? null,
    purpose: authorization.purpose ?? null,
    stores: asSet(authorization.stores),
    dates: asSet(authorization.dates),
  };
}
export function batchKey({ facts, rule, request, authorization }) {
  const f = isPlainObject(facts) ? facts : {};
  return sha256Hex(
    JSON.stringify(
      canonical({
        facts: { scope: f.scope, batch: f.batch, factVersion: f.factVersion, currency: f.currency, events: f.events, issues: f.issues },
        rule,
        request,
        authorization: effectiveAuthorization(authorization),
      }),
    ),
  );
}
export function createComputeSession({ compute = computeDailyNet } = {}) {
  const returns = new Map();
  const consumers = [];
  const state = { computeCalls: 0, revokedKeys: [], records: [] };
  function revokeScope(targetScope) {
    const allScopes = typeof targetScope !== "string" || targetScope.length === 0;
    for (const [key, entry] of [...returns.entries()]) {
      if (allScopes || entry.scope === targetScope) {
        returns.delete(key);
        if (!state.revokedKeys.includes(key)) state.revokedKeys.push(key);
      }
    }
    for (const record of state.records) {
      if (!record.revoked && (allScopes || record.scope === targetScope)) record.revoked = true;
    }
  }
  function consume(input = {}) {
    const { facts, rule, request, authorization, consumer } = isPlainObject(input) ? input : {};
    // 1. 先核许可状态/目的/范围，不接触 facts/rule；拒绝或撤权分支绝不计算 batchKey。
    let preliminary;
    try {
      preliminary = authorizationCheck(authorization, request);
    } catch {
      return errorResult("REQUEST_INVALID", "授权或请求读取异常，未读取事实");
    }
    if (!preliminary.ok && preliminary.code !== "REQUEST_INVALID") {
      if (preliminary.code === "SCOPE_REVOKED") revokeScope(authorization.scope);
      return deniedResult(preliminary.code);
    }
    // 2. 请求形状（含空数组、非数组、坏日期）在读取 facts 前受控校验。
    try {
      validateRequest(request);
    } catch (err) {
      if (err instanceof ComputeError) return errorResult(err.code, err.message);
      return errorResult("REQUEST_INVALID", "请求形状无效，未读取事实");
    }
    // 3. 请求合法后核对象/期间覆盖，未覆盖同样不读 facts。
    const granted = authorizationCheck(authorization, request);
    if (!granted.ok) {
      if (granted.code === "SCOPE_REVOKED") {
        revokeScope(isPlainObject(authorization) ? authorization.scope : undefined);
        return deniedResult(granted.code);
      }
      if (granted.code === "REQUEST_INVALID") return errorResult(granted.code, "请求形状无效，未读取事实");
      return deniedResult(granted.code);
    }
    // 4. 已获准：投影到请求/许可范围后，连同有效许可算 batchKey 与精确计算；许可变化即新键，不复用旧返回。
    try {
      const scopedFacts = scopeFactsForRequest(facts, request, rule, authorization);
      const overlaySpec = isPlainObject(facts) ? facts[CONSUMPTION_OVERLAY] : undefined;
      const hasOverlay =
        overlaySpec !== null && typeof overlaySpec === "object" && typeof overlaySpec.key === "string" && typeof overlaySpec.apply === "function";
      let factsForCompute = scopedFacts;
      let key = batchKey({ facts: scopedFacts, rule, request, authorization });
      if (hasOverlay) {
        factsForCompute = { ...scopedFacts };
        delete factsForCompute[CONSUMPTION_OVERLAY];
        key = sha256Hex(`${key}:${overlaySpec.key}`);
      }
      let entry = returns.get(key);
      if (!entry) {
        const computed = compute({ facts: factsForCompute, rule, request, authorization });
        const finalResult = hasOverlay ? overlaySpec.apply(computed) : computed;
        const frozenResult = deepFreeze(structuredClone(finalResult));
        state.computeCalls += 1;
        entry = { callId: `call-${state.computeCalls}`, key, scope: request.scope, result: frozenResult };
        returns.set(key, entry);
      }
      const token = {};
      const consumerName = typeof consumer === "string" && consumer.length > 0 ? consumer : "unknown";
      const record = {
        session: api,
        token,
        consumer: consumerName,
        scope: request.scope,
        callId: entry.callId,
        computeDigest: entry.result.computeDigest,
        result: entry.result,
        revoked: false,
      };
      tokenRecords.set(token, record);
      state.records.push(record);
      consumers.push({ consumer: consumerName, callId: entry.callId, computeDigest: entry.result.computeDigest });
      const payload = {
        status: entry.result.status,
        code: null,
        callId: entry.callId,
        computeDigest: entry.result.computeDigest,
        result: structuredClone(entry.result),
      };
      Object.defineProperty(payload, CONSUMPTION_TOKEN, { value: token, enumerable: false });
      return payload;
    } catch (err) {
      if (err instanceof ComputeError) return errorResult(err.code, err.message);
      return errorResult("COMPUTE_INPUT_INVALID", "计算输入无效或无法受控处理，未产生结果");
    }
  }
  function metrics() {
    return {
      computeCalls: state.computeCalls,
      revokedBatches: state.revokedKeys.length,
      consumers: consumers.map((item) => ({ ...item })),
    };
  }
  const api = { consume, metrics };
  sessionRecordLists.set(api, state.records);
  return api;
}
