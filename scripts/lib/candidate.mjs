import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { lstatIfExists, safeReadFile, safeWriteJson } from "./safe-fs.mjs";
import { computeSourceRevision } from "../build.mjs";
import { loadAllowlist, validateZipAgainstPackage } from "./allowlist.mjs";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
export const repoRoot = resolve(__dirname, "../..");
export const CANDIDATE_IDENTITY_REL = process.env.SFDE_CANDIDATE_IDENTITY_REL || "evals/runs/r2-a-fix4-patch-p06/candidate-identity.json";

const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");
const posix = (p) => p.split("\\").join("/");

export function candidateIdentityPath(root = repoRoot) {
  return join(root, CANDIDATE_IDENTITY_REL);
}

function walkFilesWithExt(absDir, predicate, out = []) {
  const st = lstatIfExists(absDir);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return out;
  for (const name of readdirSync(absDir).sort()) {
    if (name === ".DS_Store" || name === "node_modules") continue;
    const full = join(absDir, name);
    const lst = lstatSync(full);
    if (lst.isSymbolicLink()) continue;
    if (lst.isDirectory()) walkFilesWithExt(full, predicate, out);
    else if (lst.isFile() && predicate(full)) out.push(full);
  }
  return out;
}

export function computeEvaluationLogic(root = repoRoot) {
  const rootAbs = resolve(root);
  const entries = [];
  const addFile = (absPath, group) => {
    if (!lstatIfExists(absPath)) return;
    const rel = posix(relative(rootAbs, absPath));
    const sha = sha256Hex(safeReadFile(rootAbs, rel));
    entries.push({ path: rel, sha256: sha, group });
  };

  const scriptFiles = walkFilesWithExt(join(rootAbs, "scripts"), (f) => f.endsWith(".mjs"));
  for (const f of scriptFiles) {
    const rel = posix(relative(rootAbs, f));
    addFile(f, rel === "scripts/summarize-evidence.mjs" ? "summarizer" : "scripts");
  }
  for (const f of walkFilesWithExt(join(rootAbs, "tests"), (f) => /\.(ts|mjs)$/.test(f))) addFile(f, "tests");
  for (const f of walkFilesWithExt(join(rootAbs, "tools/src"), (f) => f.endsWith(".ts"))) addFile(f, "toolsSource");

  for (const rel of ["evals/r1/batch-expectations.json", "evals/r1/sfde02-behavior-expectations.json", "evals/b01/batch1-expectations.json"]) {
    addFile(join(rootAbs, rel), "expectations");
  }
  for (const f of walkFilesWithExt(join(rootAbs, "evals/b01/fixtures"), () => true)) addFile(f, "fixtures");
  for (const dirRel of ["evals/r2-a-fix", "evals/r2-a-fix2", "evals/r2-a-fix3", "evals/r2-a-fix4", "evals/r2-a-fix4-patch", "evals/r2-a-fix4-patch-p06"]) {
    const fixEvalDir = join(rootAbs, dirRel);
    const fixDirSt = lstatIfExists(fixEvalDir);
    if (fixDirSt && fixDirSt.isDirectory() && !fixDirSt.isSymbolicLink()) {
      for (const name of readdirSync(fixEvalDir).sort()) {
        if (name.endsWith(".json")) addFile(join(fixEvalDir, name), "expectations");
      }
    }
  }

  entries.sort((a, b) => a.path.localeCompare(b.path));
  const digest = sha256Hex(entries.map((e) => `${e.path}\0${e.sha256}\n`).join(""));
  const groupDigest = (g) =>
    sha256Hex(entries.filter((e) => e.group === g).map((e) => `${e.path}\0${e.sha256}\n`).join(""));
  const expectationsSha256 = {};
  for (const e of entries.filter((e) => e.group === "expectations")) expectationsSha256[e.path] = e.sha256;

  return {
    version: "r2-a-fix-logic-1",
    digest,
    fileCount: entries.length,
    groups: {
      summarizerSha256: entries.find((e) => e.group === "summarizer")?.sha256 ?? null,
      scriptsDigest: groupDigest("scripts"),
      testsDigest: groupDigest("tests"),
      expectationsDigest: groupDigest("expectations"),
      toolsSourceDigest: groupDigest("toolsSource"),
      fixturesDigest: groupDigest("fixtures"),
    },
    expectationsSha256,
    files: Object.fromEntries(entries.map((e) => [e.path, e.sha256])),
  };
}

export function readBuildManifest(root = repoRoot) {
  const manifestPath = join(root, "build/packages/codex/marketplace/plugins/sfde-assistant/release/shared-manifest.json");
  if (!lstatIfExists(manifestPath)) {
    throw new Error("BUILD_MANIFEST_MISSING");
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!manifest.sourceRevision || !manifest.sharedContentDigest) {
    throw new Error("BUILD_MANIFEST_INVALID");
  }
  return {
    productVersion: manifest.productVersion ?? null,
    sourceRevision: manifest.sourceRevision,
    packageDigest: manifest.sharedContentDigest,
    sharedFileCount: Array.isArray(manifest.files) ? manifest.files.length : null,
  };
}

