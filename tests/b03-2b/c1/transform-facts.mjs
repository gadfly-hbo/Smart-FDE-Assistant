// SFDE-B03-2B 验收侧场景 C 可靠事实转换（只在 tests/ 下，不分发）。
// 只产原料到事实层的映射、重发/增量/替代去重、异常隔离与数量对账；
// 不写净额、知识规则或任何展示计算，也不读取预期文件。
import { accessSync, constants, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ALLOWED_STORES = new Set(["甲", "乙"]);
const ALLOWED_TYPES = new Set(["sale", "return"]);

function isIsoDate(value) {
  if (typeof value !== "string" || !ISO_DATE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function canonicalContent(e) {
  return JSON.stringify([e.store, e.date, e.type, e.amountMinor, e.originalSaleDate]);
}

function compareRevision(a, b) {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) return Number(a) - Number(b);
  return a < b ? -1 : a > b ? 1 : 0;
}

function resolveDate(rawRow, input) {
  if (rawRow.date === null || rawRow.date === undefined || rawRow.date === "") return { ok: false, code: "DATE_MISSING" };
  if (isIsoDate(rawRow.date)) return { ok: true, date: rawRow.date };
  const mapping = input.dateMapping && typeof input.dateMapping === "object" ? input.dateMapping : null;
  if (mapping && Object.prototype.hasOwnProperty.call(mapping, rawRow.date)) {
    const mapped = mapping[rawRow.date];
    if (isIsoDate(mapped)) return { ok: true, date: mapped };
  }
  return { ok: false, code: "DATE_UNMAPPED" };
}

function resolveScopeDate(value, input) {
  if (typeof value !== "string" || value.length === 0) return null;
  if (isIsoDate(value)) return value;
  const mapping = input.dateMapping && typeof input.dateMapping === "object" ? input.dateMapping : null;
  if (mapping && Object.prototype.hasOwnProperty.call(mapping, value) && isIsoDate(mapping[value])) return mapping[value];
  return null;
}

/** keepRows：限用诊断时仍全部参与对账的行（如显式旧批 + 本批）；缺省回退到 input.rows。 */
function unverifiedPlan(reason, detail = null, keepRows = null) {
  return {
    verified: false,
    appliesReplacement: false,
    pipelineRows: keepRows,
    sourceRows: keepRows ? keepRows.length : null,
    replacedPriorCount: 0,
    scopeError: reason,
    scopeDetail: detail,
  };
}

/**
 * 逐包核实按包名指定的替代批是否实际到齐：返回未到齐的包名（空数组表示全部到齐）。
 * 同包多行只能证明该包已到，不能替其他未到的包凑数；行缺 package 字段不计入任何包。
 */
function packagesNotReceived(rows, packages) {
  const received = new Set();
  for (const row of rows) {
    if (row && typeof row === "object" && typeof row.package === "string") received.add(row.package);
  }
  return [...packages].filter((p) => !received.has(p));
}

/**
 * 最小接续策略规划（仅 C1）：increment 按事件对齐不整日替换；full-replacement 必须给明确替代范围
 * （replacementScope.dates / from+to，或 replacesPackage），否则不执行破坏性替代并标记未核限用。
 * 按包名指定的替代批先逐包核实已到齐，再排除范围内的旧行；任一包未到即限用，不先排除原行。
 */
function planSupplement(input, supplementNature) {
  const baseRows = input.rows;
  if (supplementNature !== "full-replacement") {
    return { verified: false, appliesReplacement: false, pipelineRows: baseRows, sourceRows: baseRows.length, replacedPriorCount: 0, scopeError: null };
  }
  const rawScope =
    input.replacementScope ??
    input.replaceScope ??
    input.replacesScope ??
    input.replacementRange ??
    input.replaceRange ??
    (input.replaces && typeof input.replaces === "object" ? input.replaces : undefined);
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
  datesInput ??= Array.isArray(input.replacementDates) ? input.replacementDates : Array.isArray(input.replacesDates) ? input.replacesDates : null;
  newPackagesInput ??= input.replacementPackage !== undefined ? [input.replacementPackage] : null;

  let dates = null;
  let dateBounds = null;
  if (datesInput !== null) {
    const resolved = datesInput.map((d) => resolveScopeDate(d, input));
    if (resolved.length === 0 || resolved.some((d) => d === null)) return unverifiedPlan("REPLACEMENT_SCOPE_DATE_INVALID");
    dates = new Set(resolved);
  }
  if (fromInput !== null || toInput !== null) {
    const f = resolveScopeDate(fromInput, input);
    const t = resolveScopeDate(toInput, input);
    if (!f || !t || f > t) return unverifiedPlan("REPLACEMENT_SCOPE_DATE_INVALID");
    dateBounds = { from: f, to: t };
  }
  const newPackages = Array.isArray(newPackagesInput) && newPackagesInput.length > 0 ? new Set(newPackagesInput) : null;
  const replacesPackages = Array.isArray(replacesPackagesInput) && replacesPackagesInput.length > 0 ? new Set(replacesPackagesInput) : null;
  const hasDateScope = dates !== null || dateBounds !== null;
  if (!hasDateScope && !replacesPackages) return unverifiedPlan("REPLACEMENT_SCOPE_REQUIRED");

  const inDateScope = (d) => (dates ? dates.has(d) : false) || (dateBounds ? d >= dateBounds.from && d <= dateBounds.to : false);
  const priorSource = Array.isArray(input.baseRows) ? input.baseRows : Array.isArray(input.priorRows) ? input.priorRows : null;
  const explicitNewSource = Array.isArray(input.newRows) ? input.newRows : null;

  let priorAll;
  let newAll;
  if (priorSource) {
    priorAll = priorSource;
    if (explicitNewSource) {
      newAll = explicitNewSource;
    } else {
      // 未给 newRows 时 rows 即替代批；若声明了包名，同样逐包核实，未到齐不得先排除原行。
      if (newPackages) {
        const missing = packagesNotReceived(baseRows, newPackages);
        if (missing.length > 0) {
          return unverifiedPlan("REPLACEMENT_PACKAGE_NOT_RECEIVED", { packages: missing }, [...priorSource, ...baseRows]);
        }
      }
      newAll = baseRows;
    }
  } else if (explicitNewSource) {
    priorAll = baseRows;
    newAll = explicitNewSource;
  } else {
    let effNewPackages = newPackages;
    if (!effNewPackages) {
      const pkgLabels = new Set(baseRows.map((r) => (r && typeof r === "object" && typeof r.package === "string" ? r.package : null)).filter((p) => p !== null));
      if (pkgLabels.size > 1 && pkgLabels.has("补包")) effNewPackages = new Set(["补包"]);
    }
    if (effNewPackages) {
      // 先逐包核实实际收到的指定补包：混合包里任一指定包按包名选不出新行，说明该补包并未收到（或包名写错），
      // 同包多行不能凑数；不能先排除原行再用部分行或 0 行替代，限用并保留旧文件。显式 newRows/baseRows 给出的空集不在此列。
      const missing = packagesNotReceived(baseRows, effNewPackages);
      if (missing.length > 0) {
        return unverifiedPlan("REPLACEMENT_PACKAGE_NOT_RECEIVED", { packages: missing });
      }
      newAll = baseRows.filter((r) => r && typeof r === "object" && effNewPackages.has(r.package));
      priorAll = baseRows.filter((r) => !(r && typeof r === "object" && effNewPackages.has(r.package)));
    } else {
      newAll = baseRows;
      priorAll = [];
    }
  }

  const keptPrior = [];
  const replacedPrior = [];
  for (const row of priorAll) {
    const rowPkgMatch = replacesPackages ? Boolean(row && typeof row === "object" && replacesPackages.has(row.package)) : true;
    let replaced = false;
    if (hasDateScope) {
      const d = row && typeof row === "object" ? resolveDate(row, input) : { ok: false };
      replaced = rowPkgMatch && d.ok && inDateScope(d.date);
    } else {
      replaced = rowPkgMatch;
    }
    if (replaced) replacedPrior.push(row);
    else keptPrior.push(row);
  }

  let outsideScopeNew = false;
  if (hasDateScope) {
    for (const row of newAll) {
      const d = row && typeof row === "object" ? resolveDate(row, input) : { ok: false };
      if (d.ok && !inDateScope(d.date)) outsideScopeNew = true;
    }
  }

  return {
    verified: !outsideScopeNew,
    appliesReplacement: true,
    pipelineRows: [...keptPrior, ...newAll],
    sourceRows: priorAll.length + newAll.length,
    replacedPriorCount: replacedPrior.length,
    scopeError: outsideScopeNew ? "REPLACEMENT_ROW_OUTSIDE_SCOPE" : null,
  };
}

/**
 * 可执行转换入口：把场景 C 原始批次 JSON 转成可靠事实对象。
 * 输入形状：{ scope:"C", batch:"C1", currency:"CNY", factVersion?:"f1", status:"confirmed"|"pending"（缺省视为未确认）,
 *   supplementNature?:"increment"|"full-replacement"|"unknown", replacementScope?:{dates?,from?,to?,package?,packages?}, dateMapping?:{[k:string]:string}, rows:[...] }
 * 每行：{ id, revision, store, date, type, amountMinor, originalSaleDate, package?, lineNo? }
 */
export function transformC1Facts(input) {
  if (!input || typeof input !== "object") throw new Error("C1 input must be an object");
  const scope = input.scope ?? "C";
  const batch = input.batch ?? "C1";
  const currency = input.currency ?? "CNY";
  const factVersion = input.factVersion ?? "f1";
  const sourceStatus = input.status ?? null;
  const supplementNature = input.supplementNature ?? "unknown";
  if (!Array.isArray(input.rows)) throw new Error("C1 input.rows must be an array");

  const plan = planSupplement(input, supplementNature);
  const pipelineRows = plan.pipelineRows ?? input.rows;
  const issues = [];
  const normalized = [];
  let quarantinedRows = 0;

  pipelineRows.forEach((row, index) => {
    const ref = { index, package: row?.package ?? null, lineNo: row?.lineNo ?? index + 1, id: row?.id ?? null };
    if (!row || typeof row !== "object") {
      quarantinedRows += 1;
      issues.push({ code: "ROW_INVALID", ref });
      return;
    }
    if (typeof row.id !== "string" || row.id.length === 0) {
      quarantinedRows += 1;
      issues.push({ code: "ID_INVALID", ref });
      return;
    }
    if (typeof row.revision !== "string" || row.revision.length === 0) {
      quarantinedRows += 1;
      issues.push({ code: "REVISION_INVALID", ref, id: row.id });
      return;
    }
    if (typeof row.store !== "string" || !ALLOWED_STORES.has(row.store)) {
      quarantinedRows += 1;
      issues.push({ code: "STORE_INVALID", ref, id: row.id, value: row.store });
      return;
    }
    const d = resolveDate(row, input);
    if (!d.ok) {
      quarantinedRows += 1;
      issues.push({ code: d.code, ref, id: row.id, value: row.date ?? null });
      return;
    }
    if (!ALLOWED_TYPES.has(row.type)) {
      quarantinedRows += 1;
      issues.push({ code: "TYPE_INVALID", ref, id: row.id, value: row.type });
      return;
    }
    if (typeof row.amountMinor !== "number" || !Number.isSafeInteger(row.amountMinor)) {
      quarantinedRows += 1;
      issues.push({ code: "AMOUNT_INVALID", ref, id: row.id });
      return;
    }
    const osd = row.originalSaleDate === undefined ? null : row.originalSaleDate;
    if (osd !== null && !isIsoDate(osd)) {
      quarantinedRows += 1;
      issues.push({ code: "ORIGINAL_SALE_DATE_INVALID", ref, id: row.id, value: osd });
      return;
    }
    normalized.push({
      ref,
      event: {
        id: row.id,
        revision: row.revision,
        store: row.store,
        date: d.date,
        type: row.type,
        amountMinor: row.amountMinor,
        originalSaleDate: osd,
      },
    });
  });

  // 按事件 id 分组；同修订比内容，重发只计一次，同版异值隔离冲突（不吞）。
  const byId = new Map();
  for (const item of normalized) {
    if (!byId.has(item.event.id)) byId.set(item.event.id, []);
    byId.get(item.event.id).push(item);
  }

  let resendDropped = 0;
  let supersededDropped = plan.appliesReplacement ? plan.replacedPriorCount : 0;
  let conflictEvents = 0;
  const events = [];

  for (const id of [...byId.keys()].sort()) {
    const items = byId.get(id);
    const byRevision = new Map();
    for (const it of items) {
      const r = it.event.revision;
      if (!byRevision.has(r)) byRevision.set(r, []);
      byRevision.get(r).push(it);
    }
    const cleanByRevision = [];
    const conflictRevisions = [];
    for (const [rev, list] of byRevision) {
      const contents = new Set(list.map((x) => canonicalContent(x.event)));
      if (contents.size > 1) {
        conflictRevisions.push(rev);
        conflictEvents += 1;
        // 冲突候选行计入隔离行对账，保证 sourceRows 数量闭合且不丢行。
        quarantinedRows += list.length;
        issues.push({
          code: "SAME_REVISION_CONFLICT",
          id,
          revision: rev,
          candidates: list.map((x) => ({ ref: x.ref, event: x.event })),
        });
      } else {
        resendDropped += list.length - 1;
        cleanByRevision.push(list[0]);
      }
    }
    if (cleanByRevision.length === 0) continue;
    cleanByRevision.sort((a, b) => compareRevision(a.event.revision, b.event.revision));
    const allRevisions = [...byRevision.keys()].sort(compareRevision);
    const latestRevision = allRevisions[allRevisions.length - 1];
    if (conflictRevisions.includes(latestRevision)) {
      // 最新修订同版冲突：不把旧修订放回当前 events；未进入当前视图的旧版代表行计入对账。
      supersededDropped += cleanByRevision.length;
      continue;
    }
    const chosen = cleanByRevision[cleanByRevision.length - 1];
    supersededDropped += cleanByRevision.length - 1;
    if (chosen.event.type === "return" && chosen.event.originalSaleDate === null) {
      // 原销售日缺失：事实保留 null，但必须声明受限（影响按原销售日规则）。
      issues.push({ code: "ORIGINAL_SALE_DATE_UNVERIFIED", id, ref: chosen.ref });
    }
    events.push(chosen.event);
  }

  // 覆盖与来源承诺：未确认或性质/替代范围未核时声明受限；已核整段替代只在明确替代范围内生效。
  if (sourceStatus !== "confirmed") {
    issues.push({ code: "SOURCE_NOT_CONFIRMED", status: sourceStatus });
  }
  const fullReplacementVerified = supplementNature === "full-replacement" && plan.verified;
  if (supplementNature !== "increment" && !fullReplacementVerified) {
    issues.push(
      plan.scopeError
        ? { code: "SUPPLEMENT_NATURE_UNVERIFIED", supplementNature, reason: plan.scopeError, ...(plan.scopeDetail ? { detail: plan.scopeDetail } : {}) }
        : { code: "SUPPLEMENT_NATURE_UNVERIFIED", supplementNature },
    );
  }

  const factObject = {
    scope,
    batch,
    factVersion,
    currency,
    events,
    issues,
    status: sourceStatus !== "confirmed" ? "pending" : issues.length > 0 ? "limited" : "ok",
    reconciliation: {
      sourceRows: plan.sourceRows ?? input.rows.length,
      quarantinedRows,
      resendDropped,
      supersededDropped,
      conflictEvents,
      validEventRows: events.length,
      issueCount: issues.length,
      complete:
        issues.length === 0 &&
        sourceStatus === "confirmed" &&
        (supplementNature === "increment" || fullReplacementVerified),
    },
  };
  return factObject;
}

function canonicalPath(target) {
  const abs = resolve(target);
  let cur = abs;
  const rest = [];
  for (;;) {
    try {
      const real = realpathSync(cur);
      return rest.length > 0 ? resolve(real, ...rest) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      rest.unshift(basename(cur));
      cur = parent;
    }
  }
}

function sameFile(a, b) {
  if (canonicalPath(a) === canonicalPath(b)) return true;
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    return sa.isFile() && sb.isFile() && sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

/** 单目标安全写出：先预检再写同目录暂存文件，最后原子重命名；失败只清理自己的暂存文件并恢复原状。 */
function writeSingleOutputAtomic(target, data) {
  const parent = dirname(target);
  const pst = statSync(parent);
  if (!pst.isDirectory() || (pst.mode & 0o222) === 0) throw new Error(`输出目录不存在或不可写：${parent}`);
  accessSync(parent, constants.W_OK);
  if (existsSync(target)) {
    const st = statSync(target);
    if (st.isDirectory() || (st.mode & 0o222) === 0) throw new Error(`输出目标不是可写文件：${target}`);
    accessSync(target, constants.W_OK);
  }
  const tmp = join(parent, `.${basename(target)}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
  let hadOriginal = false;
  let original = null;
  let committed = false;
  try {
    writeFileSync(tmp, data, { flag: "wx" });
    hadOriginal = existsSync(target);
    original = hadOriginal ? readFileSync(target) : null;
    renameSync(tmp, target);
    committed = true;
  } catch (err) {
    if (committed) {
      try {
        if (hadOriginal) writeFileSync(target, original);
        else if (existsSync(target)) unlinkSync(target);
      } catch {
        // 尽力恢复
      }
    }
    throw err;
  } finally {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // 只清理本次暂存文件
    }
  }
}

function isMain() {
  try {
    if (!process.argv[1]) return false;
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const argv = process.argv.slice(2);
  const inputIdx = argv.indexOf("--input");
  const outIdx = argv.indexOf("--out");
  const outIdxs = argv.flatMap((a, i) => (a === "--out" ? [i] : []));
  if (inputIdx < 0 || !argv[inputIdx + 1]) {
    process.stdout.write(JSON.stringify({ ok: false, error: "usage: node transform-facts.mjs --input <raw.json> [--out <facts.json>]" }) + "\n");
    process.exitCode = 2;
  } else {
    const inputPath = resolve(argv[inputIdx + 1]);
    const outPath = outIdx >= 0 && argv[outIdx + 1] ? resolve(argv[outIdx + 1]) : null;
    const repeatedOut = outIdxs.length > 1;
    if ((outPath && sameFile(inputPath, outPath)) || repeatedOut) {
      process.stdout.write(JSON.stringify({ ok: false, code: "OUTPUT_PATH_CONFLICT", error: "输出路径与输入原件冲突或 --out 重复指定", written: false }) + "\n");
      process.exitCode = 2;
    } else {
      let facts = null;
      try {
        const input = JSON.parse(readFileSync(inputPath, "utf8"));
        facts = transformC1Facts(input);
      } catch (err) {
        process.stdout.write(JSON.stringify({ ok: false, code: "INPUT_OR_TRANSFORM_FAILED", error: err.message, written: false }) + "\n");
        process.exitCode = 1;
      }
      if (facts) {
        if (facts.status !== "ok" || facts.reconciliation.complete !== true) {
          process.stdout.write(JSON.stringify({ ...facts, written: false }) + "\n");
          // 指定 --out 时拒绝写入并返回非零；未指定 --out 时仅输出诊断供查询，不触碰任何文件。
          process.exitCode = outPath ? 1 : 0;
        } else if (outPath) {
          try {
            writeSingleOutputAtomic(outPath, JSON.stringify(facts, null, 2) + "\n");
            process.stdout.write(JSON.stringify({ ...facts, written: true }) + "\n");
            process.exitCode = 0;
          } catch (err) {
            process.stdout.write(JSON.stringify({ ok: false, code: "OUTPUT_WRITE_FAILED", error: err.message, written: false }) + "\n");
            process.exitCode = 1;
          }
        } else {
          process.stdout.write(JSON.stringify({ ...facts, written: false }) + "\n");
          process.exitCode = 0;
        }
      }
    }
  }
}
