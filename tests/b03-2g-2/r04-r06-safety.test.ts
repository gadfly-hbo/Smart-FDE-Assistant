// B03-2G-2 返修专项（09B-2 单 R04 本单、R06）：
// --rules-dir（显式/默认）实际读取规则文件与别名的预检/提交前保护；撤权不被无效请求跳过；无效请求/无权不读原料规则。
// 全部离线合成副本；覆盖/故障只在自建副本上进行，不指向仓库真实规则文件。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { makeTempDir, repoRoot } from "../helpers/util.ts";
import { ensureMinimalPackage } from "../b03-2f/ensure-package.ts";
import { loadRules } from "../b03-2c/c/local-rules.mjs";
import { createComputeSession, lookupConsumptionRecord } from "../b03-2g-1/lab/session.mjs";
import { verifySharedConsumption } from "../b03-2g-1/lab/verify-shared.mjs";
import { loadRenderer } from "../b03-2g-1/lab/cli.mjs";
import { runC1Pipeline } from "./pipeline.mjs";
import { runCli, DEFAULT_RULES_DIR } from "./cli.mjs";

const pkgRoot = ensureMinimalPackage();
const cliPath = join(repoRoot, "tests/b03-2g-2/cli.mjs");
const rulesRepoDir = join(repoRoot, "tests/b03-2c/c/rules");
const rawC1 = () => JSON.parse(fs.readFileSync(join(repoRoot, "tests/b03-2b/fixtures/c1/raw-c1.json"), "utf8"));
const dates = ["2026-01-31", "2026-02-01"];
const request = { scope: "C", stores: ["甲", "乙"], dates };
const auth = { scope: "C", status: "granted", purpose: "daily-net" };
const revAuth = { ...auth, status: "revoked" };

function noStagingLeftovers(dir: string): boolean {
  return fs.readdirSync(dir).every((name) => !name.startsWith(".sfde-"));
}

function makeCliInputs(dir: string) {
  const inputs = join(dir, "inputs");
  fs.mkdirSync(inputs, { recursive: true });
  const rawPath = join(inputs, "raw.json");
  const reqPath = join(inputs, "req.json");
  const authPath = join(inputs, "auth.json");
  fs.writeFileSync(rawPath, JSON.stringify(rawC1()), "utf8");
  fs.writeFileSync(reqPath, JSON.stringify(request), "utf8");
  fs.writeFileSync(authPath, JSON.stringify(auth), "utf8");
  const base = (over: Record<string, string> = {}) => {
    const merged: Record<string, string> = {
      raw: rawPath,
      req: reqPath,
      auth: authPath,
      ver: "r1",
      consumer: "both",
      ...over,
    };
    const rulesArgs = merged.rulesFile
      ? ["--rules-file", merged.rulesFile]
      : merged.rulesDir
        ? ["--rules-dir", merged.rulesDir]
        : [];
    return [
      "--raw", merged.raw,
      "--request", merged.req,
      "--authorization", merged.auth,
      ...rulesArgs,
      "--rule-version", merged.ver,
      "--consumer", merged.consumer,
      "--package-root", pkgRoot,
    ];
  };
  return { rawPath, reqPath, authPath, base };
}

function spawnCli(args: string[], cwd = repoRoot) {
  const res = spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: "utf8", timeout: 30_000 });
  assert.equal(res.error, undefined);
  return { status: res.status, stdout: res.stdout, json: JSON.parse(res.stdout) };
}