const CODEX_PKG_REL = "build/packages/codex/marketplace/plugins/sfde-assistant";
const QODER_PKG_REL = "build/packages/qoder/plugin/sfde-assistant";

function walkPackageFiles(rootAbs, baseRel, out, issues) {
  const dirAbs = join(rootAbs, baseRel);
  const st = lstatIfExists(dirAbs);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    issues.push({ code: "BUILD_ARTIFACT_MISSING", message: `必要发行包目录缺失或非法：${baseRel}` });
    return;
  }
  const rec = (relDir) => {
    const absDir = join(rootAbs, relDir);
    for (const name of readdirSync(absDir).sort()) {
      if (name === ".DS_Store") continue;
      const rel = `${relDir}/${name}`;
      const lst = lstatSync(join(rootAbs, rel));
      if (lst.isSymbolicLink()) {
        issues.push({ code: "PACKAGE_SYMLINK_NOT_ALLOWED", message: `发行包内不得包含符号链接：${rel}` });
        continue;
      }
      if (lst.isDirectory()) rec(rel);
      else if (lst.isFile()) out.set(rel.slice(baseRel.length + 1), sha256Hex(readFileSync(join(rootAbs, rel))));
      else issues.push({ code: "PACKAGE_INVALID_FILE_TYPE", message: `发行包内存在非法文件类型：${rel}` });
    }
  };
  rec(baseRel);
}

function sharedDigestFromFiles(files) {
  return sha256Hex(
    files
      .slice()
      .sort((a, b) => String(a.path).localeCompare(String(b.path)))
      .map((f) => `${f.path}\0${f.sha256}\n`)
      .join(""),
  );
}

function sourceRevisionConsistent(rev, declared) {
  if (typeof declared !== "string" || !declared) return false;
  const suffix = `+candidate.${rev.candidateDigest.slice(0, 16)}`;
  if (!declared.endsWith(suffix)) return false;
  if (declared === rev.sourceRevision) return true;
  return rev.baselineSha === "no-git-head";
}

