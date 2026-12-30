import { realpathSync } from "node:fs";
import { resolvePackageRootFromModule, resolveInsideRoot } from "../core/paths.ts";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { validateSkillsInPaths } from "./skills.ts";

function usage(): string {
  return [
    "skills-check — Skills 编写规范检查（包内辅助工具）",
    "用法:",
    "  node tools/skills-check.mjs check --path <SKILL.md 或目录> [--path <另一个>] [--existing name1,name2] [--json]",
  ].join("\n");
}

export function main(argv: string[] = process.argv.slice(2)): number {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  if (argv[0] !== "check") {
    process.stdout.write(
      `${JSON.stringify({ ok: false, status: "blocked", issues: [{ code: "INVALID_INPUT", scope: "cli", retry: "never", message: "未知子命令，仅支持 check" }] })}\n`,
    );
    return 3;
  }
  const paths: string[] = [];
  let existingRaw = "";
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === "--path") {
      if (!argv[i + 1]) {
        process.stdout.write(
          `${JSON.stringify({ ok: false, status: "blocked", issues: [{ code: "INVALID_INPUT", scope: "path", retry: "never", message: "--path 缺少值" }] })}\n`,
        );
        return 3;
      }
      paths.push(argv[i + 1]);
      i++;
    } else if (argv[i] === "--existing") {
      existingRaw = argv[i + 1] ?? "";
      i++;
    } else if (argv[i] === "--json") {
      // json output is default
    }
  }
  if (paths.length === 0) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, status: "blocked", issues: [{ code: "INVALID_INPUT", scope: "path", retry: "never", message: "至少需要一个 --path" }] })}\n`,
    );
    return 3;
  }
  let packageRoot: string;
  try {
    packageRoot = resolvePackageRootFromModule(import.meta.url);
  } catch {
    packageRoot = process.cwd();
  }
  const existingNames = new Set(
    existingRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  try {
    const report = validateSkillsInPaths(paths, { existingNames, packageRoot });
    const output = {
      ok: report.ok,
      status: report.ok ? "ok" : "failed",
      contractVersion: 1,
      checkedPaths: paths,
      results: report.results,
      errors: report.errors,
    };
    process.stdout.write(`${JSON.stringify(output)}\n`);
    return report.ok ? 0 : 1;
  } catch {
    process.stdout.write(
      `${JSON.stringify({ ok: false, status: "failed", issues: [{ code: "SKILL_CHECK_FAILED", scope: "skills", retry: "never", message: "Skill 检查执行失败" }] })}\n`,
    );
    return 1;
  }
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
  process.exitCode = main();
}