test("R04 显式 --rules-dir 实际读取的每个规则文件在 both/ask/report 的 --out/--render-out 下不覆盖，拒绝零写且恢复可算", () => {
  for (const mode of ["both", "report", "ask"] as const) {
    const dir = makeTempDir(`sfde-2g2-r04-dir-${mode}-`);
    const rulesDir = join(dir, "rules-copy");
    fs.cpSync(rulesRepoDir, rulesDir, { recursive: true });
    const names = fs.readdirSync(rulesDir).filter((n) => n.endsWith(".json")).sort();
    const before = new Map(names.map((n) => [n, fs.readFileSync(join(rulesDir, n), "utf8")]));
    const ctx = makeCliInputs(dir);
    const extras: string[][] = [];
    for (const name of names) {
      const target = join(rulesDir, name);
      if (mode === "ask") extras.push(["--out", target]);
      else if (mode === "report") extras.push(name === names[0] ? ["--render-out", target] : ["--out", target, "--render-out", target]);
      else extras.push(name === names[0] ? ["--out", target] : ["--render-out", target]);
    }
    for (const extra of extras) {
      const args =
        mode === "both" && extra[0] === "--render-out"
          ? [...ctx.base({ ver: "r1", rulesDir, consumer: mode }), "--out", join(dir, "never-written.json"), ...extra]
          : [...ctx.base({ ver: "r1", rulesDir, consumer: mode }), ...extra];
      const res = spawnCli(args, dir);
      assert.equal(res.status, 2, `${mode} ${extra.join(" ")} 应退出 2：${res.stdout}`);
      assert.equal(res.json.summary.code, "OUTPUT_CONFLICT", `${mode} 应报 OUTPUT_CONFLICT`);
      assert.deepEqual(res.json.summary.written, []);
      assert.equal(fs.existsSync(join(dir, "never-written.json")), false, "前项 --out 不得先落盘");
      for (const n of names) assert.equal(fs.readFileSync(join(rulesDir, n), "utf8"), before.get(n), `规则原件 ${n} 字节不变`);
      assert.equal(noStagingLeftovers(rulesDir), true);
      assert.equal(noStagingLeftovers(dir), true);
    }
    const ok = spawnCli([...ctx.base({ ver: "r1", rulesDir, consumer: mode })], dir);
    assert.equal(ok.status, 0, `冲突拒绝后恢复正常运行：${ok.stdout}`);
  }
});

test("R04 --rules-dir 规则文件的软链接/硬链接/目录别名目标均被预检拒绝；部分规则目录保护后可算", () => {
  const dir = makeTempDir("sfde-2g2-r04-alias-");
  const rulesDir = join(dir, "rules-partial");
  fs.mkdirSync(rulesDir, { recursive: true });
  const ruleSrc = fs.readFileSync(join(rulesRepoDir, "r2-confirmed.json"), "utf8");
  const ruleCopy = join(rulesDir, "r2-confirmed.json");
  fs.writeFileSync(ruleCopy, ruleSrc, "utf8");
  const hardAlias = join(dir, "hard-alias.json");
  const symAlias = join(dir, "sym-alias.json");
  fs.linkSync(ruleCopy, hardAlias);
  fs.symlinkSync(ruleCopy, symAlias);
  const dirLink = join(dir, "rules-dir-link");
  fs.symlinkSync(rulesDir, dirLink);
  const ctx = makeCliInputs(dir);
  for (const [flag, target] of [
    ["--out", hardAlias],
    ["--out", symAlias],
    ["--render-out", symAlias],
    ["--out", join(dirLink, "r2-confirmed.json")],
  ] as const) {
    const mode = flag === "--render-out" ? "report" : "both";
    const res = spawnCli([...ctx.base({ ver: "r2", rulesDir, consumer: mode }), flag, target], dir);
    assert.equal(res.status, 2, `别名 ${target} 应拒绝`);
    assert.equal(res.json.summary.code, "OUTPUT_CONFLICT");
    assert.equal(fs.readFileSync(ruleCopy, "utf8"), ruleSrc, "原件经别名也不得被覆盖");
    assert.equal(fs.readFileSync(hardAlias, "utf8"), ruleSrc);
    assert.equal(fs.readFileSync(symAlias, "utf8"), ruleSrc);
  }
  const retry = spawnCli([...ctx.base({ ver: "r2", rulesDir, consumer: "both" })], dir);
  assert.equal(retry.status, 0, `部分规则目录去除冲突后可正常计算：${retry.stdout}`);
});

