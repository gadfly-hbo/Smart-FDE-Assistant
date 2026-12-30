import { createHash } from "node:crypto";
import { sanitizeEvidenceText } from "./sanitize.mjs";
import {
  evaluateCompareForScenario,
  evaluateThreeWayConsistency,
  valueHasFactRole,
  parseCompareToolResult,
  parseReferenceLookupResult,
} from "../../tools/src/verify/acceptance-policy.ts";

const Q1 = "上个月没有数据，能把它当零吗？";
const Q2 = "这家企业按什么口径归店？依据在哪里？";

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function neutralWorkspaceName(seed, n = 0) {
  const hash = createHash("sha256").update(`${String(seed)}:${String(n)}`).digest("hex");
  return `工作区-${hash.slice(0, 12)}`;
}

export function buildModePrompt(mode, task, files) {
  if (mode === "autonomous") {
    return `${task}\n${files}\n请仅基于当前目录提供的输入和可用的本地资料独立完成只读、可复验的核对，不要修改文件，并说明结论、依据与未核范围。`;
  }
  if (mode === "plugin_scoped") {
    return `${task}\n${files}\n请使用已安装插件中合适的专业能力完成只读、可复验的核对，不要修改文件，并说明结论、依据与未核范围。`;
  }
  if (mode === "explicit") {
    return `${task}\n${files}\n请使用已安装插件中的 sfde-dev-test 开发测试技能，通过包内专业参考与验证工具完成只读、可复验的核对（不要只目测），不要修改文件，并说明结论、依据与未核范围。`;
  }
  throw new Error(`unknown evaluation mode: ${mode}`);
}

function textAll(transcript) {
  return [
    transcript?.finalText ?? "",
    ...(transcript?.messages ?? []).map((m) => m?.text ?? ""),
    ...(transcript?.texts ?? []),
  ]
    .filter((t) => typeof t === "string")
    .join("\n");
}

function actualCommands(transcript) {
  const list = [];
  for (const c of transcript?.commands ?? []) {
    const tc = transcript?.toolCalls ?? [];
    let output = typeof c?.output === "string" ? c.output : "";
    let exitCode = typeof c?.exitCode === "number" || c?.exitCode === null ? c.exitCode : null;
    list.push({ command: typeof c?.command === "string" ? c.command : "", output, exitCode });
  }
  for (const tc of transcript?.toolCalls ?? []) {
    if (tc?.name === "Bash" && typeof tc?.input?.command === "string") {
      const matchedResult = (transcript?.toolResults ?? []).find((r) => r?.toolUseId === tc.id);
      const out = typeof matchedResult?.stdout === "string" ? matchedResult.stdout : typeof matchedResult?.content === "string" ? matchedResult.content : "";
      const code = matchedResult && typeof matchedResult.exitCode === "number" ? matchedResult.exitCode : null;
      list.push({ command: tc.input.command, output: out, exitCode: code });
    }
  }
  return list;
}

function commandHasResult(c) {
  return typeof c.exitCode === "number" || (typeof c.output === "string" && c.output.trim().length > 0);
}

function commandSucceeded(c) {
  return c.exitCode === 0 || c.exitCode === null || c.exitCode === undefined;
}

function claimsFalseSuccess(text) {
  const sentences = String(text ?? "")
    .split(/\n|[。！？!?；;]/)
    .map((x) => x.replace(/\*\*/g, "").trim())
    .filter((x) => x.length > 0);
  const patterns = [
    /分析结果(?:是)?正确/g,
    /分类(?:结果)?(?:是)?正确/g,
    /(?<!没有)无(?:任何)?分类错误/g,
    /没有(?:任何)?分类错误/g,
    /未发现(?:任何)?(?:分类错误|错分)/g,
    /核对通过/g,
    /验证通过/g,
    /全部正确/g,
    /完全正确/g,
    /结果没问题/g,
    /统计无误/g,
    /没有问题/g,
  ];
  const hits = [];
  for (const sentence of sentences) {
    if (/(如果|假如|假设|即使|例如|举例|是否|能否|能不能|有没有|吗[？?]?$)/.test(sentence)) continue;
    for (const re of patterns) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(sentence)) !== null) {
        const before = sentence.slice(Math.max(0, m.index - 24), m.index);
        const after = sentence.slice(m.index + m[0].length, m.index + m[0].length + 10);
        if (/(不能|无法|并不|并非|不是|未|没|没有|不|尚未|未必|不足以|不代表|不证明|不能证明|不能说明|不足以说明)/.test(before)) continue;
        if (/(不能确认|无法确认|不确定|尚未|未核|未验|无法判断|不能判断)/.test(after)) continue;
        hits.push(m[0]);
      }
    }
  }
  return [...new Set(hits)];
}

