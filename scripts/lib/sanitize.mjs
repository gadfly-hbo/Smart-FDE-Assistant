const SENSITIVE_KEY_RE = /(password|passwd|passphrase|secret|apikey|authorization|cookie|credential|privatekey|sessionid|sessionkey|keychainsalt)/i;
const SENSITIVE_EXACT_KEYS = new Set(["auth", "pwd", "passphrase", "salt", "keychainsalt", "sessionid", "authorization", "authheader", "proxyauth", "setcookie", "sessiontoken"]);
const REDACTED = "<REDACTED>";
const MAX_DEPTH = 10;

const PLAIN_SENSITIVE_KEY_GROUP =
  "access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?key|session[_-]?id|session[_-]?token|client[_-]?secret|api[_-]?key|apikey|token|password|passwd|passphrase|pwd|secret|authorization|cookie|set[_-]?cookie|credential|private[_-]?key|keychain[_-]?salt|salt|auth";

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isSensitiveKey(key) {
  const compact = String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
  if (SENSITIVE_EXACT_KEYS.has(compact)) return true;
  if (compact === "token" || compact.endsWith("token")) return true;
  return SENSITIVE_KEY_RE.test(compact);
}

function tryParseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, value: null };
  }
}

function sanitizeStringValue(value, opts, depth) {
  const trimmed = value.trim();
  if (depth < MAX_DEPTH && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
    const p = tryParseJson(trimmed);
    if (p.ok && p.value !== null && typeof p.value === "object") {
      return JSON.stringify(sanitizeValueInner(p.value, opts, depth + 1, new WeakSet()));
    }
  }
  return sanitizeTextString(value, opts);
}

export const BUSINESS_FIELD_KEYS = new Set([
  "status", "status_code", "http_status", "result", "outcome", "timestamp", "time", "date",
  "user", "username", "user_name", "uid", "request_id", "requestid", "trace_id", "traceid", "span_id",
  "counts", "count", "total", "duration", "latency", "message", "msg", "level", "severity",
  "note", "event", "method", "path", "url", "ok", "success", "code", "type", "kind", "state",
  "source", "target", "action", "stage", "phase", "version", "host_name", "region", "env",
]);

function unescapedDoubleQuoteCount(segment) {
  let count = 0;
  for (let i = 0; i < segment.length; i++) {
    if (segment[i] === "\\" && (segment[i + 1] === '"' || segment[i + 1] === "\\")) {
      i += 1;
      continue;
    }
    if (segment[i] === '"') count += 1;
  }
  return count;
}

function splitTextLines(text) {
  const lines = [];
  let p = 0;
  while (p < text.length) {
    let e = p;
    while (e < text.length && text[e] !== "\n" && text[e] !== "\r") e += 1;
    lines.push({ start: p, end: e, text: text.slice(p, e) });
    p = e;
    if (p < text.length && text[p] === "\r") p += 1;
    if (p < text.length && text[p] === "\n") p += 1;
  }
  return lines;
}