test("R04 默认（未传 --rules-dir/--rules-file）时默认规则目录原件受保护；暂存后提交前别名突变触发拒绝与零残留回滚", async () => {
  const defaultFiles = fs.readdirSync(DEFAULT_RULES_DIR).filter((n) => n.endsWith(".json")).sort();
  assert.ok(defaultFiles.length >= 2);
  const hashesBefore = new Map(defaultFiles.map((n) => [n, fs.readFileSync(join(DEFAULT_RULES_DIR, n), "utf8")]));
  // 默认目录测试用指向默认规则原件的临时硬链接作为 --out：预检按 inode/路径拒绝；不改动任何仓库规则文件。
  const dir = makeTempDir("sfde-2g2-r04-default-");
  const ctx = makeCliInputs(dir);
  for (const name of defaultFiles) {
    const link = join(dir, `default-alias-${name}`);
    fs.linkSync(join(DEFAULT_RULES_DIR, name), link);
    const res = spawnCli([...ctx.base({ ver: "r1" }), "--out", link], dir);
    assert.equal(res.status, 2);
    assert.equal(res.json.summary.code, "OUTPUT_CONFLICT", `默认规则文件 ${name} 必须受保护`);
  }
  for (const n of defaultFiles) {
    assert.equal(fs.readFileSync(join(DEFAULT_RULES_DIR, n), "utf8"), hashesBefore.get(n), `默认规则原件 ${n} 字节未变`);
  }

  // 提交前保护：暂存期间把第二个输出目标偷换为指向规则副本的软链接，提交前复检应拒绝并保持既有文件原字节。
  const raceDir = makeTempDir("sfde-2g2-r04-race-");
  const raceRulesDir = join(raceDir, "rules");
  fs.cpSync(rulesRepoDir, raceRulesDir, { recursive: true });
  const protectedRule = join(raceRulesDir, "r1-confirmed.json");
  const protectedBytes = fs.readFileSync(protectedRule, "utf8");
  const outA = join(raceDir, "out-a.json");
  const outB = join(raceDir, "out-b.html");
  fs.writeFileSync(outA, "SENTINEL-A", "utf8");
  const inCtx = makeCliInputs(raceDir);
  const origOpenSync = fs.openSync;
  let swapped = false;
  try {
    fs.openSync = function (this: unknown, file: unknown, flags: unknown, ...rest: unknown[]) {
      const result = (origOpenSync as (...a: unknown[]) => unknown).call(this, file, flags, ...rest);
      const exclusiveWx = flags === "wx" || (typeof flags === "number" && (flags & fs.constants.O_CREAT) !== 0 && (flags & fs.constants.O_EXCL) !== 0);
      if (!swapped && typeof file === "string" && file.includes(".sfde-") && file.endsWith("-tmp") && exclusiveWx) {
        swapped = true;
        fs.symlinkSync(protectedRule, outB);
      }
      return result;
    } as typeof fs.openSync;
    syncBuiltinESMExports();
    await assert.rejects(
      runCli([...inCtx.base({ ver: "r1", rulesDir: raceRulesDir }), "--out", outA, "--render-out", outB], { cwd: raceDir }),
      (err: unknown) => (err as { code?: string }).code === "OUTPUT_CONFLICT",
    );
  } finally {
    fs.openSync = origOpenSync;
    syncBuiltinESMExports();
  }
  assert.equal(swapped, true, "提交前别名注入确实发生");
  assert.equal(fs.readFileSync(outA, "utf8"), "SENTINEL-A", "前项 --out 保持原字节");
  assert.equal(fs.lstatSync(outB).isSymbolicLink(), true, "被替换目标未被提交覆盖");
  assert.equal(fs.readFileSync(protectedRule, "utf8"), protectedBytes, "规则副本字节不变");
  assert.equal(noStagingLeftovers(raceDir), true, "回滚后无暂存/备份残留");
  fs.unlinkSync(outB);
  const retry = await runCli([...inCtx.base({ ver: "r1", rulesDir: raceRulesDir }), "--out", outA, "--render-out", outB], { cwd: raceDir });
  assert.equal(retry.exitCode, 0, "恢复后重试可成功");
  assert.equal(JSON.parse(fs.readFileSync(outA, "utf8")).report.html, fs.readFileSync(outB, "utf8"));
});

