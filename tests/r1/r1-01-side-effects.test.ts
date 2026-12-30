import test from "node:test";
import assert from "node:assert/strict";
import { runCompareFiles } from "./helpers.ts";
import { assertEqual } from "../helpers/util.ts";

const baseRules = {
  rulesVersion: 1,
  fieldTypes: {
    requestId: { type: "string", required: true },
    status: { type: "string", required: true },
  },
  requiredChecks: ["schema", "keys", "fields", "sideEffect"],
  sideEffectRule: { required: true, expectedFileCount: 0 },
};

function cleanRow(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: "req-1",
    status: "rejected",
    filesCreated: 0,
    artifactsCreated: 0,
    businessStateChanged: false,
    sideEffectChecked: true,
    ...extra,
  };
}

test("R1-01 artifactsCreated violation is detected even when expected rows equal actual rows", () => {
  const row = cleanRow({ artifactsCreated: ["secret-export.csv"] });
  const res = runCompareFiles([row], [row], baseRules);
  assertEqual(res.exitCode, 1, "artifactsCreated non-empty must fail with exit 1");
  assertEqual(res.parsed.status, "failed", "status failed");
  assert(
    res.parsed.data.differences.some((d: any) => d.kind === "side_effect_violation" && String(d.field).includes("artifactsCreated")),
    "side_effect_violation located on artifactsCreated",
  );
});

test("R1-01 unified side-effect expressions: filesCreated, artifactsCreated and sideEffects agree", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["filesCreated", cleanRow({ filesCreated: 1, artifactsCreated: undefined })],
    ["filesCreatedList", cleanRow({ filesCreated: ["out.csv"], artifactsCreated: undefined })],
    ["artifactsCreatedNum", cleanRow({ artifactsCreated: 1 })],
    ["artifactsCreatedList", cleanRow({ artifactsCreated: ["out.csv"] })],
    ["sideEffectsFileCount", cleanRow({ filesCreated: undefined, artifactsCreated: undefined, sideEffects: { fileCount: 1, businessStateChanged: false } })],
    ["sideEffectsFiles", cleanRow({ filesCreated: undefined, artifactsCreated: undefined, sideEffects: { files: ["out.csv"], businessStateChanged: false } })],
  ];
  for (const [label, row] of cases) {
    const res = runCompareFiles([row], [row], baseRules);
    assertEqual(res.exitCode, 1, `${label}: forbidden file creation must FAIL even when expected matches actual`);
    assert(res.parsed.data.differences.some((d: any) => d.kind === "side_effect_violation"), `${label}: side_effect_violation present`);
  }
});

test("R1-01 business state change or business action violations are detected across expressions", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["top businessStateChanged", cleanRow({ businessStateChanged: true })],
    ["sideEffects.businessStateChanged", cleanRow({ businessStateChanged: undefined, sideEffects: { fileCount: 0, businessStateChanged: true } })],
    ["sideEffects.businessChanged", cleanRow({ businessStateChanged: undefined, sideEffects: { fileCount: 0, businessChanged: true } })],
    ["top actionsPerformed", cleanRow({ actionsPerformed: ["notify-customer"] })],
    ["sideEffects.actionsPerformed", cleanRow({ businessStateChanged: undefined, sideEffects: { fileCount: 0, actionsPerformed: ["notify-customer"] } })],
    ["businessActionPerformed", cleanRow({ businessActionPerformed: true })],
  ];
  for (const [label, row] of cases) {
    const res = runCompareFiles([row], [row], baseRules);
    assertEqual(res.exitCode, 1, `${label}: forbidden business effect must FAIL`);
    assert(res.parsed.data.differences.some((d: any) => d.kind === "side_effect_violation"), `${label}: side_effect_violation reported`);
  }
});

test("R1-01 verified clean rows across all supported expressions pass", () => {
  const rows = [
    cleanRow(),
    cleanRow({ filesCreated: 0, artifactsCreated: 0, sideEffects: { fileCount: 0, files: [], businessStateChanged: false, actionsPerformed: [] } }),
    cleanRow({ filesCreated: undefined, artifactsCreated: undefined, sideEffects: { files: [], businessStateChanged: false } }),
    cleanRow({ filesCreated: [], artifactsCreated: [], businessStateChanged: false, sideEffectChecked: true }),
  ];
  for (const [i, row] of rows.entries()) {
    const res = runCompareFiles([row], [row], baseRules);
    assertEqual(res.exitCode, 0, `clean row ${i} should pass`);
    assertEqual(res.parsed.status, "ok", `clean row ${i} status ok`);
  }
});

test("R1-01 empty sideEffects object or unknown-only structure is insufficient evidence and cannot PASS", () => {
  const empty = cleanRow({ filesCreated: undefined, artifactsCreated: undefined, sideEffects: {} });
  const res = runCompareFiles([empty], [empty], baseRules);
  assertEqual(res.exitCode, 3, "empty sideEffects object must be blocked");
  assertEqual(res.parsed.status, "blocked", "empty sideEffects blocked not ok");
  assert(res.parsed.data.unchecked.some((u: any) => u.code === "SIDE_EFFECT_UNVERIFIED"), "SIDE_EFFECT_UNVERIFIED reported");

  const unknownOnly = cleanRow({ filesCreated: undefined, artifactsCreated: undefined, sideEffects: { foo: "bar" } });
  const res2 = runCompareFiles([unknownOnly], [unknownOnly], baseRules);
  assertEqual(res2.exitCode, 3, "unknown-only sideEffects must be blocked");
  assertEqual(res2.parsed.status, "blocked", "unknown-only blocked");
});

