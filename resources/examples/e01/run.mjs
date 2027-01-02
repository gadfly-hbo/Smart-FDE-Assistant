// E01 隔离教学：真实执行入口。默认不启用，必须显式 --enable-isolated-teaching。
// 输入可替换，可从包外任意目录以绝对路径调用；只有 status === "ok"、无隔离行且第二问未受限才写 --out 文件。
import { accessSync, constants, existsSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  E01InputError,
  loadInput,
} from "./facts.mjs";
import { runSelfCheck } from "./self-check.mjs";
import { runAnalysis } from "./analysis.mjs";
export { runAnalysis } from "./analysis.mjs";

export const e01Root = dirname(fileURLToPath(import.meta.url));
export const defaultPackageRoot = resolve(e01Root, "..", "..", "..");

function usage() {
  return [
    "E01 隔离教学产品（synthetic teaching only）：合成会员月事实、严格键、缺片与权威替代",
    "默认不启用；必须显式写 --enable-isolated-teaching。",
    "",
    "自检：",
    "  node resources/examples/e01/run.mjs --self-check",
    "",
    "执行：",
    "  node resources/examples/e01/run.mjs --enable-isolated-teaching --input input/base.json --out /abs/result.json",
    "    [--out-xlsx /abs/workbook.xlsx] [--out-html /abs/workbook.html] [--pending denied|allowed]",
    "",
    "边界：只处理合成输入的身份、粒度、覆盖、严格键与异常隔离；不写企业口径，不连接真实企业系统。",
    "写盘规则：只有 status === \"ok\" 且第二问（四月以后一直未回）未受限才写输出文件；失败、拒绝、阻断、受限时既有文件保持原样。",
  ].join("\n");
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--self-check") out.selfCheck = true;
    else if (a === "--enable-isolated-teaching") out.enable = true;
    else if (a === "--input") out.input = argv[++i];
    else if (a === "--out") {
      out.out = argv[++i];
      (out.outAll ??= []).push(out.out);
    } else if (a === "--out-xlsx") {
      out.outXlsx = argv[++i];
      (out.outXlsxAll ??= []).push(out.outXlsx);
    } else if (a === "--out-html") {
      out.outHtml = argv[++i];
      (out.outHtmlAll ??= []).push(out.outHtml);
    }
    else if (a === "--pending") out.pending = argv[++i];
    else if (a === "--package-root") out.packageRoot = argv[++i];
    else if (a === "--keep-temp") out.keepTemp = true;
    else out._.push(a);
  }
  return out;
}

/** 解析到真实文件系统路径（目标不存在时解析最近存在祖先目录的真实路径），消除 ./、符号链接目录别名。 */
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

/** 同文件判定：真实路径相等，或已存在文件的 dev+ino 相同（覆盖符号链接与硬链接别名）。 */
function sameFile(a, b) {
  if (canonicalPath(a) === canonicalPath(b)) return true;
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    if (sa.isFile() && sb.isFile() && sa.dev === sb.dev && sa.ino === sb.ino) return true;
  } catch {
    // 至少一个目标尚不存在：继续按祖先目录与卷的大小写规则核对。
  }
  // 两个尚不存在的目标：在不区分大小写的卷上，仅大小写不同的路径（如 NEW/x 与 new/x）会落到同一文件，
  // 逐字符比较真实路径发现不了，stat 也没有对象可比；按最近存在祖先目录是否同一目录、卷是否不区分大小写、
  // 剩余路径段忽略大小写后是否相同来判定，避免报两项写成功却互相覆盖只剩一个文件。
  const na = nearestExistingDir(a);
  const nb = nearestExistingDir(b);
  if (!na || !nb || na.rest.length === 0 || na.rest.length !== nb.rest.length) return false;
  try {
    const da = statSync(na.dir);
    const db = statSync(nb.dir);
    if (da.dev !== db.dev || da.ino !== db.ino) return false;
    if (!isCaseInsensitiveDir(na.dir)) return false;
  } catch {
    return false;
  }
  const fold = (s) => s.normalize("NFC").toLowerCase();
  return na.rest.every((seg, i) => fold(seg) === fold(nb.rest[i]));
}

/** 目标的最近存在祖先目录，以及从该目录到目标的剩余路径段（目标存在时 rest 为空）。 */
function nearestExistingDir(target) {
  let cur = resolve(target);
  const rest = [];
  for (;;) {
    try {
      return statSync(cur).isDirectory() ? { dir: cur, rest } : null;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return null;
      rest.unshift(basename(cur));
      cur = parent;
    }
  }
}