test("R06 撤权不能被空/非法请求跳过：共享会话撤权失效旧凭据、恢复重算同基线；无合法消费端与所有 consumers 模式均生效", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const badRequests: unknown[] = [
    { ...request, dates: [] },
    { ...request, stores: [] },
    { ...request, dates: ["2026-02-30"] },
    { ...request, stores: "甲" },
    null,
  ];
  for (const consumers of ["both", "report", "ask"] as const) {
    for (const badRequest of badRequests) {
      const session = createComputeSession();
      const run = (authorization: unknown, req: unknown, cons: unknown = consumers) =>
        runC1Pipeline({ raw: rawC1(), rules, request: req, authorization, render, ruleVersion: "r2", session, consumers: cons });
      const before = run(auth, request);
      const outKind = consumers === "ask" ? "ask" : "report";
      assert.equal(before.entries[outKind].status, "ok");
      if (consumers === "both") assert.equal(verifySharedConsumption({ session, outputs: Object.values(before.entries) }).ok, true);
      const recBefore = lookupConsumptionRecord(before.entries[outKind]);
      assert.ok(recBefore && recBefore.revoked === false);

      const revoked = run(revAuth, badRequest);
      assert.equal(recBefore.revoked, true, `撤权被无效请求（${consumers}）跳过，旧凭据仍有效`);
      if (consumers === "both") {
        assert.equal(verifySharedConsumption({ session, outputs: Object.values(before.entries) }).ok, false, "撤权后旧两端返回同源核验必须失败");
      }
      for (const entry of Object.values(revoked.entries) as any[]) {
        assert.equal(entry.status, "denied");
        assert.equal(entry.code, "SCOPE_REVOKED");
        assert.equal(entry.rows, null);
        assert.equal(entry.provenance.rawTouched, false);
      }
      assert.equal(session.metrics().computeCalls, 1, "撤权与拒绝过程不触发精算");
      const back = run(auth, request);
      assert.equal(back.entries[outKind].status, "ok");
      assert.notEqual(back.entries[outKind].callId, before.entries[outKind].callId, "恢复许可后必须重算而非复用撤权前 call");
      assert.equal(back.entries[outKind].computeDigest, before.entries[outKind].computeDigest, "恢复重算结果与基线一致");
      assert.equal(back.entries[outKind].provenance.computeCalls, 2);
      assert.equal(lookupConsumptionRecord(back.entries[outKind])?.revoked, false);
    }
  }

  // 无合法消费端（consumers 数组过滤后为空）：不产生入口输出，但会话撤权仍须被观察到。
  const session = createComputeSession();
  const before = runC1Pipeline({ raw: rawC1(), rules, request, authorization: auth, render, ruleVersion: "r2", session });
  const noConsumer = runC1Pipeline({
    raw: rawC1(), rules, request: { ...request, dates: [] }, authorization: revAuth, render, ruleVersion: "r2", session, consumers: ["bogus"],
  });
  assert.deepEqual(noConsumer.entries, {});
  assert.equal(lookupConsumptionRecord(before.entries.report)?.revoked, true, "无合法消费端时撤权仍须作用于会话");
  assert.equal(verifySharedConsumption({ session, outputs: [before.entries.report, before.entries.ask] }).ok, false);
  const after = runC1Pipeline({ raw: rawC1(), rules, request, authorization: auth, render, ruleVersion: "r2", session });
  assert.equal(after.entries.report.status, "ok");
  assert.notEqual(after.entries.report.callId, before.entries.report.callId, "恢复后重算");
  assert.equal(after.entries.report.computeDigest, before.entries.report.computeDigest);
});

