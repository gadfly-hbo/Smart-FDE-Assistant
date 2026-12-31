import { spawnSync } from "node:child_process";
import { unlinkSync } from "node:fs";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lstatIfExists, safeEnsureDir } from "./lib/safe-fs.mjs";
import { build, PRODUCT_VERSION } from "./build.mjs";
import { copyDir, ensureCleanDir, listFiles, readJson, sha256File, sha256Hex, toPosix, writeJson } from "./lib/fsutil.mjs";
import {
  allowedTargetsForProfile,
  assertSafeOutputDir,
  copyAllowedFile,
  loadAllowlist,
  validateDistOutputs,
  validatePackageAllowlist,
  validateZipAgainstPackage,
} from "./lib/allowlist.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

function hostManifest(host) {
  if (host === "codex") {
    return {
      name: "sfde-assistant",
      version: PRODUCT_VERSION,
      description:
        "S-FDE Assistant: professional FDE delivery plugin foundation with on-demand references, T05 verification CLI, and Codex host adapter.",
      author: { name: "Smart FDE Assistant" },
      keywords: ["fde", "sfde", "verification"],
      skills: "./skills/",
    };
  }
  return {
    name: "sfde-assistant",
    displayName: "S-FDE Assistant",
    version: PRODUCT_VERSION,
    description:
      "面向 FDE 的智能工程交付专业插件：按需专业参考、T05 工程验证、原生用户确认的分级授权工作空间 MCP（只读、日常登记与一次性初始化）与 Qoder 宿主适配。",
    author: { name: "Smart FDE Assistant" },
    keywords: ["qoder-plugin", "fde", "sfde", "verification"],
    skills: "./skills/",
    mcpServers: "./.mcp.json",
  };
}

function createPackagePayload(distDir, targetDir, host, allowlist, profile) {
  ensureCleanDir(targetDir);
  // Copy only explicitly allowlisted shared outputs (never wholesale directory copy).
  for (const rel of allowedTargetsForProfile(allowlist, profile)) {
    copyAllowedFile(distDir, rel, targetDir, rel);
  }
  const hostDir = host === "codex" ? ".codex-plugin" : ".qoder-plugin";
  safeEnsureDir(targetDir, hostDir);
  const hostManifestRel = `${hostDir}/plugin.json`;
  writeJson(join(targetDir, hostManifestRel), hostManifest(host), { root: targetDir });
  let mcpManifestRecord = null;
  if (host === "qoder") {
    writeJson(
      join(targetDir, ".mcp.json"),
      {
        mcpServers: {
          "sfde-workspace": {
            type: "stdio",
            protocolVersion: "2025-11-25",
            command: "node",
            args: ["${CLAUDE_PLUGIN_ROOT}/tools/lib/mcp/server.mjs"],
          },
        },
      },
      { root: targetDir },
    );
    mcpManifestRecord = { path: ".mcp.json", sha256: sha256File(join(targetDir, ".mcp.json")) };
  }
  const sharedManifestRel = "release/shared-manifest.json";
  const sharedManifestSha = sha256Hex(readFileSync(join(targetDir, sharedManifestRel)));
  const sharedManifest = readJson(join(targetDir, sharedManifestRel));
  const releaseRecord = {
    productVersion: PRODUCT_VERSION,
    sourceRevision: sharedManifest.sourceRevision,
    contractVersion: 1,
    hostTarget: host,
    runtimeRequirements: { node: ">=24.21.0", entry: "tools/sfde.mjs" },
    schemaRead: 1,
    schemaWrite: 1,
    contentManifest: {
      path: sharedManifestRel,
      sha256: sharedManifestSha,
      sharedContentDigest: sharedManifest.sharedContentDigest,
    },
    hostManifest: {
      path: hostManifestRel,
      sha256: sha256File(join(targetDir, hostManifestRel)),
    },
    ...(mcpManifestRecord ? { mcpManifest: mcpManifestRecord } : {}),
    adapterSection: `adapters/${host}/adapter.json`,
    capabilitiesRef: "release/capabilities.json",
  };
  writeJson(join(targetDir, "release/release-record.json"), releaseRecord, { root: targetDir });
  const pkgCheck = validatePackageAllowlist(targetDir, allowlist, { profile, hostTarget: host });
  if (!pkgCheck.ok) {
    throw new Error(`PACKAGE_ALLOWLIST_INVALID: ${pkgCheck.errors.map((e) => `${e.code}:${e.scope}`).join("; ")}`);
  }
  return { targetDir, hostManifestRel, releaseRecord, sharedManifest };
}

