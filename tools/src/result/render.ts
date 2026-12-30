// SFDE-10A minimal display renderer. Single source used both in-process and as standalone render.mjs copied to targets.
function __renderReportHtmlImpl(normalized) {
  function esc(v) {
    return String(v === null || v === undefined ? "" : v)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }
  var n = normalized && typeof normalized === "object" ? normalized : {};
  var cols = Array.isArray(n.columns) ? n.columns : [];
  var rows = Array.isArray(n.rows) ? n.rows : [];
  var title = "两期分组对比结果";
  var head = "<tr>" + ["行", ...cols.map(function (c) { return esc(c.name) + (c.unit ? " (" + esc(c.unit) + ")" : ""); })].join("<th>") + "</tr>";
  var body = "";
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i] || {};
    var values = r.values && typeof r.values === "object" ? r.values : {};
    var states = r.states && typeof r.states === "object" ? r.states : {};
    var cells = ["<td>" + esc(r.rowIndex) + "</td>"];
    for (var j = 0; j < cols.length; j++) {
      var c = cols[j];
      var key = c.name;
      if (states[key] === "missing" || values[key] === null || values[key] === undefined) cells.push('<td class="missing">缺失</td>');
      else cells.push("<td>" + esc(values[key]) + "</td>");
    }
    body += '<tr class="' + (states[cols[0] ? cols[0].name : ""] === "missing" ? "missing-row" : "observed-row") + '">' + cells.join("") + "</tr>";
  }
  var excluded = Array.isArray(n.excluded) ? n.excluded : [];
  var excludedHtml = excluded.length ? "<h2>未计入可比范围的记录</h2><ul>" + excluded.map(function (e) { return "<li>行 " + esc(e.rowIndex) + "：" + esc((e.reasons || []).join(",")) + "</li>"; }).join("") + "</ul>" : "";
  var jsonPayload = JSON.stringify(n).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026");
  var meta = "范围：" + esc(n.scope || "未声明") + " ｜ 期间：" + esc((n.periods || []).join(",")) + " ｜ 总行数：" + esc(rows.length) + " ｜ 可比行数：" + esc(n.eligibleCount) + " ｜ 缺失与零值分别显示，不执行任何公式文本";
  return "<!doctype html>\n<html lang=\"zh-CN\">\n<head>\n<meta charset=\"utf-8\">\n<title>" + esc(title) + "</title>\n<style>body{font-family:-apple-system,\"PingFang SC\",sans-serif;margin:24px;color:#1f2937}table{border-collapse:collapse;margin-top:12px}th,td{border:1px solid #cbd5e1;padding:6px 10px;text-align:left}th{background:#f1f5f9}td.missing{color:#b45309;background:#fffbeb}.miss-row{background:#fefce8}.meta{color:#475569;font-size:13px}</style>\n</head>\n<body>\n<h1>" + esc(title) + "</h1>\n<p class=\"meta\">" + meta + "</p>\n<table id=\"result-table\">\n<thead>" + head + "</thead>\n<tbody>" + body + "</tbody>\n</table>\n" + excludedHtml + "\n<script type=\"application/json\" id=\"sfde-result\">" + jsonPayload + "</script>\n</body>\n</html>\n";
}

export function renderReportHtml(normalized: unknown): string {
  return __renderReportHtmlImpl(normalized);
}

export const TEMPLATE_RENDER_MJS = `// Standalone offline renderer copied into build targets (SFDE-10A). No third-party imports.
export ${__renderReportHtmlImpl.toString()}
export { __renderReportHtmlImpl as renderReportHtml };
import { readFileSync, writeFileSync } from "node:fs";
function parseArgs(argv) {
  let input = "data.json";
  let output = "report.html";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--input" && argv[i + 1]) input = argv[++i];
    else if (argv[i] === "--output" && argv[i + 1]) output = argv[++i];
  }
  return { input, output };
}
if (import.meta.url === \`file://\${process.argv[1]}\` || process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  const args = parseArgs(process.argv.slice(2));
  const data = JSON.parse(readFileSync(args.input, "utf8"));
  writeFileSync(args.output, __renderReportHtmlImpl(data), "utf8");
  process.stdout.write(JSON.stringify({ ok: true, output: args.output }) + "\\n");
}
`;
