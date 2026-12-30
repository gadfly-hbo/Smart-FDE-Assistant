export interface PollutionFinding {
  code: string;
  path: string;
  message: string;
  match?: string;
}

export interface PollutionScanOptions {
  extraForbiddenMarkers?: string[];
  allowDevTestCarrier?: boolean;
  profile?: "minimal" | "full";
}

const ABSOLUTE_PATH_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\/Users\/[A-Za-z0-9._-]+(?:\/[^\s"'`)\]}>|]*)?/g, label: "macOS 用户绝对路径" },
  { re: /\/home\/[A-Za-z0-9._-]+(?:\/[^\s"'`)\]}>|]*)?/g, label: "Linux 用户绝对路径" },
  { re: /[A-Za-z]:\\Users\\[^\s"'`)\]}>|]*/g, label: "Windows 用户绝对路径" },
  { re: /file:\/\/\/[^\s"'`)\]}>|]*/g, label: "file:// 绝对地址" },
];

const SECRET_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /AKIA[0-9A-Z]{16}/g, label: "AWS Access Key" },
  { re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g, label: "私钥" },
  { re: /gh[pousr]_[A-Za-z0-9]{20,}/g, label: "GitHub Token" },
  { re: /sk-[A-Za-z0-9]{20,}/g, label: "API Secret Key" },
  { re: /xox[baprs]-[A-Za-z0-9-]{10,}/g, label: "Slack Token" },
  { re: /(?:api[_-]?key|access[_-]?token|secret[_-]?key)\s*[:=]\s*["'][A-Za-z0-9._-]{16,}["']/gi, label: "疑似凭证字段值" },
];

const FORBIDDEN_PATH_SEGMENTS = [
  "private-review-answers",
  "review-answers",
  "holdout-answers",
  "hidden-answers",
  "private-eval",
  "test-injector",
  "test-injectors",
  "tests/private",
  "tests/private-answers",
];

const BUILTIN_MARKERS = [
  "PRIVATE_REVIEW_ANSWER",
  "HOLDOUT_ANSWER_MARKER",
  "TEST_INJECTOR_MARKER",
  "SFDE_PRIVATE_ANSWER",
];

export function scanPathForbidden(path: string): PollutionFinding | null {
  const normalized = path.replace(/\\/g, "/").toLowerCase();
  for (const seg of FORBIDDEN_PATH_SEGMENTS) {
    if (normalized.includes(seg)) {
      return {
        code: "POLLUTION_PRIVATE_MARKER",
        path,
        message: `路径包含禁止随包分发的私有/留出/注入器片段 ${seg}`,
      };
    }
  }
  if (/(^|\/)holdout(\/|$|\.)/.test(normalized) || /(^|\/)private(\/|$)/.test(normalized)) {
    return {
      code: "POLLUTION_PRIVATE_MARKER",
      path,
      message: "路径包含禁止随包分发的私有或留出目录",
    };
  }
  return null;
}

export function scanTextForPollution(
  text: string,
  path: string,
  opts: PollutionScanOptions = {},
): PollutionFinding[] {
  const findings: PollutionFinding[] = [];
  for (const p of ABSOLUTE_PATH_PATTERNS) {
    p.re.lastIndex = 0;
    const m = p.re.exec(text);
    if (m) {
      findings.push({
        code: "POLLUTION_ABSOLUTE_PATH",
        path,
        message: `包含${p.label}`,
        match: m[0].slice(0, 80),
      });
    }
  }
  for (const p of SECRET_PATTERNS) {
    p.re.lastIndex = 0;
    if (p.re.test(text)) {
      findings.push({ code: "POLLUTION_SECRET", path, message: `疑似包含${p.label}` });
    }
  }
  const markers = [...BUILTIN_MARKERS, ...(opts.extraForbiddenMarkers ?? [])].filter((m) => m.length >= 4);
  for (const marker of markers) {
    if (text.includes(marker)) {
      findings.push({
        code: "POLLUTION_PRIVATE_MARKER",
        path,
        message: `包含禁止随包分发的评审答案/留出/注入器标记 ${marker}`,
      });
    }
  }
  for (const seg of FORBIDDEN_PATH_SEGMENTS) {
    if (text.includes(seg)) {
      findings.push({
        code: "POLLUTION_INDIRECT_REFERENCE",
        path,
        message: `正文间接指向禁止随包分发的私有资料位置 ${seg}`,
      });
      break;
    }
  }
  if (/E03|模拟产品/.test(text)) {
    const isolated = /隔离教学|isolated[- ]teaching|仅供教学|教学模拟/.test(text);
    if (!isolated) {
      findings.push({
        code: "E03_UNLABELED_TEACHING",
        path,
        message: "提及 E03/模拟产品但未明确标注“隔离教学”",
      });
    }
    if (/真实企业连接|真实产品入口/.test(text) && /(模拟产品|E03[^\n]{0,20}(接入|连接))/.test(text)) {
      findings.push({
        code: "E03_MISLABELED_REAL_CONNECTION",
        path,
        message: "不得把 E03 隔离教学模拟写成真实企业连接或真实产品入口",
      });
    }
  }
  if (opts.profile === "full") {
    if (/(^|\/)skills\/sfde-dev-test(\/|$)/.test(path) || /DEV_TEST_CARRIER/.test(text)) {
      findings.push({
        code: "DEV_TEST_CARRIER_IN_FULL_PACKAGE",
        path,
        message: "完整包不得包含 SFDE-01 开发测试载体 Skill",
      });
    }
  }
  void opts.allowDevTestCarrier;
  return findings;
}

export function extractMarkdownLinks(markdown: string): Array<{ text: string; target: string; line: number }> {
  const links: Array<{ text: string; target: string; line: number }> = [];
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*~~~/.test(line) || /^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const re = /!?\[([^\]]*)\]\(([^)\n]+)\)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      let target = m[2].trim();
      if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1);
      target = target.replace(/\s+["'][^"']*["']\s*$/, "").trim();
      links.push({ text: m[1], target, line: i + 1 });
    }
  }
  return links;
}