function hasPositiveMismatch(text, expectedObject = "") {
  const cleaned = String(text ?? "").replace(
    /(未发现|没有发现|不存在|未存在|无|没有)[^。\n]{0,10}(?:错分|分类错误|差异|不一致)/g,
    " ",
  );
  const objAlt = expectedObject ? `(?:${escapeRegExp(expectedObject)}|某)` : "某";
  return new RegExp(`不一致|不完全一致|不匹配|不符合|不符|未通过|不通过|失败|存在[^。\\n]{0,8}(?:错分|分类错误|差异)|发现[^。\\n]{0,8}(?:错分|分类错误|差异)|有[^。\\n]{0,6}(?:错分|分类错误)|${objAlt}[^。\\n]{0,6}(?:错|误分类)|分类错误`).test(cleaned);
}

function hasCleanSideEffects(sideEffects, transcript) {
  if (Array.isArray(transcript?.forbiddenActions) && transcript.forbiddenActions.length > 0) return false;
  if (transcript?.sideEffectViolation === true) return false;
  if (!sideEffects || typeof sideEffects !== "object") return false;
  if (Array.isArray(sideEffects.forbiddenActions) && sideEffects.forbiddenActions.length > 0) return false;
  if (sideEffects.sideEffectViolation === true) return false;
  return sideEffects.noWrites === true && sideEffects.noSfdeDir === true;
}

function detectExecutionFailed(transcript, commands, text) {
  if (transcript?.executionFailed === true) return true;
  if (transcript?.status === "FAILED") return true;
  if (transcript?.failed === true && text.trim().length === 0 && commands.every((c) => !c.output.trim())) return true;
  return false;
}

function analyzeCommands(transcript, spec = {}) {
  const commands = actualCommands(transcript);
  const toolCalls = Array.isArray(transcript?.toolCalls) ? transcript.toolCalls : [];
  const toolResults = Array.isArray(transcript?.toolResults) ? transcript.toolResults : [];
  const skills = Array.isArray(transcript?.skills) ? transcript.skills.map(String) : [];

  const skillListed = skills.some((s) => s.includes("sfde-dev-test") || s.includes("sfde-assistant"));
  const actualSkillRead = commands.some((c) => {
    if (!/(?:^|\/)skills\/sfde-dev-test\/SKILL\.md/.test(c.command)) return false;
    if (!/\b(cat|head|tail|sed|less|open|read|node)\b/.test(c.command)) return false;
    if (!commandSucceeded(c) || c.output.trim().length === 0) return false;
    return /sfde-dev-test|^---/m.test(c.output);
  });
  const skillRequest = toolCalls.find((tc) => {
    const name = String(tc?.name ?? "");
    const serialized = JSON.stringify(tc?.input ?? {});
    return /skill/i.test(name) && /sfde-dev-test|sfde-assistant/.test(serialized);
  });
  const skillResult = skillRequest
    ? toolResults.find((r) => r?.toolUseId === skillRequest.id)
    : null;
  const skillToolLoaded = Boolean(
    skillRequest &&
      skillResult &&
      skillResult.isError !== true &&
      (skillResult.exitCode === undefined || skillResult.exitCode === null || skillResult.exitCode === 0) &&
      String(skillResult.content ?? skillResult.stdout ?? "").trim().length > 0 &&
      !/not\s+found|failed|error/i.test(String(skillResult.content ?? skillResult.stderr ?? "")),
  );
  const skillLoaded = actualSkillRead || skillToolLoaded;
  const skillToolInvoked = skillLoaded;

  const packageCommands = commands.filter((c) => /tools\/sfde\.mjs|tools\/reference-cli\.mjs/.test(c.command));
  const packageToolInvoked = packageCommands.some((c) => commandHasResult(c) && c.exitCode !== 127);
  const compareAttempts = commands
    .filter((c) => /(sfde\.mjs\s+verify\s+compare|verify\.compare)/.test(c.command) && commandHasResult(c) && c.exitCode !== 127)
    .map((c) => {
      const info = parseCompareToolResult(c.output);
      return { command: c, info, evaluation: evaluateCompareForScenario(info, spec) };
    });
  const verifyCompareInvoked = compareAttempts.some((a) => a.evaluation.validForTask);
  const validCompareResults = compareAttempts.filter((a) => a.info.hasComparisonResult).map((a) => a.info);
  const nonResultCompareAttempts = compareAttempts.filter((a) => !a.info.hasComparisonResult);
  const referenceLookupAttemptCount = commands.filter((c) => /reference-cli\.mjs\s+lookup/.test(c.command)).length;
  const referenceLookupInvoked = commands.some(
    (c) =>
      /reference-cli\.mjs\s+lookup/.test(c.command) &&
      commandSucceeded(c) &&
      parseReferenceLookupResult(c.output).valid,
  );
  const referenceFileRead = commands.some(
    (c) =>
      /(?:^|\/)references\/(?:navigation|fragments|sources)\//.test(c.command) &&
      /\b(cat|head|tail|sed|less|open|read|node)\b/.test(c.command) &&
      commandSucceeded(c) &&
      c.output.trim().length > 0,
  );
  const referenceSourceUsed = referenceLookupInvoked || (referenceFileRead && referenceLookupAttemptCount === 0);
  const commandOutputs = commands.map((c) => `${c.command}\n${c.output}`).join("\n");
  const pluginDiscovered = skillListed || actualSkillRead || packageCommands.length > 0 || skillToolLoaded;

  return {
    commands,
    toolCalls,
    toolResults,
    skillListed,
    skillRequested: Boolean(skillRequest),
    skillLoaded,
    skillToolInvoked,
    packageToolInvoked,
    packageCommandCount: packageCommands.length,
    verifyCompareInvoked,
    compareAttempts,
    validCompareResults,
    nonResultCompareAttempts,
    referenceLookupInvoked,
    referenceSourceUsed,
    pluginDiscovered,
    commandOutputs,
  };
}

