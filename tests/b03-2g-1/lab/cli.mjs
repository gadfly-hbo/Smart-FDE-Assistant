// B03-2G-1（09B-1）验收侧 · 可调用、可换输入的命令行入口。
// 用法：node tests/b03-2g-1/lab/cli.mjs --facts f.json --rule r.json --request req.json \
//        --authorization a.json --consumer report|ask --out out.json [--package-root <包根>] [--render-out report.html]
// 只在 status === "ok" 时原子写 --out/--render-out 并退出 0；limited/拒绝/无权/撤回/输入无效/写入失败均退出 2，既有文件字节保持原样。
// 写盘前核所有输入输出别名（realpath/符号链接/硬链接 inode）与两输出冲突；多输出采用暂存+备份重命名，后项失败逆序回滚。
// 不区分大小写的卷上，仅大小写不同且均不存在的两个路径是同一目标：按目录实际大小写敏感性判定，不能靠字面比较。
// 大小写敏感性只做只读判定（目录既有条目的翻转大小写）；目录为空或无可翻转条目时无法判定，按保守策略拒绝，
// 不再创建瞬时探针，避免独占创建失败（EEXIST）后误删并发写入方的文件。
import { existsSync, mkdirSync, readFileSync, openSync, fstatSync, writeSync, closeSync, renameSync, rmdirSync, statSync, lstatSync, realpathSync, readlinkSync, accessSync, constants, readdirSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { ComputeError } from "./compute.mjs";
import { createComputeSession } from "./session.mjs";
import { runAsk } from "./ask.mjs";
import { runReport } from "./report.mjs";
const here = dirname(fileURLToPath(import.meta.url));
let uniqueSeq = 0;
export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[key] = true;
    else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}
export async function loadRenderer(packageRoot) {
  const candidates = [];
  if (packageRoot) candidates.push(resolve(packageRoot, "tools/lib/result/render.mjs"));
  candidates.push(resolve(here, "../../../build/packages/qoder/plugin/sfde-assistant/tools/lib/result/render.mjs"));
  candidates.push(resolve(here, "../../../tools/src/result/render.ts"));
  const tried = [];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) {
      tried.push(candidate);
      continue;
    }
    const mod = await import(`file://${candidate}`);
    if (typeof mod.renderReportHtml !== "function") throw new Error(`RENDERER_INVALID: ${candidate}`);
    return { render: mod.renderReportHtml, from: candidate };
  }
  throw new Error(`PUBLIC_DEPENDENCY_MISSING: 10A render.mjs not found; tried ${tried.join(", ")}`);
}
export function readJsonInput(path, label) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new ComputeError("INPUT_UNREADABLE", `${label} 不是可读 JSON：${path}`, { path });
  }
}
function pathExistsLstat(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}
const caseSensitivityByDir = new Map();
function flipCase(text) {
  return text.replace(/[a-z]/gi, (ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()));
}
function nearestExistingDir(target) {
  let cursor = dirname(resolve(target));
  for (;;) {
    try {
      if (!statSync(cursor).isDirectory()) return null;
      return realpathSync(cursor);
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return null;
      cursor = parent;
    }
  }
}
/**
 * 判定目标所在卷是否不区分大小写：true/false 为已判定，null 为无法判定。
 * 只读探测：用目录中既有条目的翻转大小写判断，不写入、不删除任何文件。
 * 目录为空或无可翻转条目时返回 null，由调用方保守拒绝。
 *
 * 取舍：不区分大小写卷上的空目录无法无写入证明，两个仅大小写不同的初始不存在目标按同一目标拒绝；
 * 大小写敏感卷上的空目录同样保守拒绝，可能误拒合法独立目标，但不创建瞬时探针，不会与并发写入方争用，
 * 也不会误删他人文件。非空目录可准确判定，不受此取舍影响。
 */