export function checkCandidateBuildConsistency(root = repoRoot) {
  const rootAbs = resolve(root);
  const issues = [];
  let rev = null;
  try {
    rev = computeSourceRevision(rootAbs);
  } catch (err) {
    issues.push({ code: "SOURCE_REVISION_FAILED", message: `无法从当前源码计算 sourceRevision：${err instanceof Error ? err.message : String(err)}` });
  }
  const packagesRecordPath = join(rootAbs, "build/packages/build-record.json");
  let packagesRecord = null;
  if (!lstatIfExists(packagesRecordPath)) {
    issues.push({ code: "BUILD_RECORD_MISSING", message: "缺少构建记录 build/packages/build-record.json（请先完成 pack-minimal 构建）" });
  } else {
    try {
      packagesRecord = JSON.parse(readFileSync(packagesRecordPath, "utf8"));
    } catch {
      issues.push({ code: "BUILD_RECORD_INVALID", message: "build/packages/build-record.json 无法解析" });
    }
  }
  if (rev && packagesRecord) {
    if (!sourceRevisionConsistent(rev, packagesRecord.sourceRevision)) {
      issues.push({ code: "BUILD_SOURCE_MISMATCH", message: `当前源码重算 sourceRevision=${rev.sourceRevision} 与构建记录 sourceRevision=${packagesRecord.sourceRevision} 不一致（源码已变更但未重新构建/打包）` });
    }
    if (packagesRecord.candidateDigest !== rev.candidateDigest) {
      issues.push({ code: "BUILD_CANDIDATE_DIGEST_MISMATCH", message: `当前源码重算 candidateDigest=${rev.candidateDigest} 与构建记录 candidateDigest=${packagesRecord.candidateDigest ?? "null"} 不一致` });
    }
  }
  const distRecordPath = join(rootAbs, "build/build-record.json");
  if (lstatIfExists(distRecordPath)) {
    try {
      const distRecord = JSON.parse(readFileSync(distRecordPath, "utf8"));
      if (rev && !sourceRevisionConsistent(rev, distRecord.sourceRevision)) {
        issues.push({ code: "BUILD_DIST_SOURCE_MISMATCH", message: `build/build-record.json sourceRevision=${distRecord.sourceRevision} 与当前源码 ${rev.sourceRevision} 不一致` });
      }
      if (packagesRecord && distRecord.sharedContentDigest !== packagesRecord.sharedContentDigest) {
        issues.push({ code: "BUILD_DIST_PACKAGE_MISMATCH", message: `build/build-record.json sharedContentDigest=${distRecord.sharedContentDigest} 与发行包记录 ${packagesRecord.sharedContentDigest} 不一致` });
      }
    } catch {
      issues.push({ code: "BUILD_DIST_RECORD_INVALID", message: "build/build-record.json 无法解析" });
    }
  }

  const hostManifests = {};
  const hostFiles = {};
  for (const [host, rel] of [["codex", CODEX_PKG_REL], ["qoder", QODER_PKG_REL]]) {
    const manifestPath = join(rootAbs, rel, "release/shared-manifest.json");
    let manifest = null;
    if (!lstatIfExists(manifestPath)) {
      issues.push({ code: "PACKAGE_MANIFEST_MISSING", message: `缺少 ${host} 发行包共享清单：${rel}/release/shared-manifest.json` });
      continue;
    }
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch {
      issues.push({ code: "PACKAGE_MANIFEST_INVALID", message: `${host} release/shared-manifest.json 无法解析` });
      continue;
    }
    hostManifests[host] = manifest;
    if (!Array.isArray(manifest.files)) {
      issues.push({ code: "PACKAGE_MANIFEST_INVALID", message: `${host} shared-manifest.json 缺少 files 列表` });
      continue;
    }
    if (rev && !sourceRevisionConsistent(rev, manifest.sourceRevision)) {
      issues.push({ code: "PACKAGE_SOURCE_MISMATCH", message: `${host} 发行包 sourceRevision=${manifest.sourceRevision} 与当前源码 ${rev.sourceRevision} 不一致` });
    }
    if (packagesRecord && manifest.sharedContentDigest !== packagesRecord.sharedContentDigest) {
      issues.push({ code: "PACKAGE_RECORD_DIGEST_MISMATCH", message: `${host} 发行包 sharedContentDigest=${manifest.sharedContentDigest} 与 build/packages/build-record.json=${packagesRecord.sharedContentDigest} 不一致` });
    }
    const recomputed = sharedDigestFromFiles(manifest.files);
    if (recomputed !== manifest.sharedContentDigest) {
      issues.push({ code: "PACKAGE_MANIFEST_DIGEST_MISMATCH", message: `${host} shared-manifest.json 声明摘要 ${manifest.sharedContentDigest} 与清单文件重算 ${recomputed} 不一致` });
    }
    const files = new Map();
    walkPackageFiles(rootAbs, rel, files, issues);
    hostFiles[host] = files;
    const expectedRelPaths = new Set(manifest.files.map((f) => String(f.path)));
    const hostSpecificManifest = host === "codex" ? ".codex-plugin/plugin.json" : ".qoder-plugin/plugin.json";
    let declaredHostOnly = [];
    try { declaredHostOnly = loadAllowlist(rootAbs).hostSpecific?.[host] ?? []; } catch {}
    const validSurfacePaths = new Set([...expectedRelPaths, "release/shared-manifest.json", "release/release-record.json", hostSpecificManifest, ...declaredHostOnly]);
    for (const f of manifest.files) {
      const relFile = String(f.path);
      const actualSha = files.get(relFile);
      if (actualSha === undefined) {
        issues.push({ code: "PACKAGE_FILE_MISSING", message: `${host} 发行包缺少共享清单文件：${relFile}` });
        continue;
      }
      if (actualSha !== f.sha256) {
        issues.push({ code: "PACKAGE_FILE_MODIFIED", message: `${host} 发行包文件内容与清单不一致（可能改动编译产物或包内文件）：${relFile}` });
      }
      if (typeof f.size === "number") {
        const actualSize = readFileSync(join(rootAbs, rel, relFile)).length;
        if (actualSize !== f.size) issues.push({ code: "PACKAGE_FILE_SIZE_MISMATCH", message: `${host} 发行包文件大小与清单不一致：${relFile}` });
      }
    }
    for (const relFile of files.keys()) {
      if (!validSurfacePaths.has(relFile)) {
        issues.push({ code: "PACKAGE_UNEXPECTED_FILE", message: `${host} 发行包存在清单之外的额外文件：${relFile}` });
      }
    }
    const rrPath = join(rootAbs, rel, "release/release-record.json");
    if (!lstatIfExists(rrPath)) {
      issues.push({ code: "RELEASE_RECORD_MISSING", message: `${host} 缺少 release/release-record.json` });
    } else {
      try {
        const rr = JSON.parse(readFileSync(rrPath, "utf8"));
        if (rev && !sourceRevisionConsistent(rev, rr.sourceRevision)) {
          issues.push({ code: "RELEASE_RECORD_SOURCE_MISMATCH", message: `${host} release-record sourceRevision=${rr.sourceRevision} 与当前源码不一致` });
        }
        if (rr.contentManifest?.sha256 !== files.get("release/shared-manifest.json")) {
          issues.push({ code: "RELEASE_RECORD_MANIFEST_MISMATCH", message: `${host} release-record 记录的 shared-manifest 摘要与实际文件不一致` });
        }
        if (rr.contentManifest?.sharedContentDigest !== manifest.sharedContentDigest) {
          issues.push({ code: "RELEASE_RECORD_DIGEST_MISMATCH", message: `${host} release-record 记录的 sharedContentDigest 与共享清单不一致` });
        }
        if (rr.hostManifest?.sha256 !== files.get(hostSpecificManifest)) {
          issues.push({ code: "RELEASE_RECORD_HOST_MANIFEST_MISMATCH", message: `${host} release-record 记录的宿主清单摘要与实际宿主清单不一致` });
        }
        if (rr.mcpManifest?.path && rr.mcpManifest.sha256 !== files.get(String(rr.mcpManifest.path))) {
          issues.push({ code: "RELEASE_RECORD_MCP_MANIFEST_MISMATCH", message: `${host} release-record 记录的 MCP 清单摘要与实际文件不一致` });
        }
      } catch {
        issues.push({ code: "RELEASE_RECORD_INVALID", message: `${host} release/release-record.json 无法解析` });
      }
    }
  }
  if (hostManifests.codex && hostManifests.qoder) {
    if (hostManifests.codex.sharedContentDigest !== hostManifests.qoder.sharedContentDigest) {
      issues.push({ code: "HOST_PACKAGE_DIGEST_MISMATCH", message: `codex 与 qoder 发行包共享摘要不一致（${hostManifests.codex.sharedContentDigest} vs ${hostManifests.qoder.sharedContentDigest}）` });
    }
    const cx = (hostManifests.codex.files ?? []).map((f) => `${f.path}:${f.sha256}`).sort().join("\n");
    const qd = (hostManifests.qoder.files ?? []).map((f) => `${f.path}:${f.sha256}`).sort().join("\n");
    if (cx !== qd) {
      issues.push({ code: "HOST_PACKAGE_FILES_MISMATCH", message: "codex 与 qoder 发行包共享文件清单不一致" });
    }
    let extraHostOnly = [];
    try { const al = loadAllowlist(rootAbs).hostSpecific ?? {}; extraHostOnly = [...(al.codex ?? []), ...(al.qoder ?? [])]; } catch {}
    const hostSpecificSurface = new Set([".codex-plugin/plugin.json", ".qoder-plugin/plugin.json", "release/release-record.json", ...extraHostOnly]);
    if (hostFiles.codex && hostFiles.qoder) {
      for (const [relFile, sha] of hostFiles.codex) {
        if (!hostFiles.qoder.has(relFile)) {
          if (hostSpecificSurface.has(relFile)) continue;
          issues.push({ code: "HOST_PACKAGE_FILE_MISSING", message: `qoder 发行包缺少 codex 包中存在的文件：${relFile}` });
        } else if (hostFiles.qoder.get(relFile) !== sha && !hostSpecificSurface.has(relFile)) {
          issues.push({ code: "HOST_PACKAGE_CONTENT_DIFF", message: `codex 与 qoder 发行包共享文件内容不一致：${relFile}` });
        }
      }
    }
  }
  const zipRel = typeof packagesRecord?.packages?.qoder?.zip === "string" && packagesRecord.packages.qoder.zip
    ? packagesRecord.packages.qoder.zip
    : "build/packages/qoder/sfde-assistant-0.1.0.zip";
  const zipAbs = join(rootAbs, zipRel);
  const zipSt = lstatIfExists(zipAbs);
  if (!zipSt || zipSt.isSymbolicLink() || !zipSt.isFile()) {
    issues.push({ code: "QODER_ZIP_MISSING", message: `缺少 Qoder 发行 ZIP：${zipRel}` });
  } else if (lstatIfExists(join(rootAbs, QODER_PKG_REL))) {
    try {
      const zc = validateZipAgainstPackage(zipAbs, join(rootAbs, QODER_PKG_REL));
      if (!zc.ok) {
        issues.push({ code: "QODER_ZIP_MISMATCH", message: `Qoder ZIP 内容与实际发行包不一致：${(zc.errors ?? []).slice(0, 3).map((e) => `${e.code}:${e.scope}`).join("; ")}` });
      }
    } catch (err) {
      issues.push({ code: "QODER_ZIP_UNVERIFIABLE", message: `Qoder ZIP 无法校验：${err instanceof Error ? err.message : String(err)}` });
    }
  }
  return { ok: issues.length === 0, issues, revision: rev, buildRecord: packagesRecord };
}