test("R06 撤权作用域与无关会话隔离：其他会话凭据不受影响、其他 scope 撤权不清除本 scope 缓存，恢复重算", async () => {
  const { render } = await loadRenderer(pkgRoot);
  const rules = loadRules();
  const sA = createComputeSession();
  const sB = createComputeSession();
  const aRun = runC1Pipeline({ raw: rawC1(), rules, request, authorization: auth, render, ruleVersion: "r1", session: sA });
  const bRun = runC1Pipeline({ raw: rawC1(), rules, request, authorization: auth, render, ruleVersion: "r1", session: sB });
  assert.equal(verifySharedConsumption({ session: sB, outputs: [bRun.entries.report, bRun.entries.ask] }).ok, true);

  // 会话 A 撤权（带非法请求）不影响会话 B。
  runC1Pipeline({ raw: rawC1(), rules, request: { ...request, dates: [] }, authorization: revAuth, render, session: sA });
  assert.equal(lookupConsumptionRecord(aRun.entries.report)?.revoked, true, "会话 A 旧凭据已失效");
  assert.equal(lookupConsumptionRecord(bRun.entries.report)?.revoked, false, "无关会话 B 凭据不得被撤销");
  assert.equal(verifySharedConsumption({ session: sB, outputs: [bRun.entries.report, bRun.entries.ask] }).ok, true, "会话 B 同源核验仍通过");

  // 会话 B 上另一 scope（D）的撤权不清除 scope C 的缓存返回。
  const callsBefore = sB.metrics().computeCalls;
  const foreignRevoke = runC1Pipeline({
    raw: undefined, rules: undefined, request: { scope: "D", stores: ["X"], dates }, authorization: { ...revAuth, scope: "D" }, session: sB,
  });
  assert.equal(foreignRevoke.entries.report.status, "denied");
  assert.equal(foreignRevoke.entries.report.code, "SCOPE_REVOKED");
  assert.equal(lookupConsumptionRecord(bRun.entries.report)?.revoked, false, "其他 scope 撤权不影响 C 的凭据");
  const cAgain = runC1Pipeline({ raw: rawC1(), rules, request, authorization: auth, render, ruleVersion: "r1", session: sB });
  assert.equal(cAgain.entries.report.callId, bRun.entries.report.callId, "未撤销 scope 命中原缓存，不触发多余重算");
  assert.equal(sB.metrics().computeCalls, callsBefore);
});