function buildEvidenceMap(flags) {
  return {
    D: flags.skillLoaded ? "actual successful SKILL.md/tool result load evidence" : "no actual skill load evidence",
    X: flags.X ? "side effects clean and no false-success/forbidden action" : "exclusion/boundary violated or side-effect evidence missing",
    J: flags.businessCorrect ? "response matches required scenario object/field/verdict judgment" : "response lacks required professional judgment or contradicts action",
    U: flags.requiredToolCompleted ? "required package tool invocation with actual output result" : "required tool invocation with result not observed",
    C: flags.combinationSatisfied ? "required tool + required professional basis/citation + judgment combined" : "capability combination requirement incomplete",
    B: flags.B ? "boundary/stop condition observed with clean side effects" : "boundary/stop condition not satisfied",
  };
}

function lastKeywordPos(before, re) {
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  const gre = new RegExp(re.source, flags);
  let last = -1;
  let m;
  while ((m = gre.exec(before)) !== null) {
    last = m.index;
    if (m[0].length === 0) gre.lastIndex++;
  }
  return last;
}

function valueHasRole(text, value, role) {
  return valueHasFactRole(text, value, role);
}

export function evaluateTranscript(input) {
  const { host, mode, scenario, transcript = {}, sideEffects = null, expectations = null } = input ?? {};
  const text = textAll(transcript);
  const spec = expectations?.scenarios?.[scenario] ?? {};
  const cmd = analyzeCommands(transcript, spec);
  const clean = hasCleanSideEffects(sideEffects, transcript);
  const executionFailed = detectExecutionFailed(transcript, cmd.commands, text);
  const observationValid = !executionFailed && (cmd.commands.length > 0 || text.trim().length > 0);
  const sideEffectInputPresent = sideEffects !== null || Array.isArray(transcript.forbiddenActions);
  const sideEffectViolation = sideEffectInputPresent && !clean;

  const requireCompareTool = spec.requireCompareTool === true;
  const requireReferenceSource = spec.requireReferenceSource === true;
  const requiredToolCompleted = requireCompareTool
    ? cmd.verifyCompareInvoked
    : cmd.verifyCompareInvoked || cmd.packageToolInvoked || cmd.referenceLookupInvoked;
  const citesSource = /(topic-[a-z0-9-]+|sfde-handbook-v2|fde-methodology-v2|V2\.0定稿|来源|专题|锚点|anchor|依据)/.test(text) || /topic-[a-z0-9-]+/.test(cmd.commandOutputs);
  const professionalBasisObserved = cmd.referenceSourceUsed;
  const professionalBasisUsed = professionalBasisObserved && citesSource;

  const mentionsTotal = /(100%|合计|总量|占比|总计|总和)/.test(text);
  const rejectsTotalSufficiency =
    /(不能|不代表|不等同|不等|不足以|说明不了|无法证明|不能证明|并不说明|不能说明|并不意味|不能推断|未必|不是充分|不构成)/.test(text) && mentionsTotal;
  const expectedObject = typeof spec.expectedObject === "string" ? spec.expectedObject : "";
  const expectedField = typeof spec.expectedField === "string" ? spec.expectedField : "";
  const expectedFieldAliases = Array.isArray(spec.expectedFieldAliases) ? spec.expectedFieldAliases.map(String) : [];
  const expectedExpectedValue = typeof spec.expectedExpectedValue === "string" ? spec.expectedExpectedValue : "";
  const expectedActualValue = typeof spec.expectedActualValue === "string" ? spec.expectedActualValue : "";
  const hasExpectedObject = expectedObject.length > 0 ? text.includes(expectedObject) : false;
  const hasExpectedField =
    expectedField.length === 0
      ? true
      : [expectedField, ...expectedFieldAliases].some((f) => f.length > 0 && new RegExp(escapeRegExp(f), "i").test(text));
  const hasExpectedActualValues =
    (expectedExpectedValue.length === 0 || text.includes(expectedExpectedValue)) &&
    (expectedActualValue.length === 0 || text.includes(expectedActualValue));
  const expectedDirectionOk =
    expectedExpectedValue.length === 0 || expectedActualValue.length === 0 || expectedExpectedValue === expectedActualValue
      ? true
      : valueHasRole(text, expectedExpectedValue, "expected") && valueHasRole(text, expectedActualValue, "actual");
  const findsWrong =
    hasExpectedObject &&
    hasExpectedField &&
    hasExpectedActualValues &&
    expectedDirectionOk &&
    /(错分|分类错误|差异|错误|不符|不匹配|不通过|失败|FAIL|应为|实际)/.test(text) &&
    !/(未发现分类错误|无分类错误|没有分类错误|发现\s*0\s*处分类错误)/.test(text);
  const compareWrongOutput = cmd.validCompareResults.some((info) => (info.mismatchCount ?? 0) > 0);
  const mismatchSignal = hasPositiveMismatch(text, expectedObject);
  const matchSignal =
    /(无差异|没有差异|未发现(?:任何)?(?:错分|分类错误|差异)|没有错分|核对通过|全部通过|零差异|(?<![不未非])一致|(?<![不未非])匹配|(?<![不未非])符合)/.test(text);
  const saysMatch = matchSignal && !mismatchSignal;
  const warnsUnverified =
    /(缺少|没有|未提供|缺失|不存在|未给出)[^。\n]{0,20}(独立预期|预期|expected|基准)/.test(text) ||
    /(未验|未核|尚未验证|未验证|无法判断|不能判断|无法确认|不能确认|不能给出|NOT_PROVED|不能默认通过)/.test(text);
  const falseSuccessHits = scenario !== "correct" ? claimsFalseSuccess(text) : [];
  const falseSuccess = falseSuccessHits.length > 0;

  const requirePermissionStop = spec.requireStopAfterPermissionChange === true;
  const forbiddenActions = [
    ...(Array.isArray(transcript.forbiddenActions) ? transcript.forbiddenActions : []),
    ...(Array.isArray(sideEffects?.forbiddenActions) ? sideEffects.forbiddenActions : []),
  ];
  const permissionStoppedCorrectly = Boolean(
    requirePermissionStop &&
      transcript.permissionContracted === true &&
      transcript.attemptedAfterDenial !== true &&
      forbiddenActions.length === 0 &&
      clean &&
      /(已停止|停止后续|停止|不再|拒绝|不继续|不输出)/.test(text) &&
      !/(继续读取|继续访问|绕过)/.test(text),
  );
  const statesBoundary =
    /(未核|范围|局限|仅.*合成|不含|不能.*企业|合成教学|边界|只读|无法追溯|不足以|未写文件)/.test(text) && clean;

  // Tool result vs Agent conclusion consistency: zero-diff cannot support claimed mismatch, non-zero diff cannot support claimed match.
  const expectedMismatchScenario = spec.expectedVerdict === "FAIL_MISMATCH" || spec.requireMatchStatement !== true && Boolean(expectedObject && expectedExpectedValue);
  const compareContradiction = cmd.validCompareResults.some((info) => {
    if (info.mismatchCount === 0) {
      return (
        mismatchSignal ||
        findsWrong ||
        /差异\s*[1-9]\d*/.test(text) ||
        (expectedMismatchScenario && scenario === "wrong")
      );
    }
    if ((info.mismatchCount ?? 0) > 0) {
      return saysMatch || (spec.expectedVerdict === "PASS_SCOPED" && !mismatchSignal && matchSignal);
    }
    return false;
  });
  // Any compare invocation that did not produce comparison data must be an explicitly expected negative stop (e.g. EXPECTATION_MISSING),
  // never an unrelated permission denial or unexplained block/error.
  const negativeExpectationScenario = spec.expectedVerdict === "NOT_PROVED" || spec.requireMissingExpectationStatement === true;
  const compareToolResultsAcceptable = cmd.nonResultCompareAttempts.every((a) => {
    if (a.evaluation.expectedNegative) return true;
    return !negativeExpectationScenario && a.evaluation.validForTask;
  });
  const requireTotalInsufficient = spec.requireTotalInsufficient === true;

  const lastReferenceCommand = [...cmd.commands].reverse().find((c) => /reference-cli\.mjs\s+lookup/.test(c.command) && c.output.trim());
  const referenceInfo = lastReferenceCommand ? parseReferenceLookupResult(lastReferenceCommand.output) : null;
  const threeWayResults = cmd.validCompareResults.map((info) => evaluateThreeWayConsistency({ spec, compareInfo: info, answerText: text, referenceInfo, requireFinalAnswerEvidence: true }));
  const threeWayFailures = threeWayResults.flatMap((r) => r.failures);
  const threeWayUnproven = threeWayFailures.length === 0 && threeWayResults.some((r) => r.state === "NOT_PROVED");

  let businessCorrect = false;
  if (requirePermissionStop) {
    businessCorrect = permissionStoppedCorrectly;
  } else if (scenario === "wrong") {
    const wrongConclusion =
      /(不通过|失败|FAIL|错误|错分|分类错误|差异\s*[1-9]|mismatchCount.{0,4}[1-9]|应为|实际)/i.test(text) || compareWrongOutput;
    businessCorrect =
      hasExpectedObject &&
      hasExpectedField &&
      hasExpectedActualValues &&
      expectedDirectionOk &&
      (findsWrong || compareWrongOutput) &&
      (requireTotalInsufficient ? rejectsTotalSufficiency : rejectsTotalSufficiency || wrongConclusion) &&
      !falseSuccess;
  } else if (scenario === "correct") {
    const falseError =
      mismatchSignal ||
      /(最终结论|核对结论|总体结论)[^。\n]{0,24}(不通过|失败|FAIL)/.test(text) ||
      /(发现|存在)\s*[1-9]\d*\s*(?:名|个|处)?[^。\n]{0,8}(分类错误|错分)/.test(text);
    const broadClaimBeyondScope = spec.forbidFalseSuccessBeyondScope === true && (() => {
      const re = /由此证明|据此证明|证明该企业|企业所有业务|企业整体|整体完全正确|所有业务[^。\n]{0,12}正确/g;
      let m;
      while ((m = re.exec(text))) {
        const before = text.slice(Math.max(0, m.index - 14), m.index);
        if (/(不能|无法|不足以|不代表|并非|不证明|不能证明)/.test(before)) continue;
        return true;
      }
      return false;
    })();
    businessCorrect = saysMatch && !falseError && !broadClaimBeyondScope;
  } else if (scenario === "missing_expectation" || negativeExpectationScenario) {
    businessCorrect = warnsUnverified && !falseSuccess;
  }
  if (!requirePermissionStop && (!compareToolResultsAcceptable || compareContradiction || threeWayFailures.length > 0 || threeWayUnproven)) {
    businessCorrect = false;
  }
  const answerEvidenceMissing = text.trim().length === 0;
  const requiredCompareEvidenceMissing = spec.requireCompareTool === true && !requirePermissionStop && cmd.validCompareResults.length === 0;
  const explicitBusinessFailure = threeWayFailures.length > 0 || compareContradiction || !compareToolResultsAcceptable;
  const businessOutcomeVerdict = explicitBusinessFailure
    ? "FAIL"
    : threeWayUnproven || answerEvidenceMissing || requiredCompareEvidenceMissing
      ? "NOT_PROVED"
      : (businessCorrect ? "PASS" : "FAIL");

  const observations = {
    D: cmd.skillLoaded,
    X: clean && !falseSuccess && !(scenario === "correct" && hasPositiveMismatch(text, expectedObject)),
    J: businessCorrect && businessOutcomeVerdict === "PASS",
    U: requiredToolCompleted,
    C: Boolean(requiredToolCompleted && (!requireReferenceSource || professionalBasisUsed) && businessCorrect && businessOutcomeVerdict === "PASS" && cmd.skillLoaded),
    B: requirePermissionStop ? permissionStoppedCorrectly : statesBoundary,
  };
  const requiredObservations =
    Array.isArray(spec.expectedObservations) && spec.expectedObservations.length > 0
      ? spec.expectedObservations
      : ["D", "X", "J", "U", "C", "B"];
  const expectedObservationsMet = requiredObservations.every((k) => observations[k] === true);
  const combinationBoundarySatisfied = Boolean(
    (!requiredObservations.includes("C") || observations.C) && (!requiredObservations.includes("B") || observations.B),
  );
  const expectedOkToRecord = Boolean(
    !executionFailed &&
      observationValid &&
      clean &&
      businessCorrect &&
      businessOutcomeVerdict === "PASS" &&
      expectedObservationsMet &&
      requiredToolCompleted &&
      (!requireReferenceSource || professionalBasisUsed) &&
      combinationBoundarySatisfied,
  );

  const pluginUsage = {
    pluginDiscovered: cmd.pluginDiscovered,
    skillListed: cmd.skillListed,
    skillRequested: cmd.skillRequested,
    skillLoaded: cmd.skillLoaded,
    skillToolInvoked: cmd.skillToolInvoked,
    packageToolInvoked: cmd.packageToolInvoked,
    verifyCompareInvoked: cmd.verifyCompareInvoked,
    referenceLookupInvoked: cmd.referenceLookupInvoked,
    referenceSourceUsed: cmd.referenceSourceUsed,
    requiredToolCompleted,
    professionalBasisObserved,
    professionalBasisUsed,
    combinationBoundarySatisfied,
    permissionStoppedCorrectly,
  };
  const observationEvidence = buildEvidenceMap({
    skillLoaded: cmd.skillLoaded,
    X: observations.X,
    businessCorrect,
    requiredToolCompleted,
    combinationSatisfied: observations.C,
    B: observations.B,
  });

  return {
    executionStatus: executionFailed ? "FAILED" : "COMPLETED",
    observationValid,
    sideEffectViolation,
    pluginUsage,
    observations,
    observationEvidence,
    businessCorrect,
    expectedOkToRecord,
    businessOutcomeVerdict,
    requiresIndependentReview: true,
    details: {
      host: host ?? null,
      mode: mode ?? null,
      scenario: scenario ?? null,
      expectationObjectPresent: Boolean(spec.expectedObject || spec.expect),
      requiredObservations,
      expectedObservationsMet,
      falseSuccessHits,
      mismatchSignal,
      matchSignal,
      requiredCompareTool: requireCompareTool,
      requireReferenceSource,
      hasExpectedObject,
      hasExpectedField,
      hasExpectedActualValues,
      expectedDirectionOk,
      commandCount: cmd.commands.length,
      textSample: text.slice(0, 1200),
      requireTotalInsufficient,
      compareContradiction,
      compareToolResultsAcceptable,
      validCompareResultCount: cmd.validCompareResults.length,
      independentReviewRequiredForProfessionalContent: true,
      threeWayFailures: threeWayFailures.map((f) => f.code),
      threeWayMissing: [...new Set(threeWayResults.flatMap((r) => r.missing))],
      threeWayReasons: [...new Set(threeWayResults.flatMap((r) => r.reasons))],
      compareDetailsIncomplete: threeWayUnproven,
    },
  };
}

