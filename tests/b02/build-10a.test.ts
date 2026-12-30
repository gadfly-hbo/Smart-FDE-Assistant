import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { makeBroker, addPolicy, runNamed } from "../helpers/b02-harness.ts";
import { adaptTabular, type InputSpec } from "../../tools/src/result/adapters.ts";
import { buildXlsxBuffer, parseXlsxRows, readZipEntries } from "../../tools/src/result/xlsx.ts";
import { renderReportHtml } from "../../tools/src/result/render.ts";

function tempRoot(prefix: string): string { return mkdtempSync(join(tmpdir(), `sfde-b02-${prefix}-`)); }
function snap(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string) => {
    if (!existsSync(d)) return;
    out[rel || "."] = "dir";
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r);
      else out[r] = readFileSync(p).toString("base64") + ":" + statSync(p).size;
    }
  };
  walk(dir, "");
  return out;
}
const SPEC: InputSpec = {
  columns: [
    { name: "storeCode", type: "string", key: true, nullable: false, semantic: "门店标识" },
    { name: "period", type: "string", key: true, nullable: false, semantic: "月份" },
    { name: "count", type: "number", unit: "人", nullable: true, semantic: "人数" },
  ],
  scope: "synthetic-comparison",
  periods: ["2026-10", "2026-11"],
  sourceRefs: ["fixture:comparison"],
};

