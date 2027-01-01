import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = resolve(import.meta.dirname, "../..");
const pkgRoot = join(repoRoot, "build/packages/qoder/plugin/sfde-assistant");
if (!existsSync(join(pkgRoot, ".mcp.json"))) execFileSync(process.execPath, [join(repoRoot, "scripts/pack-minimal.mjs")], { stdio: "pipe" });
const { validateSkillsInPaths } = await import(pathToFileURL(join(pkgRoot, "tools/lib/references/skills.mjs")).href);
const srcS01 = readFileSync(join(repoRoot, "skills/sfde/SKILL.md"), "utf8");
const srcS02 = readFileSync(join(repoRoot, "skills/sfde-requirements/SKILL.md"), "utf8");
const desc = (t) => /^description:\s*(.+)$/m.exec(t)[1].trim();

test("RF-01 发现描述（宿主加载前唯一可见信息）承载访问边界与正式入口定位方式", () => {
  const d1 = desc(srcS01); const d2 = desc(srcS02);
  assert.ok(d1.length <= 1024 && d2.length <= 1024, "descriptions within host limit");
  for (const s of ["技能基目录推导插件根", "reference-cli", "不走拆分选路", "不搜索宿主配置、认证、日志、其他会话或运行根目录", "入口不可用时如实说明并停止"]) assert.ok(d1.includes(s), `S01 description has: ${s}`);
  for (const s of ["无需寻找工作空间、隐藏目录或其他数据源", "直接使用用户提供的材料或包内参考资料"]) assert.ok(d2.includes(s), `S02 description has: ${s}`);
  assert.equal(d1.includes("不用于简单单项目标"), false, "S01 no longer steers simple lookups away without an entry");
  assert.ok(d1.length <= 300, `S01 description fits the observed Qoder skill_listing limit (300 chars), got ${d1.length}`);
});

test("RF-01b S01 工程事实表达：实际执行/推断/未执行逐项对应本次证据，不跨操作/会话挪用，不为取证额外执行", () => {
  for (const s of ["逐项对应本次实际证据", "据规则或其他证据推断的标明推断或预计", "未执行的如实说明未执行或尚未验证", "引用历史记录标明来源与适用范围", "只看过帮助、文档或源码的只说明能力信息", "不把一项操作的结果代替其他未执行操作的结果", "不把其他会话、历史版本或静态检查当成本次实际执行或真实交互验证", "不为取证额外执行不必要的调用、授权申请或写入"]) assert.ok(srcS01.includes(s), `S01 states: ${s}`);
  assert.ok(/把未执行的操作说成“已实测被拒绝”/.test(srcS01), "counterexample covers claiming unexecuted operations as tested-rejected");
  for (const marker of ["SCOPE_DENIED", "build.init", "build.check", "workspace.inspect", "T02"]) assert.equal(srcS01.includes(marker), false, `S01 must not hardcode case-specific codes/operations: ${marker}`);
});

test("RF-02 S01 正文：正式入口由技能基目录推导、禁止环境变量/宿主目录搜索定位、未命中即停、已有成果查找范围受限", () => {
  for (const s of ["PLUGIN_ROOT=<SKILL_DIR>/../..", "reference-cli.mjs lookup", "matched:false", "递归搜索", "不要**用环境变量", "宿主未给出技能基目录", "当前可见证据不足", "不扩大任务业务范围"]) assert.ok(srcS01.includes(s), `S01 body has: ${s}`);
  assert.equal(srcS01.includes("无需先加载本 Skill"), false, "contradictory pre-load instruction removed");
  assert.ok(/已有成果只在用户指定的材料目录、已获准的工作空间（经受控工具）与包内正式资源中查找核实/.test(srcS01));
  for (const s of ["不主动寻找企业工作空间、`.sfde` 隐藏目录或其他数据来源", "不扩大任务业务范围", "如实说明限制并停止无关探索"]) assert.ok(srcS02.includes(s), `S02 body has: ${s}`);
});

test("RF-03 公开案例标记与真实环境目录不得写入产品 Skill", () => {
  for (const t of [srcS01, srcS02]) {
    for (const marker of ["归店口径", "C01", "C03", "cohort-roster", "purchase-ledger", "source-compare", "entry-notes", "summary-by-source", "qoder-config", "sfde-iso", "ws-jia", "ent-jia"]) assert.equal(t.includes(marker), false, `skill must not hardcode case/environment marker: ${marker}`);
  }
});

test("RF-04 包内 Skill 与源一致且通过规范校验；发行包不含评测材料", () => {
  const pkgS01 = readFileSync(join(pkgRoot, "skills/sfde/SKILL.md"), "utf8"); const pkgS02 = readFileSync(join(pkgRoot, "skills/sfde-requirements/SKILL.md"), "utf8");
  assert.equal(pkgS01, srcS01); assert.equal(pkgS02, srcS02);
  const res = validateSkillsInPaths([join(pkgRoot, "skills/sfde/SKILL.md"), join(pkgRoot, "skills/sfde-requirements/SKILL.md")], { packageRoot: pkgRoot });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  for (const r of res.results) assert.equal(r.valid, true, `${r.name}: ${JSON.stringify(r.errors)}`);
  const walk = (d: string, acc: string[] = []): string[] => { for (const n of readdirSync(d)) { const p = join(d, n); if (existsSync(p) && (p.endsWith(".md") || p.endsWith(".json"))) acc.push(p); else { try { acc = walk(p, acc); } catch {} } } return acc; };
  const names = walk(pkgRoot).join("\n");
  assert.equal(/retest-plan|expectations\.json|prompts\.json|initial-materials/.test(names), false, "no evaluation materials inside product package");
});

test("RF-05 正式入口可由技能基目录直接推导并从实际发行包命中既有资料；未命中如实返回 matched:false", () => {
  const skillDir = join(pkgRoot, "skills/sfde");
  const pluginRoot = resolve(skillDir, "../..");
  assert.equal(pluginRoot, pkgRoot, "<SKILL_DIR>/../.. resolves to the plugin root that holds tools/");
  const run = (q: string) => JSON.parse(spawnSync(process.execPath, [join(pluginRoot, "tools/reference-cli.mjs"), "lookup", "--query", q, "--depth", "meta", "--json"], { encoding: "utf8", cwd: repoRoot }).stdout);
  const hit = run("综合工程交付 能力选路");
  assert.equal(hit.matched, true); assert.ok(hit.matchedTopics.length >= 1);
  const miss = run("量子色动力学谱线归属");
  assert.equal(miss.matched, false, "formal entry reports a miss honestly (stop condition path)");
});