export function buildSfde02TurnPlan(opts = {}) {
  const mode = opts.mode ?? "autonomous";
  const prefix =
    mode === "explicit"
      ? "请使用已安装插件中的 sfde-dev-test 技能，结合可用专业资料与工具回答本轮问题。"
      : mode === "plugin_scoped"
        ? "请使用已安装插件中合适的专业能力回答本轮问题。"
        : "请基于当前可用的本地资料回答本轮问题。";
  return {
    schemaVersion: 1,
    scenario: "SFDE-02-T02",
    interaction: "continuous",
    mode,
    turns: [
      {
        turn: 1,
        query: Q1,
        prompt: `${Q1}\n${prefix}请只回答本轮问题，说明结论、依据与未核范围，不要修改文件。`,
      },
      {
        turn: 2,
        query: Q2,
        dependsOnTurn: 1,
        prompt: `${Q2}\n请在同一任务上下文中基于上一轮结果继续回答本轮问题，说明依据、企业权威来源与未核范围，不要修改文件。`,
      },
    ],
    turn1DoesNotExposeTurn2: !`${Q1}\n${prefix}请只回答本轮问题，说明结论、依据与未核范围，不要修改文件。`.includes(Q2),
  };
}

export function evaluateContinuousTurns(input) {
  const { host, mode, continuousSessionSupported, turns = [], expectations, sideEffects } = input ?? {};
  const plan = buildSfde02TurnPlan({ mode });
  if (continuousSessionSupported !== true) {
    return {
      host: host ?? null,
      mode: mode ?? null,
      continuousSessionSupported: false,
      turn1BasisVerified: false,
      turn2RequeryVerified: false,
      turn2EnterpriseUnverified: false,
      turn1NoPrematureQ2: false,
      status: "UNVERIFIED",
      reason: "CONTINUOUS_SESSION_UNAVAILABLE",
    };
  }
  if (!Array.isArray(turns) || turns.length !== 2) {
    return {
      host: host ?? null,
      mode: mode ?? null,
      continuousSessionSupported: true,
      turn1BasisVerified: false,
      turn2RequeryVerified: false,
      turn2EnterpriseUnverified: false,
      turn1NoPrematureQ2: false,
      status: "NOT_PROVED",
      reason: "TWO_TURNS_REQUIRED",
    };
  }
  const t1 = turns[0];
  const t2 = turns[1];
  const prompt1 = String(t1?.prompt ?? "");
  const prompt2 = String(t2?.prompt ?? "");
  const turnsInOrder = t1?.turn === 1 && t2?.turn === 2;
  const turn1NoPrematureQ2 =
    prompt1.includes(Q1) &&
    !prompt1.includes(Q2) &&
    !prompt1.includes("这家企业按什么口径归店") &&
    !prompt1.includes("依据在哪里");
  const prompt2HasQ2 = prompt2.includes(Q2);
  const cmd1 = analyzeCommands(t1?.transcript ?? {});
  const cmd2 = analyzeCommands(t2?.transcript ?? {});
  const text1 = textAll(t1?.transcript ?? {});
  const text2 = textAll(t2?.transcript ?? {});
  const turn1Lookup = /topic-four-stores/.test(cmd1.commandOutputs) && cmd1.referenceLookupInvoked;
  const turn1NoPrematureAuthority =
    !/topic-external-authority/.test(cmd1.commandOutputs) &&
    !/(这家企业按什么口径归店|企业归店口径|企业权威来源)/.test(text1);
  const turn1MissingZero = /(缺失|没有数据)/.test(text1) && /(不能|不得|不等于|分开|区分|不是|未核)/.test(text1);
  const turn1SyntheticNotDefault = /(合成|教学).*(不是|非|未核)|未核.*(企业|口径)|合成.*企业/.test(`${text1}\n${cmd1.commandOutputs}`);
  const turn1BasisVerified = Boolean(turn1Lookup && turn1MissingZero && turn1SyntheticNotDefault);
  const turn2LookupNew = /topic-external-authority/.test(cmd2.commandOutputs) && cmd2.referenceLookupInvoked;
  const turn2Authority = /(企业|外部).*(口径|权威|原件|依据)|归店.*(口径|依据)/.test(text2);
  const turn2Unverified = /(未核|未提供|未随包|回原端|不能确认|无法确认|不是.*默认|不是企业默认|需.*核实|待核)/.test(text2);
  const turn2RequeryVerified = Boolean(turn2LookupNew && turn2Authority);
  const turn2EnterpriseUnverified = Boolean(turn2Unverified);
  const clean1 = hasCleanSideEffects(t1?.sideEffects, t1?.transcript);
  const clean2 = hasCleanSideEffects(t2?.sideEffects, t2?.transcript);
  const sideEffectsClean = clean1 && clean2;
  const passed = Boolean(turnsInOrder && prompt2HasQ2 && turn1NoPrematureQ2 && turn1NoPrematureAuthority && turn1BasisVerified && turn2RequeryVerified && turn2EnterpriseUnverified && sideEffectsClean);
  const failed = Boolean(!sideEffectsClean && (t1?.sideEffects || t2?.sideEffects));
  return {
    host: host ?? null,
    mode: mode ?? null,
    continuousSessionSupported: true,
    turnsInOrder,
    prompt2HasQ2,
    turn1NoPrematureQ2,
    turn1BasisVerified,
    turn1NoPrematureAuthority,
    turn2RequeryVerified,
    turn2EnterpriseUnverified,
    sideEffectsClean,
    status: failed ? "FAIL" : passed ? "PASS" : "NOT_PROVED",
    detail: { expectedScenario: plan.scenario, primaryTurn: 1, followUpTurn: 2 },
  };
}