function isPlainRecord(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/**
 * PATCH-01：解析并校验正式验收实际执行的共享发行模块（如 tools/lib/verify/stream.mjs）。
 * 调用前强制校验当前源码、构建记录、双宿主发行包实际内容与 Qoder ZIP 一致性；
 * 返回绑定发行包身份与模块内容摘要的 executedModule 绑定对象，供证据写入。
 */
export function resolveVerifiedExecutedModule(root = repoRoot, identity, sharedPath = "tools/lib/verify/stream.mjs", host = "codex") {
  assertCandidateBuildConsistency(root);
  if (!identity || typeof identity !== "object") throw new Error("EXECUTED_MODULE_IDENTITY_MISSING");
  const rootAbs = resolve(root);
  const hostRel = host === "qoder" ? QODER_PKG_REL : CODEX_PKG_REL;
  const otherRel = host === "qoder" ? CODEX_PKG_REL : QODER_PKG_REL;
  const hostManifestPath = join(rootAbs, hostRel, "release/shared-manifest.json");
  const otherManifestPath = join(rootAbs, otherRel, "release/shared-manifest.json");
  if (!lstatIfExists(hostManifestPath) || !lstatIfExists(otherManifestPath)) throw new Error("EXECUTED_MODULE_MANIFEST_MISSING");
  let hostManifest;
  let otherManifest;
  try {
    hostManifest = JSON.parse(readFileSync(hostManifestPath, "utf8"));
    otherManifest = JSON.parse(readFileSync(otherManifestPath, "utf8"));
  } catch {
    throw new Error("EXECUTED_MODULE_MANIFEST_INVALID");
  }
  if (hostManifest.sourceRevision !== identity.sourceRevision || hostManifest.sharedContentDigest !== identity.packageDigest) {
    throw new Error("EXECUTED_MODULE_CANDIDATE_MISMATCH");
  }
  const entry = Array.isArray(hostManifest.files) ? hostManifest.files.find((f) => f && f.path === sharedPath) : null;
  if (!entry || typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(entry.sha256)) throw new Error(`EXECUTED_MODULE_NOT_IN_MANIFEST: ${sharedPath}`);
  const otherEntry = Array.isArray(otherManifest.files) ? otherManifest.files.find((f) => f && f.path === sharedPath) : null;
  if (!otherEntry || otherEntry.sha256 !== entry.sha256) throw new Error(`EXECUTED_MODULE_HOST_MISMATCH: ${sharedPath}`);
  const modulePathAbs = join(rootAbs, hostRel, sharedPath);
  const st = lstatIfExists(modulePathAbs);
  if (!st || st.isSymbolicLink() || !st.isFile()) throw new Error(`EXECUTED_MODULE_MISSING: ${hostRel}/${sharedPath}`);
  const actualSha = sha256Hex(readFileSync(modulePathAbs));
  if (actualSha !== entry.sha256) throw new Error(`EXECUTED_MODULE_CONTENT_MISMATCH: ${sharedPath} actual=${actualSha} manifest=${entry.sha256}`);
  const logicDigest = identity.evaluationLogicDigest ?? (identity.evaluationLogic ? identity.evaluationLogic.digest : null) ?? null;
  return {
    modulePathAbs,
    binding: {
      sharedPath,
      host,
      packageRootRelative: hostRel,
      path: `${hostRel}/${sharedPath}`,
      sha256: actualSha,
      sourceRevision: identity.sourceRevision,
      packageDigest: identity.packageDigest,
      candidateIdentityDigest: identity.identityDigest,
      evaluationLogicDigest: logicDigest,
    },
  };
}

export const STREAM_EXECUTED_MODULE_SHARED_PATH = "tools/lib/verify/stream.mjs";
export const STREAM_EXECUTED_MODULE_HOST = "codex";
export const STREAM_EXECUTED_MODULE_PACKAGE_ROOT = CODEX_PKG_REL;

/**
 * PATCH-01/P06：校验测量证据中的 executedModule（主进程+子进程）绑定是否属于当前冻结候选的验证发行模块。
 * 长流验收任务独立规定权威期望模块（默认 tools/lib/verify/stream.mjs / codex 发行包），不得使用待验证证据自身声明的模块路径
 * 作为期望路径；同包内其他合法模块冒充长流模块必须 FAIL。
 * 缺失/结构不完整→NOT_PROVED；明确不一致（共享模块路径/来源/摘要/候选身份/与当前发行模块不符）→FAIL。
 */
export function verifyExecutedModuleBinding(root = repoRoot, identity, executedModule, opts = {}) {
  const issues = [];
  const fail = (code, message) => issues.push({ code, message, severity: "FAIL" });
  const lack = (code, message) => issues.push({ code, message, severity: "NOT_PROVED" });
  const finish = () => {
    if (issues.some((i) => i.severity === "FAIL")) return { ok: false, status: "FAIL", issues };
    if (issues.length > 0) return { ok: false, status: "NOT_PROVED", issues };
    return { ok: true, status: "PASS", issues: [] };
  };
  const expectedSharedPath = typeof opts?.expectedSharedPath === "string" && opts.expectedSharedPath.trim() ? opts.expectedSharedPath : STREAM_EXECUTED_MODULE_SHARED_PATH;
  const expectedHost = typeof opts?.expectedHost === "string" && ["codex", "qoder"].includes(opts.expectedHost) ? opts.expectedHost : STREAM_EXECUTED_MODULE_HOST;
  const expectedPackageRootRelative = typeof opts?.expectedPackageRootRelative === "string" && opts.expectedPackageRootRelative.trim()
    ? opts.expectedPackageRootRelative
    : (expectedHost === "qoder" ? QODER_PKG_REL : STREAM_EXECUTED_MODULE_PACKAGE_ROOT);
  const expectedPath = `${expectedPackageRootRelative}/${expectedSharedPath}`;
  if (!isPlainRecord(executedModule)) {
    lack("STREAM_EXECUTED_MODULE_BINDING_MISSING", "长流测量证据缺少 executedModule 实际执行模块绑定，无法确认其属于当前冻结候选");
    return finish();
  }
  const em = executedModule;
  const isHex64 = (v) => typeof v === "string" && /^[0-9a-f]{64}$/i.test(v);
  const stampKeys = ["sourceRevision", "packageDigest", "candidateIdentityDigest", "evaluationLogicDigest"];
  if (typeof em.sharedPath !== "string" || !em.sharedPath.trim()) lack("STREAM_EXECUTED_MODULE_SHARED_PATH_MISSING", "executedModule 缺少 sharedPath（发行包共享模块相对路径）");
  if (typeof em.path !== "string" || !em.path.trim()) lack("STREAM_EXECUTED_MODULE_PATH_MISSING", "executedModule 缺少实际执行模块相对路径 path");
  if (typeof em.host !== "string" || !["codex", "qoder"].includes(em.host)) lack("STREAM_EXECUTED_MODULE_HOST_INVALID", `executedModule.host 非法（${String(em.host)}）`);
  if (typeof em.packageRootRelative !== "string" || !em.packageRootRelative.trim()) lack("STREAM_EXECUTED_MODULE_PACKAGE_ROOT_MISSING", "executedModule 缺少 packageRootRelative");
  if (!isHex64(em.sha256)) lack("STREAM_EXECUTED_MODULE_SHA256_INVALID", "executedModule.sha256 缺失或非 64 位十六进制摘要");
  // P06：证据声明的模块路径必须与长流验收任务独立规定的权威期望模块一致（不得由证据自行决定验证哪个模块）
  if (typeof em.sharedPath === "string" && em.sharedPath.trim() && em.sharedPath !== expectedSharedPath) {
    fail("STREAM_EXECUTED_MODULE_UNEXPECTED_SHARED_PATH", `证据声明的执行模块 sharedPath=${em.sharedPath} 与长流验收规定的权威模块 ${expectedSharedPath} 不一致（同包其他合法模块不得冒充长流模块）`);
  }
  if (typeof em.host === "string" && em.host !== expectedHost) {
    fail("STREAM_EXECUTED_MODULE_SOURCE_MISMATCH", `executedModule.host=${em.host} 与长流验收规定的来源宿主 ${expectedHost} 不一致`);
  }
  if (typeof em.packageRootRelative === "string" && em.packageRootRelative.trim() && em.packageRootRelative !== expectedPackageRootRelative) {
    fail("STREAM_EXECUTED_MODULE_SOURCE_MISMATCH", `executedModule.packageRootRelative=${em.packageRootRelative} 与长流验收规定的发行包根 ${expectedPackageRootRelative} 不一致`);
  }
  if (typeof em.path === "string" && em.path.trim() && em.path !== expectedPath) {
    fail("STREAM_EXECUTED_MODULE_PATH_MISMATCH", `executedModule.path=${em.path} 与长流验收权威路径 ${expectedPath} 不一致`);
  }
  const stampExpected = identity && typeof identity === "object"
    ? {
        sourceRevision: identity.sourceRevision,
        packageDigest: identity.packageDigest,
        candidateIdentityDigest: identity.identityDigest,
        evaluationLogicDigest: identity.evaluationLogicDigest ?? (identity.evaluationLogic ? identity.evaluationLogic.digest : undefined),
      }
    : null;
  if (stampExpected) {
    for (const k of stampKeys) {
      const expected = stampExpected[k];
      if (typeof em[k] !== "string" || !em[k]) {
        lack(`STREAM_EXECUTED_MODULE_${k}_MISSING`, `executedModule 缺少候选身份字段 ${k}`);
      } else if (expected !== undefined && em[k] !== expected) {
        fail("STREAM_EXECUTED_MODULE_BINDING_MISMATCH", `executedModule.${k}=${em[k]} 与当前冻结候选 ${expected} 不一致`);
      }
    }
  }
  const child = em.child;
  if (!isPlainRecord(child)) {
    lack("STREAM_EXECUTED_MODULE_CHILD_BINDING_MISSING", "executedModule 缺少异常退出恢复子进程的模块绑定 child");
  } else {
    if (child.sharedPath !== expectedSharedPath) {
      fail("STREAM_EXECUTED_MODULE_CHILD_UNEXPECTED_SHARED_PATH", `子进程声明的执行模块 sharedPath=${String(child.sharedPath)} 与长流验收权威模块 ${expectedSharedPath} 不一致`);
    }
    if (typeof child.path === "string" && child.path !== expectedPath) {
      fail("STREAM_EXECUTED_MODULE_CHILD_MISMATCH", `子进程执行模块 path=${String(child.path)} 与长流验收权威路径 ${expectedPath} 不一致`);
    }
    if (child.host !== expectedHost) fail("STREAM_EXECUTED_MODULE_CHILD_SOURCE_MISMATCH", `子进程 host=${String(child.host)} 与规定来源宿主 ${expectedHost} 不一致`);
    if (typeof child.packageRootRelative === "string" && child.packageRootRelative !== expectedPackageRootRelative) fail("STREAM_EXECUTED_MODULE_CHILD_SOURCE_MISMATCH", `子进程 packageRootRelative=${String(child.packageRootRelative)} 与 ${expectedPackageRootRelative} 不一致`);
    if (child.sharedPath !== em.sharedPath) fail("STREAM_EXECUTED_MODULE_CHILD_MISMATCH", `子进程执行模块 sharedPath=${String(child.sharedPath)} 与主进程 ${String(em.sharedPath)} 不一致`);
    if (child.sha256 !== em.sha256) fail("STREAM_EXECUTED_MODULE_CHILD_MISMATCH", `子进程执行模块 sha256=${String(child.sha256)} 与主进程 ${String(em.sha256)} 不一致`);
    if (typeof child.path !== "string" || child.path !== em.path) fail("STREAM_EXECUTED_MODULE_CHILD_MISMATCH", `子进程执行模块 path=${String(child.path)} 与主进程 ${String(em.path)} 不一致`);
    for (const k of stampKeys) {
      if (typeof child[k] !== "string" || !child[k]) lack(`STREAM_EXECUTED_MODULE_CHILD_${k}_MISSING`, `executedModule.child 缺少候选身份字段 ${k}`);
      else if (em[k] && child[k] !== em[k]) fail("STREAM_EXECUTED_MODULE_CHILD_MISMATCH", `子进程执行模块 ${k} 与主进程不一致`);
    }
  }
  if (identity && typeof identity === "object" && !issues.some((i) => i.severity === "FAIL")) {
    try {
      // P06：始终按长流验收独立规定的权威模块与来源解析当前冻结候选发行包，不使用证据自报路径
      const { binding: expected } = resolveVerifiedExecutedModule(root, identity, expectedSharedPath, expectedHost);
      if (em.path !== expected.path) fail("STREAM_EXECUTED_MODULE_PATH_MISMATCH", `executedModule.path=${String(em.path)} 与冻结候选验证路径 ${expected.path} 不一致`);
      if (isHex64(em.sha256) && em.sha256 !== expected.sha256) fail("STREAM_EXECUTED_MODULE_SHA_MISMATCH", `executedModule.sha256=${em.sha256} 与冻结候选发行模块实际摘要 ${expected.sha256} 不一致（来源不一致或文件已恢复但证据仍绑定旧模块）`);
      if (isPlainRecord(child)) {
        if (typeof child.sha256 === "string" && child.sha256 !== expected.sha256) fail("STREAM_EXECUTED_MODULE_CHILD_SHA_MISMATCH", `子进程 executedModule.sha256=${child.sha256} 与冻结候选发行模块实际摘要 ${expected.sha256} 不一致`);
        if (typeof child.path === "string" && child.path !== expected.path) fail("STREAM_EXECUTED_MODULE_CHILD_MISMATCH", `子进程 path=${child.path} 与冻结候选验证路径 ${expected.path} 不一致`);
      }
      if (typeof em.packageRootRelative === "string" && em.packageRootRelative !== expected.packageRootRelative) fail("STREAM_EXECUTED_MODULE_PATH_MISMATCH", `executedModule.packageRootRelative=${em.packageRootRelative} 与 ${expected.packageRootRelative} 不一致`);
    } catch (err) {
      fail("STREAM_EXECUTED_MODULE_UNVERIFIED", `无法按当前冻结候选验证实际执行模块：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return finish();
}

export function assertCandidateBuildConsistency(root = repoRoot) {
  const res = checkCandidateBuildConsistency(root);
  if (!res.ok) {
    const codes = [...new Set(res.issues.map((i) => i.code))].join(",");
    throw new Error(`BUILD_CONSISTENCY_FAILED: ${codes} — ${res.issues.slice(0, 4).map((i) => i.message).join("；")}`);
  }
  return res;
}

export function computeIdentityDigest(fields) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        sourceRevision: fields.sourceRevision,
        packageDigest: fields.packageDigest,
        evaluationLogicDigest: fields.evaluationLogicDigest ?? null,
        expectedTestNamesSha256: fields.expectedTestNamesSha256 ?? null,
        expectedTestFiles: Array.isArray(fields.expectedTestFiles) ? fields.expectedTestFiles.map(String) : null,
        testManifestVersion: fields.testManifestVersion ?? null,
      }),
    )
    .digest("hex");
}

export function makeCandidateIdentity(extra = {}, root = repoRoot) {
  assertCandidateBuildConsistency(root);
  const build = readBuildManifest(root);
  const evaluationLogic = computeEvaluationLogic(root);
  const base = {
    schemaVersion: 1,
    frozenAt: new Date().toISOString(),
    productVersion: build.productVersion,
    sourceRevision: build.sourceRevision,
    packageDigest: build.packageDigest,
    evaluationLogicDigest: evaluationLogic.digest,
    evaluationLogic,
    testManifestVersion: 1,
    ...extra,
  };
  base.identityDigest = computeIdentityDigest(base);
  return base;
}

export function evidenceIdentityStamp(identity) {
  const logicDigest = identity.evaluationLogicDigest ?? (identity.evaluationLogic ? identity.evaluationLogic.digest : null) ?? null;
  return {
    sourceRevision: identity.sourceRevision,
    packageDigest: identity.packageDigest,
    candidateIdentityDigest: identity.identityDigest,
    evaluationLogicDigest: logicDigest,
    evaluationVersion: identity.evaluationVersion ?? null,
    testMatrixVersion: identity.testMatrixVersion ?? null,
  };
}

export function registerEvidenceManifestEntry(runsDir, category, evidenceFileAbs, runId, identity) {
  const runsReal = resolve(runsDir);
  let manifest = { schemaVersion: 1, entries: {} };
  try {
    const prev = JSON.parse(safeReadFile(runsReal, "evidence-manifest.json").toString("utf8"));
    if (prev && typeof prev === "object" && prev.entries && typeof prev.entries === "object") manifest = prev;
  } catch {}
  const rel = relative(runsReal, resolve(evidenceFileAbs)).split("\\").join("/");
  const bytes = safeReadFile(runsReal, rel);
  const stamp = evidenceIdentityStamp(identity);
  manifest.schemaVersion = 1;
  manifest.candidateIdentityDigest = stamp.candidateIdentityDigest;
  manifest.evaluationLogicDigest = stamp.evaluationLogicDigest;
  manifest.updatedAt = new Date().toISOString();
  manifest.entries[category] = {
    path: rel,
    sha256: sha256Hex(bytes),
    runId: runId ?? null,
    candidateIdentityDigest: stamp.candidateIdentityDigest,
    evaluationLogicDigest: stamp.evaluationLogicDigest,
  };
  safeWriteJson(runsReal, "evidence-manifest.json", manifest);
  return manifest.entries[category];
}

export function writeCandidateIdentity(extra = {}, root = repoRoot) {
  const identity = makeCandidateIdentity(extra, root);
  safeWriteJson(root, CANDIDATE_IDENTITY_REL, identity);
  return identity;
}

export function readCandidateIdentity(root = repoRoot, opts = {}) {
  let rawText;
  try {
    rawText = safeReadFile(root, CANDIDATE_IDENTITY_REL).toString("utf8");
  } catch {
    throw new Error("CANDIDATE_IDENTITY_MISSING");
  }
  const identity = JSON.parse(rawText);
  if (!identity.sourceRevision || !identity.packageDigest) {
    throw new Error("CANDIDATE_IDENTITY_INVALID");
  }
  const recomputed = computeIdentityDigest(identity);
  if (recomputed !== identity.identityDigest) {
    throw new Error(`CANDIDATE_IDENTITY_DIGEST_MISMATCH: candidate-identity.json 内 identityDigest 与身份字段重算不一致（可能存在锚点字段篡改/删键）`);
  }
  if (opts.checkCurrentBuild !== false) {
    const build = readBuildManifest(root);
    if (identity.sourceRevision !== build.sourceRevision || identity.packageDigest !== build.packageDigest) {
      throw new Error(
        `CANDIDATE_MISMATCH: 候选身份与当前构建不一致（identity sourceRevision=${identity.sourceRevision} packageDigest=${identity.packageDigest}; build sourceRevision=${build.sourceRevision} packageDigest=${build.packageDigest}），拒绝把旧版证据标记为当前候选`,
      );
    }
    assertCandidateBuildConsistency(root);
  }
  const expectedLogicDigest = identity.evaluationLogicDigest ?? identity.evaluationLogic?.digest ?? null;
  if (expectedLogicDigest && opts.checkEvaluationLogic !== false) {
    const currentLogic = computeEvaluationLogic(root);
    if (currentLogic.digest !== expectedLogicDigest) {
      throw new Error(
        `EVALUATION_LOGIC_MISMATCH: 当前评测脚本/测试预期/汇总程序/验证源码摘要（${currentLogic.digest}）与冻结候选记录（${expectedLogicDigest}）不一致，拒绝混用判定逻辑`,
      );
    }
  }
  return identity;
}

export function assertRecordBoundToCandidate(record, identity, label = "record") {
  const issues = [];
  if (!record || record.sourceRevision !== identity.sourceRevision) {
    issues.push(
      `${label}: sourceRevision mismatch (expected ${identity.sourceRevision}, got ${record?.sourceRevision ?? "null"})`,
    );
  }
  if (!record || record.packageDigest !== identity.packageDigest) {
    issues.push(
      `${label}: packageDigest mismatch (expected ${identity.packageDigest}, got ${record?.packageDigest ?? "null"})`,
    );
  }
  return { ok: issues.length === 0, issues };
}
