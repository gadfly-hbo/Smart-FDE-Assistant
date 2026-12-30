import { realpathSync } from "node:fs";
import { resolvePackageRootFromModule } from "../core/paths.ts";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { lookupReference, listTopics, LookupError, type ReferenceDepth } from "./lookup.ts";
import { resolveInsideRoot } from "../core/paths.ts";

function usage(): string {
  return [
    "reference-cli — 专业参考专题定位与按需加载（包内辅助工具）",
    "用法:",
    "  node tools/reference-cli.mjs lookup --query <业务问法> --depth <meta|core|topic|full> --json",
    "  node tools/reference-cli.mjs lookup --topic <topicId> --depth <meta|core|topic|full> --json",
    "  node tools/reference-cli.mjs list --json",
  ].join("\n");
}

export function main(argv: string[] = process.argv.slice(2)): number {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const cmd = argv[0];
  const opts: Record<string, string> = {};
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") continue;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const val = argv[i + 1];
      if (val === undefined || val.startsWith("--")) {
        process.stdout.write(
          `${JSON.stringify({ ok: false, status: "blocked", issues: [{ code: "INVALID_INPUT", scope: key, retry: "never", message: `缺少 --${key} 的值` }] })}\n`,
        );
        return 3;
      }
      opts[key] = val;
      i++;
    }
  }
  try {
    const packageRoot = resolvePackageRootFromModule(import.meta.url);
    const refsRoot = resolveInsideRoot(packageRoot, "references", { scope: "references" }).realPath;
    if (cmd === "list") {
      const topics = listTopics(refsRoot);
      process.stdout.write(`${JSON.stringify({ ok: true, operations: ["lookup", "list"], topics, count: topics.length })}\n`);
      return 0;
    }
    if (cmd === "lookup") {
      const depth = (opts.depth ?? "meta") as ReferenceDepth;
      const result = lookupReference({
        refsRoot,
        query: opts.query,
        topicId: opts.topic,
        depth,
      });
      process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
      return 0;
    }
    process.stdout.write(
      `${JSON.stringify({ ok: false, status: "blocked", issues: [{ code: "INVALID_INPUT", scope: "cli", retry: "never", message: "未知子命令，仅支持 lookup 或 list" }] })}\n`,
    );
    return 3;
  } catch (err) {
    if (err instanceof LookupError) {
      const status = err.code === "INVALID_INPUT" || err.code === "INVALID_DEPTH" || err.code === "TOPIC_NOT_FOUND" ? "blocked" : "failed";
      process.stdout.write(
        `${JSON.stringify({ ok: false, status, issues: [{ code: err.code, scope: "references", retry: "never", message: err.message }] })}\n`,
      );
      return status === "blocked" ? 3 : 1;
    }
    process.stdout.write(
      `${JSON.stringify({ ok: false, status: "failed", issues: [{ code: "REFERENCE_INDEX_MISSING", scope: "references", retry: "never", message: "专业参考索引不可用" }] })}\n`,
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