/** 卷是否不区分大小写：把目录路径中最深一个含字母的段改大小写后仍指向同一目录（dev+ino 相同）。 */
function isCaseInsensitiveDir(dir) {
  const abs = resolve(dir);
  const parts = abs.split(sep);
  const swapCase = (s) => s.replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
  for (let i = parts.length - 1; i > 0; i -= 1) {
    const swapped = swapCase(parts[i]);
    if (swapped === parts[i]) continue;
    try {
      const original = statSync(abs);
      const alias = statSync([...parts.slice(0, i), swapped, ...parts.slice(i + 1)].join(sep));
      return original.dev === alias.dev && original.ino === alias.ino;
    } catch {
      return false;
    }
  }
  return false;
}

/** 收集入口输入及其 extends 链全部父输入路径，保护所有输入原件不被输出覆盖。 */
function collectInputChainPaths(entryPath, seen = new Set()) {
  const abs = resolve(entryPath);
  if (seen.has(abs)) return [];
  seen.add(abs);
  const list = [abs];
  try {
    const raw = JSON.parse(readFileSync(abs, "utf8"));
    if (raw && typeof raw.extends === "string") list.push(...collectInputChainPaths(resolve(dirname(abs), raw.extends), seen));
  } catch {
    // 输入可读性由 loadInput 报错
  }
  return list;
}

function findOutputConflict(inputPath, outputPaths) {
  const inputs = collectInputChainPaths(inputPath);
  for (const out of outputPaths) {
    if (inputs.some((ip) => sameFile(ip, out))) return `输出路径与输入原件（含 extends 父输入）冲突：${out}`;
  }
  for (let i = 0; i < outputPaths.length; i += 1) {
    for (let j = i + 1; j < outputPaths.length; j += 1) {
      if (sameFile(outputPaths[i], outputPaths[j])) return `多个输出目标指向同一文件：${outputPaths[i]} 与 ${outputPaths[j]}`;
    }
  }
  return null;
}

function preflightTarget(target) {
  const parent = dirname(target);
  const pst = statSync(parent);
  if (!pst.isDirectory() || (pst.mode & 0o222) === 0) throw new Error(`输出目录不存在或不可写：${parent}`);
  accessSync(parent, constants.W_OK);
  if (existsSync(target)) {
    const st = statSync(target);
    if (st.isDirectory() || (st.mode & 0o222) === 0) throw new Error(`输出目标不是可写文件：${target}`);
    accessSync(target, constants.W_OK);
  }
}