function makeZip(sourceDir, zipPath, boundaryRoot) {
  const zipParent = dirname(zipPath);
  const parentCheck = assertSafeOutputDir(boundaryRoot, zipParent);
  if (!parentCheck.ok) return { ok: false, error: parentCheck.error };
  try {
    safeEnsureDir(boundaryRoot, relative(boundaryRoot, zipParent));
    const existing = lstatIfExists(zipPath);
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isFile()) throw new Error("OUTPUT_SYMLINK_NOT_ALLOWED: zip target");
      unlinkSync(zipPath);
    }
    const res = spawnSync("zip", ["-qr", zipPath, ".", "-x", "*.DS_Store"], {
      cwd: sourceDir,
      encoding: "utf8",
    });
    if (res.status !== 0) {
      return { ok: false, error: (res.stderr || "zip failed").slice(0, 200) };
    }
    const st = lstatIfExists(zipPath);
    if (!st || st.isSymbolicLink() || !st.isFile()) throw new Error("OUTPUT_WRITE_FAILED: zip result not regular file");
    return { ok: true, zipPath, size: readFileSync(zipPath).length };
  } catch (err) {
    return { ok: false, error: String(err.message).slice(0, 200) };
  }
}

function comparePackages(codexDir, qoderDir, allowlist) {
  const codexFiles = listFiles(codexDir);
  const qoderFiles = listFiles(qoderDir);
  const all = [...new Set([...codexFiles, ...qoderFiles])].sort();
  const codexOnlyAllowed = new Set(allowlist.hostSpecific.codex ?? []);
  const qoderOnlyAllowed = new Set(allowlist.hostSpecific.qoder ?? []);
  const bothAllowedDiffer = new Set(allowlist.hostSpecific.both ?? []);
  const sharedFiles = [];
  const hostSpecific = [];
  const unexpectedDiffs = [];
  for (const rel of all) {
    const inC = codexFiles.includes(rel);
    const inQ = qoderFiles.includes(rel);
    if (!inC && qoderOnlyAllowed.has(rel)) {
      hostSpecific.push(rel);
      continue;
    }
    if (!inQ && codexOnlyAllowed.has(rel)) {
      hostSpecific.push(rel);
      continue;
    }
    if (!inC || !inQ) {
      unexpectedDiffs.push({ path: rel, issue: "missing_in_one_host", codex: inC, qoder: inQ });
      continue;
    }
    const shaC = sha256File(join(codexDir, rel));
    const shaQ = sha256File(join(qoderDir, rel));
    if (bothAllowedDiffer.has(rel)) {
      hostSpecific.push(rel);
      continue;
    }
    if (shaC !== shaQ) {
      unexpectedDiffs.push({ path: rel, issue: "shared_content_differs", codexSha: shaC, qoderSha: shaQ });
    } else {
      sharedFiles.push(rel);
    }
  }
  const sharedManifestSame = sha256File(join(codexDir, "release/shared-manifest.json")) === sha256File(join(qoderDir, "release/shared-manifest.json"));
  if (!sharedManifestSame) {
    unexpectedDiffs.push({ path: "release/shared-manifest.json", issue: "shared_manifest_differs" });
  }
  return {
    ok: unexpectedDiffs.length === 0 && sharedManifestSame,
    sharedFileCount: sharedFiles.length,
    sharedFilesDigest: sha256Hex(sharedFiles.map((f) => `${f}:${sha256File(join(codexDir, f))}`).join("\n")),
    hostSpecific,
    unexpectedDiffs,
  };
}

