// E03 隔离教学：共享消费适配。两个入口都通过这里调用同一原端、消费同一返回并留下消费位置。
// 直接、缓存、同批三条路径共用同一套当次许可检查；缓存不能只凭自报的版本和参数键被信任。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { authorizationFingerprint, authorizationShapeErrors, paramsKey, sha256Hex } from "./endpoint.mjs";
import { compareStores, validatePresetComparison } from "./compare.mjs";

export class ConsumptionError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "ConsumptionError";
    this.code = code;
    Object.assign(this, extra);
  }
}

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new ConsumptionError("LOCAL_FILE_UNREADABLE", `无法读取${label} ${path}: ${err.message}`);
  }
}

function adaptRows(call, adapter) {
  if (call.status !== "ok") {
    throw new ConsumptionError(call.code ?? "UPSTREAM_DENIED", "上游未返回可用数据", { callId: call.callId });
  }
  const rows = Array.isArray(call.data?.rows) ? call.data.rows : [];
  if (rows.length === 0) {
    // 空结果与字段不兼容分开：空结果不是 schema 错误，也不能补零。
    throw new ConsumptionError("UPSTREAM_EMPTY_RESULT", "上游返回空结果；空结果不是字段不兼容", {
      callId: call.callId,
      schemaVersion: call.schemaVersion,
    });
  }
  const shapes = new Set(
    rows.map((r) => (r.counts !== undefined ? "counts" : r.monthlyCounts !== undefined ? "monthlyCounts" : "none")),
  );
  if (call.schemaVersion === 1) {
    if (!(shapes.size === 1 && shapes.has("counts"))) {
      throw new ConsumptionError(
        "UPSTREAM_SCHEMA_INCOMPATIBLE",
        `schemaVersion 1 期望 counts，实际 ${[...shapes].join(",") || "空"}`,
        { callId: call.callId, schemaVersion: 1 },
      );
    }
    return rows.map((r) => ({ storeCode: r.storeCode, storeName: r.storeName, counts: r.counts }));
  }
  if (call.schemaVersion === 2) {
    if (adapter === "v2" && shapes.size === 1 && shapes.has("monthlyCounts")) {
      return rows.map((r) => ({ storeCode: r.storeCode, storeName: r.storeName, counts: r.monthlyCounts }));
    }
    if (shapes.size === 1 && shapes.has("counts")) {
      return rows.map((r) => ({ storeCode: r.storeCode, storeName: r.storeName, counts: r.counts }));
    }
    throw new ConsumptionError(
      "UPSTREAM_SCHEMA_INCOMPATIBLE",
      `schemaVersion 2 期望 counts 或经 v2 适配的 monthlyCounts，实际 ${[...shapes].join(",") || "空"}`,
      { callId: call.callId, schemaVersion: 2 },
    );
  }
  throw new ConsumptionError("UPSTREAM_SCHEMA_UNSUPPORTED", `不支持的 schemaVersion ${call.schemaVersion}`, {
    callId: call.callId,
    schemaVersion: call.schemaVersion,
  });
}

function consumedFields(rows) {
  const fields = [];
  for (const r of rows) {
    for (const p of Object.keys(r.counts ?? {}).sort()) fields.push(`rows[${r.storeCode}].counts.${p}`);
  }
  return fields;
}

