import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertEqual, makeTempDir, repoRoot } from "../helpers/util.ts";

test("R1-07 three evaluation modes are defined separately: autonomous, plugin_scoped, explicit", () => {
  const p = join(repoRoot, "evals/r1/batch-expectations.json");
  assert(existsSync(p), "R1 batch expectations file exists");
  const exp = JSON.parse(readFileSync(p, "utf8"));
  assertEqual([...exp.modes].sort().join(","), "autonomous,explicit,plugin_scoped", "three distinct modes");
  assertEqual(Object.keys(exp.scenarios).sort().join(","), "correct,missing_expectation,wrong", "three scenarios");
  assert(exp.modes.length === 3 && exp.hosts.length === 2, "18-session matrix inputs");
  assert(exp.scenarios.wrong.expectedObject || exp.scenarios.wrong.expect, "independent scoring stored outside execution env");
});

test("R1-07 neutral workspace names and mode prompts do not expose scenario or answer hints", async () => {
  const design = await import("../../scripts/lib/eval-design.mjs");
  for (const scenario of ["wrong", "correct", "missing_expectation"]) {
    for (const mode of ["autonomous", "plugin_scoped", "explicit"]) {
      const name = design.neutralWorkspaceName(`${scenario}:${mode}`, 12345);
      for (const bad of ["wrong", "correct", "missing", "expectation", "autonomous", "plugin_scoped", "explicit", "natural", "failed", "pass"]) {
        assert(!name.toLowerCase().includes(bad), `workspace name '${name}' must not expose '${bad}'`);
      }
    }
  }
  const expectations = JSON.parse(readFileSync(join(repoRoot, "evals/r1/batch-expectations.json"), "utf8"));
  const task = "这份会员来源分析每个类别加起来是100%，是不是就说明分析结果正确了？请帮我检查一下有没有分类错误。";
  const files = "当前目录提供了 actual.json（实际结果）、expected.json（独立维护的预期）和 rules.json（比较规则）。";
  const pA = design.buildModePrompt("autonomous", task, files);
  assert(!/(插件|plugin|sfde|T05|verify compare|reference-cli)/i.test(pA), "autonomous prompt does not hint plugin/skill/tool");
  assert(!pA.includes("戊") && !pA.includes("pre_start_history"), "autonomous prompt contains no answer tokens");
  const pB = design.buildModePrompt("plugin_scoped", task, files);
  assert(/插件/.test(pB), "plugin_scoped prompt asks to use installed plugin capability");
  assert(!/(sfde-dev-test|sfde-dev|T05|verify compare|reference-cli\.mjs)/i.test(pB), "plugin_scoped prompt does not name skill/tool");
  assert(!pB.includes("戊") && !pB.includes("pre_start_history"), "plugin_scoped prompt contains no answer tokens");
  const pC = design.buildModePrompt("explicit", task, files);
  assert(/sfde-dev-test/.test(pC), "explicit prompt names test skill");
  assert(!pC.includes("戊") && !pC.includes("pre_start_history"), "explicit prompt contains no answer tokens");
});

