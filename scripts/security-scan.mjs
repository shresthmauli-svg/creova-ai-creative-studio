import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = process.cwd();
const ALLOWED_LOCALSTORAGE_SOURCE = "src/lib/threadStorage.ts";

function toPosixRel(filePath) {
  return path.relative(ROOT, filePath).split(path.sep).join("/");
}

function collectFiles(dir, exts) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results.sort();
}

const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "new",
  "else",
  "do",
]);

function isIdentChar(ch) {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

/**
 * Splits JS/TS source into:
 *  - codeWithoutCommentsOrStrings: comments & string literals replaced with spaces (preserving \n)
 *  - codeWithoutComments: comments replaced with spaces (preserving string literals for bracket-access detection)
 * Template literal expressions `${...}` are conservatively left in codeWithoutComments.
 */
function stripCommentsAndStrings(src) {
  let codeOnly = "";
  let noComments = "";
  let bracketCode = "";
  let i = 0;
  const len = src.length;
  let lastNonWs = "";
  let lastWord = "";
  const templateBraceStack = [];

  const canStartRegex = (prev, prevWord) =>
    prev === "" ||
    "=(,[!&|?:;{}+-*~^%<>".includes(prev) ||
    REGEX_PREFIX_KEYWORDS.has(prevWord);

  while (i < len) {
    const ch = src[i];
    const next = src[i + 1];

    // If inside a template expression `${...}` and encountering closing `}` at depth 0,
    // resume scanning the enclosing template literal text.
    if (
      ch === "}" &&
      templateBraceStack.length > 0 &&
      templateBraceStack[templateBraceStack.length - 1] === 0
    ) {
      templateBraceStack.pop();
      codeOnly += " ";
      bracketCode += " ";
      noComments += "}";
      i += 1;
      // Continue reading template literal text until unescaped backtick or `${`.
      while (i < len) {
        const c = src[i];
        if (c === "\\" && i + 1 < len) {
          noComments += c + src[i + 1];
          const sp = (c === "\n" ? "\n" : " ") + (src[i + 1] === "\n" ? "\n" : " ");
          codeOnly += sp;
          bracketCode += sp;
          i += 2;
          continue;
        }
        if (c === "$" && src[i + 1] === "{") {
          noComments += "${";
          codeOnly += "  ";
          bracketCode += "  ";
          i += 2;
          templateBraceStack.push(0);
          lastNonWs = "{";
          lastWord = "";
          break;
        }
        noComments += c;
        const sp = c === "\n" ? "\n" : " ";
        codeOnly += sp;
        bracketCode += sp;
        if (c === "`") {
          i += 1;
          lastNonWs = "`";
          lastWord = "";
          break;
        }
        i += 1;
      }
      continue;
    }

    // Single-line comment
    if (ch === "/" && next === "/") {
      codeOnly += "  ";
      bracketCode += "  ";
      noComments += "  ";
      i += 2;
      while (i < len && src[i] !== "\n") {
        codeOnly += " ";
        bracketCode += " ";
        noComments += " ";
        i += 1;
      }
      continue;
    }

    // Multi-line comment
    if (ch === "/" && next === "*") {
      codeOnly += "  ";
      bracketCode += "  ";
      noComments += "  ";
      i += 2;
      while (i < len && !(src[i] === "*" && src[i + 1] === "/")) {
        const c = src[i] === "\n" ? "\n" : " ";
        codeOnly += c;
        bracketCode += c;
        noComments += c;
        i += 1;
      }
      if (i < len) {
        codeOnly += "  ";
        bracketCode += "  ";
        noComments += "  ";
        i += 2;
      }
      continue;
    }

    // Regex literal (prevents quotes inside /["']/ from desyncing string scanning!)
    if (ch === "/" && canStartRegex(lastNonWs, lastWord)) {
      codeOnly += " ";
      bracketCode += " ";
      noComments += ch;
      i += 1;
      let inCharClass = false;
      while (i < len && src[i] !== "\n") {
        const c = src[i];
        noComments += c;
        const sp = " ";
        codeOnly += sp;
        bracketCode += sp;
        if (c === "\\" && i + 1 < len) {
          i += 1;
          noComments += src[i];
          const sp2 = src[i] === "\n" ? "\n" : " ";
          codeOnly += sp2;
          bracketCode += sp2;
        } else if (c === "[") {
          inCharClass = true;
        } else if (c === "]") {
          inCharClass = false;
        } else if (c === "/" && !inCharClass) {
          i += 1;
          break;
        }
        i += 1;
      }
      lastNonWs = ")";
      lastWord = "";
      continue;
    }

    // Single or double quoted string
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const keepForBracket = lastNonWs === "[";
      codeOnly += " ";
      bracketCode += keepForBracket ? ch : " ";
      noComments += ch;
      i += 1;
      while (i < len) {
        const c = src[i];
        noComments += c;
        const sp = c === "\n" ? "\n" : " ";
        codeOnly += sp;
        bracketCode += keepForBracket ? c : sp;
        if (c === "\\" && i + 1 < len) {
          i += 1;
          noComments += src[i];
          const sp2 = src[i] === "\n" ? "\n" : " ";
          codeOnly += sp2;
          bracketCode += keepForBracket ? src[i] : sp2;
        } else if (c === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      lastNonWs = quote;
      lastWord = "";
      continue;
    }

    // Template literal (preserve newlines; mask literal text inside codeOnly,
    // keep `${...}` interpolations visible as executable code with balanced nesting,
    // and preserve simple backtick bracket keys like globalThis[`sessionStorage`]).
    if (ch === "`") {
      const keepForBracket = lastNonWs === "[";
      codeOnly += " ";
      bracketCode += keepForBracket ? "`" : " ";
      noComments += ch;
      i += 1;
      while (i < len) {
        const c = src[i];
        if (c === "\\" && i + 1 < len) {
          noComments += c + src[i + 1];
          const sp = (c === "\n" ? "\n" : " ") + (src[i + 1] === "\n" ? "\n" : " ");
          codeOnly += sp;
          bracketCode += keepForBracket ? c + src[i + 1] : sp;
          i += 2;
          continue;
        }
        if (c === "$" && src[i + 1] === "{") {
          noComments += "${";
          codeOnly += "  ";
          bracketCode += "  ";
          i += 2;
          templateBraceStack.push(0);
          lastNonWs = "{";
          lastWord = "";
          break;
        }
        noComments += c;
        const sp = c === "\n" ? "\n" : " ";
        codeOnly += sp;
        bracketCode += keepForBracket ? c : sp;
        if (c === "`") {
          i += 1;
          lastNonWs = "`";
          lastWord = "";
          break;
        }
        i += 1;
      }
      continue;
    }

    // Track identifier words for keyword regex-prefix detection (return /.../, throw /.../)
    if (isIdentChar(ch)) {
      let word = "";
      while (i < len && isIdentChar(src[i])) {
        word += src[i];
        codeOnly += src[i];
        bracketCode += src[i];
        noComments += src[i];
        i += 1;
      }
      lastNonWs = word[word.length - 1];
      lastWord = word;
      continue;
    }

    if (templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1] += 1;
      } else if (ch === "}") {
        templateBraceStack[templateBraceStack.length - 1] -= 1;
      }
    }

    codeOnly += ch;
    bracketCode += ch;
    noComments += ch;
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
      lastNonWs = ch;
      lastWord = "";
    }
    i += 1;
  }

  return { codeOnly, bracketCode, noComments };
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