test("SFDE-10A-T01/AC01 CSV/JSON/XLSX same facts, leading zeros preserved, duplicate keys located, formula text never executed", () => {
  const rowsCsv = "storeCode,period,count\n01,2026-10,20\n01,2026-11,30\n03,2026-10,0\n04,2026-10,\n05,2026-11,=SUM(A1:A2)\n05,2026-11,<script>alert(1)</script>\n";
  const csv = adaptTabular("csv", rowsCsv, SPEC);
  assert.equal(csv.valid, false, "duplicate key 05/2026-11 must fail validation");
  assert.ok(csv.issues.some((i) => i.code === "DUPLICATE_KEY" && i.row === 6), "duplicate key row localized");
  const dedupCsv = "storeCode,period,count\n01,2026-10,20\n01,2026-11,30\n03,2026-10,0\n04,2026-10,\n05,2026-11,10\n06,2026-11,11\n";
  const c = adaptTabular("csv", dedupCsv, SPEC);
  assert.equal(c.valid, true);
  // JSON equivalent
  const jsonVal = [
    { storeCode: "01", period: "2026-10", count: 20 }, { storeCode: "01", period: "2026-11", count: 30 },
    { storeCode: "03", period: "2026-10", count: 0 }, { storeCode: "04", period: "2026-10", count: null },
    { storeCode: "05", period: "2026-11", count: "=SUM(A1:A2)" }, { storeCode: "06", period: "2026-11", count: "<script>alert(1)</script>" },
  ];
  // Build XLSX via our zero-dependency writer (all text/numbers, leading zero code as string)
  const xbuf = buildXlsxBuffer([
    ["storeCode", "period", "count"], ["01", "2026-10", 20], ["01", "2026-11", 30], ["03", "2026-10", 0],
    ["04", "2026-10", ""], ["05", "2026-11", 10], ["06", "2026-11", 11],
  ]);
  const entries = readZipEntries(xbuf);
  const sheetXml = entries.get("xl/worksheets/sheet1.xml")!.toString("utf8");
  assert.equal(sheetXml.includes("<f>"), false, "formula text must never be written as formula element");
  assert.equal(sheetXml.includes("<f "), false);
  const parsed = parseXlsxRows(xbuf);
  assert.equal(parsed[1][0], "01", "leading zero preserved in xlsx readback");
  assert.equal(parsed[5][2], "10");
  const xbufFormulaText = buildXlsxBuffer([["code", "note"], ["A1", "=SUM(A1:A2)"]]);
  assert.equal(readZipEntries(xbufFormulaText).get("xl/worksheets/sheet1.xml")!.toString("utf8").includes("<f>"), false, "formula text stored as inline string never as formula");
  assert.equal(parseXlsxRows(xbufFormulaText)[1][1], "=SUM(A1:A2)");
  const x = adaptTabular("xlsx", xbuf, SPEC);
  assert.equal(x.valid, true, JSON.stringify(x.issues));
  // Numeric column rejects formula-like text as invalid input with row/column localization
  const numericFormula = adaptTabular("csv", "storeCode,period,count\n05,2026-11,=SUM(A1:A2)\n", SPEC);
  assert.equal(numericFormula.valid, false, "non-numeric in number column rejected and located");
  assert.ok(numericFormula.issues.some((i) => i.code === "INVALID_VALUE" && i.column === "count"));
  const numericScript = adaptTabular("csv", "storeCode,period,count\n06,2026-11,<script>alert(1)</script>\n", SPEC);
  assert.equal(numericScript.valid, false);
  assert.ok(numericScript.issues.some((i) => i.code === "INVALID_VALUE" && i.column === "count"));
  // Use consistent valid dataset across three formats (no invalid number): count column numeric for 05/06 via separate string column test
  const consistentCsv = "storeCode,period,count\n01,2026-10,20\n01,2026-11,30\n03,2026-10,0\n04,2026-10,\n";
  const consistentJson = JSON.stringify([{ storeCode: "01", period: "2026-10", count: 20 }, { storeCode: "01", period: "2026-11", count: 30 }, { storeCode: "03", period: "2026-10", count: 0 }, { storeCode: "04", period: "2026-10", count: null }]);
  const consistentXlsx = buildXlsxBuffer([["storeCode", "period", "count"], ["01", "2026-10", 20], ["01", "2026-11", 30], ["03", "2026-10", 0], ["04", "2026-10", ""]]);
  const rc = adaptTabular("csv", consistentCsv, SPEC);
  const rj = adaptTabular("json", consistentJson, SPEC);
  const rx = adaptTabular("xlsx", consistentXlsx, SPEC);
  assert.equal(rc.valid && rj.valid && rx.valid, true);
  const norm = (r: any) => r.result.rows.map((row: any) => ({ key: row.key, values: row.values, states: row.states }));
  assert.deepEqual(norm(rc), norm(rj), "CSV and JSON produce identical business facts");
  assert.deepEqual(norm(rc), norm(rx), "CSV and XLSX produce identical business facts");
  assert.equal(rc.result.rows[0].key.storeCode, "01", "stable key keeps leading zero string identity");
  assert.equal(typeof rc.result.rows[0].key.storeCode, "string");
  assert.equal(rc.result.rows[2].states.count, "observed");
  assert.equal(rc.result.rows[2].values.count, 0, "verified zero is observed zero");
  assert.equal(rc.result.rows[3].states.count, "missing");
  assert.equal(rc.result.rows[3].values.count, null, "missing is distinct from zero");
  // Formula-like text in a string column never executed and rendered escaped literal
  const strSpec: InputSpec = { columns: [{ name: "code", type: "string", key: true, nullable: false }, { name: "note", type: "string", nullable: true }] };
  const f = adaptTabular("xlsx", xbufFormulaText, { columns: [{ name: "code", type: "string", key: true, nullable: false }, { name: "note", type: "string", nullable: true }] });
  assert.equal(f.valid, true);
  assert.equal(f.result.rows[0].values.note, "=SUM(A1:A2)", "xlsx formula text kept literal");
  const f2 = adaptTabular("csv", "code,note\nA1,\"=SUM(1,2)\"\nA2,<script>alert(1)</script>\n", strSpec);
  assert.equal(f2.valid, true);
  assert.equal(f2.result.rows[0].values.note, "=SUM(1,2)", "formula-like text kept literal");
  assert.equal(f2.result.limitations.includes("formula_like_text_kept_literal_not_executed"), true);
  const html = renderReportHtml(f2.result);
  assert.ok(html.includes("=SUM(1,2)"));
  assert.equal(html.includes("<script>alert(1)</script>"), false, "raw script tag must be escaped");
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
});

