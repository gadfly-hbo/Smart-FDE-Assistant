// B03-2G-1（09B-1）验收侧 · 共享消费核验。
// 核实际同会话两端消费凭据与消费日志、会话内冻结真值、两端隔离副本、问答可见行与报告可见 HTML（排除嵌入 script JSON 后验）。
// 不认可跨会话同值、空调用、拼装同值对象或调用后弃用；不另建通用评测平台。
// 报告可见表只按 report.mjs 的固定展示表逐列核对：表头列名/单位与 columns 对应，每行单元格与 normalizeForRender 的可见文本逐列相等；
// 同一行内交换净额与退货展示、或连同表头一起改列名，都不得因子串恰好出现而通过。
import { canonical, isPlainObject } from "./compute.mjs";
import { lookupConsumptionRecord } from "./session.mjs";
import { normalizeForRender } from "./report.mjs";
import { formatRow } from "./ask.mjs";
function sameJson(a, b) {
  try {
    return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
  } catch {
    return false;
  }
}
function escHtml(v) {
  return String(v).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
const TD_PATTERN = /<td(?:\s[^>]*)?>([\s\S]*?)<\/td>/g;
function cellTexts(segment, pattern) {
  return [...segment.matchAll(pattern)].map((match) => match[1].trim());
}
// 公共 10A 固定表头形态为 `<tr>行<th>store<th>date…<th>stateNote</th>`（首列“行”无 <th> 开标签）；
// 这里只按 <th> 切分取标签文本，不建通用 HTML 解析器。
function headerLabels(thead) {
  return thead
    .split("<th>")
    .map((part) => part.replace(/<[^>]+>/g, "").trim())
    .filter((text) => text.length > 0);
}
function checkReportVisibleHtml(html, result) {
  const problems = [];
  const withoutScripts = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  const visible = withoutScripts.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  if (!visible.includes("规则版本") || !visible.includes(escHtml(String(result.ruleVersion)))) {
    problems.push("可见 HTML 未显示规则版本");
  }
  if (result.limitations.length > 0 && !visible.includes("限制")) {
    problems.push("可见 HTML 未显示限制说明");
  }
  const view = normalizeForRender(result);
  const theadStart = visible.indexOf("<thead>");
  const theadEnd = visible.indexOf("</thead>");
  const expectedHead = ["行", ...view.columns.map((c) => (c.unit ? `${c.name} (${c.unit})` : c.name))];
  if (theadStart < 0 || theadEnd < theadStart) {
    problems.push("可见 HTML 缺少表头");
  } else {
    const head = headerLabels(visible.slice(theadStart + "<thead>".length, theadEnd));
    if (head.length !== expectedHead.length || head.some((text, i) => text !== expectedHead[i])) {
      problems.push("可见 HTML 表头列与固定展示表不符");
    }
  }
  const tbodyStart = visible.indexOf("<tbody>");
  const tbodyEnd = visible.indexOf("</tbody>");
  if (tbodyStart < 0 || tbodyEnd < tbodyStart) {
    problems.push("可见 HTML 缺少结果表体");
    return problems;
  }
  const tbody = visible.slice(tbodyStart, tbodyEnd);
  const segments = tbody.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) ?? [];
  if (segments.length !== view.rows.length) problems.push(`可见 HTML 行数 ${segments.length} 与共享返回 ${view.rows.length} 不符`);
  // 固定展示表：行号 + columns 逐列。期望文本直接取 normalizeForRender 的可见值（missing/null 显示“缺失”），逐列精确比较，
  // 不在整行内找子串：同一行交换净额与退货展示、或连表头一起改列名都必须被核出。
  view.rows.forEach((expected, index) => {
    const row = result.rows[index];
    const label = `${row.store} ${row.date}`;
    const expectedCells = [
      String(expected.rowIndex),
      ...view.columns.map((column) => {
        const value = expected.values[column.name];
        return expected.states[column.name] === "missing" || value === null || value === undefined ? "缺失" : escHtml(String(value));
      }),
    ];
    const actual = segments[index] ? cellTexts(segments[index], TD_PATTERN) : null;
    if (!actual || actual.length !== expectedCells.length) {
      problems.push(`${label} 可见行单元格数与展示结构不符`);
      return;
    }
    view.columns.forEach((column, i) => {
      if (actual[i + 1] !== expectedCells[i + 1]) problems.push(`${label} 可见列 ${column.name} 与共享返回不符`);
    });
  });
  return problems;
}
export function verifySharedConsumption(options = {}) {
  const { session, expectedCalls, outputs } = isPlainObject(options) ? options : {};
  const issues = [];
  let metrics = { computeCalls: 0, revokedBatches: 0, consumers: [] };
  try {
    if (!session || typeof session.metrics !== "function") throw new Error("invalid session");
    metrics = session.metrics();
  } catch {
    issues.push({ code: "ENTRY_NOT_OK", message: "会话对象无效，无法核同会话消费记录" });
    return { ok: false, issues, metrics };
  }
  if (!Array.isArray(outputs)) {
    issues.push({ code: "ENTRY_NOT_OK", message: "outputs 必须是数组" });
    return { ok: false, issues, metrics };
  }
  if (expectedCalls !== undefined && metrics.computeCalls !== expectedCalls) {
    issues.push({ code: "DUPLICATE_COMPUTE", message: `计算调用 ${metrics.computeCalls} 次，预期 ${expectedCalls} 次`, metrics });
  }
  if (!Number.isInteger(metrics.computeCalls) || metrics.computeCalls <= 0) {
    issues.push({ code: "DISCARDED_RETURN", message: "会话没有实际计算记录，空调用或零计算不认可" });
  }
  const kinds = new Set(outputs.map((o) => (o && typeof o === "object" ? o.kind : null)));
  if (!kinds.has("report") || !kinds.has("ask")) {
    issues.push({ code: "ENTRY_NOT_OK", message: "必须同时提供同会话 report 与 ask 两端实际消费返回，单端或空列表不认可" });
  }
  if (outputs.some((o) => !o || (o.status !== "ok" && o.status !== "limited"))) {
    issues.push({ code: "ENTRY_NOT_OK", message: "存在未成功消费的入口", outputs: outputs.map((o) => ({ kind: o && o.kind, status: o && o.status, code: o && o.code })) });
  }
  const digests = new Set(outputs.map((o) => o && o.computeDigest));
  const callIds = new Set(outputs.map((o) => o && o.callId));
  if (digests.size !== 1 || callIds.size !== 1 || [...digests][0] == null) {
    issues.push({ code: "DIGEST_MISMATCH", message: "两个入口的 callId 或 computeDigest 不一致", callIds: [...callIds], digests: [...digests] });
  }
  const seenRecords = new Set();
  for (const output of outputs) {
    if (!output || typeof output !== "object") continue;
    const label = output.kind || "unknown";
    const record = lookupConsumptionRecord(output);
    if (!record) {
      issues.push({ code: "DISCARDED_RETURN", message: `${label} 缺少本会话实际消费凭据：可能为拼装同值、跨会话拷贝、空调用或调用后弃用`, kind: output.kind });
      continue;
    }
    if (seenRecords.has(record)) {
      issues.push({ code: "DISCARDED_RETURN", message: `${label} 重复使用同一消费凭据，不能证明两端各自消费`, kind: output.kind });
      continue;
    }
    seenRecords.add(record);
    if (record.session !== session) {
      issues.push({ code: "DISCARDED_RETURN", message: `${label} 的消费记录属于另一会话，跨会话同值不认可`, kind: output.kind });
      continue;
    }
    if (record.revoked) {
      issues.push({ code: "DISCARDED_RETURN", message: `${label} 的消费凭据已在撤权时失效，不得复用旧返回`, kind: output.kind });
      continue;
    }
    if (record.consumer !== output.kind) {
      issues.push({ code: "DISCARDED_RETURN", message: `${label} 的消费凭据入口与输出 kind 不符`, kind: output.kind });
      continue;
    }
    if (!Array.isArray(metrics.consumers) || !metrics.consumers.some((c) => c.consumer === record.consumer && c.callId === record.callId && c.computeDigest === record.computeDigest)) {
      issues.push({ code: "DISCARDED_RETURN", message: `${label} 在会话消费日志中无对应记录`, kind: output.kind });
      continue;
    }
    if (output.callId !== record.callId || output.computeDigest !== record.computeDigest) {
      issues.push({ code: "DIGEST_MISMATCH", message: `${label} 自报 callId/computeDigest 与本会话消费记录不符`, kind: output.kind });
    }
    if (!sameJson(output.rows, record.result.rows) || !sameJson(output.sharedRows, record.result.rows)) {
      issues.push({ code: "DISCARDED_RETURN", message: `${label} 输出行与共享冻结返回不一致：被事后改动、调用后弃用或另行重算`, kind: output.kind });
    }
    if (output.kind === "ask") {
      if (typeof output.answer !== "string" || output.answer.length === 0) {
        issues.push({ code: "DISCARDED_RETURN", message: "问答可见 answer 为空，调用后未消费可见返回", kind: "ask" });
      } else {
        const missingLines = record.result.rows.filter((row) => !output.answer.includes(formatRow(row)));
        if (missingLines.length > 0 || !output.answer.includes(`规则 ${record.result.ruleVersion}`) || !output.answer.includes(String(record.result.factVersion))) {
          issues.push({ code: "DISCARDED_RETURN", message: "问答可见 answer 文本与共享冻结返回的行值/版本不一致", kind: "ask" });
        }
        if (record.result.limitations.length > 0 && (!output.answer.includes("限制") || record.result.limitations.some((l) => !output.answer.includes(l.code)))) {
          issues.push({ code: "DISCARDED_RETURN", message: "问答可见 answer 未反映限制代码", kind: "ask" });
        }
      }
      if (!sameJson(output.limitations, record.result.limitations)) {
        issues.push({ code: "DISCARDED_RETURN", message: "问答返回的 limitations 与共享冻结返回不一致", kind: "ask" });
      }
    } else if (output.kind === "report") {
      const expected = normalizeForRender(record.result);
      if (
        !output.normalized ||
        !sameJson(output.normalized.rows, expected.rows) ||
        !sameJson(output.normalized.excluded, expected.excluded) ||
        output.normalized.eligibleCount !== expected.eligibleCount ||
        !sameJson(output.normalized.eligibleRowIndexes, expected.eligibleRowIndexes) ||
        !sameJson(output.normalized.computeBasis, expected.computeBasis)
      ) {
        issues.push({ code: "DISCARDED_RETURN", message: "报告 normalized 与共享冻结返回不一致或被事后改动", kind: "report" });
      }
      if (typeof output.html === "string") {
        const problems = checkReportVisibleHtml(output.html, record.result);
        for (const message of problems) issues.push({ code: "DISCARDED_RETURN", message: `报告可见 HTML 与共享返回不一致：${message}`, kind: "report" });
      } else if (output.html !== null) {
        issues.push({ code: "DISCARDED_RETURN", message: "报告 html 字段类型异常", kind: "report" });
      }
    }
  }
  return { ok: issues.length === 0, issues, metrics };
}
