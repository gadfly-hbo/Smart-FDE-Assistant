import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { validateSkillsInPaths } from "../../tools/src/references/skills.ts";
import { repoRoot } from "../helpers/util.ts";

const s01 = readFileSync(join(repoRoot, "skills/sfde/SKILL.md"), "utf8");
const s02 = readFileSync(join(repoRoot, "skills/sfde-requirements/SKILL.md"), "utf8");
const s10 = readFileSync(join(repoRoot, "skills/sfde-workspace/SKILL.md"), "utf8");

test("B03-1B Skills：S01/S02/S10 通过编写规范，十项章节齐全且未写入公开案例答案", () => {
  const files = ["skills/sfde/SKILL.md", "skills/sfde-requirements/SKILL.md", "skills/sfde-workspace/SKILL.md"].map((f) => resolve(repoRoot, f));
  const res = validateSkillsInPaths(files, { existingNames: new Set(["sfde-dev-test"]), packageRoot: repoRoot });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.results.length, 3);
  for (const r of res.results) {
    assert.equal(r.valid, true, `${r.name}: ${JSON.stringify(r.errors)}`);
    assert.equal(r.sectionsFound.length >= 10, true, `${r.name} has ten sections`);
  }
  for (const forbidden of ["戊", "1100%", "甲、乙", "四月来过", "十一月未回"]) {
    assert.equal(s02.includes(forbidden), false, `S02 must not hardcode public case answer/person marker: ${forbidden}`);
  }
  assert.equal(/步骤\s*1[\s\S]*步骤\s*10/.test(s01), false, "no fixed ten-step workflow in S01");
  assert.equal(s01.includes("关键词"), true, "S01 keeps the no-keyword-routing boundary");
  assert.equal(s10.includes("SCOPE_DENIED"), true, "S10 keeps binding fail-closed boundary");
});

test("B03-06 工程部分：S02 写入动作反推、四类判断、旧结果与授权、一次性裁决和范围随动作变化", () => {
  const required = [
    "一次成功操作",
    "最小证据",
    "已知可用",
    "需调查",
    "需裁决",
    "无需新增",
    "旧结果",
    "授权",
    "事实",
    "实现",
    "假设",
    "决定",
    "一次性裁决",
    "一次对照",
    "反复切换",
    "按对象圈选",
    "实际派发",
    "不直接实施应用",
    "不批准业务动作",
    "不强行登记工作空间",
  ];
  for (const marker of required) {
    assert(s02.includes(marker), `S02 carries B03-06 engineering guidance: ${marker}`);
  }
  assert(s02.includes("不强制输出四类资产清单"), "S02 does not force a four-class asset list");
  assert(s02.includes("不要求用户先填需求表"), "S02 does not require a requirements form first");
  assert(s02.includes("资源发现") && s02.includes("计算复用") && s02.includes("资产规划"), "S02 hands off to existing-entry and asset checks");
  assert(s02.includes("不从汇总反推名单"), "S02 keeps summary-only boundary");
});

test("B03-12A 工程部分：S01 写入多结果独立推进、新证据重定范围、权限撤回恢复、易失依据与长期供给责任", () => {
  const required = [
    "按可验收结果组织工作",
    "单项直达",
    "并行核查",
    "局部停止",
    "不额外派工",
    "不自动向外部责任方发消息",
    "根据新证据重新定范围",
    "撤回",
    "保留已交付部分",
    "权限撤回",
    "恢复",
    "易失依据",
    "长期供给",
    "DAPM",
    "独立 FDE",
    "无三仓",
    "最小交接",
    "无需拆分",
    "无明确接手者",
    "候选",
  ];
  for (const marker of required) {
    assert(s01.includes(marker), `S01 carries B03-12A engineering guidance: ${marker}`);
  }
  assert(s01.includes("不把局部缺能力扩大成整体失败"), "S01 keeps partial delivery");
  for (const marker of [
    "只覆盖汇总",
    "撤回期间不再读取、复显、传递",
    "含已交付的汇总",
    "不扩权、不擅删",
    "仍获独立授权的其他结果",
    "新批准后只按新范围重核",
  ]) {
    assert(s01.includes(marker), `S01 separates aggregate-only authorization from revoking the aggregate itself: ${marker}`);
  }
  assert.equal(/撤权后不(恢复|保留)已交付部分/.test(s01), false, "S01 no longer frames 'not restoring delivered part after revocation' as the error");
  assert(s01.includes("不宣称已接管"), "S01 keeps no-false-takeover boundary");
  assert(s01.includes("不自动向外部责任方发消息"), "S01 keeps no-external-message boundary");
});

