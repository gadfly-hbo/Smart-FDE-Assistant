// B03-2G-2（09B-2）· 包外可独立调用入口（验收侧，不随插件分发）。
// 用法：
//   node tests/b03-2g-2/cli.mjs --raw <08B 原料.json> --rule-version r1 [--as-of YYYY-MM-DD]
//        [--rules-dir <含 r*.json 的目录>] [--rules-file <规则数组.json>] [--constraints <必要语义约束集.json>] --request <req.json> --authorization <auth.json>
//        [--consumer both|report|ask] [--out out.json] [--render-out report.html] [--package-root <包根>] [--question "..."]
// 许可未获准或请求形状无效时不读原料、规则与约束（不泄露；无效请求先于原料 INPUT_UNREADABLE 拒绝）；
// 指定 --constraints 时接同一 pipeline.mjs 的 runC1JointPipeline（联合入口），否则保持原 runC1Pipeline 独立入口；
// --rules-dir（显式或默认）实际读取的每个规则文件及 --constraints 文件纳入冲突预检与提交前保护（含别名/硬链接/软链接），不得被 --out/--render-out 覆盖；
// 只有两端均为 ok 才原子写 --out/--render-out 并退出 0；
// limited/stopped/denied/error 与写入失败均退出 2，不建新文件、既有文件字节不变。输出别名与冲突检查、原子写出复用 09B-1 实现。
import { readdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { ComputeError, validateRequest } from "../b03-2g-1/lab/compute.mjs";
import { authorizationCheck } from "../b03-2g-1/lab/session.mjs";
import { assertNoOutputConflicts, commitOutputsAtomically, loadRenderer, parseArgs, readJsonInput } from "../b03-2g-1/lab/cli.mjs";
import { loadRules } from "../b03-2c/c/local-rules.mjs";
import { PIPELINE_VERSION, runC1JointPipeline, runC1Pipeline } from "./pipeline.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_RULES_DIR = resolve(here, "../b03-2c/c/rules");

export async function runCli(argv, { cwd = process.cwd() } = {}) {
  const args = parseArgs(argv);
  for (const key of ["raw", "rules-dir", "rules-file", "constraints", "rule-version", "as-of", "request", "authorization", "consumer", "out", "render-out", "package-root", "question"]) {
    if (args[key] !== undefined && (typeof args[key] !== "string" || args[key].length === 0)) {
      throw new ComputeError("ARGS_INVALID", `--${key} 必须带非空路径或字符串值`);
    }
  }
  for (const key of ["raw", "request", "authorization", "consumer"]) {
    if (typeof args[key] !== "string") throw new ComputeError("ARGS_INVALID", `缺少 --${key}`);
  }
  if (!["both", "report", "ask"].includes(args.consumer)) throw new ComputeError("ARGS_INVALID", "--consumer 只能是 both、report 或 ask");
  if (typeof args["render-out"] === "string" && args.consumer === "ask") {
    throw new ComputeError("ARGS_INVALID", "--render-out 不适用于 --consumer ask");
  }
  if (typeof args["rules-dir"] === "string" && typeof args["rules-file"] === "string") {
    throw new ComputeError("ARGS_INVALID", "--rules-dir 与 --rules-file 只能指定一个");
  }
  const abs = (p) => (isAbsolute(p) ? p : resolve(cwd, p));
  const inputPaths = { raw: abs(args.raw), request: abs(args.request), authorization: abs(args.authorization) };
  if (typeof args["rules-file"] === "string") inputPaths.rules = abs(args["rules-file"]);
  const constraintsPath = typeof args["constraints"] === "string" ? abs(args["constraints"]) : null;
  const rulesDir = typeof args["rules-dir"] === "string" ? abs(args["rules-dir"]) : DEFAULT_RULES_DIR;
  const packageRootDir = typeof args["package-root"] === "string" ? abs(args["package-root"]) : null;
  const earlyRequested = [];
  if (typeof args.out === "string") earlyRequested.push({ flag: "--out", target: abs(args.out) });
  if (typeof args["render-out"] === "string") earlyRequested.push({ flag: "--render-out", target: abs(args["render-out"]) });
  assertNoOutputConflicts(earlyRequested, Object.values(inputPaths), packageRootDir);

  const request = readJsonInput(inputPaths.request, "request");
  const authorization = readJsonInput(inputPaths.authorization, "authorization");
  // 请求形状与许可先行：两者均不读原料与规则；撤权即使伴随无效请求也交给编排/会话观察撤权。
  let requestError = null;
  try {
    validateRequest(request);
  } catch (err) {
    requestError = err;
  }
  let preliminary;
  try {
    preliminary = authorizationCheck(authorization, request);
  } catch {
    preliminary = { ok: false, code: "AUTHORIZATION_INVALID" };
  }
  let raw;
  let rules;
  let constraints;
  const protectedPaths = Object.values(inputPaths);
  if (preliminary.ok && !requestError) {
    if (constraintsPath) protectedPaths.push(constraintsPath);
    if (!inputPaths.rules) {
      // loadRules 实际读取的是 rulesDir 下全部 r<数字>*.json；先把这些原件路径纳入冲突预检，再读规则内容。
      const ruleFiles = readdirSync(rulesDir)
        .filter((name) => /^r[0-9]+.*\.json$/.test(name))
        .sort()
        .map((name) => join(rulesDir, name));
      protectedPaths.push(...ruleFiles);
    }
    assertNoOutputConflicts(earlyRequested, protectedPaths, packageRootDir);
    if (constraintsPath) constraints = readJsonInput(constraintsPath, "constraints");
    raw = readJsonInput(inputPaths.raw, "raw");
    rules = inputPaths.rules ? readJsonInput(inputPaths.rules, "rules") : loadRules(rulesDir);
  } else if (requestError && preliminary.code !== "SCOPE_REVOKED") {
    throw requestError instanceof ComputeError ? requestError : new ComputeError("REQUEST_INVALID", "请求形状无效，未读取原料与规则");
  }

  const consumers = args.consumer;
  let renderer = null;
  if (consumers !== "ask") {
    try {
      renderer = await loadRenderer(packageRootDir);
    } catch (err) {
      throw new ComputeError("PUBLIC_DEPENDENCY_MISSING", err instanceof Error ? err.message : "10A 渲染器不可用");
    }
    protectedPaths.push(renderer.from);
  }
  assertNoOutputConflicts(earlyRequested, protectedPaths, packageRootDir);

  const pipelineArgs = {
    raw,
    rules,
    ruleVersion: typeof args["rule-version"] === "string" ? args["rule-version"] : null,
    asOf: typeof args["as-of"] === "string" ? args["as-of"] : null,
    request,
    authorization,
    render: renderer ? renderer.render : null,
    question: typeof args.question === "string" ? args.question : "明天可复用的同一批数：甲、乙两日净额与退货展示各是多少？",
    consumers,
  };
  const res = constraintsPath ? runC1JointPipeline({ ...pipelineArgs, constraints }) : runC1Pipeline(pipelineArgs);
  const outputs = Object.values(res.entries);
  const ok =
    outputs.length > 0 &&
    outputs.every((output) => output.status === "ok") &&
    (res.verification === null || res.verification.ok) &&
    (!res.joint || res.joint.gate === "computed");
  let written = [];
  if (ok) {
    const items = [];
    if (typeof args.out === "string") {
      const payload =
        consumers === "both"
          ? {
              pipelineVersion: PIPELINE_VERSION,
              consumers,
              ruleVersionRequested: res.ruleVersionRequested,
              asOf: res.asOf,
              entryPoints: res.entryPoints,
              report: res.entries.report,
              ask: res.entries.ask,
              verification: res.verification,
              decision: res.decision,
              ...(res.joint ? { joint: res.joint, semantic: res.semantic } : {}),
            }
          : res.entries[consumers];
      items.push({ flag: "--out", target: abs(args.out), content: `${JSON.stringify(payload, null, 2)}\n` });
    }
    if (typeof args["render-out"] === "string") {
      const html = res.entries.report?.html;
      if (typeof html !== "string") throw new ComputeError("OUTPUT_WRITE_FAILED", "报告渲染结果为空，未写入任何输出");
      items.push({ flag: "--render-out", target: abs(args["render-out"]), content: html });
    }
    written = commitOutputsAtomically(items, protectedPaths, packageRootDir);
  }
  const first = outputs[0] ?? null;
  return {
    exitCode: ok ? 0 : 2,
    summary: {
      ok,
      pipelineVersion: PIPELINE_VERSION,
      consumers,
      statuses: outputs.map((output) => ({ kind: output.kind, status: output.status, code: output.code ?? null })),
      ruleVersion: res.decision?.ruleVersion ?? null,
      factVersion: res.facts?.factVersion ?? null,
      callId: first?.callId ?? null,
      computeDigest: first?.computeDigest ?? null,
      computeCalls: res.session.metrics().computeCalls,
      verificationOk: res.verification ? res.verification.ok : null,
      rendererFrom: renderer?.from ?? null,
      written,
    },
    output: res,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const res = await runCli(process.argv.slice(2));
    const { session, ...printable } = res.output;
    const payload = { summary: res.summary, ...(res.exitCode === 0 && process.argv.includes("--out") ? {} : { output: printable }) };
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    process.exitCode = res.exitCode;
  } catch (err) {
    const code = err instanceof ComputeError ? err.code : "CLI_FAILED";
    process.stdout.write(
      `${JSON.stringify({
        summary: {
          ok: false,
          pipelineVersion: PIPELINE_VERSION,
          consumers: typeof parseArgs(process.argv.slice(2)).consumer === "string" ? parseArgs(process.argv.slice(2)).consumer : null,
          statuses: [],
          code,
          message: err && typeof err.message === "string" ? err.message : "CLI 执行失败",
          callId: null,
          computeDigest: null,
          computeCalls: 0,
          verificationOk: null,
          rendererFrom: null,
          written: [],
        },
        output: null,
      })}\n`,
    );
    process.exitCode = 2;
  }
}
