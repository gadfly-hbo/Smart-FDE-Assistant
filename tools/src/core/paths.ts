import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { makeIssue, ISSUE_CODES } from "./errors.ts";
import { toPosix } from "./digest.ts";

export class PathBoundaryError extends Error {
  issue: { code: string; scope: string; retry: "never" | "after_check" | "safe"; message: string };
  constructor(scope: string, message: string) {
    super(message);
    this.name = "PathBoundaryError";
    this.issue = makeIssue(ISSUE_CODES.SCOPE_DENIED, scope, "never", message);
  }
}

export class ResourceError extends Error {
  code: string;
  scope: string;
  constructor(code: string, scope: string, message: string) {
    super(message);
    this.name = "ResourceError";
    this.code = code;
    this.scope = scope;
  }
}

export function isPathInside(rootReal: string, targetReal: string): boolean {
  const rel = relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function resolvePackageRootFrom(startFilePath: string): string {
  let cur = dirname(resolve(startFilePath));
  for (let i = 0; i < 8; i++) {
    const releaseRecord = join(cur, "release", "release-record.json");
    if (existsSync(releaseRecord)) return cur;
    const pkg = join(cur, "package.json");
    if (existsSync(pkg)) {
      try {
        const parsed = JSON.parse(readFileSync(pkg, "utf8")) as { name?: string };
        if (parsed.name === "smart-fde-assistant") return cur;
      } catch {
        // ignore malformed package.json while searching
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  throw new ResourceError(
    ISSUE_CODES.PACKAGE_INVALID,
    "package-root",
    "无法从工具入口定位安装包根目录",
  );
}

export function resolvePackageRootFromModule(metaUrl: string): string {
  return resolvePackageRootFrom(fileURLToPath(metaUrl));
}

export interface ResolvedResource {
  absolutePath: string;
  realPath: string;
  relativePath: string;
}

export function resolveInsideRoot(
  rootDir: string,
  relativePath: string,
  opts: { mustExist?: boolean; scope?: string } = {},
): ResolvedResource {
  const scope = opts.scope ?? "resource";
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    throw new PathBoundaryError(scope, "资源路径为空或类型无效");
  }
  if (relativePath.includes("\0")) {
    throw new PathBoundaryError(scope, "资源路径包含非法字符");
  }
  if (isAbsolute(relativePath) || /^[A-Za-z]:[\\/]/.test(relativePath)) {
    throw new PathBoundaryError(scope, "拒绝访问包根之外的绝对路径");
  }
  if (!existsSync(rootDir)) {
    throw new ResourceError(ISSUE_CODES.PACKAGE_INVALID, scope, "包根目录不存在");
  }
  const rootReal = realpathSync(rootDir);
  const candidate = resolve(rootReal, relativePath);
  if (!isPathInside(rootReal, candidate)) {
    throw new PathBoundaryError(scope, "资源路径越出允许根目录");
  }
  const parts = relative(rootReal, candidate).split(sep).filter(Boolean);
  let walking = rootReal;
  let sawSymlink = false;
  for (const part of parts) {
    walking = join(walking, part);
    if (!existsSync(walking)) break;
    let st;
    try {
      st = lstatSync(walking);
    } catch {
      throw new PathBoundaryError(scope, "无法检查资源路径");
    }
    if (st.isSymbolicLink()) {
      sawSymlink = true;
      let targetReal: string;
      try {
        targetReal = realpathSync(walking);
      } catch {
        throw new PathBoundaryError(scope, "符号链接目标不可用或越界");
      }
      if (!isPathInside(rootReal, targetReal)) {
        throw new PathBoundaryError(scope, "拒绝指向根目录之外的符号链接");
      }
    }
  }
  if (!existsSync(candidate)) {
    if (opts.mustExist === false) {
      return {
        absolutePath: candidate,
        realPath: candidate,
        relativePath: toPosix(relative(rootReal, candidate)),
      };
    }
    throw new ResourceError(ISSUE_CODES.RESOURCE_MISSING, scope, "包内资源缺失");
  }
  const targetReal = realpathSync(candidate);
  if (!isPathInside(rootReal, targetReal)) {
    throw new PathBoundaryError(scope, "资源真实目标越出允许根目录");
  }
  const st = statSync(targetReal);
  if (!st.isFile() && !st.isDirectory()) {
    throw new ResourceError(ISSUE_CODES.RESOURCE_MISSING, scope, "资源类型不受支持");
  }
  if (sawSymlink && !isPathInside(rootReal, targetReal)) {
    throw new PathBoundaryError(scope, "符号链接越界");
  }
  return {
    absolutePath: candidate,
    realPath: targetReal,
    relativePath: toPosix(relative(rootReal, targetReal)),
  };
}

export function readPackageJson<T>(rootDir: string, relativePath: string): T {
  const res = resolveInsideRoot(rootDir, relativePath, { scope: "json-resource" });
  try {
    return JSON.parse(readFileSync(res.realPath, "utf8")) as T;
  } catch {
    throw new ResourceError(ISSUE_CODES.PACKAGE_INVALID, "json-resource", "包内 JSON 资源损坏");
  }
}

export function safeRelLabel(packageRoot: string, abs: string): string {
  try {
    const rootReal = realpathSync(packageRoot);
    const targetReal = existsSync(abs) ? realpathSync(abs) : abs;
    if (isPathInside(rootReal, targetReal)) {
      return toPosix(relative(rootReal, targetReal));
    }
  } catch {
    // fall through to basename only
  }
  return abs.split(/[\\/]/).pop() ?? "resource";
}