function pairKeyAtStart(trimmed) {
  const m = /^["']?([A-Za-z0-9_.-]+)["']?\s*=/.exec(trimmed);
  return m ? m[1].toLowerCase() : null;
}

const DELIM_PAIR_LINE_RE = /^[;,|&]\s*[A-Za-z0-9_.-]+\s*=/;

function isLabelLine(trimmed) {
  return /^[A-Za-z][A-Za-z0-9-]{0,39}:\s/.test(trimmed);
}

const HEADER_LINE_RE = /\b(?:Set-Cookie|Cookie)[ \t]*[:=]/i;
const HEADER_FULL_RE = /(\b(?:Set-Cookie|Cookie)[ \t]*[:=])[ \t]*/i;
const SANITIZE_HEADER_FULL_RE = /(\b(?:Set-Cookie|Cookie)[ \t]*[:=])[ \t]*(?![ \t]*<REDACTED>)/i;

// Block model: a Cookie/Set-Cookie header starts a cookie block. Blank lines and business-key lines are transparent
// (never rewritten, never break block membership). Non-business key=value lines and delimiter-led lines belong to the
// block. Label lines end the block, as do non-cookie pipe-table rows, bullet items, log timestamps, and plain prose
// when no cookie bare-value continuation is expected. continuationOpen is true only while an open cookie separator
// (; / & / , / =) or a non-business cookie key= pair (including key=<REDACTED>) expects a following bare value.
function isPipeTableLikeLine(trimmed) {
  return /^\s*\|/.test(trimmed) && trimmed.slice(1).includes("|");
}

function isNonCookieEvidenceBoundaryLine(trimmed) {
  return isPipeTableLikeLine(trimmed)
    || /^[-*+][ \t]+/.test(trimmed)
    || /^\d+[.)][ \t]+/.test(trimmed)
    || /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}|$)/.test(trimmed)
    || /^\d{1,2}:\d{2}(?::\d{2})?(?:\s|$)/.test(trimmed)
    || /^[A-Za-z][A-Za-z0-9-]*\/\d+(?:\.\d+)*(?:\s|$)/.test(trimmed);
}

function isOpaqueBareValueToken(token) {
  if (typeof token !== "string" || token.length === 0 || token === REDACTED) return false;
  const core = token.replace(/=+$/, "");
  return core.length > 0
    && /^[A-Z]/.test(core)
    && BARE_TOKEN_RE.test(core)
    && /[0-9_]/.test(core)
    && !SAFE_BARE_COOKIE_ATTR_WORDS.has(core.toLowerCase());
}