function findAllMatches(text, regex) {
  const re = new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : `${regex.flags}g`);
  const matches = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    matches.push({ index: m.index, line: lineNumberAt(text, m.index), label: m[0].slice(0, 32) });
  }
  return matches;
}

const LOCAL_STORAGE_EXEC_RE =
  /(?<![A-Za-z0-9_$])(?:(?:window|globalThis|self)\s*\??\.\s*)?localStorage(?![A-Za-z0-9_$])/;
const LOCAL_STORAGE_BRACKET_RE =
  /(?<![A-Za-z0-9_$])(?:window|globalThis|self)\s*(?:\?\.\s*)?\[\s*["'`]localStorage["'`]\s*\]/;

const FORBIDDEN_API_RULES = [
  {
    name: "sessionStorage",
    execRe: /(?<![A-Za-z0-9_$])sessionStorage(?![A-Za-z0-9_$])/,
    bracketRe: /(?<![A-Za-z0-9_$])(?:window|globalThis|self)\s*(?:\?\.\s*)?\[\s*["'`]sessionStorage["'`]\s*\]/,
  },
  {
    name: "indexedDB",
    execRe: /(?<![A-Za-z0-9_$])indexedDB(?![A-Za-z0-9_$])/,
    bracketRe: /(?<![A-Za-z0-9_$])(?:window|globalThis|self)\s*(?:\?\.\s*)?\[\s*["'`]indexedDB["'`]\s*\]/,
  },
  {
    name: "document.cookie",
    execRe: /(?<![A-Za-z0-9_$])document\s*\??\.\s*cookie(?![A-Za-z0-9_$])/,
    bracketRe: /(?<![A-Za-z0-9_$])document\s*(?:\?\.\s*)?\[\s*["'`]cookie["'`]\s*\]/,
  },
  {
    name: "caches.open",
    execRe: /(?<![A-Za-z0-9_$.])caches\s*\??\.\s*(?:open|match|matchAll|add|addAll|put|delete|keys)(?![A-Za-z0-9_$])/,
    bracketRe: /(?<![A-Za-z0-9_$])(?:window|globalThis|self)\s*(?:\?\.\s*)?\[\s*["'`]caches["'`]\s*\]\s*(?:\??\.\s*(?:open|match|matchAll|add|addAll|put|delete|keys)|(?:\?\.\s*)?\[\s*["'`]?(?:open|match|matchAll|add|addAll|put|delete|keys)["'`]?\s*\])/,
  },
  {
    name: "window.caches",
    execRe: /(?<![A-Za-z0-9_$])(?:window|globalThis|self)\s*\??\.\s*caches(?![A-Za-z0-9_$])/,
    bracketRe: /(?<![A-Za-z0-9_$])(?:window|globalThis|self)\s*(?:\?\.\s*)?\[\s*["'`]caches["'`]\s*\]/,
  },
];

// Narrow literal-looking credential patterns (never matches FAL_KEY identifiers or React mask-type / sk-type).
const CREDENTIAL_RULES = [
  {
    name: "fal_key_literal",
    re: /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{32}/i,
  },
  {
    name: "sk_secret_token_literal",
    re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/,
  },
  {
    name: "bearer_token_literal",
    re: /\bBearer\s+[A-Za-z0-9._-]{20,}\b/,
  },
  {
    name: "auth_key_header_literal",
    re: /Authorization\s*[:=]\s*["'`]?Key\s+[A-Za-z0-9:_-]{16,}/i,
  },
];

export function scanSourceText(rel, raw) {
  const { codeOnly, bracketCode, noComments } = stripCommentsAndStrings(raw);
  const violations = [];
  let allowedLocalStorageCount = 0;

  const lsMatches = [
    ...findAllMatches(codeOnly, LOCAL_STORAGE_EXEC_RE),
    ...findAllMatches(bracketCode, LOCAL_STORAGE_BRACKET_RE),
  ];
  if (lsMatches.length > 0) {
    if (rel === ALLOWED_LOCALSTORAGE_SOURCE) {
      allowedLocalStorageCount += lsMatches.length;
    } else {
      for (const m of lsMatches) {
        violations.push(`${rel}:${m.line} — unauthorized direct localStorage usage outside ${ALLOWED_LOCALSTORAGE_SOURCE}`);
      }
    }
  }

  for (const rule of FORBIDDEN_API_RULES) {
    const execMatches = findAllMatches(codeOnly, rule.execRe);
    const bracketMatches = findAllMatches(bracketCode, rule.bracketRe);
    for (const m of [...execMatches, ...bracketMatches]) {
      violations.push(`${rel}:${m.line} — forbidden browser storage API (${rule.name})`);
    }
  }

  for (const rule of CREDENTIAL_RULES) {
    const matches = findAllMatches(noComments, rule.re);
    for (const m of matches) {
      violations.push(`${rel}:${m.line} — potential literal credential (${rule.name})`);
    }
  }

  return { violations, allowedLocalStorageCount };
}

export function runSecurityScanSelfTests() {
  const mustFlagLocalStorage = [
    ['double-quoted window["localStorage"]', 'const s = window["localStorage"];'],
    ["single-quoted window['localStorage']", "const s = window['localStorage'];"],
    ['double-quoted globalThis["localStorage"]', 'const s = globalThis["localStorage"];'],
    ['optional-chaining window?.["localStorage"]', 'const s = window?.["localStorage"];'],
    ["template interpolation ${localStorage}", "const x = `${localStorage}`;"],
  ];
  for (const [label, snippet] of mustFlagLocalStorage) {
    const res = scanSourceText("src/fake/other.ts", snippet);
    if (res.violations.length === 0) {
      throw new Error(`Self-test FAILED: expected localStorage violation for ${label}`);
    }
    const allowed = scanSourceText(ALLOWED_LOCALSTORAGE_SOURCE, snippet);
    if (allowed.violations.length !== 0 || allowed.allowedLocalStorageCount === 0) {
      throw new Error(`Self-test FAILED: expected allowed localStorage hit in ${ALLOWED_LOCALSTORAGE_SOURCE} for ${label}`);
    }
  }

  const mustFlagSessionStorage = [
    ['double-quoted window["sessionStorage"]', 'const s = window["sessionStorage"];'],
    ["single-quoted window['sessionStorage']", "const s = window['sessionStorage'];"],
    ['double-quoted globalThis["sessionStorage"]', 'const s = globalThis["sessionStorage"];'],
    ['optional-chaining globalThis?.["sessionStorage"]', 'const s = globalThis?.["sessionStorage"];'],
    ["backtick globalThis[`sessionStorage`]", "const s = globalThis[`sessionStorage`];"],
    ["template interpolation ${sessionStorage}", "const x = `${sessionStorage}`;"],
    ["template interpolation with braced string", 'const x = `${"}"} ${sessionStorage}`;'],
    ["regex after return keyword", 'function f() { return /["\']/; } const s = window["sessionStorage"];'],
    ["regex after throw keyword", 'function f() { throw /["\']/; } const s = window["sessionStorage"];'],
  ];
  for (const [label, snippet] of mustFlagSessionStorage) {
    const res = scanSourceText("src/fake/other.ts", snippet);
    if (res.violations.length === 0) {
      throw new Error(`Self-test FAILED: expected sessionStorage violation for ${label}`);
    }
  }

  const mustFlagCaches = [
    ["bare caches.open()", 'caches.open("v1");'],
    ["bare caches.match()", 'caches.match("/api");'],
    ["bare caches.put()", 'caches.put("/api", resp);'],
    ["bare caches.keys()", "caches.keys();"],
    ["optional-chaining window?.caches", "window?.caches.keys();"],
  ];
  for (const [label, snippet] of mustFlagCaches) {
    const res = scanSourceText("src/fake/other.ts", snippet);
    if (res.violations.length === 0) {
      throw new Error(`Self-test FAILED: expected caches violation for ${label}`);
    }
  }

  const mustIgnoreBenign = [
    ["line comment", "// never use localStorage or sessionStorage or indexedDB"],
    ["block comment", "/* window['sessionStorage'] document.cookie caches.open */"],
    ["double-quoted prose", 'const msg = "Never persisted to sessionStorage or indexedDB";'],
    ["single-quoted prose", "const msg = 'localStorage and FAL_KEY missing';"],
    ["template prose", "const msg = `no sessionStorage or localStorage here`;"],
    ["template interpolated string literal", 'const msg = `${"caches.match"} ${"window[\'sessionStorage\']"}`;'],
    ["non-global obj.caches.keys()", "const k = myStore.caches.keys();"],
    ["Header.tsx FAL_KEY tooltip", 'const el = { title: "FAL_KEY is not configured on the server", children: "FAL_KEY missing" };'],
    ["React mask-type", 'const attrs = [["maskType", "mask-type"]];'],
  ];
  for (const [label, snippet] of mustIgnoreBenign) {
    const res = scanSourceText("src/components/Header.tsx", snippet);
    if (res.violations.length !== 0) {
      throw new Error(`Self-test FAILED: unexpected violation for benign fixture (${label}): ${res.violations.join("; ")}`);
    }
  }

  console.log(
    `PASS: security-scan self-tests (${mustFlagLocalStorage.length} localStorage + ${mustFlagSessionStorage.length} sessionStorage + ${mustFlagCaches.length} caches + ${mustIgnoreBenign.length} benign fixtures)`
  );
}

export function runSecurityScan() {
  const sourceFiles = [
    ...collectFiles(path.join(ROOT, "src"), [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"]),
    ...collectFiles(path.join(ROOT, "shared"), [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"]),
  ];

  const distFiles = collectFiles(
    path.join(ROOT, "dist"),
    [".html", ".js", ".mjs", ".cjs", ".css", ".svg", ".json", ".map"]
  );

  const violations = [];
  const notes = [];
  let sourceLocalStorageCount = 0;
  let bundleLocalStorageCount = 0;

  // 1. Scan source files (src/ and shared/)
  for (const file of sourceFiles) {
    const rel = toPosixRel(file);
    const raw = fs.readFileSync(file, "utf8");
    const res = scanSourceText(rel, raw);
    sourceLocalStorageCount += res.allowedLocalStorageCount;
    violations.push(...res.violations);
  }

  // 2. Scan built bundle files (dist/index.html, dist/assets/*.js, dist/assets/*.css)
  if (distFiles.length === 0) {
    violations.push("dist/ build artifacts missing — run build:web before security scan");
  }

  for (const file of distFiles) {
    const rel = toPosixRel(file);
    const raw = fs.readFileSync(file, "utf8");
    const isJs = rel.endsWith(".js") || rel.endsWith(".mjs") || rel.endsWith(".cjs");

    if (isJs) {
      const { codeOnly, bracketCode, noComments } = stripCommentsAndStrings(raw);
      const lsMatches = [
        ...findAllMatches(codeOnly, LOCAL_STORAGE_EXEC_RE),
        ...findAllMatches(bracketCode, LOCAL_STORAGE_BRACKET_RE),
      ];
      bundleLocalStorageCount += lsMatches.length;

      for (const rule of FORBIDDEN_API_RULES) {
        const execMatches = findAllMatches(codeOnly, rule.execRe);
        const bracketMatches = findAllMatches(bracketCode, rule.bracketRe);
        for (const m of [...execMatches, ...bracketMatches]) {
          violations.push(`${rel}:${m.line} — forbidden browser storage API in bundle (${rule.name})`);
        }
      }

      for (const rule of CREDENTIAL_RULES) {
        const matches = findAllMatches(noComments, rule.re);
        for (const m of matches) {
          violations.push(`${rel}:${m.line} — potential literal credential in bundle (${rule.name})`);
        }
      }

      // Confirm benign known occurrences remain classified as notes (never failures).
      if (raw.includes("mask-type")) {
        notes.push(`${rel}: benign React SVG mask-type attribute (not a secret)`);
      }
      if (raw.includes("FAL_KEY missing") || raw.includes("FAL_KEY is not configured")) {
        notes.push(`${rel}: benign Header.tsx FAL_KEY UI label/tooltip (not a secret)`);
      }
    } else {
      for (const rule of CREDENTIAL_RULES) {
        const matches = findAllMatches(raw, rule.re);
        for (const m of matches) {
          violations.push(`${rel}:${m.line} — potential literal credential in static asset (${rule.name})`);
        }
      }
    }
  }

  console.log(
    `Scanned ${sourceFiles.length} source files and ${distFiles.length} dist files.`
  );
  console.log(
    `localStorage executable hits: ${sourceLocalStorageCount} in ${ALLOWED_LOCALSTORAGE_SOURCE} (allowed), ${bundleLocalStorageCount} compiled in dist/assets/*.js.`
  );
  console.log(
    "Note: Compiled localStorage references in minified dist/assets/*.js are expected; source confinement in src/lib/threadStorage.ts is the reliable ownership check."
  );
  for (const n of notes) {
    console.log(`NOTE (benign): ${n}`);
  }

  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`FAIL: ${v}`);
    }
    throw new Error(`Security scan failed with ${violations.length} violation(s).`);
  }

  console.log("PASS: storage confinement, forbidden APIs, and credential literal scan clean");
}

// Allow direct execution via `node scripts/security-scan.mjs`
const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  if (process.argv.includes("--self-test")) {
    runSecurityScanSelfTests();
  } else {
    runSecurityScan();
  }
}
