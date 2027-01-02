// E03 隔离教学：模拟原端。只读取合成输入，不连接真实企业系统，不复刻 E02，不登记为正式连接。
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

export function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

export class E03Error extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "E03Error";
    this.code = code;
    Object.assign(this, extra);
  }
}

// 教学产品只支持固定用途；每种用途对应一个必须在当次许可中出现的 scope。
export const PURPOSE_SCOPE = Object.freeze({
  "monthly-summary": "store-month-summary",
});

export const SUPPORTED_PURPOSES = Object.freeze(Object.keys(PURPOSE_SCOPE));

export const AUTHORIZATION_ARRAY_FIELDS = Object.freeze(["scope", "purposes", "storeCodes", "periods"]);

/**
 * 授权字段结构核验：status 必须是非空字符串；scope/purposes/storeCodes/periods 只能省略或为数组。
 * 只列出问题，不把非法结构改写成合法授权；上游授权与缓存自报授权共用。
 */
export function authorizationShapeErrors(auth) {
  if (!auth || typeof auth !== "object" || Array.isArray(auth)) {
    return ["authorization 必须是对象"];
  }
  const errors = [];
  if (typeof auth.status !== "string" || auth.status.length === 0) {
    errors.push("authorization.status 必须是非空字符串");
  }
  for (const field of AUTHORIZATION_ARRAY_FIELDS) {
    if (auth[field] !== undefined && !Array.isArray(auth[field])) errors.push(`authorization.${field} 必须是数组`);
  }
  return errors;
}

export function validateAuthorization(auth) {
  if (!auth || typeof auth !== "object") {
    throw new E03Error("UPSTREAM_AUTHORIZATION_MISSING", "上游缺少 authorization");
  }
  if (typeof auth.status !== "string" || auth.status.length === 0) {
    throw new E03Error("UPSTREAM_AUTHORIZATION_MISSING", "上游缺少 authorization.status");
  }
  const errors = authorizationShapeErrors(auth);
  if (errors.length > 0) {
    throw new E03Error("UPSTREAM_AUTHORIZATION_INVALID", errors.join("；"));
  }
  return auth;
}

export function validateUpstream(raw) {
  if (!raw || typeof raw !== "object") throw new E03Error("UPSTREAM_INVALID", "上游输入必须是 JSON 对象");
  if (raw.syntheticIdentity !== "synthetic-e03-original-product") {
    throw new E03Error("SYNTHETIC_IDENTITY_MISMATCH", `合成身份不符：${String(raw.syntheticIdentity)}`);
  }
  if (raw.teachingScope !== "synthetic-teaching") {
    throw new E03Error("TEACHING_SCOPE_INVALID", `教学范围不符：${String(raw.teachingScope)}`);
  }
  if (typeof raw.version !== "string" || raw.version.length === 0) {
    throw new E03Error("UPSTREAM_VERSION_MISSING", "上游缺少 version");
  }
  if (raw.schemaVersion !== 1 && raw.schemaVersion !== 2) {
    throw new E03Error("UPSTREAM_SCHEMA_UNSUPPORTED", `不支持的上游 schemaVersion：${String(raw.schemaVersion)}`);
  }
  if (!Array.isArray(raw.stores) || (raw.stores.length === 0 && raw.allowEmpty !== true)) {
    throw new E03Error("UPSTREAM_STORES_MISSING", "上游缺少 stores");
  }
  if (!Array.isArray(raw.periods) || raw.periods.length === 0) {
    throw new E03Error("UPSTREAM_PERIODS_MISSING", "上游缺少 periods");
  }
  // null 视为“快照缺失”，交由共用许可检查按 SNAPSHOT_MISSING 拒绝；其他非字符串仍是非法输入。
  if (raw.asOf !== undefined && raw.asOf !== null && typeof raw.asOf !== "string") {
    throw new E03Error("UPSTREAM_SNAPSHOT_INVALID", "上游 asOf 必须是字符串");
  }
  validateAuthorization(raw.authorization);
  return raw;
}

export function loadUpstream(path) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new E03Error("UPSTREAM_UNREADABLE", `无法读取上游输入 ${path}: ${err.message}`);
  }
  return validateUpstream(raw);
}