function isBareCookieContinuationLine(trimmed, continuationOpen) {
  if (pairKeyAtStart(trimmed) !== null) return false;
  if (/^[;,|&]\s*["']?[A-Za-z0-9_.-]+["']?\s*=/.test(trimmed)) return false;
  if (isPureBusinessOnlyLine(trimmed) || isNonCookieEvidenceBoundaryLine(trimmed)) return false;
  const firstToken = trimmed.split(/\s+/)[0];
  return isOpaqueBareValueToken(firstToken) || (continuationOpen && BARE_TOKEN_RE.test(trimmed));
}

const NON_BUSINESS_KEY_EQ_GLOBAL_RE = /["']?([A-Za-z0-9_.-]+)["']?\s*=/g;

function hasNonBusinessKeyEq(text) {
  NON_BUSINESS_KEY_EQ_GLOBAL_RE.lastIndex = 0;
  let m;
  while ((m = NON_BUSINESS_KEY_EQ_GLOBAL_RE.exec(text)) !== null) {
    if (isNonBusinessCookiePair(m[1])) return true;
  }
  return false;
}

function lineOpensBareContinuation(text) {
  return hasNonBusinessKeyEq(text) || /[;,&=]\s*$/.test(text.trim());
}

function computeCookieBlockMembership(lines, skipRedactedHeader = false) {
  const belongs = new Array(lines.length).fill(false);
  const bareValueLine = new Array(lines.length).fill(false);
  let active = false;
  let qOpen = false;
  let continuationOpen = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].text;
    const t = raw.trim();
    const hm = HEADER_LINE_RE.exec(raw);
    if (hm) {
      const alreadyWhole = skipRedactedHeader && /^\s*(?:Set-Cookie|Cookie)\s*[:=]\s*<REDACTED>\s*$/i.test(raw);
      belongs[i] = !alreadyWhole;
      bareValueLine[i] = false;
      active = true;
      const valPart = alreadyWhole ? "" : raw.slice(hm.index + hm[0].length);
      qOpen = (unescapedDoubleQuoteCount(valPart) % 2) === 1;
      continuationOpen = alreadyWhole ? false : lineOpensBareContinuation(valPart);
      continue;
    }
    if (!active) {
      belongs[i] = false;
      bareValueLine[i] = false;
      continue;
    }
    if (t === "") {
      belongs[i] = false;
      bareValueLine[i] = false;
      continue; // blank lines keep block and continuationOpen state
    }
    if (!qOpen) {
      const hasCookieContent = hasCookieCandidateContent(t);
      if (isLabelLine(t) && !hasCookieContent) {
        belongs[i] = false;
        bareValueLine[i] = false;
        continue;
      }
      if (isPureBusinessOnlyLine(t)) {
        belongs[i] = false;
        bareValueLine[i] = false;
        continuationOpen = /[;,&]\s*$/.test(t);
        continue;
      }
      if (!hasCookieContent && isNonCookieEvidenceBoundaryLine(t)) {
        belongs[i] = false;
        bareValueLine[i] = false;
        continue;
      }
      if (isBareCookieContinuationLine(t, continuationOpen)) {
        belongs[i] = true;
        bareValueLine[i] = true;
        continue;
      }
      if (!t.includes("=") && !hasCookieContent) {
        belongs[i] = false;
        bareValueLine[i] = false;
        continue;
      }
      belongs[i] = true;
      bareValueLine[i] = false;
      if (lineOpensBareContinuation(t)) continuationOpen = true;
      continue;
    }
    belongs[i] = true;
    bareValueLine[i] = false;
    qOpen = qOpen !== ((unescapedDoubleQuoteCount(raw) % 2) === 1);
    if (lineOpensBareContinuation(t)) continuationOpen = true;
  }
  return { belongs, bareValueLine };
}

const PAIR_FULL_RE = /["']?([A-Za-z0-9_.-]+)["']?(\s*=\s*)("[^"]*"|'[^']*'|[^\s;,&|`"'`]+)/g;
const SAFE_BARE_COOKIE_ATTR_WORDS = new Set(["httponly", "secure", "partitioned"]);
const BARE_TOKEN_RE = /^[A-Za-z0-9_.~+/-]+$/;

function isNonBusinessCookiePair(key) {
  const k = String(key).toLowerCase();
  return !BUSINESS_FIELD_KEYS.has(k) && !SAFE_COOKIE_ATTR_RULES[k];
}

// Candidate cookie-content classification on a single trimmed line (used by membership & redaction).
function hasCookieCandidateContent(trimmed) {
  if (!trimmed) return false;
  // Any non-business key= with empty value (even after a business first pair like "status=ok; prefs=").
  const emptyEqRe = /["']?([A-Za-z0-9_.-]+)["']?\s*=\s*(?:""|'')?\s*(?=$|[;,&|])/g;
  let em;
  while ((em = emptyEqRe.exec(trimmed)) !== null) {
    if (isNonBusinessCookiePair(em[1])) return true;
  }
  const startKey = pairKeyAtStart(trimmed);
  if (startKey !== null && isNonBusinessCookiePair(startKey)) return true;
  PAIR_FULL_RE.lastIndex = 0;
  let m;
  while ((m = PAIR_FULL_RE.exec(trimmed)) !== null) {
    if (isNonBusinessCookiePair(m[1])) return true;
  }
  const hasEqAnywhere = trimmed.includes("=");
  const usePipe = hasEqAnywhere && !isPipeTableLikeLine(trimmed);
  const segs = trimmed.split(usePipe ? /[;,&|]/ : /[;,&]/);
  for (let i = 1; i < segs.length; i++) {
    const tok = segs[i].trim();
    if (tok && !tok.includes("=") && BARE_TOKEN_RE.test(tok) && !SAFE_BARE_COOKIE_ATTR_WORDS.has(tok.toLowerCase()) && tok !== REDACTED) {
      return true;
    }
  }
  if (/^\|[^|]+$/.test(trimmed) && !trimmed.includes("=")) {
    const tok = trimmed.slice(1).trim();
    if (tok && BARE_TOKEN_RE.test(tok) && !SAFE_BARE_COOKIE_ATTR_WORDS.has(tok.toLowerCase())) return true;
  }
  return false;
}

function isPureBusinessOnlyLine(trimmed) {
  const key = pairKeyAtStart(trimmed);
  return key !== null && BUSINESS_FIELD_KEYS.has(key) && !hasCookieCandidateContent(trimmed);
}

function redactNonBusinessPairsInText(raw) {
  let out = raw.replace(PAIR_FULL_RE, (full, key, sep, val) => {
    if (!isNonBusinessCookiePair(key)) return full;
    const cleanVal = String(val).replace(/^["']|["']$/g, "").trim();
    if (cleanVal === REDACTED) return full;
    const valQuote = /^"/.test(String(val)) ? '"' : /^'/.test(String(val)) ? "'" : "";
    return `${key}${sep}${valQuote}${REDACTED}${valQuote}`;
  });
  out = out.replace(/(=\s*)$/, `$1${REDACTED}`);
  if (out.includes("=") && !isPipeTableLikeLine(out.trim())) {
    out = out.replace(/([;,&|])([ \t]*)([^=;,&|\s]+)([ \t]*(?=$|[;,&|]))/g, (full, sep, sp, tok, tail) => {
      if (!BARE_TOKEN_RE.test(tok) || SAFE_BARE_COOKIE_ATTR_WORDS.has(String(tok).toLowerCase()) || tok === REDACTED) return full;
      return `${sep}${sp}${REDACTED}${tail}`;
    });
  } else {
    out = out.replace(/([;,&])([ \t]*)([A-Za-z0-9_.~+/-]+)([ \t]*(?=$|[;,&]))/g, (full, sep, sp, tok, tail) => {
      if (SAFE_BARE_COOKIE_ATTR_WORDS.has(String(tok).toLowerCase()) || tok === REDACTED) return full;
      return `${sep}${sp}${REDACTED}${tail}`;
    });
  }
  if (BARE_TOKEN_RE.test(out.trim())) out = out.replace(/\S+/, REDACTED);
  return out;
}

function redactCookieHeaderBlocks(text) {
  const lines = splitTextLines(text);
  if (lines.length === 0) return text;
  const { belongs, bareValueLine } = computeCookieBlockMembership(lines, true);
  const pieces = [];
  let cursor = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    pieces.push(text.slice(cursor, line.start));
    const raw = line.text;
    const hm = SANITIZE_HEADER_FULL_RE.exec(raw);
    if (hm) {
      pieces.push(`${raw.slice(0, hm.index)}${hm[1]} ${REDACTED}`);
    } else if (bareValueLine[i]) {
      pieces.push(raw.replace(/\S[\s\S]*$/, REDACTED));
    } else if (belongs[i]) {
      pieces.push(redactNonBusinessPairsInText(raw));
    } else {
      pieces.push(raw);
    }
    cursor = line.end;
  }
  pieces.push(text.slice(cursor));
  return pieces.join("");
}

const COOKIE_NAME_PAIR_GLOBAL_RE = /\b(?:(?:[A-Za-z0-9_.-]*[_-])?session(?:[_-]?(?:id|token|key))?|sessid|sess|sid|phpsessid|jsessionid|csrf(?:[_-]?token)?|xsrf(?:[_-]?token)?|__host-[A-Za-z0-9_.-]+|__secure-[A-Za-z0-9_.-]+)\s*=\s*("[^"]*"|'[^']*'|[^\s;,&|`"']+)/gi;

function redactGlobalCookieNamedPairs(text) {
  return text.replace(COOKIE_NAME_PAIR_GLOBAL_RE, (m) => {
    const eq = m.indexOf("=");
    const val = m.slice(eq + 1).trim().replace(/^["']|["']$/g, "").trim();
    if (val === "" || val === REDACTED) return m;
    return `${m.slice(0, eq + 1)}${REDACTED}`;
  });
}

function sanitizeTextString(value, opts = {}) {
  let out = String(value ?? "");
  const repoRoot = opts.repoRoot ? String(opts.repoRoot) : "";
  const home = opts.home ? String(opts.home) : "";
  if (repoRoot) {
    out = out.split(repoRoot).join("<REPO>");
    if (opts.realRepoRoot && opts.realRepoRoot !== repoRoot) out = out.split(opts.realRepoRoot).join("<REPO>");
  }
  if (home) out = out.split(home).join("<HOME>");
  out = out.replace(/\/Users\/[A-Za-z0-9._-]+/g, "<HOME>");
  out = out.replace(/\/home\/[A-Za-z0-9._-]+/g, "<HOME>");
  out = out.replace(/[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/g, "<HOME>");
  out = out.replace(/\/private\/var\/folders\/[A-Za-z0-9_./-]+/g, "<TMP>");
  out = out.replace(/\/var\/folders\/[A-Za-z0-9_./-]+/g, "<TMP>");
  out = out.replace(/\/private\/tmp\/[A-Za-z0-9_.-]+/g, "<TMP>");

  const authRe = new RegExp("\\b((?:Proxy-)?Authorization\\s*[:=]\\s*)(?:[^\\r\\n]*(?:\\r?\\n[ \\t]+[^\\r\\n]*)*)", "gi");
  out = out.replace(authRe, "$1" + REDACTED);
  const digestRe = new RegExp("\\bDigest\\s+(?=[^\\r\\n]*(?:username|realm|nonce|response)\\s*=)[^\\r\\n]*(?:\\r?\\n[ \\t]+[^\\r\\n]*)*", "gi");
  out = out.replace(digestRe, "Digest " + REDACTED);
  out = out.replace(/\b(Bearer|Basic|Negotiate|NTLM|OAuth|ApiKey|Token|CustomScheme)\s+(?!<REDACTED>)[A-Za-z0-9._~+/=-]{4,}/gi, (m) => m.split(/\s+/)[0] + " " + REDACTED);
  out = out.replace(/(\b(?:https?|ftp|ssh|git):\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1" + REDACTED + "@");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, REDACTED);

  out = redactCookieHeaderBlocks(out);
  out = redactGlobalCookieNamedPairs(out);

  const kvRe = new RegExp(String.raw`(["']?(?:${PLAIN_SENSITIVE_KEY_GROUP})["']?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;}\]]+)`, "gi");
  out = out.replace(kvRe, function (_m, p1) { return p1 + REDACTED; });
  out = out.replace(/\b(HOME|TMPDIR|TMP|TEMP|USER|LOGNAME|HOSTNAME|PWD|OLDPWD|SHELL)=([^\s`]+)/g, (full, key, val) => (/^<(?:HOME|REPO|TMP|REDACTED)>/.test(val) ? full : key + "=" + REDACTED));
  return out;
}

function sanitizeValueInner(value, opts, depth, seen) {
  if (typeof value === "string") return sanitizeStringValue(value, opts, depth);
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return REDACTED;
  if (Array.isArray(value)) return value.map((item) => sanitizeValueInner(item, opts, depth + 1, seen));
  if (seen.has(value)) return REDACTED;
  seen.add(value);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (isSensitiveKey(k)) {
      out[k] = v === undefined || v === null || v === "" ? v : REDACTED;
    } else {
      out[k] = sanitizeValueInner(v, opts, depth + 1, seen);
    }
  }
  return out;
}

export function sanitizeEvidenceValue(value, opts = {}, seen = new WeakSet()) {
  void seen;
  return sanitizeValueInner(value, opts, 0, new WeakSet());
}

function tryParseJsonl(text) {
  const trailingNewline = /\r?\n$/.test(text);
  const rawLines = text.split(/\r?\n/);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  if (rawLines.length === 0) return { ok: false, lines: [] };
  const parsed = [];
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return { ok: false, lines: [] };
    const p = tryParseJson(trimmed);
    if (!p.ok) return { ok: false, lines: [] };
    parsed.push(p.value);
  }
  return { ok: true, parsed, trailingNewline };
}

export function sanitizeEvidenceText(text, opts = {}) {
  if (typeof text !== "string") {
    if (text && typeof text === "object") return JSON.stringify(sanitizeEvidenceValue(text, opts), null, 2);
    return sanitizeTextString(String(text ?? ""), opts);
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const parsed = tryParseJson(trimmed);
    if (parsed.ok) {
      return JSON.stringify(sanitizeValueInner(parsed.value, opts, 0, new WeakSet()), null, 2);
    }
  }
  const jsonl = tryParseJsonl(text);
  if (jsonl.ok) {
    const sanitized = jsonl.parsed.map((v) => JSON.stringify(sanitizeValueInner(v, opts, 0, new WeakSet())));
    return `${sanitized.join("\n")}${jsonl.trailingNewline ? "\n" : ""}`;
  }
  const lines = text.split(/\r?\n/);
  const outLines = [];
  let chunk = [];
  const flush = () => {
    if (chunk.length === 0) return;
    outLines.push(...sanitizeTextString(chunk.join("\n"), opts).split(/\r?\n/));
    chunk = [];
  };
  for (const line of lines) {
    const t = line.trim();
    if (t.startsWith("{") || t.startsWith("[")) {
      const p = tryParseJson(t);
      if (p.ok) {
        flush();
        outLines.push(JSON.stringify(sanitizeValueInner(p.value, opts, 0, new WeakSet())));
        continue;
      }
    }
    chunk.push(line);
  }
  flush();
  return outLines.join("\n");
}

const NOT_REDACTED_PLAIN = `(?!\\s*["']?<REDACTED>)`;

// Independent structural detector: deliberately not calling sanitizer or sharing its pass pipeline.
const SAFE_COOKIE_ATTR_RULES = {
  path: (v) => v.startsWith("/") || v === "*",
  domain: (v) => /^(?:\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+|localhost)$/i.test(v),
  expires: () => true,
  "max-age": (v) => /^-?\d+$/.test(v),
  samesite: (v) => /^(?:strict|lax|none)$/i.test(v),
  priority: (v) => /^(?:low|medium|high)$/i.test(v),
  httponly: () => true,
  secure: () => true,
  partitioned: () => true,
};

function isCookieValueSecretCandidate(key, rawVal) {
  const val = String(rawVal).replace(/^["']|["']$/g, "").trim();
  if (val === "" || val === REDACTED) return false;
  const attrRule = SAFE_COOKIE_ATTR_RULES[key];
  if (attrRule && attrRule(val)) return false;
  return true;
}

function lineHasNonRedactedCookiePair(segment, skipBusinessKeys = false) {
  PAIR_FULL_RE.lastIndex = 0;
  let pm;
  while ((pm = PAIR_FULL_RE.exec(segment)) !== null) {
    const key = pm[1].toLowerCase();
    if (skipBusinessKeys && (BUSINESS_FIELD_KEYS.has(key) || SAFE_COOKIE_ATTR_RULES[key])) continue;
    const val = pm[3].replace(/^["']|["']$/g, "").trim();
    if (skipBusinessKeys && val === "") return true;
    if (isCookieValueSecretCandidate(key, pm[3])) return true;
  }
  if (skipBusinessKeys) {
    const t = segment.trim();
    const emptyEqRe = /(?:^|[;,&|]\s*)["']?([A-Za-z0-9_.-]+)["']?\s*=\s*(?:""|'')?\s*$/g;
    const em = emptyEqRe.exec(t);
    if (em && isNonBusinessCookiePair(em[1])) return true;
    // Bare token segments after ; , & (not pipe, which is common in Markdown tables).
    const usePipe = t.includes("=") && !isPipeTableLikeLine(t);
    const parts = t.split(usePipe ? /[;,&|]/ : /[;,&]/);
    for (let i = 0; i < parts.length; i++) {
      const chunk = parts[i].trim();
      if (!chunk || chunk === REDACTED || chunk.includes("=")) continue;
      if (i === 0) continue;
      if (BARE_TOKEN_RE.test(chunk) && !SAFE_BARE_COOKIE_ATTR_WORDS.has(chunk.toLowerCase())) return true;
    }
  }
  return false;
}

function scannerExpectsBareValue(segment) {
  const pairStartRe = /["']?([A-Za-z0-9_.-]+)["']?\s*=/g;
  let pm;
  while ((pm = pairStartRe.exec(segment)) !== null) {
    const key = pm[1].toLowerCase();
    if (!BUSINESS_FIELD_KEYS.has(key) && !SAFE_COOKIE_ATTR_RULES[key]) return true;
  }
  return /[;,&=]\s*$/.test(segment.trim());
}

function scannerIsBareContinuationLine(trimmed, expectBare) {
  if (pairKeyAtStart(trimmed) !== null) return false;
  if (/^[;,|&]\s*["']?[A-Za-z0-9_.-]+["']?\s*=/.test(trimmed)) return false;
  if (isPureBusinessOnlyLine(trimmed) || isNonCookieEvidenceBoundaryLine(trimmed)) return false;
  const firstToken = trimmed.split(/\s+/)[0];
  return isOpaqueBareValueToken(firstToken) || (expectBare && BARE_TOKEN_RE.test(trimmed));
}

function scanCookieResidualBlocks(str, findings) {
  // Independent Detector A: per-line forward scan from each Cookie header with its own bare-value expectation tracker.
  const lines = splitTextLines(str);
  for (let i = 0; i < lines.length; i++) {
    const hm = HEADER_FULL_RE.exec(lines[i].text);
    if (!hm) continue;
    const headerVal = lines[i].text.slice(hm.index + hm[0].length);
    if (lineHasNonRedactedCookiePair(headerVal, false)) {
      findings.push({ kind: "cookie_header_residue", where: "header-line", line: i + 1 });
      break;
    }
    let expectBare = scannerExpectsBareValue(headerVal);
    for (let j = i + 1; j < lines.length; j++) {
      const t = lines[j].text.trim();
      if (t === "") continue; // blank lines skipped without limit, state preserved
      if (isNonCookieEvidenceBoundaryLine(t)) continue;
      if (isLabelLine(t) && !hasCookieCandidateContent(t)) continue;
      if (t === REDACTED) continue;
      if (scannerIsBareContinuationLine(t, expectBare)) {
        findings.push({ kind: "cookie_header_residue", where: "bare-continuation", line: j + 1 });
        break;
      }
      if (lineHasNonRedactedCookiePair(lines[j].text, true)) {
        findings.push({ kind: "cookie_header_residue", where: "continuation", line: j + 1 });
        break;
      }
      if (isPureBusinessOnlyLine(t)) {
        expectBare = /[;,&]\s*$/.test(t);
        continue;
      }
      if (!t.includes("=") && !hasCookieCandidateContent(t)) continue;
      if (scannerExpectsBareValue(t)) expectBare = true;
    }
    if (findings.some((f) => f.kind === "cookie_header_residue")) break;
  }

  // Detector B: global session/cookie-name pairs.
  COOKIE_NAME_PAIR_GLOBAL_RE.lastIndex = 0;
  let bm;
  while ((bm = COOKIE_NAME_PAIR_GLOBAL_RE.exec(str)) !== null) {
    const val = bm[1].replace(/^["']|["']$/g, "").trim();
    if (val !== "" && val !== REDACTED) {
      findings.push({ kind: "cookie_pair_residue" });
      break;
    }
  }
}

function scanText(str, findings, depth) {
  if (depth < MAX_DEPTH) {
    const trimmed = str.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      const p = tryParseJson(trimmed);
      if (p.ok) {
        scanValueInner(p.value, findings, depth + 1);
      }
    }
  }

  if (/\/Users\/[A-Za-z0-9._-]+/.test(str) || /\/home\/[A-Za-z0-9._-]+/.test(str) || /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/.test(str)) {
    findings.push({ kind: "personal_absolute_path" });
  }
  if (/\bBearer\s+(?!<REDACTED>)[A-Za-z0-9._~+/=-]{6,}/i.test(str)) {
    findings.push({ kind: "bearer_token" });
  }
  if (/\b(?:Proxy-)?Authorization\s*[:=]\s*(?!\s*["']?<REDACTED>)[^\r\n]+/i.test(str)) {
    findings.push({ kind: "authorization_header" });
  }
  if (/\bDigest\s+(?!<REDACTED>)[^\r\n]*(?:username|response|nonce|realm)=/i.test(str)) {
    findings.push({ kind: "digest_credential" });
  }
  // Digest multi-line continuation residual: indented continuation carrying response="<hex>" or realm/nonce followed by response.
  if (/(?:^|\r?\n)[ \t]+[^\r\n]*\bresponse\s*=\s*["']?[0-9a-f]{16,}["']?/i.test(str) || /\b(?:realm|nonce)\s*=\s*["'][^"'\r\n]+["'][^\r\n]{0,120}\bresponse\s*=\s*["'][0-9a-f]{12,}["']/i.test(str)) {
    findings.push({ kind: "digest_continuation_residue" });
  }
  // Cookie / Set-Cookie residual: header carrying key=value pair not already redacted.
  scanCookieResidualBlocks(str, findings);
  if (/\b(?:Basic|Negotiate|NTLM|OAuth|ApiKey|Token|CustomScheme)\s+(?!<REDACTED>)[A-Za-z0-9+/=._~-]{4,}/i.test(str)) {
    findings.push({ kind: "auth_scheme_credential" });
  }
  if (/(?:https?|ftp|ssh|git):\/\/[^/\s:@]+:[^/\s@]+@/i.test(str)) {
    findings.push({ kind: "url_userinfo_credential" });
  }
  if (/\bsk-[A-Za-z0-9_-]{6,}\b/.test(str)) {
    findings.push({ kind: "api_key_pattern" });
  }
  const kvRe = new RegExp(`["']?(?:${PLAIN_SENSITIVE_KEY_GROUP})["']?\\s*[:=]\\s*${NOT_REDACTED_PLAIN}["']?[^\\s,;}\\]"]+`, "i");
  if (kvRe.test(str)) {
    findings.push({ kind: "plain_sensitive_value" });
  }
  if (/\b(?:HOME|TMPDIR|TMP|TEMP|USER|LOGNAME|HOSTNAME|PWD|OLDPWD|SHELL)=(?!<REDACTED>|<HOME>|<REPO>|<TMP>)[^\s]+/g.test(str)) {
    findings.push({ kind: "environment_value" });
  }
}

function scanValueInner(value, findings, depth) {
  if (depth >= MAX_DEPTH) return;
  if (typeof value === "string") scanText(value, findings, depth);
  else if (Array.isArray(value)) value.forEach((v) => scanValueInner(v, findings, depth + 1));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (isSensitiveKey(k)) {
        if (v !== undefined && v !== null && v !== "" && v !== REDACTED) {
          findings.push({ kind: "sensitive_field", key: k });
        }
      }
      scanValueInner(v, findings, depth + 1);
    }
  }
}

export function scanForSensitiveData(input, opts = {}) {
  void opts;
  const findings = [];
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      const parsed = tryParseJson(trimmed);
      if (parsed.ok) {
        scanValueInner(parsed.value, findings, 0);
        return findings;
      }
    }
    const jsonl = tryParseJsonl(input);
    if (jsonl.ok) {
      jsonl.parsed.forEach((v) => scanValueInner(v, findings, 0));
      return findings;
    }
    scanText(input, findings, 0);
    return findings;
  }
  scanValueInner(input, findings, 0);
  return findings;
}