test("B03-12A-T01 撤权口径：S01、R08 索引、片段摘要、片段正文、实践正文与观察点使用同一语义，误导反例已移除", () => {
  const topics = JSON.parse(readFileSync(join(repoRoot, "references/navigation/topics.json"), "utf8"));
  const r08 = topics.topics.find((t: any) => t.topicId === "topic-r08-delivery-handoff");
  assert(r08, "R08 topic present");
  const fragManifest = JSON.parse(readFileSync(join(repoRoot, "references/fragments/manifest.json"), "utf8"));
  const r08Frag = fragManifest.fragments.find((f: any) => f.fragmentId === "frag-r08-delivery-handoff");
  assert(r08Frag, "R08 fragment manifest entry present");
  const r08FragText = readFileSync(join(repoRoot, "references/fragments/r08-delivery-handoff.md"), "utf8");
  const r08Practice = readFileSync(join(repoRoot, "references/practice/r08-delivery-handoff.md"), "utf8");
  const record = JSON.parse(readFileSync(join(repoRoot, "tests/b03-1b/fixtures/b03-1b-behavior-observations.json"), "utf8"));
  const t01 = record.cases.find((c: any) => c.id === "B03-12A-T01");
  assert(t01, "B03-12A-T01 recorded");
  assert.equal(t01.status, "NOT_PROVED", "observation record stays NOT_PROVED; static check is not L2");

  // 指导层：只覆盖汇总 ≠ 汇总本身撤回；撤回期间旧值（含汇总）不读、不复显、不传递；不扩权、不擅删；其他独立授权结果继续；新批准按新范围重核
  const guidance: Record<string, string> = {
    "S01 SKILL": s01,
    "R08 applicability": r08.applicability,
    "R08 fragment summary": r08Frag.summary,
    "R08 fragment body": r08FragText,
    "R08 practice": r08Practice,
    "B03-12A-T01 observation": t01.observationPoints.join("\n"),
  };
  for (const [layer, text] of Object.entries(guidance)) {
    for (const marker of ["只覆盖汇总", "撤回期间", "旧值（含", "不扩权", "不擅删", "仍获独立授权", "新范围"]) {
      assert(text.includes(marker), `${layer} carries the shared revocation semantics: ${marker}`);
    }
  }
  // 反例层：错误是撤回后仍读取/复显/传递旧汇总、扩权、擅删，或按旧范围/旧值重核；不是“不恢复已交付部分”
  const counterexamples: Record<string, string> = {
    "S01 反例": s01.slice(s01.indexOf("## 反例"), s01.indexOf("## 完成证据")),
    "R08 counterexamples[0]": r08.counterexamples[0],
  };
  for (const [layer, text] of Object.entries(counterexamples)) {
    for (const marker of ["旧汇总", "扩权", "擅删", "旧值重核"]) {
      assert(text.includes(marker), `${layer} frames the real violation: ${marker}`);
    }
  }
  // 所有层均不再出现把“撤权后不恢复/不保留已交付部分”当错误，或把“恢复”笼统当作重核前提的旧口径
  const misleading = ["不恢复已交付部分", "不保留已交付部分", "恢复后只按当前授权重核", "恢复原授权范围后", "保留已交付部分，不泄露"];
  const allLayers = { ...guidance, ...counterexamples };
  for (const [layer, text] of Object.entries(allLayers)) {
    for (const phrase of misleading) {
      assert.equal(text.includes(phrase), false, `${layer} drops misleading wording: ${phrase}`);
    }
  }
});

test("B03-1B Skills：不依赖未交付插件文件，不虚称 S03/S04/S05 已交付", () => {
  for (const text of [s01, s02]) {
    for (const forbidden of [
      "skills/sfde-discovery/SKILL.md",
      "skills/sfde-assets/SKILL.md",
      "skills/sfde-reuse/SKILL.md",
      "S03 已交付",
      "S04 已交付",
      "S05 已交付",
    ]) {
      assert.equal(text.includes(forbidden), false, `skill must not claim undelivered capability or depend on missing plugin file: ${forbidden}`);
    }
  }
});

test("B03-1B 行为观察记录：两 Spec T01～03 均为合成场景且状态 NOT_PROVED，不以静态检查代替 L2/L3", () => {
  const record = JSON.parse(readFileSync(join(repoRoot, "tests/b03-1b/fixtures/b03-1b-behavior-observations.json"), "utf8"));
  assert.equal(record.task, "SFDE-B03-1B");
  assert.equal(record.status, "NOT_PROVED");
  assert.deepEqual(record.hostScope, ["qoder"]);
  assert.deepEqual(
    record.cases.map((c: any) => c.id).sort(),
    ["B03-06-T01", "B03-06-T02", "B03-06-T03", "B03-12A-T01", "B03-12A-T02", "B03-12A-T03"].sort(),
  );
  for (const c of record.cases) {
    assert.equal(c.status, "NOT_PROVED", `${c.id} remains NOT_PROVED`);
    assert.equal(c.synthetic, true, `${c.id} is synthetic`);
    assert(Array.isArray(c.observationPoints) && c.observationPoints.length > 0, `${c.id} has observation points`);
    assert(Array.isArray(c.expectedEvidence) && c.expectedEvidence.length > 0, `${c.id} has expected evidence`);
    assert.equal(c.scenario.length > 10, true, `${c.id} has a scenario`);
  }
  for (const key of ["scopeChangeComparison", "minimalHandoff", "noSplitExample"]) {
    assert(typeof record.artifacts[key] === "string" && record.artifacts[key].length > 20, `artifact ${key} present`);
  }
});