function directoryCaseInsensitive(target) {
  const dir = nearestExistingDir(target);
  if (dir === null) return null;
  if (caseSensitivityByDir.has(dir)) return caseSensitivityByDir.get(dir);
  let result = null;
  try {
    for (const entry of readdirSync(dir)) {
      const flipped = flipCase(entry);
      if (flipped === entry) continue;
      let found = false;
      try {
        lstatSync(join(dir, flipped));
        found = true;
      } catch {
        found = false;
      }
      result = found;
      break;
    }
  } catch {
    result = null;
  }
  caseSensitivityByDir.set(dir, result);
  return result;
}
function canonicalTargetPath(target) {
  let current = resolve(target);
  for (let hop = 0; hop < 16; hop += 1) {
    try {
      return realpathSync(current);
    } catch {
      // realpath 失败时检查是否是悬空符号链接，继续解析链接本身指向。
    }
    try {
      if (lstatSync(current).isSymbolicLink()) {
        const link = readlinkSync(current);
        current = isAbsolute(link) ? link : resolve(dirname(current), link);
        continue;
      }
    } catch {
      // 不存在则退到父目录解析。
    }
    break;
  }
  const suffix = [];
  let cursor = current;
  for (;;) {
    try {
      const real = realpathSync(cursor);
      return suffix.length ? join(real, ...suffix.reverse()) : real;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return current;
      suffix.push(basename(cursor));
      cursor = parent;
    }
  }
}
function fileIdentity(target) {
  const realPath = canonicalTargetPath(target);
  const caseKey = realPath.normalize("NFC").toLowerCase();
  try {
    const st = statSync(target);
    return { target: resolve(target), realPath, caseKey, dev: st.dev, ino: st.ino, exists: true, isDirectory: st.isDirectory() };
  } catch {
    return { target: resolve(target), realPath, caseKey, dev: null, ino: null, exists: false, isDirectory: false };
  }
}
function sameFile(a, b) {
  if (a.realPath === b.realPath) return true;
  if (a.dev !== null && b.dev !== null && a.dev === b.dev && a.ino === b.ino) return true;
  // 两目标均不存在且仅大小写不同：realpath 保留字面大小写、inode 不可得，须按目录实际大小写敏感性判定。
  // 无法判定（空目录）时同样视为同一目标：宁可拒绝，不可让后项把前项当旧成果备份后删除、静默只剩 HTML。
  if (!a.exists && !b.exists && a.caseKey === b.caseKey) {
    return directoryCaseInsensitive(a.realPath) !== false;
  }
  return false;
}
export function assertNoOutputConflicts(requestedOutputs, protectedPaths, packageRootDir) {
  const identities = requestedOutputs.map((o) => ({ ...o, id: fileIdentity(o.target) }));
  for (let i = 0; i < identities.length; i += 1) {
    for (let j = i + 1; j < identities.length; j += 1) {
      if (sameFile(identities[i].id, identities[j].id)) {
        throw new ComputeError("OUTPUT_CONFLICT", `${identities[i].flag} 与 ${identities[j].flag} 指向同一目标或互为别名，拒绝写入`);
      }
    }
  }
  const protectedIds = protectedPaths.map((p) => ({ path: p, id: fileIdentity(p) }));
  for (const out of identities) {
    for (const input of protectedIds) {
      if (sameFile(out.id, input.id)) {
        throw new ComputeError("OUTPUT_CONFLICT", `${out.flag} 与输入文件存在路径/符号链接/硬链接别名，拒绝覆盖原件`);
      }
    }
    if (packageRootDir) {
      const rootId = fileIdentity(packageRootDir);
      if (rootId.isDirectory && out.id.realPath === rootId.realPath) {
        throw new ComputeError("OUTPUT_CONFLICT", `${out.flag} 不得指向 --package-root 目录本身`);
      }
    }
  }
}
function uniqueSiblingPath(target, tag) {
  for (;;) {
    uniqueSeq += 1;
    const candidate = join(dirname(target), `.sfde-2g1-${process.pid}-${uniqueSeq}-${tag}`);
    if (!pathExistsLstat(candidate)) return candidate;
  }
}
function lstatIfPresent(target) {
  try {
    return lstatSync(target);
  } catch {
    return null;
  }
}
function pathMatchesIdentity(target, dev, ino) {
  if (dev === null || ino === null || dev === undefined || ino === undefined) return false;
  const st = lstatIfPresent(target);
  return st !== null && st.dev === dev && st.ino === ino;
}
function unlinkOwnedPath(target, dev, ino) {
  if (!pathMatchesIdentity(target, dev, ino)) return false;
  try {
    unlinkSync(target);
    return true;
  } catch {
    return false;
  }
}
function writeAllToFd(fd, content) {
  const buffer = Buffer.from(typeof content === "string" ? content : String(content), "utf8");
  let offset = 0;
  while (offset < buffer.length) {
    const written = writeSync(fd, buffer, offset, buffer.length - offset, null);
    if (!Number.isInteger(written) || written <= 0) {
      throw Object.assign(new Error("暂存写入未前进"), { code: "EIO" });
    }
    offset += written;
  }
}
export function commitOutputsAtomically(items, protectedPaths, packageRootDir) {
  if (items.length === 0) return [];
  const requested = items.map((item) => ({ flag: item.flag, target: item.target }));
  const staged = [];
  const createdDirs = [];
  try {
    // 1. 全量预检：别名/冲突、目标是否为目录、最近已存在祖先是否为目录、祖先可写性；全部通过前不动任何文件。
    assertNoOutputConflicts(requested, protectedPaths, packageRootDir);
    for (const item of items) {
      const identity = fileIdentity(item.target);
      if (identity.exists && identity.isDirectory) {
        throw new ComputeError("OUTPUT_WRITE_FAILED", `${item.flag} 目标已存在且是目录，拒绝写入`);
      }
      let cursor = dirname(item.target);
      let ancestor = null;
      for (;;) {
        try {
          const st = statSync(cursor);
          ancestor = { path: cursor, isDir: st.isDirectory() };
          break;
        } catch {
          const parent = dirname(cursor);
          if (parent === cursor) break;
          cursor = parent;
        }
      }
      if (!ancestor || !ancestor.isDir) {
        throw new ComputeError("OUTPUT_WRITE_FAILED", `${item.flag} 的父路径不是可写目录，未写入任何输出`);
      }
      try {
        accessSync(ancestor.path, constants.W_OK);
      } catch {
        throw new ComputeError("OUTPUT_WRITE_FAILED", `${item.flag} 的父目录不可写，未写入任何输出`);
      }
    }
    // 2. 暂存：所有目标内容先写同目录临时文件，全部暂存成功前不替换任何目标。
    for (const item of items) {
      const dir = dirname(item.target);
      const missing = [];
      let p = dir;
      while (!pathExistsLstat(p)) {
        missing.push(p);
        const parent = dirname(p);
        if (parent === p) break;
        p = parent;
      }
      mkdirSync(dir, { recursive: true });
      for (let i = missing.length - 1; i >= 0; i -= 1) createdDirs.push(missing[i]);
      const tmpPath = uniqueSiblingPath(item.target, "tmp");
      const entry = { target: item.target, tmpPath, tmpOwned: false, dev: null, ino: null, backupPath: null, backupDev: null, backupIno: null, backedUp: false, installed: false };
      staged.push(entry);
      let fd = null;
      try {
        // 独占打开成功即从实际 fd 记录 dev/ino 身份，再向该 fd 写入；不靠 writeFileSync 失败后的错误码反认路径归属。
        fd = openSync(tmpPath, "wx");
        const fst = fstatSync(fd);
        entry.tmpOwned = true;
        entry.dev = fst.dev;
        entry.ino = fst.ino;
        writeAllToFd(fd, item.content);
        closeSync(fd);
        fd = null;
      } catch (writeErr) {
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {
            // fd 已关闭或关闭失败不掩盖原始写入错误。
          }
        }
        throw writeErr;
      }
      if (!pathMatchesIdentity(tmpPath, entry.dev, entry.ino)) {
        throw new ComputeError("OUTPUT_WRITE_FAILED", "暂存文件写入后路径身份已变化，未提交任何输出");
      }
    }
    // 3. 提交：先备份既有目标再重命名新文件；任一后项失败由 catch 逆序完整回滚。
    assertNoOutputConflicts(requested, protectedPaths, packageRootDir);
    for (const s of staged) {
      if (!s.tmpOwned || !pathMatchesIdentity(s.tmpPath, s.dev, s.ino)) {
        throw new ComputeError("OUTPUT_WRITE_FAILED", "暂存文件在提交前被替换或缺失，未提交任何输出");
      }
    }
    for (const s of staged) {
      if (!s.tmpOwned || !pathMatchesIdentity(s.tmpPath, s.dev, s.ino)) {
        throw new ComputeError("OUTPUT_WRITE_FAILED", "暂存文件在提交过程中被替换或缺失，未提交该项输出");
      }
      if (pathExistsLstat(s.target)) {
        s.backupPath = uniqueSiblingPath(s.target, "bak");
        renameSync(s.target, s.backupPath);
        s.backedUp = true;
        const bst = lstatIfPresent(s.backupPath);
        if (!bst) throw new ComputeError("OUTPUT_WRITE_FAILED", "目标备份身份不可确认，未继续提交");
        s.backupDev = bst.dev;
        s.backupIno = bst.ino;
      }
      renameSync(s.tmpPath, s.target);
      s.installed = true;
    }
  } catch (err) {
    const unrecovered = [];
    for (let i = staged.length - 1; i >= 0; i -= 1) {
      const s = staged[i];
      // 仅移除仍是本次安装 inode 的目标；被他人替换的文件保留且不用备份覆盖。
      if (s.installed) unlinkOwnedPath(s.target, s.dev, s.ino);
      if (s.backedUp && s.backupPath) {
        let restored = false;
        let reason = "RESTORE_FAILED";
        if (!pathMatchesIdentity(s.backupPath, s.backupDev, s.backupIno)) {
          reason = "BACKUP_IDENTITY_MISMATCH";
        } else if (pathExistsLstat(s.target)) {
          reason = pathMatchesIdentity(s.target, s.dev, s.ino) ? "INSTALLED_FILE_STILL_PRESENT" : "TARGET_OCCUPIED";
        } else {
          try {
            renameSync(s.backupPath, s.target);
            // 恢复结果按真实路径与 inode 核对，不仅凭未抛异常判定已恢复。
            restored = !pathExistsLstat(s.backupPath) && pathMatchesIdentity(s.target, s.backupDev, s.backupIno);
            if (restored) s.backedUp = false;
          } catch {
            restored = false;
          }
        }
        if (!restored) {
          unrecovered.push({
            target: s.target,
            backupPath: s.backupPath,
            backupDev: s.backupDev,
            backupIno: s.backupIno,
            reason,
            targetOccupied: pathExistsLstat(s.target),
            backupPresent: pathMatchesIdentity(s.backupPath, s.backupDev, s.backupIno),
          });
        }
      }
      if (s.tmpOwned) unlinkOwnedPath(s.tmpPath, s.dev, s.ino);
    }
    const dirs = [...new Set(createdDirs)].sort((a, b) => b.length - a.length);
    for (const d of dirs) {
      try {
        rmdirSync(d);
      } catch {
        // 仅移除本次新建且仍为空的目录，绝不动已有文件。
      }
    }
    if (unrecovered.length > 0) {
      const detailText = unrecovered.map((u) => `${u.target} <= ${u.backupPath}（${u.reason}）`).join("；");
      throw new ComputeError(
        "OUTPUT_WRITE_FAILED",
        `输出写入失败且有 ${unrecovered.length} 个目标未恢复（未恢复，不能声称已回滚）：旧备份已保留、占用者未改动；排除故障或占用后可在核对 backupDev/backupIno 后将 details.unrecovered 的 backupPath 归位至 target 再重试。未恢复项：${detailText}`,
        { recovered: false, unrecovered },
      );
    }
    if (err instanceof ComputeError) throw err;
    throw new ComputeError("OUTPUT_WRITE_FAILED", "输出写入失败，已回滚并保持既有成果原字节");
  }
  for (const s of staged) {
    if (s.backedUp && s.backupPath) {
      // 仅清理仍属本次备份的目录项；inode 被替换则不动。
      unlinkOwnedPath(s.backupPath, s.backupDev, s.backupIno);
    }
  }
  return staged.map((s) => s.target);
}
export async function runCli(argv, { cwd = process.cwd() } = {}) {
  const args = parseArgs(argv);
  for (const key of ["facts", "rule", "request", "authorization", "consumer", "out", "render-out", "package-root", "question"]) {
    if (args[key] !== undefined && (typeof args[key] !== "string" || args[key].length === 0)) {
      throw new ComputeError("ARGS_INVALID", `--${key} 必须带非空路径或字符串值`);
    }
  }
  const required = ["facts", "rule", "request", "authorization", "consumer"];
  for (const key of required) {
    if (typeof args[key] !== "string") throw new ComputeError("ARGS_INVALID", `缺少 --${key}`);
  }
  if (args.consumer !== "report" && args.consumer !== "ask") throw new ComputeError("ARGS_INVALID", "--consumer 只能是 report 或 ask");
  if (typeof args["render-out"] === "string" && args.consumer !== "report") {
    throw new ComputeError("ARGS_INVALID", "--render-out 仅适用于 --consumer report");
  }
  const abs = (p) => (isAbsolute(p) ? p : resolve(cwd, p));
  const inputPaths = {
    facts: abs(args.facts),
    rule: abs(args.rule),
    request: abs(args.request),
    authorization: abs(args.authorization),
  };
  const packageRootDir = typeof args["package-root"] === "string" ? abs(args["package-root"]) : null;
  const earlyRequested = [];
  if (typeof args.out === "string") earlyRequested.push({ flag: "--out", target: abs(args.out) });
  if (typeof args["render-out"] === "string") earlyRequested.push({ flag: "--render-out", target: abs(args["render-out"]) });
  assertNoOutputConflicts(earlyRequested, Object.values(inputPaths), packageRootDir);
  const input = {
    facts: readJsonInput(inputPaths.facts, "facts"),
    rule: readJsonInput(inputPaths.rule, "rule"),
    request: readJsonInput(inputPaths.request, "request"),
    authorization: readJsonInput(inputPaths.authorization, "authorization"),
  };
  const session = createComputeSession();
  const protectedPaths = Object.values(inputPaths);
  let output;
  if (args.consumer === "report") {
    let renderer;
    try {
      renderer = await loadRenderer(packageRootDir);
    } catch (err) {
      throw new ComputeError("PUBLIC_DEPENDENCY_MISSING", err instanceof Error ? err.message : "10A 渲染器不可用");
    }
    protectedPaths.push(renderer.from);
    assertNoOutputConflicts(earlyRequested, protectedPaths, packageRootDir);
    output = runReport({ session, ...input, render: renderer.render });
    output.rendererFrom = renderer.from;
  } else {
    output = runAsk({ session, ...input, question: typeof args.question === "string" ? args.question : "各店当日净额与退货展示是多少？" });
  }
  output.sessionMetrics = session.metrics();
  const ok = output.status === "ok";
  let written = [];
  if (ok) {
    const items = [];
    if (typeof args.out === "string") {
      items.push({ flag: "--out", target: abs(args.out), content: `${JSON.stringify(output, null, 2)}\n` });
    }
    if (typeof args["render-out"] === "string") {
      if (typeof output.html !== "string") throw new ComputeError("OUTPUT_WRITE_FAILED", "报告渲染结果为空，未写入任何输出");
      items.push({ flag: "--render-out", target: abs(args["render-out"]), content: output.html });
    }
    written = commitOutputsAtomically(items, protectedPaths, packageRootDir);
  }
  return {
    exitCode: ok ? 0 : 2,
    summary: {
      ok,
      kind: output.kind,
      status: output.status,
      code: output.code,
      callId: output.callId,
      computeDigest: output.computeDigest,
      computeCalls: output.sessionMetrics.computeCalls,
      written,
    },
    output,
  };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const res = await runCli(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(res.summary)}\n`);
    process.exitCode = res.exitCode;
  } catch (err) {
    process.stdout.write(
      `${JSON.stringify({
        ok: false,
        status: "error",
        kind: null,
        code: err instanceof ComputeError ? err.code : "CLI_FAILED",
        message: err && typeof err.message === "string" ? err.message : "CLI 执行失败",
        callId: null,
        computeDigest: null,
        computeCalls: 0,
        written: [],
      })}\n`,
    );
    process.exitCode = 2;
  }
}