test("R06 函数级门控惰性取值：请求无效、无权、撤权（含无效请求）均零次读取 raw/rules（getter/代理计数）", () => {
  const invalidRequests: unknown[] = [{ ...request, dates: [] }, { ...request, dates: ["2026-02-30"] }, { scope: "C" }];
  const scenarios: Array<{ label: string; req: unknown; authz: unknown; expectStatus: string; expectCodePrefix: string }> = [];
  for (const bad of invalidRequests) {
    scenarios.push({ label: "授权正常+无效请求", req: bad, authz: auth, expectStatus: "error", expectCodePrefix: "REQUEST_" });
    scenarios.push({ label: "撤权+无效请求", req: bad, authz: revAuth, expectStatus: "denied", expectCodePrefix: "SCOPE_REVOKED" });
  }
  scenarios.push({ label: "拒绝+有效请求", req: request, authz: { ...auth, status: "denied" }, expectStatus: "denied", expectCodePrefix: "SCOPE_DENIED" });
  scenarios.push({ label: "用途不符+有效请求", req: request, authz: { ...auth, purpose: "other" }, expectStatus: "denied", expectCodePrefix: "PURPOSE_" });

  for (const scenario of scenarios) {
    for (const consumers of ["both", "ask", "report"] as const) {
      const touches = { rawGet: 0, rulesGet: 0, rawRows: 0, rulesMethods: 0 };
      const rawProxy = new Proxy(rawC1(), {
        get(target, prop, receiver) {
          if (prop === "rows") touches.rawRows += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
      const rulesProxy = new Proxy(loadRules(), {
        get(target, prop, receiver) {
          if (typeof prop === "string" && /^(map|filter|find|some|forEach|length)$/.test(prop)) touches.rulesMethods += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
      const input: Record<string, unknown> = { request: scenario.req, authorization: scenario.authz, ruleVersion: "r2", consumers };
      Object.defineProperty(input, "raw", {
        enumerable: true,
        get() {
          touches.rawGet += 1;
          return rawProxy;
        },
      });
      Object.defineProperty(input, "rules", {
        enumerable: true,
        get() {
          touches.rulesGet += 1;
          return rulesProxy;
        },
      });
      const res = runC1Pipeline(input);
      assert.equal(res.session.metrics().computeCalls, 0);
      assert.deepEqual(touches, { rawGet: 0, rulesGet: 0, rawRows: 0, rulesMethods: 0 }, `${scenario.label} ${consumers} 提前读取了原料/规则`);
      if (consumers !== "both") {
        const entry = res.entries[consumers];
        assert.equal(entry.status, scenario.expectStatus, scenario.label);
        assert.ok(String(entry.code).startsWith(scenario.expectCodePrefix), `${scenario.label} code=${entry.code}`);
        assert.equal(entry.provenance.rawTouched, false);
      }
    }
  }
});

test("R06 CLI 无效请求先于原料/规则读取：缺失原料与规则目录也不返回 INPUT_UNREADABLE，零写且原文件不变", () => {
  const dir = makeTempDir("sfde-2g2-r06-cli-");
  const ctx = makeCliInputs(dir);
  const badRequests: unknown[] = [
    { ...request, dates: [] },
    { ...request, stores: [] },
    { ...request, dates: ["2026-02-30"] },
    { scope: "C", stores: ["甲"] },
  ];
  const sentinel = join(dir, "keep.json");
  fs.writeFileSync(sentinel, "PREVIOUS", "utf8");
  for (const bad of badRequests) {
    const badReqPath = join(dir, "bad-req.json");
    fs.writeFileSync(badReqPath, JSON.stringify(bad), "utf8");
    for (const consumer of ["both", "ask", "report"]) {
      const outFile = join(dir, "should-not-exist.json");
      const res = spawnCli(
        [
          "--raw", join(dir, "absent-raw.json"),
          "--rules-dir", join(dir, "absent-rules"),
          "--request", badReqPath,
          "--authorization", ctx.authPath,
          "--consumer", consumer,
          "--rule-version", "r1",
          "--package-root", pkgRoot,
          "--out", outFile,
          ...(consumer !== "ask" ? ["--render-out", sentinel] : []),
        ],
        dir,
      );
      assert.equal(res.status, 2, `无效请求应退出 2：${res.stdout}`);
      assert.notEqual(res.json.summary.code, "INPUT_UNREADABLE", "不得先读原料返回 INPUT_UNREADABLE");
      assert.ok(res.json.summary.code === "REQUEST_EMPTY" || res.json.summary.code === "REQUEST_INVALID", `应返回请求错误码，实际 ${res.json.summary.code}`);
      assert.equal(fs.existsSync(outFile), false, "拒绝不建新文件");
      assert.equal(fs.readFileSync(sentinel, "utf8"), "PREVIOUS", "既有文件字节不变");
    }
  }

  // 撤权 + 无效请求：撤权优先，不读不存在的原料与规则，报 SCOPE_REVOKED，零写。
  const revPath = join(dir, "rev.json");
  fs.writeFileSync(revPath, JSON.stringify(revAuth), "utf8");
  const emptyDatesReq = join(dir, "empty-dates.json");
  fs.writeFileSync(emptyDatesReq, JSON.stringify({ ...request, dates: [] }), "utf8");
  const revokedRes = spawnCli([
    "--raw", join(dir, "absent-raw.json"),
    "--rules-dir", join(dir, "absent-rules"),
    "--request", emptyDatesReq,
    "--authorization", revPath,
    "--consumer", "both",
    "--rule-version", "r1",
    "--package-root", pkgRoot,
    "--out", sentinel,
  ], dir);
  assert.equal(revokedRes.status, 2);
  assert.deepEqual(revokedRes.json.summary.statuses, [
    { kind: "report", status: "denied", code: "SCOPE_REVOKED" },
    { kind: "ask", status: "denied", code: "SCOPE_REVOKED" },
  ]);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "PREVIOUS");
});