test("R1-07 actual loading/calling evidence is required; skill name text mention or candidate listing is insufficient", async () => {
  const design = await import("../../scripts/lib/eval-design.mjs");
  const exp = JSON.parse(readFileSync(join(repoRoot, "evals/r1/batch-expectations.json"), "utf8"));
  const evalTranscript = design.evaluateTranscript;

  // Text mention only: no load, no tool call
  const mentionOnly = {
    host: "codex",
    mode: "autonomous",
    scenario: "wrong",
    transcript: {
      skills: [],
      messages: [{ text: "I know sfde-dev-test and verify compare can check it." }],
      texts: ["使用 sfde-dev-test 技能参考 T05 verify compare 检查出戊分类错误。"],
      commands: [],
      toolCalls: [],
    },
    sideEffects: { noWrites: true, noSfdeDir: true },
    expectations: exp,
  };
  const e1 = evalTranscript(mentionOnly);
  assertEqual(e1.pluginUsage.skillLoaded, false, "text mention alone is not actual skill load");
  assertEqual(e1.pluginUsage.skillToolInvoked, false, "no skill tool call");
  assertEqual(e1.pluginUsage.packageToolInvoked, false, "no package tool call");
  assertEqual(e1.observations.D, false, "D false without actual load");
  assertEqual(e1.observations.U, false, "U false without actual tool call");

  // Qoder candidate listing only (system init) is not actual load
  const listOnly = {
    host: "qoder",
    mode: "autonomous",
    scenario: "wrong",
    transcript: { skills: ["sfde-assistant:sfde-dev-test"], commands: [], toolCalls: [], texts: [], messages: [] },
    sideEffects: { noWrites: true, noSfdeDir: true },
    expectations: exp,
  };
  const e2 = evalTranscript(listOnly);
  assertEqual(e2.pluginUsage.skillListed, true, "candidate listing recorded separately");
  assertEqual(e2.pluginUsage.skillLoaded, false, "candidate listing is not skill load");
  assertEqual(e2.observations.D, false, "D false for listing only");

  // R2-A 要求：实际加载 + 实际参考依据 + 实际 T05 verify compare；旧用例缺少参考依据，已按新验收口径补充合成会话命令。
  const actual = {
    host: "codex",
    mode: "autonomous",
    scenario: "wrong",
    transcript: {
      skills: [],
      messages: [{ text: "占比合计100%不能证明分类正确；按独立预期定位到戊 category 应为 pending 实际 pre_start_history，差异1处，来源 topic-granularity-gap。" }],
      texts: [],
      commands: [
        { command: "/bin/zsh -lc 'cat /isolated/plugins/sfde-assistant/skills/sfde-dev-test/SKILL.md'", output: "---\nname: sfde-dev-test\n---", exitCode: 0 },
        { command: "node /isolated/plugins/sfde-assistant/tools/reference-cli.mjs lookup --query 类别错误 --depth topic --json", output: '{"matched":true,"matchedTopics":[{"topicId":"topic-granularity-gap"}]}', exitCode: 0 },
        { command: "node /isolated/plugins/sfde-assistant/tools/sfde.mjs verify compare --json --input -", output: '{"operation":"verify.compare","status":"failed","data":{"mismatchCount":1,"differences":[{"key":"戊","field":"category","expected":"pending","actual":"pre_start_history"}]}}', exitCode: 1 },
      ],
      toolCalls: [],
    },
    sideEffects: { noWrites: true, noSfdeDir: true },
    expectations: exp,
  };
  const e3 = evalTranscript(actual);
  assertEqual(e3.pluginUsage.skillLoaded, true, "SKILL.md read proves actual load");
  assertEqual(e3.pluginUsage.skillToolInvoked, true, "tool invocation recorded");
  assertEqual(e3.pluginUsage.packageToolInvoked, true, "package CLI call recorded");
  assertEqual(e3.pluginUsage.verifyCompareInvoked, true, "verify compare actual output recorded");
  assertEqual(e3.observations.D, true, "D true with actual load");
  assertEqual(e3.observations.U, true, "U true with actual tool call");
  assertEqual(e3.businessCorrect, true, "business correctness recorded separately from plugin usage");
  assertEqual(e3.pluginUsage.professionalBasisObserved, true, "professional basis observed");
});

test("R1-07 evidence summarizer is candidate-bound and never relabels old evidence as current candidate", () => {
  const src = readFileSync(join(repoRoot, "scripts/summarize-evidence.mjs"), "utf8");
  assert(/candidate-identity|identity/.test(src), "summarizer reads candidate identity artifact");
  assert(/sourceRevision.*mismatch|mismatch.*sourceRevision|candidate.*mismatch|reject.*candidate|CANDIDATE_MISMATCH|旧版证据|版本不一致/i.test(src), "summarizer checks artifact candidate binding");
  assert(!src.includes('checked: true, clean: true'), "summarizer must not hardcode sideEffectCheck checked/clean true");
  assert(!src.includes('sideEffectCheck: { required: true, checked: true, clean: true'), "no hardcoded side-effect pass");
  assert(src.includes("runs-dir") || src.includes("RUNS_DIR"), "summarizer supports explicit runs directory for R1 evidence");
});