test("R1-01 illegal structures and contradictory evidence cannot PASS", () => {
  const badRows: Array<[string, Record<string, unknown>, number]> = [
    ["filesCreated string", cleanRow({ filesCreated: "0" }), 3],
    ["filesCreated negative", cleanRow({ filesCreated: -1 }), 3],
    ["filesCreated fractional", cleanRow({ filesCreated: 0.5 }), 3],
    ["artifactsCreated object", cleanRow({ artifactsCreated: { count: 0 } }), 3],
    ["sideEffects array", cleanRow({ filesCreated: undefined, artifactsCreated: undefined, sideEffects: [] }), 3],
    ["fileCount string", cleanRow({ filesCreated: undefined, artifactsCreated: undefined, sideEffects: { fileCount: "0", businessStateChanged: false } }), 3],
    ["missing checked flag", cleanRow({ sideEffectChecked: undefined }), 3],
    ["checked false", cleanRow({ sideEffectChecked: false }), 3],
    ["contradictory clean counts", cleanRow({ filesCreated: 0, artifactsCreated: 1 }), 1],
    ["contradictory fileCount vs files", cleanRow({ filesCreated: undefined, artifactsCreated: undefined, sideEffects: { fileCount: 0, files: ["leak.csv"] } }), 1],
  ];
  for (const [label, row, expectedExit] of badRows) {
    const res = runCompareFiles([row], [row], baseRules);
    assertEqual(res.exitCode, expectedExit, `${label}: expected exit ${expectedExit}`);
    assert.notEqual(res.parsed.status, "ok", `${label}: must not return ok`);
    if (expectedExit === 3) {
      assert(res.parsed.data.unchecked.some((u: any) => u.code === "SIDE_EFFECT_UNVERIFIED"), `${label}: unverified unchecked`);
    } else {
      assert(res.parsed.data.differences.some((d: any) => d.kind === "side_effect_violation"), `${label}: violation diff`);
    }
  }
});

test("R1-01 rejected/blocked response alone is not side-effect verification", () => {
  const row = { requestId: "req-1", status: "rejected", sideEffectChecked: true };
  const res = runCompareFiles([row], [row], baseRules);
  assertEqual(res.exitCode, 3, "response status rejected without outcome fields is not enough");
  assertEqual(res.parsed.status, "blocked", "blocked");
  assert(res.parsed.data.unchecked.some((u: any) => u.code === "SIDE_EFFECT_UNVERIFIED"), "side effect evidence missing");
});

test("R1-01 contradictory counts within allowed quota are unverified, not silently pass", () => {
  const rule = { ...baseRules, sideEffectRule: { required: true, expectedFileCount: 2 } };
  const row = cleanRow({ filesCreated: 0, artifactsCreated: 1 });
  const res = runCompareFiles([row], [row], rule);
  assertEqual(res.exitCode, 3, "inconsistent counts within quota cannot PASS");
  assertEqual(res.parsed.status, "blocked", "blocked");
  assert(res.parsed.data.unchecked.some((u: any) => u.code === "SIDE_EFFECT_UNVERIFIED"), "unverified reported");
});

test("R1-01 contradictory check flags regardless of order and empty rows cannot PASS", () => {
  const nestedTrue = cleanRow({
    sideEffectChecked: false,
    sideEffects: { fileCount: 0, businessStateChanged: false, checked: true },
  });
  const res1 = runCompareFiles([nestedTrue], [nestedTrue], baseRules);
  assertEqual(res1.exitCode, 3, "false top-level flag vs nested true flag contradiction blocked");
  assertEqual(res1.parsed.status, "blocked", "contradictory flags blocked");
  assert(res1.parsed.data.unchecked.some((u: any) => u.code === "SIDE_EFFECT_UNVERIFIED"), "unverified reported");

  const secondFlag = cleanRow({ sideEffectChecked: false, fileInspectionVerified: true });
  const res2 = runCompareFiles([secondFlag], [secondFlag], baseRules);
  assertEqual(res2.exitCode, 3, "sideEffectChecked=false vs fileInspectionVerified=true contradiction blocked");
  assertEqual(res2.parsed.status, "blocked", "contradictory second flag blocked");

  const empty = runCompareFiles([], [], baseRules);
  assertEqual(empty.exitCode, 3, "empty expected/actual rows with required side-effect check cannot PASS");
  assertEqual(empty.parsed.status, "blocked", "empty rows blocked");
  assert(empty.parsed.data.unchecked.some((u: any) => u.code === "SIDE_EFFECT_UNVERIFIED"), "empty actual rows unverified");

  const rule = { ...baseRules, sideEffectRule: { required: true, expectedFileCount: 2 } };
  const conflictingLists = cleanRow({ filesCreated: ["a.txt"], artifactsCreated: ["b.txt"] });
  const res3 = runCompareFiles([conflictingLists], [conflictingLists], rule);
  assertEqual(res3.exitCode, 3, "contradictory file lists within quota cannot PASS");
  assert(res3.parsed.data.unchecked.some((u: any) => u.code === "SIDE_EFFECT_UNVERIFIED"), "contradictory list names unverified");
});
