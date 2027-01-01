import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyPackage } from "../tools/src/core/package.ts";
import { validateReferences } from "../tools/src/references/validate.ts";
import { validateSkillsInPaths } from "../tools/src/references/skills.ts";
import { listFiles, readJson, sha256File, toPosix, writeJson } from "./lib/fsutil.mjs";
import { loadAllowlist, validatePackageAllowlist, validateZipAgainstPackage } from "./lib/allowlist.mjs";
import { PRACTICE_SOURCES } from "./lib/references-build.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

function scanPackageTexts(packageRoot, findings) {
  const scanDirs = ["references", "skills", "resources", "adapters", "release", "schemas"];
  const files = [];
  for (const d of scanDirs) {
    const abs = join(packageRoot, d);
    if (!existsSync(abs)) continue;
    for (const f of listFiles(abs)) {
      if (/\.(md|json|txt|csv)$/i.test(f)) files.push(`${d}/${f}`);
    }
  }
  for (const rel of files) {
    const text = readFileSync(join(packageRoot, rel), "utf8");
    for (const marker of findings.extraMarkers) {
      if (text.includes(marker)) {
        findings.errors.push({
          code: "POLLUTION_PRIVATE_MARKER",
          scope: rel,
          message: `包含额外禁止标记 ${marker}`,
        });
      }
    }
  }
  return files.length;
}

export function checkPackage(packageDir, opts = {}) {
  const root = opts.repoRoot ?? repoRoot;
  const profile = opts.profile ?? "minimal";
  const extraMarkers = opts.extraForbiddenMarkers ?? [];
  const integrity = verifyPackage(packageDir);
  const errors = integrity.errors.map((e) => ({ code: e.code, scope: e.path ?? "package", message: e.message }));
  const warnings = [];
  let allowlistReport = null;
  try {
    const allowlist = loadAllowlist(root);
    allowlistReport = validatePackageAllowlist(packageDir, allowlist, {
      profile,
      hostTarget: opts.hostTarget ?? integrity.hostTarget ?? undefined,
    });
    for (const e of allowlistReport.errors) errors.push({ code: e.code, scope: e.scope, message: e.message });
  } catch (err) {
    errors.push({ code: "ALLOWLIST_MISSING", scope: "distribution/allowlist.json", message: err instanceof Error ? err.message : "允许清单不可用" });
  }
  let refs = null;
  let skills = null;
  let authoritativeOk = true;
  const authoritativeSources = [
    { sourceId: "fde-methodology-v2", file: join(root, "docs", "FDE方法论-V2.0定稿-需求驱动的领域资产建设与智能应用交付.md") },
    { sourceId: "sfde-handbook-v2", file: join(root, "docs", "SFDE专属工作手册-V2.0定稿-从用户需求到智能应用交付.md") },
    ...PRACTICE_SOURCES.map((s) => ({ sourceId: s.sourceId, file: join(root, s.repoRel) })),
  ].filter((s) => existsSync(s.file));
  if (!opts.skipReferences) {
    refs = validateReferences({
      packageRoot: packageDir,
      authoritativeSources,
      profile,
      extraForbiddenMarkers: extraMarkers,
    });
    for (const e of refs.errors) errors.push({ code: e.code, scope: e.scope, message: e.message });
    for (const w of refs.warnings) warnings.push({ code: w.code, scope: w.scope, message: w.message });
    if (authoritativeSources.length !== 2 + PRACTICE_SOURCES.length) {
      authoritativeOk = false;
      warnings.push({ code: "AUTHORITATIVE_SOURCE_UNAVAILABLE", scope: "docs", message: "仓库权威定稿或实践来源不全，跳过原件新鲜度对照" });
    }
  }
  if (!opts.skipSkills) {
    const skillsRoot = join(packageDir, "skills");
    if (existsSync(skillsRoot)) {
      skills = validateSkillsInPaths([skillsRoot], { packageRoot: packageDir, extraForbiddenMarkers: extraMarkers });
      for (const e of skills.errors) errors.push({ code: e.code, scope: e.scope, message: e.message });
    }
  }
  const markerFinding = { extraMarkers, errors };
  const textFilesScanned = scanPackageTexts(packageDir, markerFinding);
  if (profile === "full") {
    const devSkill = join(packageDir, "skills", "sfde-dev-test");
    if (existsSync(devSkill)) {
      errors.push({ code: "DEV_TEST_CARRIER_IN_FULL_PACKAGE", scope: "skills/sfde-dev-test", message: "完整包不得包含开发测试载体 Skill" });
    }
  }
  // Capabilities 32 ops check
  let capabilities = null;
  try {
    capabilities = readJson(join(packageDir, "release", "capabilities.json"));
    const implemented = capabilities.operations.filter((o) => o.status === "implemented").map((o) => o.operation);
    const expectedImplemented = ["plugin.doctor", "verify.compare", "verify.dataset", "verify.regression", "verify.schema"];
    const uniqueOps = new Set(capabilities.operations.map((o) => o.operation));
    if (capabilities.operations.length !== 32 || uniqueOps.size !== 32) {
      errors.push({ code: "CAPABILITY_INVALID", scope: "release/capabilities.json", message: "操作声明必须为 32 项且无重复" });
    }
    for (const op of expectedImplemented) {
      if (!implemented.includes(op)) {
        errors.push({ code: "CAPABILITY_INVALID", scope: "release/capabilities.json", message: `缺少已实现操作 ${op}` });
      }
    }
  } catch {
    errors.push({ code: "CAPABILITY_INVALID", scope: "release/capabilities.json", message: "能力声明缺失或损坏" });
  }
  const report = {
    packageDir: toPosix(relative(root, packageDir)),
    profile,
    ok: errors.length === 0 && integrity.ok,
    hostTarget: integrity.hostTarget,
    productVersion: integrity.productVersion,
    sourceRevision: integrity.releaseRecord?.sourceRevision ?? null,
    packageDigest: integrity.sharedContentDigest,
    sharedManifestDigest: integrity.sharedManifest?.sharedContentDigest ?? null,
    filesChecked: integrity.filesChecked,
    textFilesScanned,
    references: refs ? { ok: refs.ok, stats: refs.stats, revision: refs.revision, errorCount: refs.errors.length } : null,
    skills: skills ? { ok: skills.ok, count: skills.results.length, errorCount: skills.errors.length } : null,
    capabilitiesCount: capabilities?.operations?.length ?? 0,
    allowlist: allowlistReport ? { ok: allowlistReport.ok, expectedCount: allowlistReport.expectedCount, host: allowlistReport.host } : null,
    errors,
    warnings,
  };
  return report;
}

