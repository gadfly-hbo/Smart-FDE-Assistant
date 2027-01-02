// B03-2G-1 (09B-1) 集中返修回归：R03 CLI 文件保护、R05 会话授权与精确范围、R06 整分精度/可见展示/同源核验、R07 S05 引用修订。
// 全部使用合成输入与隔离临时目录，离线运行，不修改仓库夹具与公共 10A 渲染器。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir, readJson, repoRoot } from "../helpers/util.ts";
import { ensureMinimalPackage } from "../b03-2f/ensure-package.ts";
import { computeDailyNet, ComputeError } from "./lab/compute.mjs";
import { createComputeSession } from "./lab/session.mjs";
import { runReport } from "./lab/report.mjs";
import { runAsk } from "./lab/ask.mjs";
import { verifySharedConsumption } from "./lab/verify-shared.mjs";
import { loadRenderer, runCli } from "./lab/cli.mjs";
import { PRACTICE_SOURCES } from "../../scripts/lib/references-build.mjs";

const pkgRoot = ensureMinimalPackage();
const lab = join(repoRoot, "tests/b03-2g-1/lab");
const cliPath = join(lab, "cli.mjs");
const inp = (name: string) => readJson(join(lab, "input", `${name}.json`));
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

function tempDir(t: any, prefix: string) {
  const dir = makeTempDir(prefix);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function pairOn(factsName = "facts-c1", ruleName = "rule-r1", authName = "auth-granted") {
  return {
    facts: inp(factsName),
    rule: inp(ruleName),
    request: inp("request"),
    authorization: inp(authName),
  };
}

function rowAt(rows: any[], store: string, date: string) {
  const row = rows.find((r) => r.store === store && r.date === date);
  assert.ok(row, `row ${store} ${date} present`);
  return row;
}

function visibleParts(html: string) {
  const withoutScripts = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  const markup = withoutScripts.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "").replace(/<!--[\s\S]*?-->/g, "");
  const text = markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  return { markup, text };
}

function rowMarkup(markup: string, store: string, date: string) {
  const segments = markup.split(/<tr\b[^>]*>/i).slice(1).map((s) => s.split(/<\/tr>/i)[0]);
  const found = segments.find((seg) => seg.includes(`>${store}<`) && seg.includes(`>${date}<`));
  assert.ok(found, `visible <tr> for ${store} ${date}`);
  return found;
}

function rowText(htmlSegment: string) {
  return htmlSegment.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
}

function embeddedPayload(html: string) {
  const tag = '<script type="application/json" id="sfde-result">';
  const start = html.indexOf(tag);
  assert.ok(start >= 0, "embedded 10A JSON present");
  const rest = html.slice(start + tag.length);
  const end = rest.indexOf("</script>");
  assert.ok(end >= 0, "embedded 10A JSON closed");
  return JSON.parse(rest.slice(0, end));
}

function hexOf(path: string) {
  return readFileSync(path).toString("hex");
}

function setupCliInputs(t: any) {
  const dir = tempDir(t, "sfde-2g1-r03-");
  mkdirSync(join(dir, "sub"), { recursive: true });
  const paths: Record<string, string> = {
    facts: join(dir, "facts.json"),
    rule: join(dir, "rule.json"),
    request: join(dir, "request.json"),
    authorization: join(dir, "auth.json"),
  };
  const pristine: Record<string, string> = {
    facts: `${JSON.stringify(inp("facts-c1"), null, 2)}\n`,
    rule: `${JSON.stringify(inp("rule-r1"), null, 2)}\n`,
    request: `${JSON.stringify(inp("request"), null, 2)}\n`,
    authorization: `${JSON.stringify(inp("auth-granted"), null, 2)}\n`,
  };
  const restoreInputs = () => {
    for (const key of Object.keys(paths)) writeFileSync(paths[key], pristine[key], "utf8");
  };
  restoreInputs();
  const snapshotInputs = () => Object.fromEntries(Object.entries(paths).map(([k, p]) => [k, hexOf(p)]));
  const argv = (over: Record<string, string> = {}, consumer = "report", extra: string[] = []) => {
    const p = { ...paths, ...over };
    return [
      "--facts", p.facts,
      "--rule", p.rule,
      "--request", p.request,
      "--authorization", p.authorization,
      "--consumer", consumer,
      "--package-root", pkgRoot,
      ...extra,
    ];
  };
  return { dir, paths, pristine, restoreInputs, snapshotInputs, argv };
}

async function expectRunCliRejected(argv: string[], cwd: string) {
  let res: any = null;
  let thrown: any = null;
  try {
    res = await runCli(argv, { cwd });
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown || (res && res.exitCode !== 0), `应拒绝而非成功：${JSON.stringify(res?.summary ?? null)}`);
  if (res) {
    assert.deepEqual(res.summary.written, [], "拒绝时 summary.written 为空");
    assert.equal(res.summary.ok, false);
  }
}