export async function packMinimal(options = {}) {
  const root = options.repoRoot ?? repoRoot;
  let built = options.built;
  if (!built) {
    built = await build({ repoRoot: root });
  }
  const distDir = built.distDir;
  const profile = options.profile ?? "minimal";
  const allowlist = loadAllowlist(root);
  const distValidation = validateDistOutputs(distDir, allowlist, profile);
  if (!distValidation.ok) {
    throw new Error(`DIST_ALLOWLIST_INVALID: ${distValidation.errors.map((e) => `${e.code}:${e.scope}`).join("; ")}`);
  }
  const packagesDir = join(root, "build", "packages");
  const packagesCheck = assertSafeOutputDir(root, packagesDir);
  if (!packagesCheck.ok) throw new Error(packagesCheck.error);
  ensureCleanDir(packagesDir, { root });
  const codexDir = join(packagesDir, "codex", "marketplace", "plugins", "sfde-assistant");
  const codexPack = createPackagePayload(distDir, codexDir, "codex", allowlist, profile);
  // codex marketplace index
  const marketplaceDir = join(packagesDir, "codex", "marketplace");
  writeJson(join(marketplaceDir, ".agents", "plugins", "marketplace.json"), {
    name: "sfde-local",
    interface: { displayName: "S-FDE Assistant 本地验证市场" },
    plugins: [
      {
        name: "sfde-assistant",
        source: { source: "local", path: "./plugins/sfde-assistant" },
        policy: { installation: "AVAILABLE", authentication: "ON_USE" },
        category: "Productivity",
      },
    ],
  }, { root: packagesDir });
  const qoderDir = join(packagesDir, "qoder", "plugin", "sfde-assistant");
  const qoderPack = createPackagePayload(distDir, qoderDir, "qoder", allowlist, profile);
  const qoderZipPath = join(packagesDir, "qoder", `sfde-assistant-${PRODUCT_VERSION}.zip`);
  const qoderZip = makeZip(qoderDir, qoderZipPath, packagesDir);
  if (qoderZip.ok) {
    const zipCheck = validateZipAgainstPackage(qoderZipPath, qoderDir, allowlist);
    if (!zipCheck.ok) {
      throw new Error(`ZIP_ALLOWLIST_INVALID: ${zipCheck.errors.map((e) => `${e.code}:${e.scope}`).join("; ")}`);
    }
  } else {
    throw new Error(`ZIP_CREATE_FAILED: ${qoderZip.error}`);
  }
  // standalone copy for Codex plugin root inspection (same contents)
  const codexStandalone = join(packagesDir, "codex", "plugin", "sfde-assistant");
  ensureCleanDir(codexStandalone, { root: packagesDir });
  copyDir(codexDir, codexStandalone, new Set([".DS_Store"]), { root: packagesDir });

  const diff = comparePackages(codexDir, qoderDir, allowlist);
  writeJson(join(packagesDir, "diff-report.json"), diff, { root: packagesDir });
  const buildRecord = {
    ...built.buildRecord,
    profile,
    packedAt: new Date().toISOString(),
    packages: {
      codex: {
        pluginRoot: toPosix(relative(root, codexDir)),
        marketplaceRoot: toPosix(relative(root, marketplaceDir)),
        hostManifest: codexPack.hostManifestRel,
        releaseRecord: codexPack.releaseRecord,
      },
      qoder: {
        pluginRoot: toPosix(relative(root, qoderDir)),
        zip: toPosix(relative(root, join(packagesDir, "qoder", `sfde-assistant-${PRODUCT_VERSION}.zip`))),
        zipStatus: qoderZip.ok ? { ok: true, size: qoderZip.size } : { ok: false, error: qoderZip.error },
        hostManifest: qoderPack.hostManifestRel,
        releaseRecord: qoderPack.releaseRecord,
      },
    },
    diff,
  };
  writeJson(join(packagesDir, "build-record.json"), buildRecord, { root: packagesDir });
  return { codexDir, qoderDir, marketplaceDir, qoderZip, diff, buildRecord };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  packMinimal()
    .then((res) => {
      process.stdout.write(
        `${JSON.stringify({
          ok: res.diff.ok,
          codexRoot: res.codexDir,
          qoderRoot: res.qoderDir,
          qoderZip: res.qoderZip.ok ? res.qoderZip.zipPath : null,
          diff: res.diff,
          sourceRevision: res.buildRecord.sourceRevision,
          sharedContentDigest: res.buildRecord.sharedContentDigest,
        })}\n`,
      );
      if (!res.diff.ok) process.exit(1);
    })
    .catch((err) => {
      process.stderr.write(`pack failed: ${err.stack || err.message}\n`);
      process.exit(1);
    });
}
