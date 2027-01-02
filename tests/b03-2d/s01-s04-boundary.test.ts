// S01：只核 S04 第18、46、91行执行边界——有权优先复用真实执行证据或运行最小检查，无权交接标未验。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../helpers/util.ts";
import { validateSkillsInPaths } from "../../tools/src/references/skills.ts";
import { ensureMinimalPackage } from "./ensure-package.ts";

test("S01 S04 第18、46、91行明确：复用真实执行证据或最小检查优先，不交接标未验；包内与源一致且形状合法", () => {
  const pkgRoot = ensureMinimalPackage();
  const repoSkill = readFileSync(join(repoRoot, "skills/sfde-assets/SKILL.md"), "utf8");
  const skillPath = join(pkgRoot, "skills/sfde-assets/SKILL.md");
  const pkgSkill = readFileSync(skillPath, "utf8");
  assert.equal(pkgSkill, repoSkill, "包内 S04 与仓库源一致（分发输入变更后已重建）");
  const lines = pkgSkill.split("\n");
  const l18 = lines[17];
  const l46 = lines[45];
  const l91 = lines[90];
  assert.ok(l18.startsWith("  - ") && l46.startsWith("- D 本体工程") && l91.startsWith("给出最小建设范围说明"), "三行位置保持为 18/46/91");
  assert.ok(l18.includes("有权优先复用真实执行证据或运行最小检查") && l18.includes("无权") && l18.includes("标未验"));
  assert.ok(l46.includes("优先复用") && l46.includes("运行最小检查") && l46.includes("无权把本可复用或最小核对的判断交接他人后标未验"));
  assert.ok(l91.includes("真实执行证据") && l91.includes("最小检查") && l91.includes("不得交接标未验") && l91.includes("确因无授权、无原料或无专题不能核的明确标未验"));
  const valid = validateSkillsInPaths([skillPath], {
    existingNames: new Set(["sfde", "sfde-requirements", "sfde-workspace", "sfde-discovery", "sfde-dev-test"]),
    packageRoot: pkgRoot,
  });
  assert.equal(valid.ok, true, JSON.stringify(valid.errors));
});