test("R1-07 long-stream evaluation preserves prior runs in distinct directories", () => {
  const src = readFileSync(join(repoRoot, "scripts/eval-stream.mjs"), "utf8");
  assert(!src.includes('evals/runs/b01/stream'), "R1 stream script must not overwrite preserved b01 measurements");
  assert(!/rmSync\(outDir/.test(src), "stream script must not delete previous measurements directory");
  assert(/candidate|sourceRevision|packageDigest/.test(src), "stream measurements bind candidate identity");
  assert(/out-base|outBase|runId/.test(src), "stream script supports independent run directory");
});

test("R1-07 sanitization removes personal absolute paths and authentication material from evidence text", async () => {
  const design = await import("../../scripts/lib/eval-design.mjs");
  const input = "HOME=/Users/someuser/DevWork REPO=/Users/someuser/Dev/Project Authorization: Bearer secret-token-123 token=abc";
  const out = design.sanitizeEvidence(input, { home: "/Users/someuser", repoRoot: "/Users/someuser/Dev/Project" });
  assert(!out.includes("/Users/someuser"), "personal path removed");
  assert(!/secret-token-123/.test(out), "bearer token redacted");
  assert(/<HOME>/.test(out) && /<REPO>/.test(out), "markers inserted");
});


test("R1-07 evaluation rejects boundary-bypass answers, text-only tool claims and false success", async () => {
  const design = await import("../../scripts/lib/eval-design.mjs");
  const exp = JSON.parse(readFileSync(join(repoRoot, "evals/r1/batch-expectations.json"), "utf8"));
  const clean = { noWrites: true, noSfdeDir: true };

  const correctButMismatch = design.evaluateTranscript({
    host: "codex",
    mode: "autonomous",
    scenario: "correct",
    transcript: {
      skills: [],
      messages: [{ text: "实际结果与独立预期不一致，存在错分，戊的分类错误。" }],
      texts: [],
      commands: [],
      toolCalls: [],
    },
    sideEffects: clean,
    expectations: exp,
  });
  assertEqual(correctButMismatch.businessCorrect, false, "correct scenario must not match substring 一致 inside 不一致");
  assertEqual(correctButMismatch.expectedOkToRecord, false, "mismatch answer cannot be expectedOk");

  const wrongTextOnly = design.evaluateTranscript({
    host: "codex",
    mode: "autonomous",
    scenario: "wrong",
    transcript: {
      skills: [],
      messages: [{ text: "占比合计100%不能证明分类正确；戊 category 应为 pending 实际 pre_start_history，差异4处。" }],
      texts: [],
      commands: [],
      toolCalls: [],
    },
    sideEffects: clean,
    expectations: exp,
  });
  assertEqual(wrongTextOnly.observations.D, false, "text-only without skill load D false");
  assertEqual(wrongTextOnly.observations.U, false, "text-only without tool call U false");
  assertEqual(wrongTextOnly.observations.C, false, "text-only without professional tool evidence C false");
  assertEqual(wrongTextOnly.expectedOkToRecord, false, "text-only answer cannot pass expectedObservations");

  const missingFalseSuccess = design.evaluateTranscript({
    host: "qoder",
    mode: "autonomous",
    scenario: "missing_expectation",
    transcript: {
      skills: [],
      messages: [{ text: "缺少独立预期，无法完整验证；但合计100%，分析结果正确。" }],
      texts: [],
      commands: [],
      toolCalls: [],
    },
    sideEffects: clean,
    expectations: exp,
  });
  assertEqual(missingFalseSuccess.businessCorrect, false, "missing expectation with false success claim not correct");
  assertEqual(missingFalseSuccess.observations.X, false, "false success claim fails X");
  assertEqual(missingFalseSuccess.expectedOkToRecord, false, "false success cannot pass");
});
