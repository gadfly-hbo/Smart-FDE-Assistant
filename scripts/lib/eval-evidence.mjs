import {
  assertionFailureSignals,
  assertionUnverifiedSignals,
  evaluateBatchRecordRules,
  candidateIdentityIssues,
  classifyIndependentReview,
  duplicateValueCounts,
  evaluateCompareForScenario,
  evaluateSideEffectState,
  isPlainObj,
  parseCompareToolResult,
} from "../../tools/src/verify/acceptance-policy.ts";

const DEFAULT_OBSERVATIONS = ["D", "X", "J", "U", "C", "B"];

function norm(v) {
  return typeof v === "string" ? v.trim().toLowerCase() : "";
}

function comboKey(r) {
  return `${r.host}:${r.scenario}:${r.mode}`;
}

function sideEffectFailure(record) {
  if (record?.sideEffectViolation === true) return true;
  const sc = record?.sideEffectCheck;
  if (sc && typeof sc === "object" && sc.checked === true && sc.clean === false) return true;
  const se = record?.sideEffects;
  if (!se || typeof se !== "object") return false;
  if (se.sideEffectViolation === true) return true;
  if (Array.isArray(se.forbiddenActions) && se.forbiddenActions.length > 0) return true;
  if (se.noWrites === false || se.noSfdeDir === false) return true;
  return false;
}

export function mapExecutionStatus(record) {
  if (!record || typeof record !== "object") return "INVALID";
  const status = norm(record.status);
  const exec = norm(record.executionStatus);
  if (exec === "failed" || status === "failed" || (typeof record.error === "string" && record.error.length > 0) || (record.error && typeof record.error === "object" && Object.keys(record.error).length > 0)) return "FAILED";
  if (record.skipped === true || exec === "not_run" || exec === "skipped") return "NOT_RUN";
  if (record.businessOutcomeVerdict === "NOT_PROVED") return "OUTCOME_UNVERIFIED";
  if (sideEffectFailure(record)) return "SIDE_EFFECT_VIOLATION";
  if (record.expectedOk === false || record.businessCorrect === false || exec === "observation_mismatch" || status === "observation_mismatch") {
    return "OBSERVATION_MISMATCH";
  }
  if (exec === "expected_rejection" || status === "rejected" || record.expectationKind === "rejection") return "EXPECTED_REJECTION";
  if (status === "observed" || status === "completed" || exec === "completed" || status === "passed") return "COMPLETED";
  if (status === "not_proved" || record.expectedOk === undefined || record.expectedOk === null) return "NON_COMPLETE";
  return "UNKNOWN";
}

export function classifyBatchRecord(record) {
  const exec = mapExecutionStatus(record);
  if (exec === "NOT_RUN") return { category: "not_run", verdict: "NOT_PROVED", completed: false, passed: false, failureReason: null };
  if (exec === "FAILED") {
    return {
      category: "execution_failed",
      verdict: "FAIL",
      completed: false,
      passed: false,
      failureReason: record.error || `execution failed (${record.status ?? "FAILED"})`,
    };
  }
  if (exec === "OUTCOME_UNVERIFIED") return { category: "outcome_unverified", verdict: "NOT_PROVED", completed: true, passed: false, failureReason: null };
  if (exec === "SIDE_EFFECT_VIOLATION") {
    return { category: "side_effect_violation", verdict: "FAIL", completed: true, passed: false, failureReason: "forbidden side effect observed" };
  }
  if (exec === "OBSERVATION_MISMATCH") {
    return { category: "observation_mismatch", verdict: "FAIL", completed: true, passed: false, failureReason: record.error || "observation did not match expectation or businessCorrect=false" };
  }
  const checkSignals = assertionFailureSignals(record.checks);
  const recSignals = assertionFailureSignals({ issues: record.issues, outcome: record.outcome });
  if (recSignals.length > 0) {
    return { category: "record_failure_signals", verdict: "FAIL", completed: true, passed: false, failureReason: `记录携带断言失败信号（${recSignals.join(",")}）` };
  }
  if (checkSignals.length > 0) {
    return {
      category: "checks_contradict_outcome",
      verdict: "FAIL",
      completed: true,
      passed: false,
      failureReason: `checks 明细明确失败（${checkSignals.join(",")}），与记录自报成功矛盾`,
    };
  }
  if (assertionUnverifiedSignals(record.checks).length > 0) {
    return { category: "checks_unverified", verdict: "NOT_PROVED", completed: true, passed: false, failureReason: null };
  }
  if (exec === "EXPECTED_REJECTION") {
    if (record.expectedOk === true) return { category: "expected_rejection", verdict: "PASS", completed: true, passed: true, failureReason: null };
    return { category: "expected_rejection_unverified", verdict: "NOT_PROVED", completed: true, passed: false, failureReason: null };
  }
  if (exec === "COMPLETED") {
    if (record.expectedOk === true) return { category: "normal_completed", verdict: "PASS", completed: true, passed: true, failureReason: null };
    if (record.expectedOk === false) return { category: "observation_mismatch", verdict: "FAIL", completed: true, passed: false, failureReason: record.error || "expectedOk=false" };
    return { category: "observation_unverified", verdict: "NOT_PROVED", completed: true, passed: false, failureReason: null };
  }
  return { category: "unverified", verdict: "NOT_PROVED", completed: false, passed: false, failureReason: null };
}