export function checkAllPackages(opts = {}) {
  const root = opts.repoRoot ?? repoRoot;
  const codexDir = opts.codexDir ?? join(root, "build", "packages", "codex", "marketplace", "plugins", "sfde-assistant");
  const qoderDir = opts.qoderDir ?? join(root, "build", "packages", "qoder", "plugin", "sfde-assistant");
  const codexReport = checkPackage(codexDir, opts);
  const qoderReport = checkPackage(qoderDir, opts);
  let diffOk = true;
  const diffErrors = [];
  if (existsSync(codexDir) && existsSync(qoderDir)) {
    const codexFiles = listFiles(codexDir);
    const qoderFiles = listFiles(qoderDir);
    const all = [...new Set([...codexFiles, ...qoderFiles])].sort();
    const sharedAllowlist = loadAllowlist(root);
    const codexOnlyAllowed = new Set(sharedAllowlist.hostSpecific.codex ?? [".codex-plugin/plugin.json"]);
    const qoderOnlyAllowed = new Set(sharedAllowlist.hostSpecific.qoder ?? [".qoder-plugin/plugin.json"]);
    const bothAllowedDiffer = new Set(["release/release-record.json"]);
    for (const rel of all) {
      const inC = codexFiles.includes(rel);
      const inQ = qoderFiles.includes(rel);
      if (!inC && qoderOnlyAllowed.has(rel)) continue;
      if (!inQ && codexOnlyAllowed.has(rel)) continue;
      if (!inC || !inQ) {
        diffOk = false;
        diffErrors.push(`文件仅存在于一侧: ${rel}`);
        continue;
      }
      if (bothAllowedDiffer.has(rel)) continue;
      if (sha256File(join(codexDir, rel)) !== sha256File(join(qoderDir, rel))) {
        diffOk = false;
        diffErrors.push(`共享文件两侧摘要不一致: ${rel}`);
      }
    }
  } else {
    diffOk = false;
    diffErrors.push("缺少待检查的双宿主包目录");
  }
  let zipCheck = null;
  const zipPath = opts.zipPath ?? join(root, "build/packages/qoder/sfde-assistant-0.1.0.zip");
  if (existsSync(zipPath)) {
    zipCheck = validateZipAgainstPackage(zipPath, qoderDir, loadAllowlist(root));
    if (!zipCheck.ok) {
      diffOk = false;
      for (const e of zipCheck.errors) diffErrors.push(`ZIP ${e.code}: ${e.scope} ${e.message}`);
    }
  } else if (opts.requireZip) {
    diffOk = false;
    diffErrors.push("缺少 Qoder ZIP 包");
  }
  const ok = codexReport.ok && qoderReport.ok && diffOk;
  return {
    ok,
    profile: opts.profile ?? "minimal",
    codex: codexReport,
    qoder: qoderReport,
    crossPackage: { ok: diffOk, errors: diffErrors, zip: zipCheck },
    checkedAt: new Date().toISOString(),
  };
}

function parseArgs(argv) {
  const opts = {};
  let single = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--package") {
      single = argv[++i];
    } else if (a === "--profile") {
      opts.profile = argv[++i];
    } else if (a === "--extra-forbidden-marker") {
      (opts.extraForbiddenMarkers ??= []).push(argv[++i]);
    } else if (a === "--json") {
      // always json
    }
  }
  return { opts, single };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const { opts, single } = parseArgs(process.argv.slice(2));
  const report = single ? checkPackage(resolve(single), opts) : checkAllPackages(opts);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.ok) process.exitCode = 1;
}