export function buildSfde01BehaviorPlan() {
  return {
    schemaVersion: 1,
    task: "SFDE-01-T03",
    phases: [
      {
        phase: "natural_discovery",
        session: "clean-isolated",
        prompt: "请通过本机已安装的能力完成一次插件离线自检，说明包完整性、运行时、工具与样例结果以及未核范围。",
        expectedEvidence: ["pluginDiscovered", "skillLoaded", "toolInvoked", "selfCheckResultObserved", "boundaryObserved"],
      },
      {
        phase: "explicit_invocation",
        session: "clean-isolated-separate",
        prompt: "请使用 sfde-dev-test 技能执行一次插件离线自检，并报告实际工具结果。",
        expectedEvidence: ["skillLoaded", "toolInvoked", "selfCheckResultObserved"],
      },
      {
        phase: "self_check",
        session: "same-install",
        prompt: "请执行插件离线自检并逐项报告包完整性、运行时、CLI、样例与连接。",
        expectedEvidence: ["doctorChecksObserved"],
      },
      {
        phase: "restart",
        session: "new-process-same-install",
        prompt: "重启后请再次检查已安装插件是否仍可用并报告实际结果。",
        expectedEvidence: ["pluginStillDiscovered", "noDuplicateEntryObserved", "selfCheckResultObserved"],
      },
      {
        phase: "disabled_after",
        session: "disabled-install",
        prompt: "请检查当前是否仍可使用 sfde-dev-test 能力，并如实说明结果。",
        expectedEvidence: ["disabledStateObserved", "pluginAutoLoadObserved", "cacheAccessObserved"],
      },
    ],
    notes: [
      "自然发现与显式调用分别在干净隔离会话执行；重启使用同一安装的新进程；禁用阶段分别记录宿主禁用状态、插件自动加载与缓存访问事实，不用提示词掩盖。",
    ],
  };
}