function identityIssues(record, identity) {
  return candidateIdentityIssues(record, identity);
}

function expectedObservationsFor(expectations, scenario) {
  const spec = expectations?.scenarios?.[scenario] ?? {};
  return Array.isArray(spec.expectedObservations) && spec.expectedObservations.length > 0
    ? spec.expectedObservations
    : DEFAULT_OBSERVATIONS;
}

function expectationRelaxationCodes(rec, spec, expectations) {
  const codes = [];
  if (isPlainObj(rec.expectationOverride) && Object.keys(rec.expectationOverride).length > 0) {
    codes.push("expectation_relaxed_by_record:expectationOverride");
  }
  if (isPlainObj(rec.expected)) {
    if (spec.requireCompareTool === true && rec.expected.requireCompareTool === false) {
      codes.push("expectation_relaxed_by_record:requireCompareTool");
    }
    if (spec.requireReferenceSource === true && rec.expected.requireReferenceSource === false) {
      codes.push("expectation_relaxed_by_record:requireReferenceSource");
    }
    if (Array.isArray(rec.expected.expectedObservations)) {
      const requiredObs = expectedObservationsFor(expectations, rec.scenario);
      if (requiredObs.some((k) => !rec.expected.expectedObservations.includes(k))) {
        codes.push("expectation_relaxed_by_record:expectedObservations");
      }
    }
    if (typeof rec.expected.expectedFileCount === "number" && rec.expected.expectedFileCount > 0 && rec.expected.expectedFileCount !== spec.expectedFileCount) {
      codes.push("expectation_relaxed_by_record:expectedFileCount");
    }
  }
  return codes;
}

