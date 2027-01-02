// E03 隔离教学：真实执行入口。默认不启用；必须显式 --enable-isolated-teaching。
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createEndpoint, loadUpstream } from "./endpoint.mjs";
import { createSession } from "./consumer.mjs";
import { runReport } from "./report.mjs";
import { runAsk } from "./ask.mjs";
import { runSelfCheck } from "./self-check.mjs";

const e03Root = dirname(fileURLToPath(import.meta.url));
const defaultPackageRoot = resolve(e03Root, "..", "..", "..");

function usage() {
  return [
    "E03 隔离教学产品（synthetic teaching only）",
    "默认不启用。必须显式写 --enable-isolated-teaching 才能运行报告或问答。",
    "",
    "自检：",
    "  node resources/examples/e03/run.mjs --self-check",
    "",
    "正确分支（报告/问答）：",
    "  node resources/examples/e03/run.mjs --enable-isolated-teaching --consumer report \\",
    "    --upstream resources/examples/e03/input/upstream-v1.json --out /tmp/e03-report.json",
    "  node resources/examples/e03/run.mjs --enable-isolated-teaching --consumer ask \\",
    "    --upstream resources/examples/e03/input/upstream-v1.json --out /tmp/e03-ask.json",
    "",
    "显式故障分支（只供主动触发的公开反例）：",
    "  --fault discard-after-call   调用原端后丢弃返回，按本地回退表重算",
    "  --fault late-cache           调用原端后让迟到旧缓存覆盖返回（需同时给 --cache）",
    "",
    "字段升级：",
    "  --adapter v1                 默认，只接受 schemaVersion 1 的 counts",
    "  --adapter v2                 接受 schemaVersion 2 的 monthlyCounts 并映射为 counts",
    "",
    "缓存与比较：",
    "  --write-cache <path>         把本次成功返回写成可复核缓存（含授权、参数、schema、内容摘要）",
    "  --cache <path>               只复用通过授权、版本、参数、schema、内容摘要和覆盖核验的缓存",
    "  --comparison <path>          使用独立预置的获准比较返回（sourceDigest 必须匹配本次原返回）",
    "",
    "边界：合成身份、合成范围；不连接真实企业系统，不复刻 E02，不登记为正式连接。",
  ].join("\n");
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--self-check") out.selfCheck = true;
    else if (a === "--enable-isolated-teaching") out.enable = true;
    else if (a === "--consumer") out.consumer = argv[++i];
    else if (a === "--upstream") out.upstream = argv[++i];
    else if (a === "--out") out.out = argv[++i];
    else if (a === "--out-html") out.outHtml = argv[++i];
    else if (a === "--fault") out.fault = argv[++i];
    else if (a === "--cache") out.cache = argv[++i];
    else if (a === "--write-cache") out.writeCache = argv[++i];
    else if (a === "--comparison") out.comparison = argv[++i];
    else if (a === "--adapter") out.adapter = argv[++i];
    else if (a === "--trace") out.trace = true;
    else if (a === "--package-root") out.packageRoot = argv[++i];
    else out._.push(a);
  }
  return out;
}

function writeJsonIfOk(path, result) {
  if (!path || !result || result.status !== "ok") return false;
  const { html, ...rest } = result;
  writeFileSync(resolve(path), JSON.stringify(rest, null, 2) + "\n");
  return true;
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.selfCheck) {
    const result = await runSelfCheck({ packageRoot: args.packageRoot ?? defaultPackageRoot, keepTemp: args.trace === true });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  }
  if (!args.enable) {
    process.stdout.write(`${JSON.stringify({ status: "blocked", code: "ISOLATED_TEACHING_NOT_ENABLED", message: "E03 隔离教学默认不启用；请显式写 --enable-isolated-teaching。", usage: usage() }, null, 2)}\n`);
    return 2;
  }
  if (!["report", "ask"].includes(args.consumer)) {
    process.stdout.write(`${JSON.stringify({ status: "blocked", code: "CONSUMER_REQUIRED", message: "请用 --consumer report 或 --consumer ask。", usage: usage() }, null, 2)}\n`);
    return 2;
  }
  if (args.fault && !["discard-after-call", "late-cache"].includes(args.fault)) {
    process.stdout.write(`${JSON.stringify({ status: "blocked", code: "INVALID_FAULT", message: "未知故障分支；只允许 discard-after-call 或 late-cache。", usage: usage() }, null, 2)}\n`);
    return 2;
  }
  if (args.fault === "late-cache" && !args.cache) {
    process.stdout.write(`${JSON.stringify({ status: "blocked", code: "CACHE_REQUIRED", message: "late-cache 故障必须同时提供 --cache。", usage: usage() }, null, 2)}\n`);
    return 2;
  }
  if (args.adapter && !["v1", "v2"].includes(args.adapter)) {
    process.stdout.write(`${JSON.stringify({ status: "blocked", code: "INVALID_ADAPTER", message: "未知适配器；只允许 v1 或 v2。", usage: usage() }, null, 2)}\n`);
    return 2;
  }
  let comparison = null;
  if (args.comparison) {
    try {
      comparison = JSON.parse(readFileSync(resolve(args.comparison), "utf8"));
    } catch (err) {
      process.stdout.write(`${JSON.stringify({ status: "blocked", code: "INVALID_COMPARISON", message: `无法读取比较预置响应：${err.message}`, usage: usage() }, null, 2)}\n`);
      return 2;
    }
  }
  const upstreamPath = resolve(args.upstream ?? resolve(e03Root, "input/upstream-v1.json"));
  const upstream = loadUpstream(upstreamPath);
  const trace = [];
  const endpoint = createEndpoint({ upstream, trace });
  const session = createSession({ endpoint, trace });
  const params = {
    storeCodes: upstream.stores.map((s) => s.storeCode),
    periods: upstream.periods,
    asOf: upstream.asOf,
    purpose: "monthly-summary",
  };
  const opts = {
    fault: args.fault ?? null,
    cachePath: args.cache ? resolve(args.cache) : null,
    writeCachePath: args.writeCache ? resolve(args.writeCache) : null,
    comparison,
    adapter: args.adapter ?? "v1",
  };
  let result;
  if (args.consumer === "report") {
    result = runReport({ session, params, ...opts });
  } else {
    const firstPeriod = upstream.periods[0];
    const lastPeriod = upstream.periods[upstream.periods.length - 1];
    result = runAsk({
      session,
      params,
      question: `${lastPeriod} 比 ${firstPeriod} 净增最多的门店是谁？`,
      ...opts,
    });
  }
  const wrote = writeJsonIfOk(args.out, result);
  if (args.outHtml && result.status === "ok" && result.html) {
    writeFileSync(resolve(args.outHtml), result.html);
  }
  const output = { ...result, written: wrote, trace: args.trace ? trace : undefined };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  return result.status === "ok" ? 0 : 1;
}

const isMain = (() => {
  try {
    if (!process.argv[1]) return false;
    // 与现有 CLI（tools/src/sfde.ts）一致：比较 realpath，兼容 /tmp 别名、符号链接和中文空格路径。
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