export function paramsKey(params) {
  const arr = (value) => (Array.isArray(value) ? [...value].sort() : []);
  return JSON.stringify({
    storeCodes: arr(params?.storeCodes),
    periods: arr(params?.periods),
    asOf: params?.asOf,
    purpose: params?.purpose,
  });
}

/**
 * 当次许可指纹。用于缓存核验：缓存自报“已授权”不够，必须与当前授权一致。
 */
export function authorizationFingerprint(auth) {
  const errors = authorizationShapeErrors(auth);
  if (errors.length > 0) {
    throw new E03Error("UPSTREAM_AUTHORIZATION_INVALID", `授权字段结构非法，不能生成指纹：${errors.join("；")}`);
  }
  return JSON.stringify({
    status: auth?.status ?? null,
    scope: [...(auth?.scope ?? [])].sort(),
    purposes: [...(auth?.purposes ?? [])].sort(),
    storeCodes: [...(auth?.storeCodes ?? [])].sort(),
    periods: [...(auth?.periods ?? [])].sort(),
    asOf: auth?.asOf ?? null,
    grantedAt: auth?.grantedAt ?? null,
    revokedAt: auth?.revokedAt ?? null,
  });
}

/**
 * 实际快照只有在存在且非空白时才可用；缺失、null、空白都返回 null，不能用授权或请求日期推定。
 */