/** 先预检、全部暂存到目标同目录临时文件，全部成功后再重命名提交；任一步失败回滚并只清理本次临时文件。 */
function writeTargetsAtomically(entries) {
  for (const e of entries) preflightTarget(e.path);
  const staged = [];
  const originals = new Map();
  const committed = [];
  try {
    for (const e of entries) {
      const tmp = join(dirname(e.path), `.${basename(e.path)}.sfde-tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
      writeFileSync(tmp, e.data, { flag: "wx" });
      staged.push({ tmp, target: e.path });
    }
    for (const { target } of staged) originals.set(target, existsSync(target) ? readFileSync(target) : null);
    for (const { tmp, target } of staged) {
      renameSync(tmp, target);
      committed.push(target);
    }
  } catch (err) {
    for (const target of [...committed].reverse()) {
      try {
        const orig = originals.get(target);
        if (orig === null || orig === undefined) {
          if (existsSync(target)) unlinkSync(target);
        } else {
          writeFileSync(target, orig);
        }
      } catch {
        // 尽力回滚已提交目标
      }
    }
    throw err;
  } finally {
    for (const { tmp } of staged) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {
        // 只清理本次创建的临时文件
      }
    }
  }
}

async function main(argv) {
  const args = parseArgs(argv);
  const packageRoot = args.packageRoot ? resolve(args.packageRoot) : defaultPackageRoot;
  if (args.selfCheck) {
    const result = await runSelfCheck({ packageRoot, keepTemp: args.keepTemp });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  }
  if (!args.enable) {
    process.stdout.write(`${JSON.stringify({ status: "blocked", code: "ISOLATED_TEACHING_NOT_ENABLED", message: "E01 默认不启用；请显式写 --enable-isolated-teaching。", usage: usage() }, null, 2)}\n`);
    return 2;
  }
  if (args.pending && !["denied", "allowed"].includes(args.pending)) {
    process.stdout.write(`${JSON.stringify({ status: "blocked", code: "INVALID_PENDING", message: "--pending 只能是 denied 或 allowed。", usage: usage() }, null, 2)}\n`);
    return 2;
  }
  const inputPath = resolve(args.input ?? resolve(e01Root, "input/base.json"));
  let input;
  try {
    input = loadInput(inputPath);
  } catch (err) {
    const code = err instanceof E01InputError ? err.code : "INPUT_UNREADABLE";
    process.stdout.write(`${JSON.stringify({ status: "error", code, message: err.message, written: false, writtenXlsx: false, writtenHtml: false }, null, 2)}\n`);
    return 1;
  }
  const rawOutTargets = [...(args.outAll ?? []), ...(args.outXlsxAll ?? []), ...(args.outHtmlAll ?? [])].filter((v) => typeof v === "string").map((v) => resolve(v));
  const duplicateFlag = (args.outAll?.length ?? 0) > 1 || (args.outXlsxAll?.length ?? 0) > 1 || (args.outHtmlAll?.length ?? 0) > 1;
  const conflictMessage = duplicateFlag ? "同一输出参数重复指定" : findOutputConflict(inputPath, rawOutTargets);
  if (conflictMessage) {
    process.stdout.write(
      `${JSON.stringify({ status: "blocked", code: "OUTPUT_PATH_CONFLICT", message: conflictMessage, written: false, writtenXlsx: false, writtenHtml: false }, null, 2)}\n`,
    );
    return 2;
  }

  const result = runAnalysis(input, { pendingAllowed: args.pending !== "denied" });
  const { _workbook, ...jsonResult } = result;
  const quarantineCount = result.facts?.quarantineCount ?? 0;
  const hasOutputTarget = Boolean(args.out || args.outXlsx || args.outHtml);
  if (result.status === "ok" && quarantineCount > 0 && hasOutputTarget) {
    process.stdout.write(
      `${JSON.stringify({ ...jsonResult, status: "limited", code: "QUARANTINED_ROWS_PRESENT", message: "存在严格键或字段隔离异常，受限诊断不写入也不覆盖既有成果。", written: false, writtenXlsx: false, writtenHtml: false }, null, 2)}\n`,
    );
    return 1;
  }
  // 第二问（四月以后一直未回）受限时虽第一问有值，也不能覆盖已核 JSON/工作簿；独立可证结论保留在诊断中供查询。
  const secondQuestion = result.cohort?.aprilOnwardNeverCame;
  if (result.status === "ok" && secondQuestion?.status === "limited" && hasOutputTarget) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ...jsonResult,
          status: "limited",
          code: "SECOND_QUESTION_LIMITED",
          message: `四月以后一直未回的全量人数未证实（${secondQuestion.reason}；缺 ${secondQuestion.gapMonths.join("、")} 的有效覆盖），不写入也不覆盖既有成果；第一问等独立可证结论保留在诊断中。`,
          written: false,
          writtenXlsx: false,
          writtenHtml: false,
        },
        null,
        2,
      )}\n`,
    );
    return 1;
  }
  if (result.status === "ok" && !hasOutputTarget) {
    process.stdout.write(`${JSON.stringify({ ...jsonResult, written: false, writtenXlsx: false, writtenHtml: false }, null, 2)}\n`);
    return 0;
  }
  if (result.status !== "ok") {
    process.stdout.write(`${JSON.stringify({ ...jsonResult, written: false, writtenXlsx: false, writtenHtml: false }, null, 2)}\n`);
    return 1;
  }

  const targets = [];
  if (args.out) targets.push({ path: resolve(args.out), data: JSON.stringify({ ...jsonResult, written: true }, null, 2) + "\n" });
  if (args.outXlsx && _workbook?.xlsx) targets.push({ path: resolve(args.outXlsx), data: _workbook.xlsx });
  if (args.outHtml && _workbook?.html) targets.push({ path: resolve(args.outHtml), data: _workbook.html });
  try {
    writeTargetsAtomically(targets);
  } catch (err) {
    process.stdout.write(
      `${JSON.stringify({ ...jsonResult, status: "error", code: "OUTPUT_WRITE_FAILED", message: `写出失败，既有文件保持不变：${err.message}`, written: false, writtenXlsx: false, writtenHtml: false }, null, 2)}\n`,
    );
    return 1;
  }
  const wrote = Boolean(args.out);
  const wroteXlsx = Boolean(args.outXlsx && _workbook?.xlsx);
  const wroteHtml = Boolean(args.outHtml && _workbook?.html);
  process.stdout.write(`${JSON.stringify({ ...jsonResult, written: wrote, writtenXlsx: wroteXlsx, writtenHtml: wroteHtml }, null, 2)}\n`);
  return 0;
}

const isMain = (() => {
  try {
    if (!process.argv[1]) return false;
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`${err.stack || err.message}\n`);
      process.exitCode = 1;
    },
  );
}

export function readExpected(name) {
  return JSON.parse(readFileSync(resolve(e01Root, "expected", name), "utf8"));
}