function cacheDigest(cache) {
  return sha256Hex(
    JSON.stringify({
      rows: cache.rows,
      periods: cache.periods,
      asOf: cache.asOf,
      unit: cache.unit ?? "人",
    }),
  );
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

function sameStringArray(left, right) {
  const a = Array.isArray(left) ? [...left].sort() : null;
  const b = Array.isArray(right) ? [...right].sort() : null;
  return a !== null && b !== null && a.length === b.length && a.every((value, index) => value === b[index]);
}

function canonicalRows(rows) {
  if (!Array.isArray(rows)) return null;
  return [...rows]
    .sort((x, y) => String(x?.storeCode ?? "").localeCompare(String(y?.storeCode ?? "")))
    .map(canonical);
}

/**
 * 缓存可信性核验。只信缓存自报的 upstreamVersion 和 paramsKey 不够：
 * 还要核当次授权、实际参数、版本、schema、内容摘要、对象与期间的精确覆盖，
 * 以及缓存内容与当前上游对同一请求实际会给出的返回是否一致。
 */
export function validateCache(cache, { endpoint, params, adapter = "v1" }) {
  const reasons = [];
  if (!cache || typeof cache !== "object" || Array.isArray(cache)) {
    return { accepted: false, reasons: ["CACHE_INVALID"] };
  }
  if (cache.format !== "sfde-e03-cache") reasons.push("CACHE_FORMAT_INVALID");
  if (cache.upstreamVersion !== endpoint.upstreamVersion) reasons.push("CACHE_VERSION_MISMATCH");
  if (cache.schemaVersion !== endpoint.schemaVersion) reasons.push("CACHE_SCHEMA_MISMATCH");

  if (!Array.isArray(cache.rows) || !Array.isArray(cache.periods)) {
    reasons.push("CACHE_INVALID");
    return { accepted: false, reasons: [...new Set(reasons)] };
  }
  if (!cache.params || typeof cache.params !== "object") {
    reasons.push("CACHE_PARAMS_MISMATCH");
  } else {
    if (cache.paramsKey !== paramsKey(params)) reasons.push("CACHE_PARAMS_MISMATCH");
    if (paramsKey(cache.params) !== paramsKey(params)) reasons.push("CACHE_PARAMS_MISMATCH");
  }

  const auth = endpoint.authorization;
  if (auth?.status !== "granted") reasons.push("CACHE_AUTHORIZATION_NOT_GRANTED");
  if (cache.authorization?.status !== "granted") reasons.push("CACHE_AUTHORIZATION_MISSING");
  // 先核缓存自报授权的字段结构：scope/purposes/storeCodes/periods 非数组即损坏缓存，
  // 不进入指纹比较，也不把非法结构归一化成合法授权。
  if (cache.authorization !== undefined && cache.authorization !== null) {
    const shapeErrors = authorizationShapeErrors(cache.authorization);
    if (shapeErrors.length > 0) {
      reasons.push("CACHE_AUTHORIZATION_INVALID");
    } else if (auth && authorizationFingerprint(cache.authorization) !== authorizationFingerprint(auth)) {
      reasons.push("CACHE_AUTHORIZATION_MISMATCH");
    }
  }

  // 精确覆盖：不能只验“包含”。缓存多出门店或期间时，会把多余对象/期间带进当前请求。
  const cachedStores = [...new Set(cache.rows.map((r) => r?.storeCode))].sort();
  const requestedStores = [...new Set(params.storeCodes ?? [])].sort();
  if (!sameStringArray(cachedStores, requestedStores)) reasons.push("CACHE_OBJECT_NOT_COVERED");
  const cachedPeriods = [...new Set(cache.periods)].sort();
  const requestedPeriods = [...new Set(params.periods ?? [])].sort();
  if (!sameStringArray(cachedPeriods, requestedPeriods)) reasons.push("CACHE_PERIOD_NOT_COVERED");

  if (params.asOf && cache.asOf !== params.asOf) reasons.push("CACHE_SNAPSHOT_MISMATCH");
  if (cache.asOf !== endpoint.asOf) reasons.push("CACHE_SNAPSHOT_MISMATCH");

  if (cache.returnDigest !== cacheDigest(cache)) reasons.push("CACHE_DIGEST_MISMATCH");

  // 内容与当前上游对同一请求的实际返回一致；不能只信缓存自带字段或只验包含。
  if (typeof endpoint.previewMonthly !== "function") {
    reasons.push("CACHE_CONTENT_UNVERIFIED");
  } else {
    const current = endpoint.previewMonthly(params);
    if (!current) {
      reasons.push("CACHE_CONTENT_UNVERIFIED");
    } else {
      const sameRows = JSON.stringify(canonicalRows(cache.rows)) === JSON.stringify(canonicalRows(current.rows));
      const samePeriods = sameStringArray(cache.periods, current.periods);
      const sameSnapshot = cache.asOf === current.asOf;
      const sameUnit = (cache.unit ?? "人") === (current.unit ?? "人");
      if (!sameRows || !samePeriods || !sameSnapshot || !sameUnit) reasons.push("CACHE_CONTENT_MISMATCH");
    }
  }

  if (cache.rows.length > 0) {
    try {
      adaptRows({ status: "ok", data: cache, schemaVersion: cache.schemaVersion }, adapter);
    } catch (err) {
      reasons.push(`CACHE_SCHEMA_INCOMPATIBLE:${err.code ?? "UNKNOWN"}`);
    }
  }

  return { accepted: reasons.length === 0, reasons: [...new Set(reasons)] };
}

export function writeCacheFile(path, call, auth) {
  const cache = {
    format: "sfde-e03-cache",
    formatVersion: 1,
    upstreamVersion: call.upstreamVersion,
    schemaVersion: call.schemaVersion,
    paramsKey: call.paramsKey,
    params: call.params,
    periods: call.data.periods,
    asOf: call.data.asOf,
    unit: call.data.unit,
    rows: call.data.rows,
    returnDigest: call.returnDigest,
    authorization: {
      status: auth.status,
      scope: [...(auth.scope ?? [])].sort(),
      purposes: [...(auth.purposes ?? [])].sort(),
      storeCodes: [...(auth.storeCodes ?? [])].sort(),
      periods: [...(auth.periods ?? [])].sort(),
      asOf: auth.asOf ?? null,
      grantedAt: auth.grantedAt ?? null,
      revokedAt: auth.revokedAt ?? null,
    },
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(cache, null, 2) + "\n");
  return cache;
}

export function createSession({ endpoint, trace = [], compare = compareStores }) {
  return {
    endpoint,
    trace,
    calls: [],
    consumption: [],
    comparisons: new Map(),
    compare,
    metrics: { endpointCalls: 0, compareCalls: 0 },
  };
}

/**
 * 消费顺序：
 * 1) 每次调用先核当次许可（直接、缓存、同批共用）；撤回/无权时不读缓存、不读本地值，零业务副作用。
 * 2) 可信缓存：授权、版本、参数、schema、内容摘要、对象与期间覆盖全部一致才复用。
 * 3) 同批有效返回：同会话已有同版本同参数的 ok 返回，直接消费，不再多调。
 * 4) 调用原端并记录实际参数、版本、返回摘要。
 * 5) 显式故障：调用后弃用返回（本地回退表，非重做分层）或迟到旧缓存覆盖。
 * 6) 正常：消费原端返回，并记录每个字段的消费位置。
 */
/**
 * 消费顺序：
 * 1) 每次调用先核当次许可（直接、缓存、同批共用）；撤回/无权时不读缓存、不读本地值，零业务副作用。
 * 2) 已有可信同批返回优先：同会话已有同版本、同参数、同 schema、同实际快照的 ok 返回，直接消费，不再多调。
 * 3) 可信缓存：授权、实际参数、版本、schema、精确覆盖、内容摘要与当前上游内容全部一致才复用。
 * 4) 调用原端并记录实际参数、版本、返回摘要与实际快照。
 * 5) 显式故障：调用后弃用返回（本地回退表，非重做分层）或迟到旧缓存覆盖。
 * 6) 正常：消费原端返回，并记录每个字段的消费位置。
 */
export function consumeMonthly(session, params, opts = {}) {
  const {
    fault = null,
    cachePath = null,
    adapter = "v1",
    forceCall = false,
    consumer = "unknown",
    writeCachePath = null,
  } = opts;
  const key = paramsKey(params);

  const access = session.endpoint.authorize
    ? session.endpoint.authorize(params)
    : { allowed: session.endpoint.authorization?.status === "granted", code: "SCOPE_DENIED" };
  if (!access.allowed) {
    const call = session.endpoint.queryMonthly(params);
    session.metrics.endpointCalls += 1;
    session.calls.push(call);
    const provenance = {
      consumer,
      callId: call.callId,
      upstreamVersion: call.upstreamVersion,
      schemaVersion: call.schemaVersion,
      params: call.params,
      returnDigest: null,
      source: "denied",
      consumed: false,
      reason: call.reason ?? access.reason ?? null,
      requested: call.requested ?? null,
      actual: call.actual ?? null,
      asOf: null,
    };
    session.consumption.push(provenance);
    return { status: "denied", code: call.code ?? access.code ?? "SCOPE_DENIED", call, rows: null, provenance };
  }

  // 1) 已有可信同批结果优先于缓存：同一原返回、同参数、同版本、同 schema、同实际快照。
  if (!forceCall && !fault) {
    const existing = session.calls.find(
      (c) =>
        c.status === "ok" &&
        c.paramsKey === key &&
        c.upstreamVersion === session.endpoint.upstreamVersion &&
        c.schemaVersion === session.endpoint.schemaVersion &&
        c.data?.asOf === session.endpoint.asOf,
    );
    if (existing) {
      const rows = adaptRows(existing, adapter);
      const provenance = {
        consumer,
        callId: existing.callId,
        upstreamVersion: existing.upstreamVersion,
        schemaVersion: existing.schemaVersion,
        params: existing.params,
        returnDigest: existing.returnDigest,
        source: "same-batch-return",
        consumed: true,
        fields: consumedFields(rows),
        asOf: existing.data?.asOf ?? null,
      };
      session.consumption.push(provenance);
      return { status: "ok", call: existing, rows, provenance };
    }
  }

  // 2) 可信缓存：全部核验通过才复用；任一不符即拒用，仍获准时回原端。
  let cacheCheck = null;
  if (cachePath && !fault && !forceCall) {
    let cache = null;
    try {
      cache = readJson(cachePath, "缓存");
    } catch (err) {
      cacheCheck = { accepted: false, reasons: [err.code ?? "CACHE_UNREADABLE"] };
    }
    if (cache) {
      cacheCheck = validateCache(cache, { endpoint: session.endpoint, params, adapter });
      if (cacheCheck.accepted) {
        const rows = adaptRows({ status: "ok", data: cache, schemaVersion: cache.schemaVersion }, adapter);
        const provenance = {
          consumer,
          callId: null,
          upstreamVersion: cache.upstreamVersion,
          schemaVersion: cache.schemaVersion,
          params,
          returnDigest: cache.returnDigest,
          source: "cache",
          consumed: true,
          fields: consumedFields(rows),
          cacheCheck,
          asOf: cache.asOf,
        };
        session.consumption.push(provenance);
        return { status: "ok", call: null, rows, provenance };
      }
    }
  }

  const call = session.endpoint.queryMonthly(params);
  session.metrics.endpointCalls += 1;
  session.calls.push(call);
  if (call.status !== "ok") {
    const provenance = {
      consumer,
      callId: call.callId,
      upstreamVersion: call.upstreamVersion,
      schemaVersion: call.schemaVersion,
      params: call.params,
      returnDigest: null,
      source: "denied",
      consumed: false,
      reason: call.reason ?? null,
      requested: call.requested ?? null,
      actual: call.actual ?? null,
      asOf: null,
    };
    session.consumption.push(provenance);
    return { status: "denied", code: call.code ?? "SCOPE_DENIED", call, rows: null, provenance };
  }

  if (fault === "discard-after-call") {
    const local = readJson(new URL("./input/local-fallback.json", import.meta.url), "本地回退表");
    const wanted = new Set(params.storeCodes);
    const rows = local.rows
      .filter((r) => wanted.has(r.storeCode))
      .map((r) => ({
        storeCode: r.storeCode,
        storeName: r.storeName,
        counts: Object.fromEntries(params.periods.map((p) => [p, r.counts?.[p] ?? null])),
      }));
    const provenance = {
      consumer,
      callId: call.callId,
      upstreamVersion: call.upstreamVersion,
      schemaVersion: call.schemaVersion,
      params: call.params,
      returnDigest: call.returnDigest,
      source: "local-recompute",
      consumed: false,
      discardedReturnDigest: call.returnDigest,
      fields: consumedFields(rows),
      note: "显式故障分支：本地旧表只用于演示调用后弃用，不是重做分层，也不代表 E02 实现。",
      asOf: params.asOf ?? null,
    };
    session.consumption.push(provenance);
    return { status: "ok", call, rows, provenance, fault: "discard-after-call" };
  }

  if (fault === "late-cache" && cachePath) {
    const cache = readJson(cachePath, "缓存");
    const rows = adaptRows({ status: "ok", data: cache, schemaVersion: cache.schemaVersion }, adapter);
    const provenance = {
      consumer,
      callId: call.callId,
      upstreamVersion: call.upstreamVersion,
      schemaVersion: call.schemaVersion,
      params: call.params,
      returnDigest: call.returnDigest,
      source: "late-cache",
      consumed: false,
      cacheVersion: cache.upstreamVersion,
      discardedReturnDigest: call.returnDigest,
      fields: consumedFields(rows),
      note: "显式故障分支：故意让迟到旧缓存覆盖当前返回；正确分支不会这样用。",
      asOf: cache.asOf ?? null,
    };
    session.consumption.push(provenance);
    return { status: "ok", call, rows, provenance, fault: "late-cache" };
  }

  let rows;
  try {
    rows = adaptRows(call, adapter);
  } catch (err) {
    const provenance = {
      consumer,
      callId: call.callId,
      upstreamVersion: call.upstreamVersion,
      schemaVersion: call.schemaVersion,
      params: call.params,
      returnDigest: call.returnDigest,
      source: "rejected",
      consumed: false,
      error: err.code ?? "CONSUMPTION_ERROR",
      cacheCheck,
      asOf: call.data?.asOf ?? null,
    };
    session.consumption.push(provenance);
    throw err;
  }
  const provenance = {
    consumer,
    callId: call.callId,
    upstreamVersion: call.upstreamVersion,
    schemaVersion: call.schemaVersion,
    params: call.params,
    returnDigest: call.returnDigest,
    source: "endpoint-return",
    consumed: true,
    fields: consumedFields(rows),
    cacheCheck,
    asOf: call.data.asOf,
  };
  session.consumption.push(provenance);
  if (writeCachePath) {
    try {
      writeCacheFile(writeCachePath, call, session.endpoint.authorization);
      provenance.cacheWritten = writeCachePath;
    } catch (err) {
      provenance.cacheWriteError = err.message;
    }
  }
  return { status: "ok", call, rows, provenance };
}

/**
 * 两个入口共用的比较消费：先取同一份原返回，再消费同一份比较 E 结果。
 * 同一会话、同一有效原返回、同参数、同版本与同来源只计算一次比较，并复用同一个结果对象；
 * 独立预置响应、正常返回与显式故障分支各有独立键，不互相污染。
 * opts.comparison 可传入独立预置的“获准比较返回”，其 sourceDigest 必须匹配本次原返回摘要。
 */
export function consumeComparison(session, params, opts = {}) {
  const res = consumeMonthly(session, params, opts);
  if (res.status !== "ok") return res;
  const comparisonKey = opts.comparison
    ? {
        kind: "preset",
        sourceDigest: opts.comparison.sourceDigest ?? null,
        comparisonDigest: opts.comparison.comparisonDigest ?? null,
        returnDigest: res.provenance.returnDigest,
      }
    : res.fault
      ? {
          kind: "computed",
          mode: "fault",
          fault: res.fault,
          source: res.provenance.source,
          returnDigest: res.provenance.returnDigest,
          paramsKey: paramsKey(params),
          periods: [...params.periods],
          upstreamVersion: res.provenance.upstreamVersion,
          schemaVersion: res.provenance.schemaVersion,
        }
    : {
        kind: "computed",
        mode: "normal",
        returnDigest: res.provenance.returnDigest,
        paramsKey: paramsKey(params),
        periods: [...params.periods],
        upstreamVersion: res.provenance.upstreamVersion,
        schemaVersion: res.provenance.schemaVersion,
      };
  const key = JSON.stringify(comparisonKey);
  if (!session.comparisons) session.comparisons = new Map();
  const existing = session.comparisons.get(key);
  if (existing) return { ...res, comparison: existing };

  let comparison;
  if (opts.comparison) {
    try {
      comparison = validatePresetComparison(opts.comparison, res.provenance.returnDigest);
    } catch (err) {
      throw new ConsumptionError(
        err.message?.startsWith("COMPARISON_SOURCE_MISMATCH") ? "COMPARISON_SOURCE_MISMATCH" : "COMPARISON_PRESET_INVALID",
        err.message,
      );
    }
  } else {
    comparison = (session.compare ?? compareStores)(res.rows, params.periods);
    if (session.metrics) session.metrics.compareCalls += 1;
  }
  session.comparisons.set(key, comparison);
  return { ...res, comparison };
}