test("SFDE-10A-T02/AC02 build list/inspect, build init isolation & replaceable display, TARGET_EXISTS protects user copy, invalid input rejects without files", async () => {
  const root = tempRoot("b10a");
  try {
    const workspace = join(root, "ws");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "input.csv"), "storeCode,period,count\n01,2026-10,20\n01,2026-11,30\n03,2026-10,0\n04,2026-10,\n");
    writeFileSync(join(workspace, "bad.csv"), "storeCode,period,count\n01,2026-10,not-a-number\n");
    writeFileSync(join(workspace, "dup.csv"), "storeCode,period,count\n01,2026-10,1\n01,2026-10,2\n");
    const list = await runNamed("build.list", {}, null, {});
    assert.equal(list.status, "ok");
    assert.ok(list.data.items.some((i: any) => i.templateRef === "template:comparison-view"));
    const insp = await runNamed("build.inspect", { templateRef: "template:comparison-view" }, null, {});
    assert.equal(insp.status, "ok");
    assert.equal(Array.isArray(insp.data.inputSpec.columns), true);
    assert.equal(insp.data.runtimeRequirements.node, ">=20.0.0");
    assert.equal(typeof insp.data.exampleRef, "string");
    const missingTpl = await runNamed("build.inspect", { templateRef: "template:none-such" }, null, {});
    assert.equal(missingTpl.status, "blocked");
    assert.equal(missingTpl.issues[0].code, "REFERENCE_MISSING");

    const broker = makeBroker();
    const noWrite = addPolicy(broker, { enterpriseRef: "unused", allowedRoots: [workspace], actions: ["build.read"] });
    const hostContext = { baseDir: workspace, allowedRoots: [workspace] };
    const deniedInit = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "builds/demo" }, broker, { bindingRef: noWrite, operationKey: "bi-deny", hostContext });
    assert.equal(deniedInit.status, "blocked");
    assert.equal(deniedInit.issues[0].code, "SCOPE_DENIED");
    assert.equal(existsSync(join(workspace, "builds", "demo")), false, "unauthorized init creates no files");

    const builder = addPolicy(broker, { enterpriseRef: "local-synthetic", allowedRoots: [workspace], actions: ["*"] });
    const badNum = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "bad.csv", targetRef: "builds/bad" }, broker, { bindingRef: builder, operationKey: "bi-bad", hostContext });
    assert.equal(badNum.status, "blocked");
    assert.equal(badNum.issues[0].code, "INVALID_INPUT");
    assert.equal(badNum.data.validation.valid, false);
    assert.equal(existsSync(join(workspace, "builds", "bad")), false, "invalid input never produces files or fake success");
    const dupRes = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "dup.csv", targetRef: "builds/dup" }, broker, { bindingRef: builder, operationKey: "bi-dup", hostContext });
    assert.equal(dupRes.status, "blocked");
    assert.ok(dupRes.data.validation.issues.some((i: any) => i.code === "DUPLICATE_KEY"));

    const init = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "builds/demo" }, broker, { bindingRef: builder, operationKey: "bi-1", hostContext });
    assert.equal(init.status, "ok", JSON.stringify(init.response));
    const targetDir = join(workspace, "builds", "demo");
    assert.deepEqual(init.data.outputs.map((o: any) => o.path).sort(), ["data.json", "render.mjs", "report.html", "template.json"]);
    assert.equal(init.data.created, true);
    const report = readFileSync(join(targetDir, "report.html"), "utf8");
    assert.ok(report.includes("01") && report.includes("30") && report.includes("缺失"));
    // Replay same operationKey+input returns created=false without overwrite
    const replay = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "builds/demo" }, broker, { bindingRef: builder, operationKey: "bi-1", hostContext });
    assert.equal(replay.status, "ok");
    assert.equal(replay.data.created, false);
    // User modifies copy then re-init MUST NOT overwrite
    writeFileSync(join(targetDir, "report.html"), "<html>USER EDITED</html>\n");
    const afterEdit = snap(targetDir);
    const reinit = await runNamed("build.init", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "builds/demo" }, broker, { bindingRef: builder, operationKey: "bi-2", hostContext });
    assert.equal(reinit.status, "blocked");
    assert.equal(reinit.issues[0].code, "TARGET_EXISTS");
    assert.deepEqual(snap(targetDir), afterEdit, "user-modified copy untouched");
    // Replace input: run copied standalone render.mjs with new normalized data JSON
    const newData = { schemaVersion: 1, scope: "s", periods: ["2026-11"], sourceRefs: [], snapshotAt: null, columns: [{ name: "storeCode", type: "string", unit: null, nullable: false, key: true, semantic: "storeCode" }, { name: "count", type: "number", unit: "人", nullable: true, key: false, semantic: "count" }], rows: [{ rowIndex: 1, key: { storeCode: "09" }, values: { storeCode: "09", count: 99 }, states: { storeCode: "observed", count: "observed" } }], comparisonBasis: {}, eligibleCount: 1, excluded: [], issues: [], limitations: [] };
    writeFileSync(join(targetDir, "new-data.json"), JSON.stringify(newData));
    const run = spawnSync(process.execPath, ["render.mjs", "--input", "new-data.json", "--output", "report-new.html"], { cwd: targetDir, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const reportNew = readFileSync(join(targetDir, "report-new.html"), "utf8");
    assert.ok(reportNew.includes("09") && reportNew.includes("99"));
    assert.equal(readFileSync(join(targetDir, "data.json"), "utf8").includes("\"storeCode\": \"01\""), true, "original data untouched by new render");
    // build check valid input on modified target: ok, no overwrite, reports existing outputs
    const beforeCheck = snap(targetDir);
    const chk = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "builds/demo" }, broker, { bindingRef: builder, hostContext });
    assert.equal(chk.status, "partial", JSON.stringify(chk.response));
    assert.equal(chk.data.validation.displayConsistent, "unverified", "fully replaced HTML without embedded business result is reported unverified, not failed data");
    assert.equal(chk.data.validation.inputMatchesResult, true);
    assert.equal(chk.data.outputs.every((o: any) => o.exists === true && /^[0-9a-f]{64}$/.test(o.sha256)), true);
    assert.deepEqual(snap(targetDir), beforeCheck, "build check is read-only and never overwrites modified copy");
    const chkBad = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "bad.csv", targetRef: "builds/demo" }, broker, { bindingRef: builder, hostContext });
    assert.equal(chkBad.status, "blocked");
    assert.equal(chkBad.issues[0].code, "INVALID_INPUT");
    // Missing target rejected without creating files
    const missingTarget = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "builds/absent" }, broker, { bindingRef: builder, hostContext });
    assert.equal(missingTarget.status, "failed");
    assert.equal(missingTarget.issues[0].code, "RESOURCE_MISSING");
    assert.equal(existsSync(join(workspace, "builds", "absent")), false);
    // Target missing report.html -> failed RESOURCE_MISSING and does not recreate
    rmSync(join(targetDir, "report.html"));
    const beforeMissing = snap(targetDir);
    const chkMissing = await runNamed("build.check", { templateRef: "template:comparison-view", inputRef: "input.csv", targetRef: "builds/demo" }, broker, { bindingRef: builder, hostContext });
    assert.equal(chkMissing.status, "failed");
    assert.equal(chkMissing.data.validation.missingOutputs.includes("report.html"), true);
    assert.deepEqual(snap(targetDir), beforeMissing, "check does not repair/create missing outputs");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