function usableSnapshot(value) {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * 直接、缓存、同批与两个入口共用的当次许可检查。
 * 返回 allowed=false 时给出可明确拒绝的 code；不读取旧值，也不产生业务写入。
 */
export function checkAccess(params, auth, state) {
  const purpose = params?.purpose;
  const requiredScope = PURPOSE_SCOPE[purpose];
  if (!auth || auth.status !== "granted") {
    return {
      allowed: false,
      code: "SCOPE_DENIED",
      reason: `authorization.status=${String(auth?.status ?? "missing")}`,
      requested: { purpose },
    };
  }
  if (!requiredScope) {
    return {
      allowed: false,
      code: "PURPOSE_NOT_ALLOWED",
      reason: `unsupported purpose: ${String(purpose)}`,
      requested: { purpose },
    };
  }
  if (Array.isArray(auth.purposes) && !auth.purposes.includes(purpose)) {
    return {
      allowed: false,
      code: "PURPOSE_NOT_ALLOWED",
      reason: `purpose not granted: ${String(purpose)}`,
      requested: { purpose, purposes: [...auth.purposes] },
    };
  }
  const scope = Array.isArray(auth.scope) ? auth.scope : [];
  if (scope.length === 0) {
    return {
      allowed: false,
      code: "SCOPE_DENIED",
      reason: "granted but scope is empty",
      requested: { purpose, requiredScope },
    };
  }
  if (!scope.includes(requiredScope)) {
    return {
      allowed: false,
      code: "SCOPE_DENIED",
      reason: `scope does not cover ${requiredScope}`,
      requested: { purpose, requiredScope, scope: [...scope] },
    };
  }

  if (params?.storeCodes !== undefined && !Array.isArray(params.storeCodes)) {
    return {
      allowed: false,
      code: "OBJECT_REQUIRED",
      reason: "storeCodes must be an array when present",
      requested: { storeCodes: params.storeCodes },
    };
  }
  const requestedStores = [...new Set(params?.storeCodes ?? [])].sort();
  if (requestedStores.length === 0) {
    return { allowed: false, code: "OBJECT_REQUIRED", reason: "storeCodes is empty", requested: {} };
  }
  // 授权字段省略与显式空数组分开：省略才继承上游覆盖；显式 [] 是“没有授予任何对象”，必须拒绝。
  let authorizedStores;
  if (auth.storeCodes === undefined) {
    authorizedStores = new Set((state?.stores ?? []).map((s) => s.storeCode));
  } else if (Array.isArray(auth.storeCodes)) {
    if (auth.storeCodes.length === 0) {
      return {
        allowed: false,
        code: "OBJECT_NOT_COVERED",
        reason: "authorization explicitly grants no stores",
        requested: { storeCodes: requestedStores },
        missing: requestedStores,
      };
    }
    authorizedStores = new Set(auth.storeCodes);
  } else {
    return {
      allowed: false,
      code: "UPSTREAM_AUTHORIZATION_INVALID",
      reason: "authorization.storeCodes must be an array when present",
      requested: { storeCodes: requestedStores },
    };
  }
  const missingStores = requestedStores.filter((code) => !authorizedStores.has(code));
  if (missingStores.length > 0) {
    return {
      allowed: false,
      code: "OBJECT_NOT_COVERED",
      reason: "requested stores are not covered by the current authorization",
      requested: { storeCodes: requestedStores },
      missing: missingStores,
    };
  }
  // 授权覆盖不等于上游实际有该对象；除显式空结果教学输入外，请求对象必须在上游范围内。
  if (state?.allowEmpty !== true) {
    const upstreamStores = new Set((state?.stores ?? []).map((s) => s.storeCode));
    const missingUpstreamStores = requestedStores.filter((code) => !upstreamStores.has(code));
    if (missingUpstreamStores.length > 0) {
      return {
        allowed: false,
        code: "OBJECT_NOT_COVERED",
        reason: "requested stores are not present in the upstream scope",
        requested: { storeCodes: requestedStores },
        missing: missingUpstreamStores,
      };
    }
  }

  if (params?.periods !== undefined && !Array.isArray(params.periods)) {
    return {
      allowed: false,
      code: "PERIOD_REQUIRED",
      reason: "periods must be an array when present",
      requested: { periods: params.periods },
    };
  }
  const requestedPeriods = [...new Set(params?.periods ?? [])];
  if (requestedPeriods.length === 0) {
    return { allowed: false, code: "PERIOD_REQUIRED", reason: "periods is empty", requested: {} };
  }
  // 同上：授权期间字段省略才继承上游；显式 [] 是“没有授予任何期间”，必须拒绝。
  let authorizedPeriods;
  if (auth.periods === undefined) {
    authorizedPeriods = new Set(state?.periods ?? []);
  } else if (Array.isArray(auth.periods)) {
    if (auth.periods.length === 0) {
      return {
        allowed: false,
        code: "PERIOD_NOT_COVERED",
        reason: "authorization explicitly grants no periods",
        requested: { periods: requestedPeriods },
        missing: requestedPeriods,
      };
    }
    authorizedPeriods = new Set(auth.periods);
  } else {
    return {
      allowed: false,
      code: "UPSTREAM_AUTHORIZATION_INVALID",
      reason: "authorization.periods must be an array when present",
      requested: { periods: requestedPeriods },
    };
  }
  const missingPeriods = requestedPeriods.filter((period) => !authorizedPeriods.has(period));
  if (missingPeriods.length > 0) {
    return {
      allowed: false,
      code: "PERIOD_NOT_COVERED",
      reason: "requested periods are not covered by the current authorization",
      requested: { periods: requestedPeriods },
      missing: missingPeriods,
    };
  }
  const upstreamPeriods = new Set(state?.periods ?? []);
  const missingUpstreamPeriods = requestedPeriods.filter((period) => !upstreamPeriods.has(period));
  if (missingUpstreamPeriods.length > 0) {
    return {
      allowed: false,
      code: "PERIOD_NOT_COVERED",
      reason: "requested periods are not present in the upstream scope",
      requested: { periods: requestedPeriods },
      missing: missingUpstreamPeriods,
    };
  }

  // 实际快照必须存在且可用：缺字段、空白、null 都不能用授权或请求日期推定。
  // 权限拒绝已在上面返回；这里只区分“快照缺失”与“已知冲突”，不扩展时间系统。
  const upstreamAsOf = usableSnapshot(state?.asOf);
  if (upstreamAsOf === null) {
    return {
      allowed: false,
      code: "SNAPSHOT_MISSING",
      reason: "actual upstream snapshot is missing or blank; it must not be inferred from the authorization or the request",
      requested: { asOf: params?.asOf ?? null },
      actual: { asOf: null },
    };
  }
  // 请求、批准与上游实际快照三方一致：批准快照与上游实际不符时，不得用请求值把结果改标。
  if (auth.asOf !== undefined && auth.asOf !== null && auth.asOf !== upstreamAsOf) {
    return {
      allowed: false,
      code: "SNAPSHOT_MISMATCH",
      reason: "authorized snapshot differs from the actual upstream snapshot; the result must not be relabeled",
      requested: { asOf: auth.asOf },
      actual: { asOf: upstreamAsOf },
    };
  }
  const declaredAsOf = auth.asOf ?? upstreamAsOf;
  if (params?.asOf !== undefined && params?.asOf !== null && params.asOf !== declaredAsOf) {
    return {
      allowed: false,
      code: "SNAPSHOT_MISMATCH",
      reason: "requested snapshot differs from the authorized and actual upstream snapshot; the result must not be relabeled",
      requested: { asOf: params.asOf },
      actual: { asOf: declaredAsOf },
    };
  }

  return { allowed: true, code: null, requiredScope, declaredAsOf };
}

function pickCounts(counts, periods) {
  const out = {};
  for (const period of periods) out[period] = counts?.[period] ?? null;
  return out;
}

/**
 * 按当次参数从受控合成上游取行。直接调用与缓存内容核对共用这一实现，
 * 保证缓存比较的是“当前上游会给什么”，而不是缓存自己声称给了什么。
 */
function rowsForParams(state, params) {
  const wanted = new Set(params.storeCodes);
  const wantedPeriods = [...new Set(params.periods)].filter((period) => state.periods.includes(period));
  const rows = state.stores
    .filter((s) => wanted.has(s.storeCode))
    .map((s) => {
      const row = { storeCode: s.storeCode, storeName: s.storeName };
      if (s.counts !== undefined) row.counts = pickCounts(s.counts, wantedPeriods);
      if (s.monthlyCounts !== undefined) row.monthlyCounts = pickCounts(s.monthlyCounts, wantedPeriods);
      if (s.metadata !== undefined) row.metadata = s.metadata;
      return row;
    });
  return { rows, periods: wantedPeriods, asOf: state.asOf, unit: "人" };
}

/**
 * 模拟原端。每次 queryMonthly 都把实际参数、版本、schemaVersion、返回数据与返回摘要写入 trace。
 * trace 是内存诊断记录，不是业务存储；默认不写文件。
 */
export function createEndpoint({ upstreamPath, upstream, trace = [] }) {
  // 克隆输入，避免教学中的 setAuthorization 改写调用方持有的上游对象。
  const state = upstream ? validateUpstream(structuredClone(upstream)) : loadUpstream(upstreamPath);
  function queryMonthly(params) {
    const callId = `call-${trace.length + 1}`;
    const access = checkAccess(params, state.authorization, state);
    const base = {
      callId,
      at: new Date().toISOString(),
      params: structuredClone(params),
      paramsKey: paramsKey(params),
      upstreamVersion: state.version,
      schemaVersion: state.schemaVersion,
      syntheticIdentity: state.syntheticIdentity,
      teachingScope: state.teachingScope,
      queryName: state.queryName ?? null,
      window: state.window ?? null,
      authorization: {
        status: state.authorization.status,
        scope: [...(state.authorization.scope ?? [])].sort(),
        fingerprint: authorizationFingerprint(state.authorization),
      },
    };
    if (!access.allowed) {
      const call = {
        ...base,
        status: "denied",
        code: access.code,
        reason: access.reason,
        requested: access.requested ?? null,
        actual: access.actual ?? null,
        missing: access.missing ?? null,
        data: null,
      };
      trace.push(call);
      return call;
    }
    // 单月请求只返回单月覆盖，不把上游的全部期间改标成请求期间。
    const data = rowsForParams(state, params);
    const call = { ...base, status: "ok", data, returnDigest: sha256Hex(JSON.stringify(data)) };
    trace.push(call);
    return call;
  }
  return {
    queryMonthly,
    authorize: (params) => checkAccess(params, state.authorization, state),
    /**
     * 只读核对当前上游会给同一请求返回什么；不是原端调用，不写 trace、不产生 callId。
     * 供缓存可信性核验比较内容、快照与适用范围；无权时返回 null。
     */
    previewMonthly(params) {
      const access = checkAccess(params, state.authorization, state);
      if (!access.allowed) return null;
      return rowsForParams(state, params);
    },
    get upstreamVersion() {
      return state.version;
    },
    get schemaVersion() {
      return state.schemaVersion;
    },
    get asOf() {
      return state.asOf;
    },
    get authorization() {
      return state.authorization;
    },
    setAuthorization(next) {
      state.authorization = validateAuthorization(next);
    },
    get syntheticIdentity() {
      return state.syntheticIdentity;
    },
    get teachingScope() {
      return state.teachingScope;
    },
  };
}
