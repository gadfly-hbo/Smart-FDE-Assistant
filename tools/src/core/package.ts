import { existsSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { listFilesRecursive, sha256File, sha256Hex, toPosix } from "./digest.ts";
import { validateSchema } from "./json-schema.ts";
import { PathBoundaryError, ResourceError, resolveInsideRoot } from "./paths.ts";
import type { JsonSchema } from "./types.ts";

export interface ManifestFile {
  path: string;
  purpose: string;
  spec: string;
  version: string;
  sha256: string;
  size: number;
}

export interface SharedManifest {
  schemaVersion: 1;
  productVersion: string;
  sourceRevision: string;
  contractVersion: number;
  sharedContentDigest: string;
  files: ManifestFile[];
}

export interface ReleaseRecord {
  productVersion: string;
  sourceRevision: string;
  contractVersion: number;
  hostTarget: "codex" | "qoder";
  runtimeRequirements: { node: string; entry: string };
  schemaRead: number;
  schemaWrite: number;
  contentManifest: { path: string; sha256: string; sharedContentDigest: string };
  hostManifest: { path: string; sha256: string };
  mcpManifest?: { path: string; sha256: string };
  adapterSection: string;
  capabilitiesRef: string;
}

export interface PackageIntegrityResult {
  ok: boolean;
  errors: Array<{ code: string; path?: string; message: string }>;
  layout: "installed-package" | "source-tree" | "invalid";
  releaseRecord: ReleaseRecord | null;
  sharedManifest: SharedManifest | null;
  hostTarget: string | null;
  sharedContentDigest: string | null;
  filesChecked: number;
  packageDigest: string | null;
  productVersion: string | null;
  runtimeRequirement: string | null;
  entry: string | null;
}

export function computeSharedDigestFromEntries(files: ManifestFile[]): string {
  return sha256Hex(
    [...files]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((f) => `${f.path}\0${f.sha256}\n`)
      .join(""),
  );
}

function readJsonInside(root: string, rel: string): unknown {
  const res = resolveInsideRoot(root, rel, { scope: rel.split("/").pop() ?? "resource" });
  return JSON.parse(readFileSync(res.realPath, "utf8"));
}

export function verifyPackage(root: string): PackageIntegrityResult {
  const errors: Array<{ code: string; path?: string; message: string }> = [];
  const releaseRel = "release/release-record.json";
  const manifestRel = "release/shared-manifest.json";
  const releaseRecordPath = join(root, releaseRel);
  if (!existsSync(releaseRecordPath)) {
    return {
      ok: false,
      errors: [{ code: "PACKAGE_INVALID", path: releaseRel, message: "缺少发布记录 release/release-record.json" }],
      layout: "invalid",
      releaseRecord: null,
      sharedManifest: null,
      hostTarget: null,
      sharedContentDigest: null,
      filesChecked: 0,
      packageDigest: null,
      productVersion: null,
      runtimeRequirement: null,
      entry: null,
    };
  }
  let schema: JsonSchema;
  try {
    schema = readJsonInside(root, "schemas/v1/release-record.schema.json") as JsonSchema;
  } catch {
    errors.push({ code: "PACKAGE_INVALID", path: "schemas/v1/release-record.schema.json", message: "缺少发布记录 Schema" });
    schema = { type: "object" };
  }
  let releaseRecord: ReleaseRecord | null = null;
  try {
    const parsed = readJsonInside(root, releaseRel);
    const check = validateSchema(schema, parsed);
    if (!check.valid) {
      for (const e of check.errors.slice(0, 8)) {
        errors.push({ code: "PACKAGE_INVALID", path: releaseRel, message: `${e.path} ${e.keyword}: ${e.message}` });
      }
    } else {
      releaseRecord = parsed as ReleaseRecord;
    }
  } catch {
    errors.push({ code: "PACKAGE_INVALID", path: releaseRel, message: "发布记录损坏或包含越界符号链接" });
  }
  if (!releaseRecord) {
    return {
      ok: false,
      errors,
      layout: "invalid",
      releaseRecord: null,
      sharedManifest: null,
      hostTarget: null,
      sharedContentDigest: null,
      filesChecked: 0,
      packageDigest: null,
      productVersion: null,
      runtimeRequirement: null,
      entry: null,
    };
  }
  let sharedManifest: SharedManifest | null = null;
  let manifestBytes: string | null = null;
  try {
    const manifestRes = resolveInsideRoot(root, releaseRecord.contentManifest.path, { scope: "shared-manifest" });
    manifestBytes = readFileSync(manifestRes.realPath, "utf8");
    const parsed = JSON.parse(manifestBytes) as SharedManifest;
    const manifestSchema = readJsonInside(root, "schemas/v1/shared-manifest.schema.json") as JsonSchema;
    const check = validateSchema(manifestSchema, parsed);
    if (!check.valid) {
      for (const e of check.errors.slice(0, 8)) {
        errors.push({ code: "PACKAGE_INVALID", path: manifestRel, message: `${e.path} ${e.keyword}: ${e.message}` });
      }
    } else {
      sharedManifest = parsed;
    }
    if (sha256Hex(manifestBytes) !== releaseRecord.contentManifest.sha256) {
      errors.push({ code: "DIGEST_MISMATCH", path: manifestRel, message: "共享内容清单摘要与发布记录不一致" });
    }
    if (parsed.sharedContentDigest !== releaseRecord.contentManifest.sharedContentDigest) {
      errors.push({ code: "DIGEST_MISMATCH", path: manifestRel, message: "sharedContentDigest 与发布记录不一致" });
    }
    if (parsed.sourceRevision !== releaseRecord.sourceRevision) {
      errors.push({ code: "DIGEST_MISMATCH", path: manifestRel, message: "sourceRevision 与发布记录不一致" });
    }
    if (parsed.productVersion !== releaseRecord.productVersion) {
      errors.push({ code: "DIGEST_MISMATCH", path: manifestRel, message: "productVersion 与发布记录不一致" });
    }
  } catch {
    errors.push({ code: "PACKAGE_INVALID", path: manifestRel, message: "共享内容清单缺失、损坏或越界" });
  }
  let filesChecked = 0;
  if (sharedManifest) {
    const listedPaths = new Set<string>();
    for (const entry of sharedManifest.files) {
      listedPaths.add(entry.path);
      filesChecked += 1;
      try {
        const res = resolveInsideRoot(root, entry.path, { scope: entry.path.split("/").pop() ?? "resource" });
        const actualHash = sha256File(res.realPath);
        const actualSize = statSync(res.realPath).size;
        if (actualHash !== entry.sha256) {
          errors.push({
            code: "DIGEST_MISMATCH",
            path: entry.path,
            message: `共享文件摘要不符（期望 ${entry.sha256.slice(0, 12)}…，实际 ${actualHash.slice(0, 12)}…）`,
          });
        }
        if (actualSize !== entry.size) {
          errors.push({ code: "SIZE_MISMATCH", path: entry.path, message: "共享文件大小与清单不符" });
        }
      } catch (err) {
        if (err instanceof PathBoundaryError) {
          errors.push({ code: "PATH_BOUNDARY_DENIED", path: entry.path, message: err.issue.message });
        } else {
          errors.push({ code: "MISSING_FILE", path: entry.path, message: "共享清单列出的文件缺失或不可读" });
        }
      }
    }
    const computedDigest = computeSharedDigestFromEntries(sharedManifest.files);
    if (computedDigest !== sharedManifest.sharedContentDigest) {
      errors.push({
        code: "DIGEST_MISMATCH",
        path: manifestRel,
        message: "共享内容总摘要与文件清单不一致（清单可能过期或被改动）",
      });
    }
    // Host manifest and adapter section
    try {
      const hostRes = resolveInsideRoot(root, releaseRecord.hostManifest.path, { scope: "host-manifest" });
      const hostHash = sha256File(hostRes.realPath);
      if (hostHash !== releaseRecord.hostManifest.sha256) {
        errors.push({ code: "DIGEST_MISMATCH", path: releaseRecord.hostManifest.path, message: "宿主清单摘要与发布记录不符" });
      }
      const hostJson = JSON.parse(readFileSync(hostRes.realPath, "utf8")) as { name?: string; version?: string; skills?: string };
      if (hostJson.version && hostJson.version !== releaseRecord.productVersion) {
        errors.push({ code: "PACKAGE_INVALID", path: releaseRecord.hostManifest.path, message: "宿主清单版本与发布记录不一致" });
      }
      if (hostJson.name !== "sfde-assistant") {
        errors.push({ code: "PACKAGE_INVALID", path: releaseRecord.hostManifest.path, message: "宿主清单名称必须为 sfde-assistant" });
      }
    } catch (err) {
      if (err instanceof PathBoundaryError) {
        errors.push({ code: "PATH_BOUNDARY_DENIED", path: releaseRecord.hostManifest.path, message: err.issue.message });
      } else {
        errors.push({ code: "PACKAGE_INVALID", path: releaseRecord.hostManifest.path, message: "宿主清单缺失或损坏" });
      }
    }
    try {
      const adapterRes = resolveInsideRoot(root, releaseRecord.adapterSection, { scope: "adapter-section" });
      const adapter = JSON.parse(readFileSync(adapterRes.realPath, "utf8")) as { hostTarget?: string };
      if (adapter.hostTarget !== releaseRecord.hostTarget) {
        errors.push({ code: "PACKAGE_INVALID", path: releaseRecord.adapterSection, message: "适配说明 hostTarget 与发布记录不符" });
      }
    } catch {
      errors.push({ code: "PACKAGE_INVALID", path: releaseRecord.adapterSection, message: "宿主适配说明缺失或损坏" });
    }
    try {
      const capRes = resolveInsideRoot(root, releaseRecord.capabilitiesRef, { scope: "capabilities" });
      const cap = JSON.parse(readFileSync(capRes.realPath, "utf8")) as unknown;
      const capSchema = readJsonInside(root, "schemas/v1/capabilities.schema.json") as JsonSchema;
      const check = validateSchema(capSchema, cap);
      if (!check.valid) {
        errors.push({ code: "PACKAGE_INVALID", path: releaseRecord.capabilitiesRef, message: "能力声明结构无效或操作数不是 32 项" });
      }
    } catch {
      errors.push({ code: "PACKAGE_INVALID", path: releaseRecord.capabilitiesRef, message: "能力声明缺失或损坏" });
    }
    try {
      resolveInsideRoot(root, releaseRecord.runtimeRequirements.entry, { scope: "runtime-entry" });
    } catch (err) {
      if (err instanceof PathBoundaryError) {
        errors.push({ code: "PATH_BOUNDARY_DENIED", path: releaseRecord.runtimeRequirements.entry, message: err.issue.message });
      } else {
        errors.push({ code: "PACKAGE_INVALID", path: releaseRecord.runtimeRequirements.entry, message: "运行入口缺失" });
      }
    }
    // Allowed-list check: no undeclared files in package
    const allowedUnlisted = new Set([
      "release/release-record.json",
      "release/shared-manifest.json",
      releaseRecord.hostManifest.path,
      releaseRecord.adapterSection,
    ]);
    if (releaseRecord.mcpManifest?.path) {
      allowedUnlisted.add(releaseRecord.mcpManifest.path);
      try {
        const mcpRes = resolveInsideRoot(root, releaseRecord.mcpManifest.path, { scope: "mcp-manifest" });
        if (sha256File(mcpRes.realPath) !== releaseRecord.mcpManifest.sha256) {
          errors.push({ code: "DIGEST_MISMATCH", path: releaseRecord.mcpManifest.path, message: "MCP 清单摘要与发布记录不符" });
        }
      } catch (err) {
        errors.push({ code: "PACKAGE_INVALID", path: releaseRecord.mcpManifest.path, message: err instanceof Error ? err.message : "MCP 清单缺失或越界" });
      }
    }
    const allFiles = listFilesRecursive(root);
    for (const f of allFiles) {
      if (listedPaths.has(f) || allowedUnlisted.has(f)) continue;
      errors.push({ code: "UNLISTED_FILE", path: f, message: "包含未在共享清单或适配差异中声明的文件" });
    }
  }
  let entry: string | null = releaseRecord.runtimeRequirements.entry;
  if (entry && !existsSync(join(root, entry))) entry = releaseRecord.runtimeRequirements.entry;
  const packageDigest = sharedManifest ? sharedManifest.sharedContentDigest : null;
  return {
    ok: errors.length === 0,
    errors,
    layout: "installed-package",
    releaseRecord,
    sharedManifest,
    hostTarget: releaseRecord.hostTarget,
    sharedContentDigest: packageDigest,
    filesChecked,
    packageDigest,
    productVersion: releaseRecord.productVersion,
    runtimeRequirement: releaseRecord.runtimeRequirements.node,
    entry: releaseRecord.runtimeRequirements.entry,
  };
}

export function parseNodeVersion(v: string): [number, number, number] {
  const m = v.replace(/^v/, "").split(".").map((x) => parseInt(x, 10));
  return [m[0] || 0, m[1] || 0, m[2] || 0];
}

export function compareVersions(a: string, b: string): number {
  const pa = parseNodeVersion(a);
  const pb = parseNodeVersion(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

export function satisfiesNodeRequirement(actual: string, requirement: string): boolean {
  const m = /^(>=|<=|>|<|=)?\s*v?(\d+\.\d+\.\d+)$/.exec(requirement.trim());
  if (!m) {
    return requirement.trim() === "*";
  }
  const op = m[1] ?? ">=";
  const cmp = compareVersions(actual, m[2]);
  if (op === ">=") return cmp >= 0;
  if (op === "<=") return cmp <= 0;
  if (op === ">") return cmp > 0;
  if (op === "<") return cmp < 0;
  return cmp === 0;
}

export function safeRelativeLabel(root: string, abs: string): string {
  return toPosix(relative(root, abs));
}