test("R03 CLI：--out/--render-out 与全部输入的路径/相对路径/符号链接/硬链接别名均拒绝且不碰原件", async (t) => {
  const c = setupCliInputs(t);
  let linkIndex = 0;
  for (const inputKey of ["facts", "rule", "request", "authorization"]) {
    const inputPath = c.paths[inputKey];
    for (const outFlag of ["--out", "--render-out"]) {
      const symlinkPath = join(c.dir, `alias-sym-${linkIndex}.json`);
      const hardlinkPath = join(c.dir, `alias-hard-${linkIndex}.json`);
      linkIndex += 1;
      symlinkSync(inputPath, symlinkPath);
      linkSync(inputPath, hardlinkPath);
      const relAlias = `./sub/../${basename(inputPath)}`;
      const aliases = [inputPath, relAlias, symlinkPath, hardlinkPath];
      for (let i = 0; i < aliases.length; i += 1) {
        c.restoreInputs();
        const beforeInputs = c.snapshotInputs();
        const freshOut = join(c.dir, `fresh-${linkIndex}-${i}.json`);
        const extra = outFlag === "--out" ? [outFlag, aliases[i], "--render-out", freshOut] : ["--out", freshOut, outFlag, aliases[i]];
        await expectRunCliRejected(c.argv({}, "report", extra), c.dir);
        assert.deepEqual(c.snapshotInputs(), beforeInputs, `${outFlag} 别名（${aliases[i]}）不得改动输入 ${inputPath} 字节`);
        assert.equal(existsSync(freshOut), false, "别名冲突时另一输出也不得部分创建");
      }
    }
  }

  const linkToFacts = join(c.dir, "cli-sym-facts.json");
  symlinkSync(c.paths.facts, linkToFacts);
  const proc = spawnSync(process.execPath, [cliPath, ...c.argv({}, "report", ["--out", linkToFacts])], {
    cwd: c.dir,
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(proc.status, 2, `子进程退出 2：${proc.stdout} ${proc.stderr}`);
  const summary = JSON.parse(proc.stdout);
  assert.equal(summary.ok, false);
  assert.equal(typeof summary.code, "string");
  assert.deepEqual(summary.written, []);
  assert.equal(hexOf(c.paths.facts), Buffer.from(c.pristine.facts).toString("hex"));
});

test("R03 CLI：两输出冲突、后项写入失败、受限与诊断失败均保护旧成果且字节可恢复", async (t) => {
  const c = setupCliInputs(t);
  const outPath = join(c.dir, "成果", "report.json");
  const htmlPath = join(c.dir, "成果", "report.html");
  const baseArgs = c.argv({}, "report", ["--out", outPath, "--render-out", htmlPath]);
  const first = spawnSync(process.execPath, [cliPath, ...baseArgs], { cwd: c.dir, encoding: "utf8", timeout: 30_000 });
  assert.equal(first.status, 0, `基线成功：${first.stdout} ${first.stderr}`);
  const outBefore = readFileSync(outPath);
  const htmlBefore = readFileSync(htmlPath);
  const inputBefore = c.snapshotInputs();

  const conflictSame = join(c.dir, "冲突.json");
  const c1 = spawnSync(process.execPath, [cliPath, ...c.argv({}, "report", ["--out", conflictSame, "--render-out", conflictSame])], { cwd: c.dir, encoding: "utf8" });
  assert.equal(c1.status, 2, `两输出同名拒绝：${c1.stdout}`);
  assert.equal(existsSync(conflictSame), false, "两输出冲突不留下文件");

  const hardA = join(c.dir, "hard-a.json");
  const hardB = join(c.dir, "hard-b.json");
  writeFileSync(hardA, "OLD_BYTES_KEEP");
  linkSync(hardA, hardB);
  const c2 = spawnSync(process.execPath, [cliPath, ...c.argv({}, "report", ["--out", hardA, "--render-out", hardB])], { cwd: c.dir, encoding: "utf8" });
  assert.equal(c2.status, 2, `两输出硬链接别名拒绝：${c2.stdout}`);
  assert.equal(readFileSync(hardA, "utf8"), "OLD_BYTES_KEEP", "冲突失败前后旧字节一致");

  const dirTarget = join(c.dir, "已存在目录.html");
  mkdirSync(dirTarget);
  for (const [index, badSecond] of [dirTarget, join(outPath, "child.html"), join(c.paths.rule, "child.html")].entries()) {
    const freshFirst = join(c.dir, `不应残留的-first-${index}.json`);
    for (const firstTarget of [outPath, freshFirst]) {
      const r = spawnSync(process.execPath, [cliPath, ...c.argv({}, "report", ["--out", firstTarget, "--render-out", badSecond])], {
        cwd: c.dir,
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.equal(r.status, 2, `后项不可写应失败退出 2：${r.stdout} ${r.stderr}`);
      const summary = JSON.parse(r.stdout);
      assert.equal(summary.ok, false);
      assert.deepEqual(summary.written, []);
      assert.deepEqual(readFileSync(outPath), outBefore, "后项失败时旧 --out 字节不变");
      assert.deepEqual(readFileSync(htmlPath), htmlBefore, "后项失败时旧 HTML 字节不变");
      if (firstTarget !== outPath) assert.equal(existsSync(firstTarget), false, "后项失败不得残留新 --out");
    }
  }
  assert.deepEqual(c.snapshotInputs(), inputBefore, "上述失败均未触碰输入字节");

  const limitedIssuesPath = join(c.dir, "facts-issues.json");
  writeFileSync(limitedIssuesPath, JSON.stringify(inp("facts-c1-issues")));
  const missingLinkPath = join(c.dir, "facts-missing-link.json");
  writeFileSync(missingLinkPath, JSON.stringify(inp("facts-c1-missing-link")));
  const badJsonPath = join(c.dir, "broken.json");
  writeFileSync(badJsonPath, "{not-valid-json");

  const nonOkRuns: Array<{ label: string; args: string[] }> = [
    { label: "facts issues limited", args: c.argv({ facts: limitedIssuesPath }, "report", ["--out", outPath, "--render-out", htmlPath]) },
    { label: "missing link limited r2", args: c.argv({ facts: missingLinkPath, rule: join(lab, "input/rule-r2.json") }, "report", ["--out", outPath, "--render-out", htmlPath]) },
    { label: "denied", args: c.argv({ authorization: join(lab, "input/auth-denied.json") }, "report", ["--out", outPath, "--render-out", htmlPath]) },
    { label: "revoked", args: c.argv({ authorization: join(lab, "input/auth-revoked.json") }, "report", ["--out", outPath, "--render-out", htmlPath]) },
    { label: "pending rule", args: c.argv({ rule: join(lab, "input/rule-r0-pending.json") }, "report", ["--out", outPath, "--render-out", htmlPath]) },
    { label: "corrupt JSON", args: c.argv({ facts: badJsonPath }, "report", ["--out", outPath, "--render-out", htmlPath]) },
    { label: "empty request", args: c.argv({ request: join(lab, "input/request-empty-stores.json") }, "report", ["--out", outPath, "--render-out", htmlPath]) },
  ];
  for (const item of nonOkRuns) {
    const r = spawnSync(process.execPath, [cliPath, ...item.args], { cwd: c.dir, encoding: "utf8", timeout: 30_000 });
    assert.equal(r.status, 2, `${item.label} 退出码 2：${r.stdout} ${r.stderr}`);
    const summary = JSON.parse(r.stdout);
    assert.equal(summary.ok, false, `${item.label} ok=false`);
    assert.deepEqual(summary.written, [], `${item.label} written 为空`);
    assert.deepEqual(readFileSync(outPath), outBefore, `${item.label} 旧 JSON 字节不变`);
    assert.deepEqual(readFileSync(htmlPath), htmlBefore, `${item.label} 旧 HTML 字节不变`);
  }
  const freshLimitedOut = join(c.dir, "limited-不应新建.json");
  const freshLimited = spawnSync(process.execPath, [cliPath, ...c.argv({ facts: limitedIssuesPath }, "report", ["--out", freshLimitedOut])], {
    cwd: c.dir,
    encoding: "utf8",
  });
  assert.equal(freshLimited.status, 2);
  assert.equal(existsSync(freshLimitedOut), false, "受限诊断不在新路径落盘");

  const recovered = spawnSync(process.execPath, [cliPath, ...baseArgs], { cwd: c.dir, encoding: "utf8", timeout: 30_000 });
  assert.equal(recovered.status, 0, `恢复运行成功：${recovered.stdout}`);
  assert.deepEqual(readFileSync(outPath), outBefore, "恢复后 JSON 字节与基线完全一致");
  assert.deepEqual(readFileSync(htmlPath), htmlBefore, "恢复后 HTML 字节与基线完全一致");
  assert.deepEqual(c.snapshotInputs(), inputBefore, "输入原件始终未变");
});

test("R05 会话：拒绝前不读取 facts/batchKey；授权与请求形状先核，空或损坏返回受控状态", () => {
  const baseFacts = inp("facts-c1");
  const baseRule = inp("rule-r1");
  const baseRequest = inp("request");
  let factReads = 0;
  const proxyFacts = new Proxy(baseFacts, {
    get(target, prop, receiver) {
      factReads += 1;
      return Reflect.get(target, prop, receiver);
    },
    ownKeys(target) {
      factReads += 1;
      return Reflect.ownKeys(target);
    },
    getOwnPropertyDescriptor(target, prop) {
      factReads += 1;
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });

  const deniedAuths: Array<[any, string]> = [
    [inp("auth-denied"), "SCOPE_DENIED"],
    [inp("auth-null"), "AUTHORIZATION_MISSING"],
    [inp("auth-revoked"), "SCOPE_REVOKED"],
    [{ status: "granted", scope: "C", purpose: "daily-net", stores: ["甲"] }, "OBJECT_NOT_COVERED"],
    [{ status: "granted", scope: "C", purpose: "daily-net", dates: ["2026-01-31"] }, "PERIOD_NOT_COVERED"],
  ];
  for (const [authorization, code] of deniedAuths) {
    factReads = 0;
    const session = createComputeSession();
    const rep = runReport({ session, facts: proxyFacts, rule: baseRule, request: baseRequest, authorization, render: null });
    const ask = runAsk({ session, facts: proxyFacts, rule: baseRule, request: baseRequest, authorization });
    assert.equal(rep.status, "denied");
    assert.equal(rep.code, code);
    assert.equal(ask.status, "denied");
    assert.equal(factReads, 0, `${code} 拒绝前不得读取 facts 任何字段`);
    assert.equal(session.metrics().computeCalls, 0);
  }
  factReads = 0;
  const corruptReqSession = createComputeSession();
  const deniedCorruptReq = runAsk({ session: corruptReqSession, facts: proxyFacts, rule: baseRule, request: null, authorization: inp("auth-denied") });
  assert.equal(deniedCorruptReq.status, "denied");
  assert.equal(factReads, 0, "无权且请求损坏时仍不读取 facts");

  const corruptCases: Array<{ facts: any; rule: any; request: any }> = [
    { facts: null, rule: baseRule, request: baseRequest },
    { facts: undefined, rule: baseRule, request: baseRequest },
    { facts: {}, rule: baseRule, request: baseRequest },
    { facts: { ...baseFacts, events: null }, rule: baseRule, request: baseRequest },
    {
      facts: { ...baseFacts, events: [{ id: "bad-date-in-scope", revision: "1", store: "甲", date: "not-a-date", type: "sale", amountMinor: 10, originalSaleDate: null }] },
      rule: baseRule,
      request: baseRequest,
    },
    { facts: baseFacts, rule: null, request: baseRequest },
    { facts: baseFacts, rule: baseRule, request: null },
    { facts: baseFacts, rule: baseRule, request: {} },
    { facts: baseFacts, rule: baseRule, request: { scope: "C", stores: [], dates: ["2026-01-31"] } },
    { facts: baseFacts, rule: baseRule, request: { scope: "C", stores: "甲", dates: ["2026-01-31"] } },
  ];
  for (const c of corruptCases) {
    const session = createComputeSession();
    let thrown: any = null;
    let rep: any = null;
    let ask: any = null;
    try {
      rep = runReport({ session, facts: c.facts, rule: c.rule, request: c.request, authorization: inp("auth-granted"), render: null });
      ask = runAsk({ session, facts: c.facts, rule: c.rule, request: c.request, authorization: inp("auth-granted") });
    } catch (err) {
      thrown = err;
    }
    assert.equal(thrown, null, `损坏/空输入应返回受控状态而非抛出未捕获异常：${String(thrown)}`);
    for (const out of [rep, ask]) {
      assert.ok(out.status === "error" || out.status === "denied", `受控状态：${out.status}`);
      assert.equal(typeof out.code, "string");
      assert.ok(out.code.length > 0);
      assert.equal(out.rows, null);
      assert.equal(out.computeDigest, null);
    }
    assert.equal(rep.html, null);
    assert.equal(ask.answer, null);
    assert.equal(session.metrics().computeCalls, 0);
  }

  assert.throws(() => (computeDailyNet as any)(), (e: any) => e instanceof ComputeError);
  assert.throws(() => (computeDailyNet as any)(null), (e: any) => e instanceof ComputeError);
});

test("R05 计算：仅许可甲 1/31 时改未授权 2/1 或范围外门店不影响 1/31，返回/issues/错误不泄漏范围外信息", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const facts = inp("facts-c1");
  const ruleR1 = inp("rule-r1");
  const ruleR2 = inp("rule-r2");
  const authPartial = { status: "granted", scope: "C", purpose: "daily-net", stores: ["甲"], dates: ["2026-01-31"] };
  const reqPartial = { scope: "C", stores: ["甲"], dates: ["2026-01-31"] };

  const mutated = structuredClone(facts);
  mutated.events.find((e: any) => e.id === "jia-return-0201").amountMinor = -777777;
  mutated.events.push(
    { id: "yi-secret-0201-sale", revision: "1", store: "乙", date: "2026-02-01", type: "sale", amountMinor: 555555, originalSaleDate: null },
    { id: "secret-store-id", revision: "1", store: "未授权门店秘密", date: "2026-01-31", type: "sale", amountMinor: 987654321, originalSaleDate: null },
  );
  // 未授权门店还存在冲突重复 ID 与非法金额：不得阻断获准范围，也不得把内容带进错误或限制说明。
  const hostileOutOfScope = structuredClone(mutated);
  hostileOutOfScope.events.push(
    { id: "conflict-secret-out", revision: "1", store: "未授权门店秘密", date: "2026-01-31", type: "sale", amountMinor: 88888888, originalSaleDate: null },
    { id: "conflict-secret-out", revision: "1", store: "未授权门店秘密", date: "2026-01-31", type: "sale", amountMinor: "bad-amount", originalSaleDate: null },
  );

  const s1 = createComputeSession();
  const s2 = createComputeSession();
  const s3 = createComputeSession();
  const inputBase = { rule: ruleR1, request: reqPartial, authorization: authPartial };
  const rep1 = runReport({ session: s1, facts, ...inputBase, render });
  const ask1 = runAsk({ session: s1, facts, ...inputBase });
  const rep2 = runReport({ session: s2, facts: mutated, ...inputBase, render });
  const ask2 = runAsk({ session: s2, facts: mutated, ...inputBase });
  const rep3 = runReport({ session: s3, facts: hostileOutOfScope, ...inputBase, render });

  assert.equal(rep1.status, "ok");
  assert.equal(rep2.status, "ok");
  assert.equal(rep3.status, "ok");
  assert.equal(rep1.rows.length, 1);
  const row = rowAt(rep1.rows, "甲", "2026-01-31");
  assert.equal(row.netMinor, 18300);
  assert.equal(row.returnDisplayMinor, 1500);
  assert.deepEqual(rep2.rows, rep1.rows, "未授权 2/1 退货与范围外门店改动不改变 1/31 行");
  assert.deepEqual(rep3.rows, rep1.rows, "范围外冲突/坏类型事件不影响获准 1/31");
  assert.deepEqual(rep2.limitations, rep1.limitations);
  assert.equal(rep2.computeDigest, rep1.computeDigest, "获准范围摘要不受范围外事件影响");
  assert.deepEqual(ask2.rows, ask1.rows);
  assert.equal(ask2.answer, ask1.answer);
  assert.equal(s1.metrics().computeCalls, 1, "合法同批两端只算一次");
  assert.equal(s2.metrics().computeCalls, 1);
  assert.equal(verifySharedConsumption({ session: s2, expectedCalls: 1, outputs: [rep2, ask2] }).ok, true);

  const serialized = JSON.stringify({ rep: rep2, ask: ask2, hostile: rep3 });
  for (const secret of ["乙", "未授权门店秘密", "987654321", "555555", "777777", "88888888", "yi-secret-0201-sale", "secret-store-id", "jia-return-0201", "bad-amount"]) {
    assert.equal(serialized.includes(secret), false, `返回/issues/错误不泄漏范围外标识或金额：${secret}`);
  }
  assert.equal(ask1.answer.includes("18300"), true);

  // 同一事实若带范围外 issues 文本，也不得原样透出范围外门店/金额字符串。
  const factsWithForeignIssue = structuredClone(facts);
  factsWithForeignIssue.issues = ["未授权门店秘密 在 2/1 有 987654321 分待核"];
  const issueSession = createComputeSession();
  const issueOut = runReport({ session: issueSession, facts: factsWithForeignIssue, ...inputBase, render: null });
  assert.equal(issueOut.status, "limited");
  assert.ok(issueOut.limitations.some((l: any) => l.code === "FACTS_ISSUES"));
  assert.deepEqual(issueOut.rows, rep1.rows, "issues 限制说明不改写已核行值");
  assert.equal(JSON.stringify(issueOut).includes("未授权门店秘密"), false, "原始 issues 自由文本不透传");
  assert.equal(JSON.stringify(issueOut).includes("987654321"), false);

  // 跨日归因缺事件日期授权：明确限用留空（incomplete + limited），不以 1/31 局部和冒充完整；改未授权 2/1 不影响结果。
  const crossA = createComputeSession();
  const crossInput = { facts, rule: ruleR2, request: reqPartial, authorization: authPartial };
  const crossRep = runReport({ session: crossA, ...crossInput, render });
  const crossAsk = runAsk({ session: crossA, ...crossInput });
  assert.equal(crossRep.status, "limited");
  const crossRow = rowAt(crossRep.rows, "甲", "2026-01-31");
  assert.equal(crossRow.netMinor, 18300);
  assert.equal(crossRow.returnDisplayState, "incomplete");
  assert.equal(crossRow.returnDisplayMinor, null, "跨日覆盖不全时退货展示留空，不给截断局部和");
  assert.ok(crossRep.limitations.some((l: any) => l.code === "RETURN_ATTRIBUTION_SCOPE_LIMITED"));
  const crossVisible = visibleParts(crossRep.html).text;
  assert.equal(crossVisible.includes("待核") || crossVisible.includes("限制"), true);
  assert.equal(JSON.stringify(crossRep.limitations).includes("jia-return-0201"), false, "不泄漏未授权事件日的事件 ID");
  assert.equal(JSON.stringify(crossRep.limitations).includes("2500"), false, "不泄漏未授权 2/1 退货金额");
  assert.equal(crossVisible.includes("2500"), false, "可见 HTML 不把未授权 2/1 退货金额或局部和当展示值");
  assert.equal(crossAsk.rows[0].returnDisplayMinor, null);

  const mutatedCross = structuredClone(facts);
  mutatedCross.events.find((e: any) => e.id === "jia-return-0201").amountMinor = -999999;
  const crossB = createComputeSession();
  const crossRep2 = runReport({ session: crossB, facts: mutatedCross, rule: ruleR2, request: reqPartial, authorization: authPartial, render });
  assert.deepEqual(crossRep2.rows, crossRep.rows, "改未授权 2/1 退货不改变限用展示行");
  assert.equal(crossRep2.computeDigest, crossRep.computeDigest);
});

test("R05 会话：全 scope 撤权使跨请求/规则旧值失效，恢复重算，恢复后合法同批两端只算一次", () => {
  let realComputeCalls = 0;
  const session = createComputeSession({
    compute: (args: any) => {
      realComputeCalls += 1;
      return computeDailyNet(args);
    },
  });
  const facts = inp("facts-c1");
  const r1 = inp("rule-r1");
  const r2 = inp("rule-r2");
  const granted = inp("auth-granted");
  const revoked = inp("auth-revoked");
  const reqA = { scope: "C", stores: ["甲"], dates: ["2026-01-31"] };
  const reqB = inp("request");

  const repA1 = runReport({ session, facts, rule: r1, request: reqA, authorization: granted, render: null });
  const repB1 = runReport({ session, facts, rule: r1, request: reqB, authorization: granted, render: null });
  const repR2 = runReport({ session, facts, rule: r2, request: reqB, authorization: granted, render: null });
  assert.equal(session.metrics().computeCalls, 3);
  assert.equal(realComputeCalls, 3);
  assert.ok(repA1.callId !== repB1.callId && repB1.callId !== repR2.callId);

  const rev = runAsk({ session, facts, rule: r1, request: reqA, authorization: revoked });
  assert.equal(rev.status, "denied");
  assert.equal(rev.code, "SCOPE_REVOKED");
  assert.equal(rev.answer, null);
  assert.equal(rev.rows, null);
  assert.equal(session.metrics().computeCalls, 3, "撤权拒绝本身不重算");
  assert.equal(realComputeCalls, 3);

  // 撤权只落在 reqA 上，但同 scope C 的 reqB/r1 与 reqB/r2 旧返回也必须失效。
  const repA2 = runReport({ session, facts, rule: r1, request: reqA, authorization: granted, render: null });
  assert.equal(session.metrics().computeCalls, 4, "恢复后 reqA 重算");
  assert.notEqual(repA2.callId, repA1.callId);
  const repBAfter = runReport({ session, facts, rule: r1, request: reqB, authorization: granted, render: null });
  assert.equal(session.metrics().computeCalls, 5, "同 scope 其他请求旧缓存也必须失效重算");
  assert.notEqual(repBAfter.callId, repB1.callId);
  const repR2After = runReport({ session, facts, rule: r2, request: reqB, authorization: granted, render: null });
  assert.equal(session.metrics().computeCalls, 6, "同 scope 其他规则旧缓存也必须失效重算");
  assert.notEqual(repR2After.callId, repR2.callId);
  assert.equal(realComputeCalls, 6, "实际计算函数确实重新执行 6 次");
  assert.deepEqual(repBAfter.rows, repB1.rows, "事实未变时重算值与基线一致");

  const askBAfter = runAsk({ session, facts, rule: r1, request: reqB, authorization: granted });
  assert.equal(session.metrics().computeCalls, 6, "恢复后同批新返回只算一次，两端复用该次新返回");
  assert.equal(askBAfter.callId, repBAfter.callId);
  assert.equal(askBAfter.computeDigest, repBAfter.computeDigest);
  assert.equal(verifySharedConsumption({ session, expectedCalls: 5, outputs: [repBAfter, askBAfter] }).ok, false, "expectedCalls 不符时核验拒绝");
  assert.equal(verifySharedConsumption({ session, expectedCalls: session.metrics().computeCalls, outputs: [repBAfter, askBAfter] }).ok, true);
});

test("R06 精确整分：MAX_SAFE_INTEGER,2,-MAX_SAFE_INTEGER 及排列精确得 2；所有累计超安全范围明确拒绝", () => {
  const request = { scope: "C", stores: ["甲"], dates: ["2026-01-31"] };
  const rule = inp("rule-r1");
  const makeFacts = (events: any[]) => ({ scope: "C", batch: "C1", factVersion: "f-exact", currency: "CNY", events, issues: [] });
  const perms = [
    [MAX_SAFE, 2, -MAX_SAFE],
    [MAX_SAFE, -MAX_SAFE, 2],
    [2, MAX_SAFE, -MAX_SAFE],
    [2, -MAX_SAFE, MAX_SAFE],
    [-MAX_SAFE, MAX_SAFE, 2],
    [-MAX_SAFE, 2, MAX_SAFE],
  ];
  for (const amounts of perms) {
    const events = amounts.map((amount, index) => ({
      id: `amt-${index}`,
      revision: "1",
      store: "甲",
      date: "2026-01-31",
      type: amount < 0 ? "return" : "sale",
      amountMinor: amount,
      originalSaleDate: "2026-01-31",
    }));
    const out = computeDailyNet({ facts: makeFacts(events), rule, request });
    assert.equal(out.rows[0].netMinor, 2, `${amounts.join(",")} 净额精确为 2 分`);
    assert.equal(Number.isSafeInteger(out.rows[0].netMinor), true);
  }

  const overflowCases: Array<{ label: string; events: any[]; rule: any }> = [
    {
      label: "net sum overflow",
      events: [0, 1].map((i) => ({ id: `n${i}`, revision: "1", store: "甲", date: "2026-01-31", type: "sale", amountMinor: MAX_SAFE, originalSaleDate: null })),
      rule,
    },
    {
      label: "return display sum overflow",
      events: [0, 1].map((i) => ({ id: `r${i}`, revision: "1", store: "甲", date: "2026-01-31", type: "return", amountMinor: -MAX_SAFE, originalSaleDate: "2026-01-31" })),
      rule,
    },
    {
      label: "unlinked pending sum overflow",
      events: [0, 1].map((i) => ({ id: `u${i}`, revision: "1", store: "甲", date: "2026-01-31", type: "return", amountMinor: -MAX_SAFE, originalSaleDate: null })),
      rule: inp("rule-r2"),
    },
  ];
  for (const item of overflowCases) {
    const facts = makeFacts(item.events);
    const session = createComputeSession();
    const rep = runReport({ session, facts, rule: item.rule, request, authorization: inp("auth-granted"), render: null });
    const ask = runAsk({ session, facts, rule: item.rule, request, authorization: inp("auth-granted") });
    for (const out of [rep, ask]) {
      assert.equal(out.status, "error", `${item.label} 超安全范围明确拒绝，不输出舍入值`);
      assert.equal(typeof out.code, "string");
      assert.ok(out.code.length > 0);
      assert.equal(out.rows, null);
      assert.equal(out.computeDigest, null);
    }
    assert.equal(session.metrics().computeCalls, 0, `${item.label} 失败不登记成功计算次数`);
  }
});

test("R06 报告：排除嵌入 JSON 后可见 HTML 显式区分限制/留空/已核零/缺失与规则版本，计入与排除不矛盾", async (t) => {
  const { render } = await loadRenderer(pkgRoot);

  const base = runReport({ session: createComputeSession(), ...pairOn("facts-c1", "rule-r1"), render });
  assert.equal(base.status, "ok");
  const v = visibleParts(base.html);
  assert.ok(v.text.includes("18300") && v.text.includes("1500") && v.text.includes("2500"), "可见 HTML 含实际数值");
  for (const needle of ["规则版本", "r1", "已核零", "留空", "缺失", "无已核事件"]) {
    assert.ok(v.text.includes(needle), `排除 script JSON 后可见文本含 ${needle}；实际可见文本：${v.text.slice(0, 500)}`);
  }
  const fakeScriptOnly = base.html.replace("</script>", "FAKE_SCRIPT_ONLY_LABEL</script>");
  assert.equal(visibleParts(fakeScriptOnly).text.includes("FAKE_SCRIPT_ONLY_LABEL"), false, "自检辅助函数确实排除嵌入 JSON");

  const countMissingCells = (markup: string) => markup.split('<td class="missing">').length - 1;
  assert.equal(countMissingCells(v.markup), 1, "只有缺失净额用 missing 单元格；无退货留空不冒充缺失");
  const r1Markup = rowMarkup(v.markup, "甲", "2026-01-31");
  assert.ok(r1Markup.includes(">18300<") && r1Markup.includes(">1500<"));
  const r3Text = rowText(rowMarkup(v.markup, "乙", "2026-01-31"));
  assert.ok(r3Text.includes("缺失") && r3Text.includes("留空"), `缺失与留空同一行也明确区分：${r3Text}`);
  const r4Text = rowText(rowMarkup(v.markup, "乙", "2026-02-01"));
  assert.ok(r4Text.includes("0") && r4Text.includes("已核零") && r4Text.includes("留空"), `已核零与无退货留空显式可见：${r4Text}`);

  const n = base.normalized;
  const allIdx = n.rows.map((r: any) => r.rowIndex);
  const excludedIdx = n.excluded.map((e: any) => e.rowIndex);
  const excludedSet = new Set(excludedIdx);
  assert.equal(excludedSet.size, excludedIdx.length, "excluded 行号不重复");
  const includedIdx = allIdx.filter((i: number) => !excludedSet.has(i));
  assert.equal(n.eligibleCount, includedIdx.length, "eligibleCount 等于实际计入且未排除的行数");
  assert.equal(n.eligibleCount + excludedSet.size, allIdx.length, "计入行与排除行互补且不重叠");
  assert.deepEqual(n.eligibleRowIndexes, includedIdx, "嵌入 JSON 给出明确计入行号集合");
  assert.equal(excludedSet.has(3), true, "乙 1/31 净额缺失排除");
  assert.equal(excludedSet.has(4), false, "乙 2/1 净额已核零且退货留空应计入，不与排除冲突");
  assert.equal(includedIdx.includes(4), true);

  const payload = embeddedPayload(base.html);
  assert.equal(payload.computeBasis.ruleVersion, "r1");
  assert.equal(payload.computeBasis.computeDigest, base.computeDigest);
  assert.equal(payload.eligibleCount, n.eligibleCount);
  assert.deepEqual(payload.eligibleRowIndexes, includedIdx);
  assert.equal(payload.rows[0].values.netMinor, base.rows[0].netMinor);
  assert.equal(payload.rows[0].values.returnDisplayMinor, base.rows[0].returnDisplayMinor);

  const issuesRep = runReport({ session: createComputeSession(), ...pairOn("facts-c1-issues", "rule-r1"), render });
  assert.equal(issuesRep.status, "limited");
  const issuesVisible = visibleParts(issuesRep.html).text;
  assert.ok(issuesVisible.includes("限制") && issuesVisible.includes("FACTS_ISSUES"), "受限状态与限制代码在可见区域出现（不在 script 里冒充）");
  assert.ok(issuesVisible.includes("规则版本") && issuesVisible.includes("r1"));

  const missingLink = runReport({ session: createComputeSession(), ...pairOn("facts-c1-missing-link", "rule-r2"), render });
  assert.equal(missingLink.status, "limited");
  const mlParts = visibleParts(missingLink.html);
  assert.ok(mlParts.text.includes("限制") && mlParts.text.includes("待核") && mlParts.text.includes("留空"));
  assert.ok(mlParts.text.includes("规则版本") && mlParts.text.includes("r2"));
  assert.equal(countMissingCells(mlParts.markup), 1, "缺关联/限制留空与真正缺失在 missing 标记上也不混同");
  const mlN = missingLink.normalized;
  const mlExcluded = new Set(mlN.excluded.map((e: any) => e.rowIndex));
  assert.equal(mlN.eligibleCount, mlN.rows.length - mlExcluded.size);
  assert.equal(mlN.eligibleCount, 1, "只有净额已核且退货非 incomplete 的行计入可比范围");
});

test("R06 隔离：改报告返回的可变行或 normalized 不影响同会话问答；缓存摘要不与脏行错配", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const session = createComputeSession();
  const input = pairOn("facts-c1", "rule-r1");
  const report = runReport({ session, ...input, render });
  assert.equal(report.rows[0].netMinor, 18300);
  assert.equal(session.metrics().computeCalls, 1);

  const tryMutate = (fn: () => void) => {
    try {
      fn();
    } catch {
      // 只读冻结抛错同样允许；下面断言无论哪种策略都保证隔离与同源正确。
    }
  };
  tryMutate(() => {
    report.rows[0].netMinor = 777777;
  });
  tryMutate(() => {
    report.rows[0].returnDisplayMinor = 888888;
  });
  tryMutate(() => {
    report.sharedRows[1].netMinor = 444444;
  });
  tryMutate(() => {
    report.normalized.rows[0].values.netMinor = 555555;
  });

  const ask = runAsk({ session, ...input });
  assert.equal(ask.rows[0].netMinor, 18300, "改报告行后问答净额仍是真实基线");
  assert.equal(ask.rows[0].returnDisplayMinor, 1500);
  assert.equal(ask.sharedRows[1].netMinor, -2500);
  assert.ok(ask.answer.includes("净额 18300 分") && !ask.answer.includes("777777"), "问答可见文本也不沿用被改错值");
  assert.equal(ask.computeDigest, report.computeDigest, "问答摘要与未污染计算摘要一致");
  assert.deepEqual(ask.rows, computeDailyNet(input).rows);
  assert.equal(session.metrics().computeCalls, 1, "同批问答复用未被污染的缓存，未额外重算");

  // 直接消费 session.consume 返回的 result 也不污染缓存。
  const direct1 = session.consume({ ...input, consumer: "report" });
  tryMutate(() => {
    direct1.result.rows[0].netMinor = 123456;
  });
  const direct2 = session.consume({ ...input, consumer: "report" });
  assert.equal(direct2.result.rows[0].netMinor, 18300, "直接改 consume.result 不影响后续消费");

  // 核验器对已被事后篡改的报告返回判失败，对干净同源对判通过。
  const tampered = verifySharedConsumption({ session, outputs: [report, ask] });
  assert.equal(tampered.ok, false, "报告行/normalized 被事后改动后不得凭原摘要继续判真");
  const cleanReport = runReport({ session, ...input, render });
  assert.equal(verifySharedConsumption({ session, expectedCalls: 1, outputs: [cleanReport, ask] }).ok, true);
});

test("R06 同源核验：只认可本会话实际两端消费记录与可见值，拒绝跨会话同值、空调用、弃用或改可见值", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const input = pairOn("facts-c1", "rule-r1");
  const sA = createComputeSession();
  const reportA = runReport({ session: sA, ...input, render });
  const askA = runAsk({ session: sA, ...input });
  const sB = createComputeSession();
  const reportB = runReport({ session: sB, ...input, render });
  const askB = runAsk({ session: sB, ...input });

  assert.equal(reportA.computeDigest, reportB.computeDigest, "初值/摘要相同前提成立");
  assert.equal(askA.callId, askB.callId, "跨会话 callId 字符串也碰巧相同");
  assert.equal(verifySharedConsumption({ session: sA, expectedCalls: 1, outputs: [reportA, askA] }).ok, true);
  assert.equal(verifySharedConsumption({ session: sA, expectedCalls: 1, outputs: [askA, reportA] }).ok, true);

  for (const [label, session, outputs] of [
    ["ask 来自另一会话", sA, [reportA, askB]],
    ["report 来自另一会话", sA, [reportB, askA]],
    ["report 与给定 session 不同会话", sB, [reportA, askB]],
  ] as const) {
    const r = verifySharedConsumption({ session, expectedCalls: 1, outputs: [...outputs] });
    assert.equal(r.ok, false, `${label} 不得因摘要/初值同值而通过`);
  }

  const emptySession = createComputeSession();
  assert.equal(verifySharedConsumption({ session: emptySession, expectedCalls: 0, outputs: [] }).ok, false, "空会话空输出不认可");
  assert.equal(verifySharedConsumption({ session: sA, expectedCalls: 1, outputs: [reportA] }).ok, false, "只有单端不认可");
  assert.equal(verifySharedConsumption({ session: sA, expectedCalls: 1, outputs: [reportA, reportA] }).ok, false, "同一报告重复两次不算两端消费");

  const fakeAsk = {
    kind: "ask",
    status: "ok",
    code: null,
    callId: reportA.callId,
    computeDigest: reportA.computeDigest,
    rows: reportA.rows,
    sharedRows: reportA.rows,
    answer: askA.answer,
    limitations: askA.limitations,
  };
  assert.equal(verifySharedConsumption({ session: sA, expectedCalls: 1, outputs: [reportA, fakeAsk] }).ok, false, "未实际调用问答端仅拼同值字段不认可");

  // 原对象保留凭据但可见值被改：问答 answer 与报告可见 HTML 单元格都必须被核出。
  const origAnswer = askA.answer;
  askA.answer = askA.answer.replace("净额 18300 分", "净额 99999 分");
  assert.equal(verifySharedConsumption({ session: sA, expectedCalls: 1, outputs: [reportA, askA] }).ok, false, "answer 可见值被改判失败");
  askA.answer = origAnswer;
  assert.equal(verifySharedConsumption({ session: sA, expectedCalls: 1, outputs: [reportA, askA] }).ok, true, "恢复真实 answer 后重新通过");

  const origHtml = reportA.html;
  reportA.html = reportA.html.replace(">18300<", ">99999<");
  assert.equal(verifySharedConsumption({ session: sA, expectedCalls: 1, outputs: [reportA, askA] }).ok, false, "可见 HTML 单元格被改（即使嵌入 JSON 未改）判失败");
  reportA.html = reportA.html.replace("</script>", "18300 规则版本 r1 已核零 留空 限制</script>");
  assert.equal(verifySharedConsumption({ session: sA, expectedCalls: 1, outputs: [reportA, askA] }).ok, false, "往嵌入 JSON 塞正确字样不能掩盖可见 HTML 错值");
  reportA.html = origHtml;
  assert.equal(verifySharedConsumption({ session: sA, expectedCalls: 1, outputs: [reportA, askA] }).ok, true);
});

test("R03 CLI：不区分大小写卷上两输出仅大小写不同且均不存在时按同一目标拒绝，不产生任一文件、不动旧成果；改名重试恢复", async (t) => {
  const c = setupCliInputs(t);
  // 先判定本机临时目录是否不区分大小写；区分大小写的卷上 NEW/new 是两个合法目标，本用例不适用。
  const marker = join(c.dir, "case-probe-marker");
  writeFileSync(marker, "x", "utf8");
  const caseInsensitive = existsSync(join(c.dir, "CASE-PROBE-MARKER"));
  rmSync(marker);
  if (!caseInsensitive) {
    t.skip("临时目录区分大小写，大小写别名用例不适用");
    return;
  }

  const outPath = join(c.dir, "成果", "report.json");
  const htmlPath = join(c.dir, "成果", "report.html");
  const baseArgs = c.argv({}, "report", ["--out", outPath, "--render-out", htmlPath]);
  const first = spawnSync(process.execPath, [cliPath, ...baseArgs], { cwd: c.dir, encoding: "utf8", timeout: 30_000 });
  assert.equal(first.status, 0, `基线成功：${first.stdout} ${first.stderr}`);
  const outBefore = readFileSync(outPath);
  const htmlBefore = readFileSync(htmlPath);
  const inputsBefore = c.snapshotInputs();

  // 两种形态：同目录且目录内已有其他条目；父目录尚不存在（只能按最近既有祖先判定大小写敏感性）。
  const conflicts: Array<[string, string]> = [
    [join(c.dir, "NEW"), join(c.dir, "new")],
    [join(c.dir, "新目录", "OUT.json"), join(c.dir, "新目录", "out.json")],
  ];
  for (const [upper, lower] of conflicts) {
    const r = spawnSync(process.execPath, [cliPath, ...c.argv({}, "report", ["--out", upper, "--render-out", lower])], {
      cwd: c.dir,
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(r.status, 2, `仅大小写不同的两输出退出 2：${r.stdout} ${r.stderr}`);
    const summary = JSON.parse(r.stdout);
    assert.equal(summary.ok, false);
    assert.equal(summary.code, "OUTPUT_CONFLICT", "按同一目标冲突拒绝，而不是写入后只剩 HTML");
    assert.deepEqual(summary.written, []);
    assert.deepEqual(
      existsSync(dirname(upper)) ? readdirSync(dirname(upper)).filter((name) => name.toLowerCase() === basename(upper).toLowerCase()) : [],
      [],
      "不残留任一大小写变体的输出",
    );
    assert.deepEqual(readFileSync(outPath), outBefore, "旧 JSON 字节不变");
    assert.deepEqual(readFileSync(htmlPath), htmlBefore, "旧 HTML 字节不变");
    assert.deepEqual(c.snapshotInputs(), inputsBefore, "输入原件未变");
  }
  assert.equal(existsSync(join(c.dir, "新目录")), false, "拒绝时不创建输出父目录");

  // 改用两个真正不同的目标名重试即恢复；旧成果保持原字节。
  const retryOut = join(c.dir, "恢复.json");
  const retryHtml = join(c.dir, "恢复.html");
  const recovered = spawnSync(process.execPath, [cliPath, ...c.argv({}, "report", ["--out", retryOut, "--render-out", retryHtml])], {
    cwd: c.dir,
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(recovered.status, 0, `重试成功：${recovered.stdout} ${recovered.stderr}`);
  assert.equal(readJson(retryOut).computeDigest, readJson(outPath).computeDigest, "重试结果与基线同一计算摘要");
  assert.equal(readFileSync(retryHtml, "utf8"), readJson(retryOut).html, "重试 HTML 与 JSON 内 html 一致");
  assert.deepEqual(readFileSync(outPath), outBefore, "重试不改旧 JSON");
  assert.deepEqual(readFileSync(htmlPath), htmlBefore, "重试不改旧 HTML");
});

test("R03 CLI：空目录仅大小写不同的两个初始不存在目标无写入保守拒绝；旁文件与目录快照原字节保全；不同名目标正常输出", async (t) => {
  const c = setupCliInputs(t);
  // 先判定本机临时目录是否不区分大小写；区分大小写的卷上 NEW/new 是两个合法目标，本用例不适用。
  const marker = join(c.dir, "case-probe-marker");
  writeFileSync(marker, "x", "utf8");
  const caseInsensitive = existsSync(join(c.dir, "CASE-PROBE-MARKER"));
  rmSync(marker);
  if (!caseInsensitive) {
    t.skip("临时目录区分大小写，大小写别名用例不适用");
    return;
  }

  const snapshotDir = (dir: string) => readdirSync(dir).sort().map((name) => [name, hexOf(join(dir, name))]);
  const runCaseConflict = (dir: string, upperName: string, lowerName: string) => {
    const upper = join(dir, upperName);
    const lower = join(dir, lowerName);
    const before = snapshotDir(dir);
    const r = spawnSync(process.execPath, [cliPath, ...c.argv({}, "report", ["--out", upper, "--render-out", lower])], {
      cwd: c.dir,
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(r.status, 2, `仅大小写不同的两输出退出 2：${r.stdout} ${r.stderr}`);
    const summary = JSON.parse(r.stdout);
    assert.equal(summary.ok, false);
    assert.equal(summary.code, "OUTPUT_CONFLICT", "无法证明两目标独立时按同一目标保守拒绝");
    assert.deepEqual(summary.written, []);
    assert.deepEqual(snapshotDir(dir), before, "拒绝不新增、不删除、不改写目录内任何文件");
    assert.equal(existsSync(upper), false, "不残留大写变体");
    assert.equal(existsSync(lower), false, "不残留小写变体");
    assert.equal(readdirSync(dir).some((name) => name.includes("case-probe")), false, "不创建瞬时大小写探针");
  };

  // 1. 纯空目录：无既有条目可判定，保守拒绝且目录仍为空（无写入）。
  const emptyDir = join(c.dir, "空目录");
  mkdirSync(emptyDir);
  runCaseConflict(emptyDir, "NEW", "new");
  assert.deepEqual(readdirSync(emptyDir), [], "空目录拒绝后仍为空，未创建任何探针或输出");

  // 2. 仅含不可翻转旁文件的目录：仍无法判定，保守拒绝；并发写入方旁文件原字节保全。
  const peerDir = join(c.dir, "仅旁文件");
  mkdirSync(peerDir);
  const peer = join(peerDir, "并发方成果");
  writeFileSync(peer, "PEER_BYTES_KEEP", "utf8");
  runCaseConflict(peerDir, "NEW", "new");
  assert.equal(readFileSync(peer, "utf8"), "PEER_BYTES_KEEP", "旁文件原字节保全");

  // 3. 非空目录（含可翻转既有条目）同样按同一目标拒绝，既有条目原字节不变。
  const nonEmptyDir = join(c.dir, "非空目录");
  mkdirSync(nonEmptyDir);
  const existing = join(nonEmptyDir, "Existing.json");
  writeFileSync(existing, "KEEP", "utf8");
  runCaseConflict(nonEmptyDir, "OUT.json", "out.json");
  assert.equal(readFileSync(existing, "utf8"), "KEEP", "非空目录既有条目原字节不变");

  // 4. 不同名目标不受保守拒绝影响，正常输出；输入字节不变。
  const inputBefore = c.snapshotInputs();
  const okDir = join(c.dir, "正常输出");
  mkdirSync(okDir);
  const outPath = join(okDir, "report.json");
  const htmlPath = join(okDir, "report.html");
  const okRun = spawnSync(process.execPath, [cliPath, ...c.argv({}, "report", ["--out", outPath, "--render-out", htmlPath])], {
    cwd: c.dir,
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(okRun.status, 0, `不同名目标正常输出：${okRun.stdout} ${okRun.stderr}`);
  assert.equal(existsSync(outPath), true);
  assert.equal(existsSync(htmlPath), true);
  assert.equal(readFileSync(htmlPath, "utf8"), readJson(outPath).html, "正常输出 HTML 与 JSON 内 html 一致");
  assert.deepEqual(c.snapshotInputs(), inputBefore, "正常输出未触碰输入字节");
});

test("R05 会话：同一投影下许可日期覆盖变化不复用旧返回，与新会话一致；反向变化恢复；同一有效许可（仅数组顺序不同）两端只算一次", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const facts = inp("facts-c1");
  const ruleR2 = inp("rule-r2");
  const qa = { scope: "C", stores: ["甲"], dates: ["2026-01-31"] };
  // 事实只保留请求当日：两种许可下投影完全相同，差别只在 originalSaleDate 归因窗口是否被许可覆盖。
  const onlyThatDay = { ...facts, events: facts.events.filter((e: any) => qa.stores.includes(e.store) && qa.dates.includes(e.date)) };
  assert.ok(onlyThatDay.events.length > 0 && onlyThatDay.events.length < facts.events.length);
  const full = inp("auth-granted");
  const narrow = { ...full, ...qa };
  const inputWith = (authorization: any) => ({ facts: onlyThatDay, rule: ruleR2, request: qa, authorization });
  const truthFull = runAsk({ session: createComputeSession(), ...inputWith(full) });
  const truthNarrow = runAsk({ session: createComputeSession(), ...inputWith(narrow) });
  assert.equal(truthFull.status, "ok", "全期许可下 1/31 退货展示可归集");
  assert.equal(truthNarrow.status, "limited", "许可缩至 1/31 后与新会话相同：limited 且展示留空");
  assert.equal(truthNarrow.rows[0].returnDisplayMinor, null);
  assert.equal(truthNarrow.rows[0].returnDisplayState, "incomplete");
  assert.equal(truthFull.rows[0].returnDisplayState, "observed");
  assert.equal(truthNarrow.rows[0].netMinor, truthFull.rows[0].netMinor, "净额不受归因窗口影响");

  for (const sequence of [[full, narrow, full], [narrow, full, narrow]]) {
    const session = createComputeSession();
    const callIdByGrant = new Map<string, string>();
    let distinctGrants = 0;
    sequence.forEach((authorization, step) => {
      const report = runReport({ session, ...inputWith(authorization), render });
      const ask = runAsk({ session, ...inputWith(authorization) });
      const truth = authorization === narrow ? truthNarrow : truthFull;
      const grantKey = JSON.stringify([authorization.dates ?? null, authorization.stores ?? null]);
      if (!callIdByGrant.has(grantKey)) distinctGrants += 1;
      assert.equal(session.metrics().computeCalls, distinctGrants, `第 ${step + 1} 步：许可变化即重算，回到已见许可才复用该许可自己的返回`);
      assert.equal(ask.status, truth.status, `第 ${step + 1} 步状态与新会话一致`);
      assert.deepEqual(ask.rows, truth.rows, `第 ${step + 1} 步行值与新会话一致`);
      assert.deepEqual(report.rows, truth.rows);
      assert.equal(report.callId, ask.callId, "同一有效许可两端只算一次");
      assert.equal(
        verifySharedConsumption({ session, expectedCalls: session.metrics().computeCalls, outputs: [report, ask] }).ok,
        true,
        `第 ${step + 1} 步两端实际消费核验通过`,
      );
      if (callIdByGrant.has(grantKey)) {
        assert.equal(report.callId, callIdByGrant.get(grantKey), "回到同一有效许可时复用该许可的返回，不沿用另一许可的返回");
      } else {
        callIdByGrant.set(grantKey, report.callId);
      }
    });
    assert.equal(callIdByGrant.size, 2);
    assert.notEqual([...callIdByGrant.values()][0], [...callIdByGrant.values()][1], "两种有效许可对应两次不同计算");
  }

  // 数值完全相同（r1 按 eventDate，不消费许可日期）但许可不同：仍视为不同有效许可，不复用。
  const sessionR1 = createComputeSession();
  const r1Input = pairOn("facts-c1", "rule-r1");
  const explicitDates = { ...full, dates: [...inp("request").dates] };
  const a = runReport({ session: sessionR1, ...r1Input, authorization: full, render: null });
  const b = runReport({ session: sessionR1, ...r1Input, authorization: explicitDates, render: null });
  assert.equal(sessionR1.metrics().computeCalls, 2, "许可从无限制变为显式日期，数值相同也重算");
  assert.equal(b.computeDigest, a.computeDigest, "数值确实相同");
  assert.notEqual(b.callId, a.callId);

  // 同一有效许可仅数组顺序不同：不触发重算，两端只算一次。
  const sessionOrder = createComputeSession();
  const orderA = { ...full, stores: ["甲", "乙"], dates: ["2026-01-31", "2026-02-01"] };
  const orderB = { ...full, stores: ["乙", "甲"], dates: ["2026-02-01", "2026-01-31"] };
  const reportA = runReport({ session: sessionOrder, ...r1Input, authorization: orderA, render: null });
  runAsk({ session: sessionOrder, ...r1Input, authorization: orderA });
  const reportB = runReport({ session: sessionOrder, ...r1Input, authorization: orderB, render: null });
  const askB = runAsk({ session: sessionOrder, ...r1Input, authorization: orderB });
  assert.equal(sessionOrder.metrics().computeCalls, 1, "仅数组顺序不同的同一有效许可不触发重算");
  assert.equal(reportB.callId, reportA.callId);
  assert.equal(verifySharedConsumption({ session: sessionOrder, expectedCalls: 1, outputs: [reportB, askB] }).ok, true);
});

test("R05 先核有效范围：事实 scope 不符先 SCOPE_MISMATCH，请求门店内日期无法判明的事件受控拒绝；两者均不回显事件 ID/金额/日期明细", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const facts = inp("facts-c1");
  const ruleR2 = inp("rule-r2");
  const qa = { scope: "C", stores: ["甲"], dates: ["2026-01-31"] };
  const narrow = { ...inp("auth-granted"), ...qa };
  const inScope = facts.events.find((e: any) => e.store === qa.stores[0] && e.date === qa.dates[0]);
  assert.ok(inScope, "夹具中存在请求范围内的已核事件");
  const secret = "UNPERMITTED-EVENT-ID";
  const cases: Array<{ label: string; facts: any; code: string; leaks: string[] }> = [
    { label: "事实 scope 不符 + 坏金额", facts: { ...facts, scope: "D", events: [{ ...inScope, id: secret, amountMinor: "bad-amount" }] }, code: "SCOPE_MISMATCH", leaks: [secret, "bad-amount"] },
    { label: "日期无法判明", facts: { ...facts, events: [{ ...inScope, id: secret, date: "2026-02-30", amountMinor: 424242 }] }, code: "EVENT_DATE_INVALID", leaks: [secret, "2026-02-30", "424242"] },
  ];
  for (const item of cases) {
    let thrown: any = null;
    try {
      computeDailyNet({ facts: item.facts, rule: ruleR2, request: qa, authorization: narrow });
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown instanceof ComputeError, `${item.label}：受控 ComputeError`);
    assert.equal(thrown.code, item.code, `${item.label} 错误码`);
    for (const leak of item.leaks) {
      assert.equal(JSON.stringify({ code: thrown.code, message: thrown.message, details: thrown.details }).includes(leak), false, `${item.label}：异常不回显 ${leak}`);
    }

    const session = createComputeSession();
    const report = runReport({ session, facts: item.facts, rule: ruleR2, request: qa, authorization: narrow, render });
    const ask = runAsk({ session, facts: item.facts, rule: ruleR2, request: qa, authorization: narrow });
    for (const out of [report, ask]) {
      assert.equal(out.status, "error", `${item.label} 状态 error`);
      assert.equal(out.code, item.code);
      assert.equal(out.rows, null);
      assert.equal(out.computeDigest, null);
    }
    assert.equal(report.html, null);
    assert.equal(ask.answer, null);
    for (const leak of item.leaks) {
      assert.equal(JSON.stringify({ report, ask }).includes(leak), false, `${item.label}：返回不回显 ${leak}`);
    }
    assert.equal(session.metrics().computeCalls, 0, `${item.label} 不执行正式计算`);
  }

  // 范围外门店的坏日期不进入获准范围，不阻断也不泄漏；范围内坏金额仍允许回显该已许可事件的 ID 供定位修正。
  const baseline = computeDailyNet({ facts, rule: ruleR2, request: qa, authorization: narrow });
  const outOfScopeBadDate = { ...facts, events: [...facts.events, { ...inScope, id: secret, store: "范围外门店", date: "bad-date" }] };
  const kept = computeDailyNet({ facts: outOfScopeBadDate, rule: ruleR2, request: qa, authorization: narrow });
  assert.deepEqual(kept.rows, baseline.rows);
  assert.equal(JSON.stringify(kept).includes(secret), false);
  const badAmountInScope = { ...facts, events: [{ ...inScope, amountMinor: "oops" }] };
  assert.throws(
    () => computeDailyNet({ facts: badAmountInScope, rule: ruleR2, request: qa, authorization: narrow }),
    (e: any) => e instanceof ComputeError && e.code === "EVENT_AMOUNT_INVALID" && e.message.includes(inScope.id),
  );
});

test("R05 授权不明门店：null、缺失、空字符串、纯空白、首尾空白及非字符串在单店许可与有效日期下统一无标识受控拒绝，不生成结果、不调用、不复用缓存；明确外店仍排除", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const facts = inp("facts-c1");
  const rule = inp("rule-r1");
  const qa = { scope: "C", stores: ["甲"], dates: ["2026-01-31"] };
  const narrow = { status: "granted", scope: "C", purpose: "daily-net", stores: ["甲"], dates: ["2026-01-31"] };
  const inScope = facts.events.find((e: any) => e.store === qa.stores[0] && e.date === qa.dates[0]);
  assert.ok(inScope, "夹具中存在请求范围内的已核事件");
  const secret = "UNPROVABLE-STORE-EVENT";
  const variants: Array<{ label: string; store?: any; omit?: boolean }> = [
    { label: "store null", store: null },
    { label: "store missing", omit: true },
    { label: "store empty", store: "" },
    { label: "store blank", store: "   " },
    { label: "store padded", store: " 甲 " },
    { label: "store number", store: 123 },
    { label: "store object", store: { id: "甲" } },
  ];
  for (const variant of variants) {
    const badEvent: any = { ...inScope, id: secret, amountMinor: 424242 };
    if (variant.omit) delete badEvent.store;
    else badEvent.store = variant.store;
    const badFacts = { ...facts, events: [badEvent] };

    let thrown: any = null;
    try {
      computeDailyNet({ facts: badFacts, rule, request: qa, authorization: narrow });
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown instanceof ComputeError, `${variant.label}：受控 ComputeError`);
    assert.equal(thrown.code, "EVENT_STORE_INVALID", `${variant.label} 错误码`);
    const directText = JSON.stringify({ code: thrown.code, message: thrown.message, details: thrown.details });
    for (const leak of [secret, "424242", "2026-01-31"]) {
      assert.equal(directText.includes(leak), false, `${variant.label}：异常不回显 ${leak}`);
    }

    const session = createComputeSession();
    const good = runReport({ session, facts, rule, request: qa, authorization: narrow, render });
    assert.equal(good.status, "ok", `${variant.label} 前置合法结果成功`);
    assert.equal(session.metrics().computeCalls, 1);
    const report = runReport({ session, facts: badFacts, rule, request: qa, authorization: narrow, render });
    const ask = runAsk({ session, facts: badFacts, rule, request: qa, authorization: narrow });
    for (const out of [report, ask]) {
      assert.equal(out.status, "error", `${variant.label} 状态 error`);
      assert.equal(out.code, "EVENT_STORE_INVALID");
      assert.equal(out.rows, null);
      assert.equal(out.computeDigest, null);
    }
    assert.equal(report.html, null);
    assert.equal(ask.answer, null);
    const outText = JSON.stringify({ report, ask });
    for (const leak of [secret, "424242", "2026-01-31"]) {
      assert.equal(outText.includes(leak), false, `${variant.label}：返回不回显 ${leak}`);
    }
    assert.equal(session.metrics().computeCalls, 1, `${variant.label} 不生成业务结果、不新增计算调用`);
  }

  // 明确外店即使数据异常也继续排除：不阻断获准结果、不泄漏其标识。
  const baseline = computeDailyNet({ facts, rule, request: qa, authorization: narrow });
  const offStoreBad = { ...inScope, id: secret, store: "elsewhere", date: "bad-date", amountMinor: "bad-amount" };
  const kept = computeDailyNet({ facts: { ...facts, events: [...facts.events, offStoreBad] }, rule, request: qa, authorization: narrow });
  assert.deepEqual(kept.rows, baseline.rows, "明确外店不改变获准结果");
  assert.equal(JSON.stringify(kept).includes(secret), false, "明确外店标识不泄漏");
  assert.equal(JSON.stringify(kept).includes("bad-amount"), false, "明确外店异常金额不泄漏");
});

test("R06 逐列核验：同一行交换净额与退货展示、连同表头改列名、把值挪到说明列均判失败；恢复后通过", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const input = pairOn("facts-c1", "rule-r1");
  const session = createComputeSession();
  const report = runReport({ session, ...input, render });
  const ask = runAsk({ session, ...input });
  const verify = () => verifySharedConsumption({ session, expectedCalls: 1, outputs: [report, ask] });
  assert.equal(verify().ok, true, JSON.stringify(verify().issues));

  const row = report.rows.find((r: any) => r.netState === "observed" && r.returnDisplayState === "observed" && r.netMinor !== r.returnDisplayMinor);
  assert.ok(row, "夹具中存在净额与退货展示均已核且数值不同的行");
  const original = report.html;
  const swapped = original.replace(`>${row.netMinor}</td><td>${row.returnDisplayMinor}<`, `>${row.returnDisplayMinor}</td><td>${row.netMinor}<`);
  assert.notEqual(swapped, original, "交换替换确实发生");
  report.html = swapped;
  const swappedResult = verify();
  assert.equal(swappedResult.ok, false, "同一行交换净额与退货展示后不得通过");
  for (const column of ["netMinor", "returnDisplayMinor"]) {
    assert.ok(swappedResult.issues.some((i: any) => i.message.includes(`可见列 ${column}`)), `逐列指出 ${column} 不符：${JSON.stringify(swappedResult.issues)}`);
  }

  report.html = swapped.replace("<th>netMinor (分)<th>returnDisplayMinor (分)<", "<th>returnDisplayMinor (分)<th>netMinor (分)<");
  assert.notEqual(report.html, swapped, "表头替换确实发生");
  const headerResult = verify();
  assert.equal(headerResult.ok, false, "连同表头一起改列名仍判失败");
  assert.ok(headerResult.issues.some((i: any) => i.message.includes("表头")), JSON.stringify(headerResult.issues));

  const noteCell = `<td>${report.normalized.rows.find((r: any) => r.key.store === row.store && r.key.date === row.date).values.stateNote}</td>`;
  report.html = original.replace(`<td>${row.netMinor}</td>`, `<td>${row.netMinor}</td>`).replace(noteCell, `<td>${row.returnDisplayMinor}</td>`);
  assert.notEqual(report.html, original, "说明列替换确实发生");
  const movedResult = verify();
  assert.equal(movedResult.ok, false, "把退货值挪进说明列冒充净额/退货列判失败");
  assert.ok(movedResult.issues.some((i: any) => i.message.includes("可见列 stateNote")));

  report.html = original;
  assert.equal(verify().ok, true, "恢复真实 HTML 后重新通过");
});

test("R07 S05:54 引用当前 R04 修订 .02，保留 R07 原本 .02 与 E03 边界表述", () => {
  const r04 = PRACTICE_SOURCES.find((p: any) => p.sourceId === "sfde-b03-practice-v1");
  const r07 = PRACTICE_SOURCES.find((p: any) => p.sourceId === "sfde-b03-r07-v1");
  assert.equal(r04?.revision, "B03-R04-2027.02", "构建声明中 R04 当前修订为 .02");
  assert.equal(r07?.revision, "B03-R07-2027.02", "R07 原本 .02 保持不变");

  for (const root of [repoRoot, pkgRoot]) {
    const s05 = readFileSync(join(root, "skills/sfde-reuse/SKILL.md"), "utf8");
    assert.ok(
      s05.includes(`R04（\`sfde-b03-practice-v1\`，修订 \`${r04.revision}\``),
      `${root} 的 S05 R04 当前修订指向 ${r04.revision}`,
    );
    assert.equal(/R04（`sfde-b03-practice-v1`，修订 `B03-R04-2027\.01`）/.test(s05), false, "不得把 R04 .01 当当前修订");
    assert.ok(s05.includes("references/sources/sfde-b03-r07-v1.md"), "R07 引用路径保持");
    assert.ok(
      s05.includes("E03 隔离教学产品只用于方法演示，不是企业默认口径，也不连接真实企业系统。"),
      "E03 边界表述不变",
    );
  }
});
