import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { sha256Hex, toPosix } from "../core/digest.ts";
import { extractMarkdownLinks, scanTextForPollution } from "./pollution.ts";

export interface SkillValidationIssue {
  code: string;
  scope: string;
  message: string;
  reviewQuestion?: string;
  severity: "error" | "warning";
}

export interface SkillValidationResult {
  file: string;
  name: string | null;
  valid: boolean;
  errors: SkillValidationIssue[];
  warnings: SkillValidationIssue[];
  sectionsFound: string[];
  descriptionQuality: {
    hasTrigger: boolean;
    hasOutcome: boolean;
    hasBoundary: boolean;
    generic: boolean;
  };
}

export const REQUIRED_SKILL_SECTIONS = [
  "适用场景",
  "排除场景",
  "最少输入",
  "专业判断",
  "按需引用",
  "工具调用",
  "反例",
  "完成证据",
  "停止条件",
  "组合与交接",
] as const;

const SECTION_HINTS: Record<string, string> = {
  适用场景: "请写明用户目标、原话线索以及与其他相邻能力的入口区别。",
  排除场景: "请写明哪些相邻意图不应触发本技能，以及无需加载本技能的情况。",
  最少输入: "请写明从用户现有材料起步所需的最小输入，以及输入缺失时的处理。",
  专业判断: "请写明会改变 Agent 行动的专业判断、口径边界与需要交由有权方裁决的事项。",
  按需引用: "请写明何时查元信息/核心/专题/全文，引用包内相对出处，并注明合成教学与企业口径边界。",
  工具调用: "请写明如何相对 SKILL.md 定位包内工具、退出码/状态消费方式以及只读或授权边界。",
  反例: "请至少给出一个会改变行动的具体反例或缺陷模式（不得写入留出测试答案）。",
  完成证据: "请写明可观察交付结果、证据位置、未核范围以及禁止的成功声明。",
  停止条件: "请写明何时算完成、何时暂停、何时需要补证或转交有权方。",
  组合与交接: "请写明与其他能力组合和交接时必须保留的目标、范围、证据、未决条件与下一判断。",
};

const GENERIC_DESCRIPTION_PATTERNS = [
  /^处理报表[。.！!]?$/u,
  /^处理数据[。.！!]?$/u,
  /^处理任务[。.！!]?$/u,
  /^完成任务[。.！!]?$/u,
  /^帮助用户[^，。]*[。.！!]?$/u,
  /^通用助手[^，。]*[。.！!]?$/u,
  /^(a )?skill (for|to) (handling )?(reports?|data|tasks?|anything)\.?$/i,
];

export function parseFrontmatter(markdown: string): {
  data: Record<string, string | string[]>;
  body: string;
  error?: string;
} {
  const text = markdown.replace(/^\uFEFF/, "");
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) {
    return { data: {}, body: text, error: "缺少 YAML frontmatter（文件必须以 --- 开始）" };
  }
  const lines = text.split(/\r?\n/);
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      end = i;
      break;
    }
  }
  if (end < 0) return { data: {}, body: text, error: "frontmatter 未闭合" };
  const fmLines = lines.slice(1, end);
  const data: Record<string, string | string[]> = {};
  let i = 0;
  while (i < fmLines.length) {
    const line = fmLines[i];
    if (line.trim() === "" || line.trim().startsWith("#")) {
      i++;
      continue;
    }
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!m) {
      return { data, body: lines.slice(end + 1).join("\n"), error: `frontmatter 第 ${i + 2} 行格式无效` };
    }
    const key = m[1];
    const rest = m[2].trim();
    if (rest === "" ) {
      const items: string[] = [];
      i++;
      while (i < fmLines.length && /^\s+/.test(fmLines[i])) {
        const item = /^\s*-\s+(.*)$/.exec(fmLines[i]);
        if (item) items.push(stripQuotes(item[1].trim()));
        i++;
      }
      data[key] = items.length > 0 ? items : "";
      continue;
    }
    if (rest.startsWith("[") && rest.endsWith("]")) {
      const inner = rest.slice(1, -1).trim();
      data[key] = inner.length === 0
        ? []
        : inner.split(",").map((x) => stripQuotes(x.trim())).filter((x) => x.length > 0);
      i++;
      continue;
    }
    if (rest === "|" || rest === ">") {
      const block: string[] = [];
      i++;
      while (i < fmLines.length && /^\s+/.test(fmLines[i])) {
        block.push(fmLines[i].replace(/^\s+/, ""));
        i++;
      }
      data[key] = rest === ">" ? block.join(" ") : block.join("\n");
      continue;
    }
    data[key] = stripQuotes(rest);
    i++;
  }
  return { data, body: lines.slice(end + 1).join("\n") };
}

