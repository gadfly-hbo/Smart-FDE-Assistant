// E01 隔离教学：组合事实、分母、人群与工作簿的纯函数分析入口。不读预期文件，不硬编码答案。
import { analyzeCohort, analyzeNovember, assessSufficiency, buildFacts, E01InputError } from "./facts.mjs";
import { buildWorkbook } from "./workbook.mjs";

/** 纯函数执行：同一输入重复执行结果相同，不累积状态，不修改输入。 */
export function runAnalysis(input, options = {}) {
  let built;
  try {
    built = buildFacts(input);
  } catch (err) {
    if (err instanceof E01InputError) return { status: "error", code: err.code, message: err.message, teachingScope: "synthetic-teaching" };
    throw err;
  }
  const sufficiency = assessSufficiency(input, built);
  const limitations = ["E01 隔离教学：合成会员月事实，不是企业真实结果；不连接真实企业系统。"];
  if (built.quarantine.length > 0) limitations.push(`${built.quarantine.length} 行输入被隔离（严格键或字段校验未过），未参加关联或覆盖。`);
  const nonPresent = Object.entries(built.coverage).filter(([, c]) => c.status !== "present").map(([m, c]) => `${m}:${c.status}`);
  if (nonPresent.length > 0) limitations.push(`以下月份当前无有效覆盖：${nonPresent.join("、")}；未把缺失当零。`);

  const base = {
    teachingScope: "synthetic-teaching",
    syntheticIdentity: input.syntheticIdentity,
    input: built.inputMeta,
    sufficiency,
    facts: {
      count: built.facts.length,
      items: built.facts,
      quarantine: built.quarantine,
      quarantineCount: built.quarantine.length,
      coverage: built.coverage,
    },
  };

  const pendingAllowed = options.pendingAllowed !== false;
  const november = analyzeNovember(input, built, { pendingAllowed });
  const cohort = analyzeCohort(input, built);
  if (sufficiency.status !== "sufficient") {
    // 分析月本身无有效覆盖时走下方 november/cohort 受限分支（保留两问受限结构与分母 null），其余维持供给不足返回。
    const analysisMonthCovered = built.coverage[input.analysisMonth]?.status === "present";
    if (analysisMonthCovered || sufficiency.code === "MONTH_TOTAL_ONLY") {
      return { status: "blocked", code: sufficiency.code, message: sufficiency.note, limitations, ...base };
    }
  }
  if (november.anomalies?.length) {
    limitations.push(`待核成员未并入其他组：${november.anomalies.map((a) => `${a.memberId}(${a.reason})`).join("、")}。`);
  }
  if (november.blocked) {
    return {
      status: "blocked",
      code: november.reason,
      message:
        november.reason === "PENDING_NOT_ALLOWED"
          ? "存在待核或冲突成员，当前版式不允许待核，正式表受阻；异常说明已保留。"
          : "分析月当前无有效获准覆盖，不报分母或归属表；两问受限结论见 cohort。",
      november,
      cohort,
      limitations,
      ...base,
    };
  }
  const workbook = buildWorkbook(input, november);
  if (cohort.aprilOnwardNeverCame.status === "limited") {
    limitations.push(`四月后一直没来的完整人数未证实：缺 ${cohort.aprilOnwardNeverCame.gapMonths.join("、")} 的有效覆盖。`);
  }
  return {
    status: "ok",
    code: null,
    november,
    cohort,
    workbook: {
      normalized: workbook.normalized,
      xlsxBytes: workbook.xlsx?.length ?? 0,
      htmlBytes: workbook.html?.length ?? 0,
    },
    limitations,
    ...base,
    _workbook: workbook,
  };
}