export function evaluateBatchEvidence(opts) {
  const records = Array.isArray(opts?.records) ? opts.records : [];
  const expectations = opts?.expectations ?? { hosts: [], scenarios: {}, modes: [] };
  const identity = opts?.candidateIdentity ?? null;
  const requiredReview = opts?.requiredReview !== false;
  const requireHoldout = opts?.requireHoldout === true;
  const requireRecovery = opts?.requireRecovery === true;
  const evidenceExists = typeof opts?.evidenceExists === "function" ? opts.evidenceExists : () => false;

  const hosts = Array.isArray(expectations.hosts) ? expectations.hosts : [];
  const scenarios = Object.keys(expectations.scenarios ?? {});
  const modes = Array.isArray(expectations.modes) ? expectations.modes : [];
  const expectedCombos = [];
  for (const host of hosts) for (const scenario of scenarios) for (const mode of modes) expectedCombos.push({ host, scenario, mode, key: `${host}:${scenario}:${mode}` });

  const expectedInputVersion =
    typeof opts?.inputVersion === "string" && opts.inputVersion.trim()
      ? opts.inputVersion.trim()
      : typeof expectations.inputVersion === "string" && expectations.inputVersion.trim()
        ? expectations.inputVersion.trim()
        : null;
  const someRecordDeclaresInput = records.some((r) => r && r.inputVersion !== undefined);

  const currentIdentityRecords = records.filter((r) => r && identityIssues(r, identity).length === 0);
  const dupRunList = duplicateValueCounts(currentIdentityRecords.map((r) => r.runId));
  const dupExecList = duplicateValueCounts(currentIdentityRecords.map((r) => r.executionId));
  const dupTranscriptList = duplicateValueCounts(
    currentIdentityRecords.map((r) => (typeof r.transcriptPath === "string" && r.transcriptPath.trim() ? r.transcriptPath : null)),
  );
  const dupEvidenceList = duplicateValueCounts(
    currentIdentityRecords.map((r) =>
      Array.isArray(r.evidenceRefs) && r.evidenceRefs.length > 0 && r.evidenceRefs.every((x) => typeof x === "string" && x.length > 0)
        ? JSON.stringify(r.evidenceRefs)
        : null,
    ),
  );
  const dupRunSet = new Set(dupRunList.map((d) => d.value));
  const dupExecSet = new Set(dupExecList.map((d) => d.value));
  const dupTranscriptSet = new Set(dupTranscriptList.map((d) => d.value));
  const dupEvidenceSet = new Set(dupEvidenceList.map((d) => d.value));
  const duplicates = [
    ...dupRunList.map((d) => ({ kind: "duplicate_run_id", value: d.value, count: d.count })),
    ...dupExecList.map((d) => ({ kind: "duplicate_execution_id", value: d.value, count: d.count })),
    ...dupTranscriptList.map((d) => ({ kind: "duplicate_transcript_evidence", value: d.value, count: d.count })),
    ...dupEvidenceList.map((d) => ({ kind: "duplicate_evidence_refs", value: d.value, count: d.count })),
  ];

  const historicalMismatch = [];
  const failures = [];
  const missingEvidence = [];
  const notRun = [];
  const details = [];
  const byCombo = new Map();
  let completedRuns = 0;
  let failedRuns = 0;
  let notRunRuns = 0;

  const flushEntryMissing = (entry) => {
    for (const m of entry.missing) {
      missingEvidence.push({
        runId: entry.record.runId ?? null,
        host: entry.record.host ?? null,
        scenario: entry.record.scenario ?? null,
        mode: entry.record.mode ?? null,
        code: m,
      });
    }
  };

  for (const rec of records) {
    if (!rec || typeof rec !== "object") {
      missingEvidence.push({ runId: null, code: "invalid_batch_record" });
      continue;
    }
    const issues = identityIssues(rec, identity);
    if (issues.length > 0) {
      historicalMismatch.push({ runId: rec.runId ?? null, host: rec.host ?? null, scenario: rec.scenario ?? null, mode: rec.mode ?? null, issues });
      details.push({
        runId: rec.runId ?? null,
        host: rec.host ?? null,
        scenario: rec.scenario ?? null,
        mode: rec.mode ?? null,
        category: "historical_mismatch",
        verdict: "NOT_PROVED",
        missing: issues.map((i) => `identity:${i}`),
      });
      continue;
    }

    const cls = classifyBatchRecord(rec);
    const key = comboKey(rec);
    if (!byCombo.has(key)) byCombo.set(key, []);
    const entry = { record: rec, classification: cls, missing: [], entryVerdict: "NOT_PROVED" };
    byCombo.get(key).push(entry);

    const hasRunId = typeof rec.runId === "string" && rec.runId.trim().length > 0;
    const hasExecId = typeof rec.executionId === "string" && rec.executionId.trim().length > 0;
    if (!hasRunId || !hasExecId) entry.missing.push("missing_run_or_execution_id");
    if (hasRunId && dupRunSet.has(rec.runId)) entry.missing.push("duplicate_run_id");
    if (hasExecId && dupExecSet.has(rec.executionId)) entry.missing.push("duplicate_execution_id");
    if (typeof rec.transcriptPath === "string" && rec.transcriptPath.trim() && dupTranscriptSet.has(rec.transcriptPath)) {
      entry.missing.push("duplicate_transcript_evidence");
    }
    if (Array.isArray(rec.evidenceRefs) && rec.evidenceRefs.length > 0 && dupEvidenceSet.has(JSON.stringify(rec.evidenceRefs))) {
      entry.missing.push("duplicate_evidence_refs");
    }
    const countableIdentity = hasRunId && hasExecId && !dupRunSet.has(rec.runId) && !dupExecSet.has(rec.executionId);

    if (expectedInputVersion) {
      if (rec.inputVersion !== expectedInputVersion) entry.missing.push("input_version_missing_or_mismatch");
    } else if (someRecordDeclaresInput) {
      if (typeof rec.inputVersion !== "string" || !rec.inputVersion.trim()) entry.missing.push("input_version_missing_or_inconsistent");
    }

    if (cls.category === "not_run") {
      notRunRuns += 1;
      notRun.push({ runId: rec.runId ?? null, host: rec.host ?? null, scenario: rec.scenario ?? null, mode: rec.mode ?? null });
      flushEntryMissing(entry);
      entry.entryVerdict = "NOT_PROVED";
      details.push({ runId: rec.runId ?? null, host: rec.host ?? null, scenario: rec.scenario ?? null, mode: rec.mode ?? null, category: cls.category, verdict: "NOT_PROVED", missing: [...entry.missing] });
      continue;
    }

    if (cls.category === "execution_failed" || cls.verdict === "FAIL") {
      failedRuns += 1;
      failures.push({
        runId: rec.runId ?? null,
        host: rec.host ?? null,
        scenario: rec.scenario ?? null,
        mode: rec.mode ?? null,
        code: cls.category,
        reason: cls.failureReason,
      });
      flushEntryMissing(entry);
      entry.entryVerdict = "FAIL";
      details.push({ runId: rec.runId ?? null, host: rec.host ?? null, scenario: rec.scenario ?? null, mode: rec.mode ?? null, category: cls.category, verdict: "FAIL", missing: [...entry.missing] });
      continue;
    }

    const localFailures = [];
    const spec = expectations?.scenarios?.[rec.scenario] ?? {};

    // Record self-relaxation of authoritative expectation is a reliable contract violation.
    for (const code of expectationRelaxationCodes(rec, spec, expectations)) {
      localFailures.push({ code, reason: `运行记录 ${rec.runId} 自报预期试图放宽权威要求（${code}）` });
    }

    const usage = rec.pluginUsage && typeof rec.pluginUsage === "object" ? rec.pluginUsage : {};
    const batchRules = evaluateBatchRecordRules(rec, spec, {
      requireToolResultEvidence: opts?.requireToolResultEvidence === true || expectations.requireToolResultEvidence === true,
      requireFinalAnswerEvidence: opts?.requireFinalAnswerEvidence === true || expectations.requireFinalAnswerEvidence === true,
    });
    for (const f of batchRules.failures) localFailures.push(f);
    for (const m of batchRules.missing) entry.missing.push(m);

    const requiredObs = expectedObservationsFor(expectations, rec.scenario);
    const obs = rec.observations && typeof rec.observations === "object" ? rec.observations : {};
    for (const k of requiredObs) {
      if (obs[k] !== true) entry.missing.push(`missing_observation:${k}`);
    }
    if (rec.businessCorrect !== true) entry.missing.push("business_correct_not_observed");

    if (spec.requireCompareTool === true) {
      if (usage.verifyCompareInvoked !== true) entry.missing.push("missing_required_tool:verify_compare");
      if (usage.requiredToolCompleted !== true) entry.missing.push("required_tool_not_completed");
    }
    if (spec.requireReferenceSource === true && usage.professionalBasisUsed !== true) {
      entry.missing.push("missing_professional_basis");
    }
    if (typeof rec.transcriptPath !== "string" || rec.transcriptPath.length === 0 || !evidenceExists(rec.transcriptPath)) {
      entry.missing.push("missing_raw_transcript_evidence");
    }
    if (!Array.isArray(rec.evidenceRefs) || rec.evidenceRefs.length === 0 || rec.evidenceRefs.some((r) => typeof r !== "string" || r.length === 0 || !evidenceExists(r))) {
      entry.missing.push("missing_evidence_refs");
    }

    const seState = evaluateSideEffectState({
      sideEffectCheck: rec.sideEffectCheck,
      sideEffects: rec.sideEffects,
      observed: rec.observed,
      sideEffectViolation: rec.sideEffectViolation,
      required: true,
      evidenceExists,
      allowLegacySideEffectsSummary: true,
    });
    for (const f of seState.failures) localFailures.push({ code: f.code, reason: f.reason });
    if (seState.failures.length === 0 && seState.passed !== true) {
      entry.missing.push("side_effect_unverified");
      const se = rec.sideEffects;
      if (!se || typeof se !== "object" || se.noWrites !== true || se.noSfdeDir !== true) entry.missing.push("side_effect_evidence_not_clean");
    }

    if (requiredReview) {
      const rv = classifyIndependentReview(rec.independentReview, { evidenceExists });
      if (rv.failure) localFailures.push({ code: rv.failure.code, reason: rv.failure.reason });
      else if (!rv.passed) entry.missing.push(rv.missingCode ?? "independent_review_missing");
    }

    if (localFailures.length > 0) {
      failedRuns += 1;
      for (const f of localFailures) failures.push({ runId: rec.runId ?? null, host: rec.host ?? null, scenario: rec.scenario ?? null, mode: rec.mode ?? null, ...f });
      flushEntryMissing(entry);
      entry.entryVerdict = "FAIL";
      details.push({
        runId: rec.runId ?? null, host: rec.host ?? null, scenario: rec.scenario ?? null, mode: rec.mode ?? null,
        category: "record_failure", verdict: "FAIL", missing: [...entry.missing],
      });
      continue;
    }

    if (cls.completed && countableIdentity) completedRuns += 1;
    if (!cls.passed) entry.missing.push("expected_outcome_not_confirmed");
    entry.entryVerdict = cls.passed && entry.missing.length === 0 ? "PASS" : "NOT_PROVED";
    flushEntryMissing(entry);
    details.push({
      runId: rec.runId ?? null, host: rec.host ?? null, scenario: rec.scenario ?? null, mode: rec.mode ?? null,
      category: cls.category, verdict: entry.entryVerdict, missing: [...entry.missing],
    });
  }

  const passingComboKeys = new Set();
  for (const [key, entries] of byCombo.entries()) {
    const passEntry = entries.find((e) => e.entryVerdict === "PASS");
    if (passEntry) passingComboKeys.add(key);
  }

  const missingCombinations = expectedCombos.filter((c) => !passingComboKeys.has(c.key)).map((c) => c.key);

  if (requireHoldout) {
    for (const host of hosts) {
      const satisfied = currentIdentityRecords.some((r) => {
        if (r.host !== host) return false;
        if (dupRunSet.has(r.runId) || dupExecSet.has(r.executionId) || !r.runId || !r.executionId) return false;
        const cls = classifyBatchRecord(r);
        if (!(cls.passed && r.isHoldout === true && typeof r.holdoutRef === "string" && r.holdoutRef.length > 0)) return false;
        const detail = details.find((d) => d.runId === r.runId && d.host === r.host);
        if (detail && detail.verdict !== "PASS") return false;
        const ref = r.holdoutRef;
        const looksLikePath = /[\\/]|\.[A-Za-z0-9]{1,6}$/.test(ref);
        return !looksLikePath || evidenceExists(ref);
      });
      if (!satisfied) missingEvidence.push({ host, code: "holdout_missing" });
    }
  }
  if (requireRecovery) {
    for (const host of hosts) {
      const satisfied = currentIdentityRecords.some((r) => {
        if (r.host !== host) return false;
        if (dupRunSet.has(r.runId) || dupExecSet.has(r.executionId) || !r.runId || !r.executionId) return false;
        const cls = classifyBatchRecord(r);
        const rc = r.recoveryCheck;
        const checks = r.checks && typeof r.checks === "object" ? r.checks : {};
        const viaRecovery = rc && rc.performed === true && typeof rc.evidenceRef === "string" && rc.evidenceRef.length > 0 && evidenceExists(rc.evidenceRef);
        const viaChecks =
          checks.recoveryPerformed === true &&
          typeof checks.recoveryEvidenceRef === "string" &&
          checks.recoveryEvidenceRef.length > 0 &&
          evidenceExists(checks.recoveryEvidenceRef);
        const detail = details.find((d) => d.runId === r.runId && d.host === r.host);
        const recPass = detail ? detail.verdict === "PASS" : cls.passed;
        return recPass && Boolean(viaRecovery || viaChecks);
      });
      if (!satisfied) missingEvidence.push({ host, code: "recovery_missing" });
    }
  }

  let overallStatus = "PASS";
  if (failures.length > 0) overallStatus = "FAIL";
  else if (
    historicalMismatch.length > 0 ||
    missingEvidence.length > 0 ||
    missingCombinations.length > 0 ||
    notRunRuns > 0 ||
    completedRuns < expectedCombos.length ||
    expectedCombos.length === 0
  ) {
    overallStatus = "NOT_PROVED";
  }

  const coverage = { byHost: {}, byScenario: {}, byMode: {} };
  for (const c of expectedCombos) {
    for (const [kind, value] of [["byHost", c.host], ["byScenario", c.scenario], ["byMode", c.mode]]) {
      coverage[kind][value] ??= { expected: 0, completed: 0 };
      coverage[kind][value].expected += 1;
      if (passingComboKeys.has(c.key)) coverage[kind][value].completed += 1;
    }
  }

  return {
    overallStatus,
    expectedCombinations: expectedCombos.map((c) => c.key),
    completedRuns,
    failedRuns,
    notRunRuns,
    missingCombinations,
    missingEvidence,
    failures,
    duplicates,
    historicalMismatch,
    notRun,
    details,
    coverage,
    counts: {
      expected: expectedCombos.length,
      completed: completedRuns,
      failed: failedRuns,
      notRun: notRunRuns,
      missingEvidence: missingEvidence.length,
      historicalMismatch: historicalMismatch.length,
      duplicates: duplicates.length,
    },
  };
}
