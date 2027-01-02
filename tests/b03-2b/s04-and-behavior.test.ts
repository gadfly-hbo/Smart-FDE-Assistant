// SFDE-B03-2B（08B）S04 单入口（A/B 可用、C 与 D 按包内专题条件引导）与行为观察记录状态。
// B03-2D（08D）增量同步：D 方向由“未交付、只列交接条件”改为按包内 topic-r06-ontology 条件引导，与 C 方向同一写法。
import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter, validateSkillsInPaths } from "../../tools/src/references/skills.ts";
import { validateReferences } from "../../tools/src/references/validate.ts";
import { makeTempDir, readJson, repoRoot, runSfdeRaw } from "../helpers/util.ts";
import { ensureMinimalPackage } from "./ensure-package.ts";

const pkgRoot = ensureMinimalPackage();

test("S04 单入口：A/B 可用、C 按 topic-r05-knowledge、D 按 topic-r06-ontology 条件引导，并通过编写规范", () => {
  const skillPath = join(pkgRoot, "skills/sfde-assets/SKILL.md");
  const s04 = readFileSync(skillPath, "utf8");
  const valid = validateSkillsInPaths([skillPath], {
    existingNames: new Set(["sfde", "sfde-requirements", "sfde-workspace", "sfde-discovery", "sfde-dev-test"]),
    packageRoot: pkgRoot,
  });
  assert.equal(valid.ok, true, JSON.stringify(valid.errors));
  assert.equal(valid.results[0].sectionsFound.length, 10);

  for (const required of [
    "A 规划与正式化",
    "B 数据工程",
    "C 知识工程",
    "D 本体工程",
    "topic-r05-knowledge",
    "知识工程缺口",
    "topic-r06-ontology",
    "本体工程缺口",
    "D 方向（08D）按本包是否存在 `topic-r06-ontology`",
    "修订 `B03-R04-2027.02`",
    "resources/examples/e01/",
    "08B",
    "08C",
    "08D",
    "零建设",
    "活动店口径",
    "责任店口径",
    "`matched` 与 `matchedTopics`",
    "才按 C04 信封读取 `status`、`issues[].code` 与 `data`",
  ]) {
    assert.ok(s04.includes(required), `S04 contains: ${required}`);
  }
  for (const forbidden of [
    "/Users/",
    "08B 已交付",
    "08C 已交付",
    "08D 已交付",
    "references/practice/r05",
    "S05 已交付",
    "S05 尚未交付",
    "factVersion",
  ]) {
    assert.equal(s04.includes(forbidden), false, `S04 must not contain: ${forbidden}`);
  }

  // C 方向条件分支与实际包内 topic-r05-knowledge 存在性一致（兼容 08C 合入后的组合候选）
  const res = runSfdeRaw(join(pkgRoot, "tools/reference-cli.mjs"), ["lookup", "--topic", "topic-r05-knowledge", "--depth", "topic", "--json"], { cwd: makeTempDir("b03-2b-c-lookup-") });
  const topicExists = res.parsed?.matched === true && Array.isArray(res.parsed?.matchedTopics) && res.parsed.matchedTopics.some((t: any) => t.topicId === "topic-r05-knowledge");
  if (topicExists) {
    assert.equal(res.exitCode, 0);
    assert.equal(res.parsed.ok, true);
  } else {
    assert.notEqual(res.exitCode, 0, "缺失专题时 lookup --topic 返回非零");
    assert.equal(res.parsed.ok, false);
    assert.equal(res.parsed.issues[0].code, "TOPIC_NOT_FOUND");
  }
  assert.ok(s04.includes("TOPIC_NOT_FOUND"), "S04 说明如何判 topic 不存在");
});

test("行为观察记录：B03-08-T02/T03 与原 08 T01～T08 均声明 NOT_PROVED，不代签验收", () => {
  const record = readJson(join(repoRoot, "tests/b03-2b/fixtures/behavior-observations.json"));
  assert.equal(record.status, "NOT_PROVED");
  assert.equal(record.synthetic, true);
  assert.deepEqual(record.hostScope, ["qoder"]);
  assert.ok(record.note.includes("不构成 L2/L3 行为证明"));
  const ids = record.cases.map((c: any) => c.id);
  assert.ok(ids.includes("B03-08-T02") && ids.includes("B03-08-T03") && ids.includes("SFDE-08-T01～T08"));
  for (const c of record.cases) {
    assert.equal(c.status, "NOT_PROVED");
    assert.equal(c.observationPoints.length, 6);
    assert.ok(c.l1Checks.length > 0);
  }
});

test("R07 S04 发现描述与 when_to_use 覆盖知识提取、程序制度冲突与 S02 需求澄清边界，旧 .01 漂移被拒", () => {
  const skillPath = join(pkgRoot, "skills/sfde-assets/SKILL.md");
  const s04 = readFileSync(skillPath, "utf8");
  const fm = parseFrontmatter(s04);
  const description = String(fm.data.description ?? "");
  assert.ok(description.length > 20 && description.length <= 1024, `description 精简且不超 1024 字符（实际 ${description.length}）`);
  for (const required of ["知识提取", "程序", "制度", "S02", "sfde-requirements", "不用于"]) {
    assert.ok(description.includes(required), `S04 description 包含 ${required}`);
  }
  const whenToUse = Array.isArray(fm.data.when_to_use) ? fm.data.when_to_use : [];
  assert.ok(whenToUse.some((x: any) => String(x).includes("知识提取")), "when_to_use 覆盖知识提取");
  assert.ok(whenToUse.some((x: any) => String(x).includes("制度") && String(x).includes("程序")), "when_to_use 覆盖程序与制度冲突");
  assert.ok(whenToUse.some((x: any) => String(x).includes("S02") && String(x).includes("澄清")), "when_to_use 覆盖 S02 需求澄清边界");
  assert.ok(whenToUse.some((x: any) => String(x).includes("分店人数")), "保留分店人数原有时机");
  assert.ok(whenToUse.some((x: any) => String(x).includes("一次试算")), "保留一次试算原有时机");

  const valid = validateSkillsInPaths([skillPath], {
    existingNames: new Set(["sfde", "sfde-requirements", "sfde-workspace", "sfde-discovery", "sfde-dev-test"]),
    packageRoot: pkgRoot,
  });
  assert.equal(valid.ok, true, JSON.stringify(valid.errors));

  // 旧版 .01 漂移反例：把专题主来源修订退回旧 .01 必须被 validateReferences 拦截，恢复后通过
  const dir = makeTempDir("b03-2b-r04-dot01-drift-");
  cpSync(pkgRoot, dir, { recursive: true });
  const p = join(dir, "references/navigation/topics.json");
  const orig = readFileSync(p, "utf8");
  const t = JSON.parse(orig);
  t.topics.find((x: any) => x.topicId === "topic-r04-continuation").primarySource.revision = "B03-R04-2027.01";
  writeFileSync(p, JSON.stringify(t, null, 2));
  const bad = validateReferences({ packageRoot: dir });
  assert.equal(bad.ok, false, "退回旧版 B03-R04-2027.01 属于修订漂移，必须拦截");
  writeFileSync(p, orig);
  assert.equal(validateReferences({ packageRoot: dir }).ok, true, "恢复 .02 后引用校验通过");
});