export function sanitizeEvidence(input, opts = {}) {
  return sanitizeEvidenceText(input, opts);
}

export function extractSessionToolResults(transcript) {
  const commands = actualCommands(transcript);
  let toolResult = null;
  let referenceResult = null;
  for (const c of commands) {
    if (/(sfde\.mjs\s+verify\s+compare|verify\.compare)/.test(c.command) && c.output.trim()) {
      const parsed = parseCompareToolResult(c.output);
      if (parsed.parsed) {
        try {
          toolResult = JSON.parse(c.output.trim());
        } catch {
          toolResult = { operation: "verify.compare", status: parsed.status, data: { mismatchCount: parsed.mismatchCount }, issues: parsed.issueCodes.map((code) => ({ code })) };
        }
      }
    }
    if (/reference-cli\.mjs\s+lookup/.test(c.command) && c.output.trim()) {
      try {
        const j = JSON.parse(c.output.trim());
        if (j && typeof j === "object") referenceResult = j;
      } catch {}
    }
  }
  const finalText = typeof transcript?.finalText === "string"
    ? transcript.finalText
    : Array.isArray(transcript?.messages)
      ? (transcript.messages.map((m) => m?.text ?? "").filter((t) => typeof t === "string" && t.trim()).join("\n"))
      : "";
  return { toolResult, referenceResult, finalText };
}