function stripQuotes(s: string): string {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

export function parseSections(body: string): Map<string, string> {
  const sections = new Map<string, string>();
  const lines = body.split(/\r?\n/);
  let current: string | null = null;
  let buf: string[] = [];
  const flush = (): void => {
    if (current !== null) {
      sections.set(current, buf.join("\n").trim());
    }
  };
  for (const line of lines) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m) {
      flush();
      let name = m[1].replace(/^\d+[.、]\s*/, "").replace(/[：:]\s*$/, "").trim();
      current = name;
      buf = [];
    } else if (current !== null) {
      buf.push(line);
    }
  }
  flush();
  return sections;
}

function findSection(sections: Map<string, string>, required: string): string | null {
  if (sections.has(required)) return sections.get(required)!;
  for (const [name, content] of sections.entries()) {
    if (name.includes(required)) return content;
  }
  return null;
}

function plainLength(s: string): number {
  return s
    .replace(/~~~[\s\S]*?~~~/g, "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/[#>*`\-|\[\]()]/g, "")
    .replace(/\s+/g, "")
    .length;
}

export function validateSkillMarkdown(
  markdown: string,
  opts: { file: string; existingNames?: Set<string>; packageRoot?: string; extraForbiddenMarkers?: string[] } = { file: "SKILL.md" },
): SkillValidationResult {
  const errors: SkillValidationIssue[] = [];
  const warnings: SkillValidationIssue[] = [];
  const err = (code: string, scope: string, message: string, reviewQuestion?: string): void => {
    errors.push({ code, scope, message, reviewQuestion, severity: "error" });
  };
  const parsed = parseFrontmatter(markdown);
  if (parsed.error) {
    err("INVALID_FRONTMATTER", "frontmatter", parsed.error, "请补齐以 --- 包裹的 YAML frontmatter，包含 name 与 description。");
  }
  const nameRaw = parsed.data.name;
  const name = typeof nameRaw === "string" && nameRaw.trim().length > 0 ? nameRaw.trim() : null;
  if (!name) {
    err("MISSING_NAME", "name", "缺少 Skill 名称", "请填写小写 kebab-case 名称，并与目录名一致。");
  } else if (!/^[a-z][a-z0-9-]{1,62}$/.test(name)) {
    err("INVALID_NAME", "name", `名称 ${name} 不是合法 kebab-case`, "名称须以小写字母开头，仅含小写字母、数字和连字符，长度 2–63。");
  } else if (opts.existingNames?.has(name)) {
    err("DUPLICATE_NAME", "name", `技能名 ${name} 与已有入口重名`, `请为 ${name} 换一个唯一名称，或合并重复入口，避免宿主发现冲突。`);
  }
  const descRaw = parsed.data.description;
  const description = typeof descRaw === "string" ? descRaw.trim() : "";
  const generic = description.length < 20 || GENERIC_DESCRIPTION_PATTERNS.some((re) => re.test(description));
  const hasTrigger = /(当|用于|适用|触发|询问|要求|请求|需要|显式|when|use when|used when|trigger)/i.test(description);
  const hasOutcome = /(定位|检查|核对|验证|比较|判断|生成|修复|发现|查找|检索|整理|报告|给出|输出|区分|识别|构建|交付|管理|评估|核验|检查插件)/.test(description);
  const excludeFrontmatter = parsed.data.exclude;
  const hasExcludeMeta = Array.isArray(excludeFrontmatter) ? excludeFrontmatter.length > 0 : typeof excludeFrontmatter === "string" && excludeFrontmatter.length > 0;
  const hasBoundary = /(不用于|排除|而非|不要|不是|区别|不得|避免|instead|don't|not for|exclude)/i.test(description) || hasExcludeMeta;
  if (!description) {
    err("MISSING_DESCRIPTION", "description", "缺少 description", "请说明何时触发、解决什么问题以及与其他相邻意图的区别。");
  } else if (generic) {
    err(
      "WEAK_DESCRIPTION",
      "description",
      `描述过于泛化（“${description.slice(0, 40)}”），无法判断触发场景与边界`,
      `描述“${description.slice(0, 40)}”只给出泛化动作，未说明具体场景、用户原话线索、可观察结果和相邻意图区别；请补充这些信息后再检。`,
    );
  } else if (!hasTrigger) {
    err(
      "WEAK_DESCRIPTION",
      "description",
      "描述未说明触发场景或用户问法线索",
      `描述“${description.slice(0, 60)}”未说明在什么情境或用户问法下触发；请补充触发场景、用户原话线索及与相邻能力的区别。`,
    );
  } else if (!hasOutcome) {
    err(
      "WEAK_DESCRIPTION",
      "description",
      "描述未说明触发后的可观察产出或判断结果",
      `描述“${description.slice(0, 60)}”未说明触发后应得到什么可观察结果；请补充产出、停止边界或排除范围。`,
    );
  } else if (!hasBoundary) {
    err(
      "WEAK_DESCRIPTION",
      "description",
      "描述未说明与相邻意图的区别或排除条件",
      `描述“${description.slice(0, 60)}”未说明不适用于什么相邻意图；请补充排除场景或与相邻能力的区别。`,
    );
  }
  if (description.length > 1024) {
    err("DESCRIPTION_TOO_LONG", "description", "description 超过 1024 字符", "请精简描述，将大段细节放到 references/ 或正文。");
  }
  const sections = parseSections(parsed.body);
  const sectionsFound = [...sections.keys()];
  for (const required of REQUIRED_SKILL_SECTIONS) {
    const content = findSection(sections, required);
    if (content === null) {
      err("MISSING_SECTION", required, `缺少必需章节「${required}」`, `缺少「${required}」章节：${SECTION_HINTS[required]}`);
    } else if (plainLength(content) < 10) {
      err("WEAK_SECTION", required, `章节「${required}」内容过短或空泛`, `章节「${required}」内容不足：${SECTION_HINTS[required]}`);
    }
  }
  const toolSection = findSection(sections, "工具调用") ?? "";
  if (/(sfde|tools\/|reference-cli|skills-check)/.test(parsed.body)) {
    const relativeRule = /(SKILL_DIR|PLUGIN_ROOT|SKILL\.md|包根|插件根|相对.*定位)/i.test(toolSection);
    const noCwdRule = /(当前工作目录|cwd|PATH|同名脚本)/i.test(toolSection);
    if (!relativeRule || !noCwdRule) {
      err(
        "TOOL_PATH_RULE",
        "工具调用",
        "工具调用章节未明确相对 SKILL.md/插件根定位且禁止 cwd/PATH 同名脚本",
        "请在「工具调用」写明：由 SKILL.md 所在目录推导插件根（如 SKILL_DIR/../..），只调用包内工具，不依赖当前工作目录或 PATH 同名脚本。",
      );
    }
  }
  // Reference links & pollution
  const relFile = opts.file;
  const pollution = scanTextForPollution(markdown, relFile, { extraForbiddenMarkers: opts.extraForbiddenMarkers });
  for (const f of pollution) {
    err(f.code, f.path, `${f.message}${f.match ? ` (${f.match})` : ""}`, "请移除作者机器路径、凭据、私有答案标记或未标注隔离教学的 E03 表述。");
  }
  const skillDir = dirname(resolve(opts.file));
  for (const link of extractMarkdownLinks(parsed.body)) {
    const target = link.target;
    if (/^(https?:\/\/|mailto:|#)/.test(target)) continue;
    if (/(^|\/)(private-review-answers|review-answers|holdout|tests\/private|test-injector)/i.test(target)) {
      err("POLLUTION_INDIRECT_REFERENCE", relFile, `第 ${link.line} 行链接指向禁止随包资料`);
      continue;
    }
    if (/^(\/Users\/|\/home\/|[A-Za-z]:\\|file:\/\/)/.test(target)) {
      err("POLLUTION_ABSOLUTE_PATH", relFile, `第 ${link.line} 行链接使用绝对路径`);
      continue;
    }
    if (opts.packageRoot) {
      const pathPart = target.split("#")[0];
      if (pathPart.length > 0) {
        const abs = resolve(skillDir, pathPart);
        const relToPkg = toPosix(relative(resolve(opts.packageRoot), abs));
        if (relToPkg.startsWith("..") || !existsSync(abs)) {
          err("BROKEN_SKILL_LINK", relFile, `第 ${link.line} 行引用目标缺失或越出包根: ${target}`, "请将引用改为包内稳定相对位置或 pkg: 引用，并确保目标存在。");
        }
      }
    }
  }
  return {
    file: relFile,
    name,
    valid: errors.length === 0,
    errors,
    warnings,
    sectionsFound,
    descriptionQuality: { hasTrigger, hasOutcome, hasBoundary, generic },
  };
}

export function validateSkillFile(
  filePath: string,
  opts: { existingNames?: Set<string>; packageRoot?: string; extraForbiddenMarkers?: string[] } = {},
): SkillValidationResult {
  if (!existsSync(filePath)) {
    return {
      file: filePath,
      name: null,
      valid: false,
      errors: [{ code: "SKILL_FILE_MISSING", scope: filePath, message: "Skill 文件不存在", severity: "error" }],
      warnings: [],
      sectionsFound: [],
      descriptionQuality: { hasTrigger: false, hasOutcome: false, hasBoundary: false, generic: false },
    };
  }
  const markdown = readFileSync(filePath, "utf8");
  const label = opts.packageRoot ? toPosix(relative(resolve(opts.packageRoot), resolve(filePath))) : filePath.split("/").slice(-4).join("/");
  return validateSkillMarkdown(markdown, {
    file: label,
    existingNames: opts.existingNames,
    packageRoot: opts.packageRoot,
    extraForbiddenMarkers: opts.extraForbiddenMarkers,
  });
}

function collectSkillFiles(path: string): string[] {
  if (!existsSync(path)) return [];
  const st = statSync(path);
  if (st.isFile()) return [path];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name === "SKILL.md") out.push(full);
    }
  };
  walk(path);
  return out.sort();
}

export interface BatchSkillValidation {
  ok: boolean;
  results: SkillValidationResult[];
  errors: SkillValidationIssue[];
}

export function validateSkillsInPaths(
  paths: string[],
  opts: { existingNames?: Set<string>; packageRoot?: string; extraForbiddenMarkers?: string[] } = {},
): BatchSkillValidation {
  const files: string[] = [];
  for (const p of paths) files.push(...collectSkillFiles(p));
  const unique = [...new Set(files)].sort();
  const seen = new Map<string, string[]>();
  const results: SkillValidationResult[] = [];
  for (const file of unique) {
    const res = validateSkillFile(file, opts);
    if (res.name) {
      const key = res.name;
      const list = seen.get(key) ?? [];
      list.push(res.file);
      seen.set(key, list);
    }
    results.push(res);
  }
  const duplicateErrors: SkillValidationIssue[] = [];
  for (const [name, list] of seen.entries()) {
    if (list.length > 1) {
      for (const file of list) {
        duplicateErrors.push({
          code: "DUPLICATE_NAME",
          scope: file,
          message: `技能名 ${name} 在本次检查中重复出现（${list.join(", ")}）`,
          reviewQuestion: `请为 ${name} 保留唯一入口或合并重复定义，宿主不应出现同名 Skill 冲突。`,
          severity: "error",
        });
      }
    }
  }
  const errors = [...results.flatMap((r) => r.errors), ...duplicateErrors];
  return { ok: errors.length === 0, results, errors };
}

export function skillDigest(filePath: string): string {
  return sha256Hex(readFileSync(filePath, "utf8"));
}

export function skillFileName(path: string): string {
  return basename(path);
}
