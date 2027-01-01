import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { errorResponse, runCliRequest } from "./core/contract.ts";
import { ISSUE_CODES, makeIssue } from "./core/errors.ts";
import { resolvePackageRootFromModule } from "./core/paths.ts";
import { createDefaultRegistry } from "./operations/c04-ops.ts";
import { detectHostFromEnv } from "./host/adapter.ts";

function printHelp(): void {
  process.stdout.write(
    [
      "sfde — S-FDE Assistant 统一 CLI",
      "",
      "用法: sfde <组> <操作> --json --input <获准文件或 ->",
      "      sfde --version",
      "",
      "已实现(30项): plugin doctor | verify schema/dataset/compare/regression",
      "  | workspace inspect/init/doctor/backup/migrate/restore | task find/register | artifact find/register",
      "  | object register/find | relation add | revision record | trace show | impact show | handoff prepare/inspect/restore/verify",
      "  | build list/inspect/init/check | reference inspect (需可信宿主绑定与专项批准；普通 CLI 无绑定一律 SCOPE_DENIED)",
      "  ；未实现: reference check/verify (T03, SFDE-07)",
      "退出码: ok=0, failed=1, partial=2, blocked=3",
      "",
    ].join("\n"),
  );
}

class InputBoundaryError extends Error {
  code = "INPUT_SCOPE_DENIED";
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function readInputSource(inputArg: string | null): { text: string; baseDir: string; allowedRoots: string[]; inputPath: string | null } {
  const cwdRaw = resolve(process.cwd());
  const cwdReal = existsSync(cwdRaw) ? realpathSync(cwdRaw) : cwdRaw;
  if (!inputArg || inputArg === "-") {
    const text = readFileSync(0, "utf8");
    return { text, baseDir: cwdReal, allowedRoots: [cwdReal], inputPath: null };
  }
  if (inputArg.includes("\0")) throw new InputBoundaryError("invalid input path");
  const candidateLexical = resolve(cwdRaw, inputArg);
  if (!existsSync(candidateLexical)) {
    let probe = candidateLexical;
    while (!existsSync(probe)) {
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    if (existsSync(probe)) {
      let realProbe = probe;
      try {
        realProbe = realpathSync(probe);
      } catch {
        throw new InputBoundaryError("input path cannot be resolved safely");
      }
      if (!isInside(cwdReal, realProbe)) throw new InputBoundaryError("request file outside approved scope");
    }
    const err = new Error("input file missing");
    (err as Error & { code?: string }).code = "INPUT_MISSING";
    throw err;
  }
  let st;
  try {
    st = lstatSync(candidateLexical);
  } catch {
    throw new InputBoundaryError("input path cannot be inspected");
  }
  let realAbs: string;
  try {
    realAbs = realpathSync(candidateLexical);
  } catch {
    throw new InputBoundaryError("input path cannot be resolved");
  }
  if (!isInside(cwdReal, realAbs)) {
    throw new InputBoundaryError("request file real target outside approved scope");
  }
  // Reject special files and read only after boundary verification.
  let realSt;
  try {
    realSt = statSync(realAbs);
  } catch {
    throw new InputBoundaryError("input file cannot be inspected");
  }
  if (!realSt.isFile()) {
    const err = new Error("input is not a regular file");
    (err as Error & { code?: string }).code = "INPUT_INVALID";
    throw err;
  }
  void st;
  const text = readFileSync(realAbs, "utf8");
  return { text, baseDir: dirname(realAbs), allowedRoots: [cwdReal], inputPath: realAbs };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  if (argv.includes("--version") || argv.includes("-V")) {
    process.stdout.write("0.1.0\n");
    return 0;
  }
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    printHelp();
    return 0;
  }
  let inputArg: string | null = null;
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--input") {
      inputArg = argv[i + 1] ?? null;
      if (inputArg === null) {
        const resp = errorResponse(null, "cli.usage", "blocked", [
          makeIssue(ISSUE_CODES.INVALID_INPUT, "cli", "never", "--input 需要文件路径或 -"),
        ]);
        process.stdout.write(`${JSON.stringify(resp)}\n`);
        return 3;
      }
      i++;
    } else if (arg.startsWith("--input=")) {
      inputArg = arg.slice("--input=".length);
    } else if (arg === "--json") {
      // json is the only structured output mode; single JSON document on stdout
    } else if (arg.startsWith("--")) {
      const resp = errorResponse(null, "cli.usage", "blocked", [
        makeIssue(ISSUE_CODES.INVALID_INPUT, "cli", "never", `未知选项 ${arg.slice(0, 40)}`),
      ]);
      process.stdout.write(`${JSON.stringify(resp)}\n`);
      return 3;
    } else {
      positional.push(arg);
    }
  }
  const [group, action] = positional;
  const operationLabel = group && action ? `${group}.${action}` : "cli.usage";
  let packageRoot: string;
  try {
    packageRoot = resolvePackageRootFromModule(import.meta.url);
  } catch {
    const resp = errorResponse(null, operationLabel, "failed", [
      makeIssue(ISSUE_CODES.PACKAGE_INVALID, "package-root", "never", "无法定位安装包根目录，拒绝使用当前工作目录替代"),
    ]);
    process.stdout.write(`${JSON.stringify(resp)}\n`);
    return 1;
  }
  let source: { text: string; baseDir: string; allowedRoots: string[]; inputPath: string | null };
  try {
    source = readInputSource(inputArg);
  } catch (err) {
    const boundary = err instanceof InputBoundaryError || (err as { code?: string })?.code === "INPUT_SCOPE_DENIED";
    const resp = errorResponse(null, operationLabel, "blocked", [
      makeIssue(
        boundary ? ISSUE_CODES.SCOPE_DENIED : ISSUE_CODES.INVALID_INPUT,
        boundary ? "input" : "stdin",
        "never",
        boundary ? "请求文件不在当前获准输入范围内，已拒绝访问" : "无法读取 --input 指定的获准文件或标准输入",
      ),
    ]);
    process.stdout.write(`${JSON.stringify(resp)}\n`);
    return 3;
  }
  let registry;
  try {
    registry = createDefaultRegistry(packageRoot);
  } catch {
    const resp = errorResponse(null, operationLabel, "failed", [
      makeIssue(ISSUE_CODES.PACKAGE_INVALID, "schemas", "never", "包内 Schema 或操作注册缺失/重复，无法启动 CLI"),
    ]);
    process.stdout.write(`${JSON.stringify(resp)}\n`);
    return 1;
  }
  const outcome = await runCliRequest({
    registry,
    argv: positional,
    rawInput: source.text,
    packageRoot,
    hostContext: {
      baseDir: source.baseDir,
      allowedRoots: source.allowedRoots,
      inputPath: source.inputPath,
      hostTarget: detectHostFromEnv(),
      hostLoaded: false,
    },
  });
  process.stdout.write(`${outcome.stdout}\n`);
  return outcome.exitCode;
}

function isMainEntry(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  main().then((code) => {
    process.exitCode = code;
  });
}
