/**
 * Small, dependency-free TSX transform for Clank.
 *
 * It lowers JSX to Clank VNodes and wraps expression sites in compiler markers.
 * The runtime evaluates each marker in its own fine-grained reactive binding.
 */

const JSX = "__clankJSX";
const FRAGMENT = "__clankFragment";
const EXPR = "__clankExpression";
const SOURCE = "__clankSource";

function isAsciiIdentStart(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}
function isAsciiIdentPart(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36;
}
function isTagChar(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36 || c === 46 || c === 58 || c === 45;
}
function isSpaceCode(c) {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11 || (c >= 128 && /\s/.test(String.fromCharCode(c)));
}

export function transformTSX(source, options = {}) {
  // Use a Clank-specific pragma so TypeScript does not try to resolve the
  // conventional jsx-runtime module while `jsx: preserve` is enabled.
  const importSource = source.includes("@clankImportSource")
    ? (source.match(/@clankImportSource\s+([^\s*]+)/)?.[1] ?? options.importSource ?? "@clank.run/framework")
    : (options.importSource ?? "@clank.run/framework");
  if (options.hydrationDiagnostics !== undefined && typeof options.hydrationDiagnostics !== "boolean") throw new TypeError("hydrationDiagnostics must be a boolean.");
  const file = (options.filename ?? "module.tsx").split(/[\\/]/u).at(-1);
  if (options.hydrationDiagnostics && !/^[A-Za-z0-9_.-]{1,128}$/u.test(file)) throw new TypeError("Hydration diagnostics require a bounded source basename.");
  const lineStarts = [0];
  if (options.hydrationDiagnostics) for (let index = 0; index < source.length; index++) if (source.charCodeAt(index) === 10) lineStarts.push(index + 1);
  const state = { source, transformed: false, inspection: options.hydrationDiagnostics === true, file, lineStarts };
  const code = transformRegion(state, 0, source.length);
  if (!state.transformed) return { code: source, transformed: false };
  const runtimeImport = `import { jsx as ${JSX}, Fragment as ${FRAGMENT}, expression as ${EXPR}${state.inspection ? `, withHydrationSource as ${SOURCE}` : ""} } from ${JSON.stringify(importSource)};\n`;
  return { code: runtimeImport + code, transformed: true };
}

function transformRegion(state, start, end) {
  const { source } = state;
  let output = "";
  let copied = start;
  let index = start;
  while (index < end) {
    const c = source.charCodeAt(index);
    if (c === 34 || c === 39 || c === 96 || c === 47) {
      const literalEnd = skipLiteralOrComment(source, index, c);
      if (literalEnd > index) {
        index = literalEnd;
        continue;
      }
    } else if (c === 60 && looksLikeJSXStart(source, index, start)) {
      const parsed = parseElement(state, index);
      if (index > copied) output += source.slice(copied, index);
      output += parsed.code;
      index = parsed.end;
      copied = index;
      state.transformed = true;
      continue;
    }
    index++;
  }
  if (copied === start) return source.slice(start, end);
  return copied < end ? output + source.slice(copied, end) : output;
}

function looksLikeJSXStart(source, index, floor) {
  const next = source.charCodeAt(index + 1);
  if (next !== 62 && !isAsciiIdentStart(next)) return false;
  if (next !== 62) {
    let generic = index + 1;
    while (generic < source.length && isAsciiIdentPart(source.charCodeAt(generic))) generic++;
    generic = skipSpace(source, generic);
    const gc = source.charCodeAt(generic);
    if (gc === 44 || (gc === 101 && source.startsWith("extends ", generic))) return false;
  }
  let previous = index - 1;
  while (previous >= floor && isSpaceCode(source.charCodeAt(previous))) previous--;
  if (previous < floor) return true;
  const pc = source.charCodeAt(previous);
  if (pc === 61 || pc === 40 || pc === 58 || pc === 44 || pc === 91 || pc === 123 || pc === 33 || pc === 38 || pc === 124 || pc === 63 || pc === 59 || pc === 62) return true;
  let wordEnd = previous + 1;
  while (previous >= floor) {
    const wc = source.charCodeAt(previous);
    if ((wc >= 65 && wc <= 90) || (wc >= 97 && wc <= 122)) previous--;
    else break;
  }
  const wlen = wordEnd - (previous + 1);
  if (wlen === 6) return source.startsWith("return", previous + 1);
  if (wlen === 5) return source.startsWith("yield", previous + 1);
  if (wlen === 4) return source.startsWith("case", previous + 1) || source.startsWith("else", previous + 1);
  return false;
}

function parseElement(state, start) {
  const { source } = state;
  const len = source.length;
  let index = start + 1;
  const fragment = source.charCodeAt(index) === 62;
  let tag = "";
  if (fragment) index++;
  else {
    const tagStart = index;
    while (index < len && isTagChar(source.charCodeAt(index))) index++;
    tag = source.slice(tagStart, index);
    if (!tag) throw syntaxError(source, start, "Expected a JSX tag name.");
  }

  const attributes = [];
  let selfClosing = false;
  if (!fragment) {
    while (index < len) {
      index = skipSpace(source, index);
      const c = source.charCodeAt(index);
      if (c === 47 && source.charCodeAt(index + 1) === 62) {
        selfClosing = true;
        index += 2;
        break;
      }
      if (c === 62) {
        index++;
        break;
      }
      if (c === 123) {
        const balanced = readBalanced(source, index, 123, 125);
        const content = balanced.content.trim();
        if (!content.startsWith("...")) throw syntaxError(source, index, "Only spread attributes may omit a name.");
        attributes.push(`...(${transformRegion(state, balanced.innerStart + 3, balanced.innerEnd)})`);
        index = balanced.end;
        continue;
      }
      const nameStart = index;
      while (index < len) {
        const nc = source.charCodeAt(index);
        if (nc === 61 || nc === 47 || nc === 62 || isSpaceCode(nc)) break;
        index++;
      }
      const name = source.slice(nameStart, index);
      if (!name) throw syntaxError(source, index, "Expected a JSX attribute.");
      index = skipSpace(source, index);
      if (source.charCodeAt(index) !== 61) {
        attributes.push(`${JSON.stringify(name)}: true`);
        continue;
      }
      index = skipSpace(source, index + 1);
      let value;
      const vc = source.charCodeAt(index);
      if (vc === 34 || vc === 39) {
        index++;
        const valueStart = index;
        const closeQuote = source.indexOf(vc === 34 ? '"' : "'", index);
        if (closeQuote === -1) throw syntaxError(source, valueStart, "Unterminated JSX attribute string.");
        value = JSON.stringify(decodeEntities(source.slice(valueStart, closeQuote)));
        index = closeQuote + 1;
      } else if (vc === 123) {
        const balanced = readBalanced(source, index, 123, 125);
        const raw = balanced.content.trim();
        if (!raw) throw syntaxError(source, index, `Attribute ${name} needs a value.`);
        const transformed = transformRegion(state, balanced.innerStart, balanced.innerEnd).trim();
        value = wrapAttribute(name, transformed);
        index = balanced.end;
      } else {
        const valueStart = index;
        while (index < len) {
          const uc = source.charCodeAt(index);
          if (uc === 47 || uc === 62 || isSpaceCode(uc)) break;
          index++;
        }
        value = JSON.stringify(source.slice(valueStart, index));
      }
      attributes.push(`${JSON.stringify(name)}: ${value}`);
    }
  }

  const children = [];
  let closed = selfClosing;
  if (!selfClosing) {
    while (index < len) {
      const c = source.charCodeAt(index);
      if (c === 60 && source.charCodeAt(index + 1) === 47) {
        index += 2;
        index = skipSpace(source, index);
        if (fragment) {
          if (source.charCodeAt(index) !== 62) throw syntaxError(source, index, "Expected </> to close the fragment.");
          index++;
        } else {
          const closeStart = index;
          while (index < len && isTagChar(source.charCodeAt(index))) index++;
          const closing = source.slice(closeStart, index);
          if (closing !== tag) throw syntaxError(source, closeStart, `Expected </${tag}> but found </${closing}>.`);
          index = skipSpace(source, index);
          if (source.charCodeAt(index) !== 62) throw syntaxError(source, index, `Expected > after </${tag}.`);
          index++;
        }
        closed = true;
        break;
      }
      if (c === 60) {
        const child = parseElement(state, index);
        children.push(child.code);
        index = child.end;
        state.transformed = true;
        continue;
      }
      if (c === 123) {
        const balanced = readBalanced(source, index, 123, 125);
        const raw = balanced.content.trim();
        if (raw && !/^\/\*[\s\S]*\*\/$/.test(raw) && !raw.startsWith("//")) {
          const transformed = transformRegion(state, balanced.innerStart, balanced.innerEnd).trim();
          children.push(wrapChild(transformed));
        }
        index = balanced.end;
        continue;
      }
      const textStart = index;
      while (index < len) {
        const tc = source.charCodeAt(index);
        if (tc === 60 || tc === 123) break;
        index++;
      }
      const text = normalizeText(decodeEntities(source.slice(textStart, index)));
      if (text) children.push(JSON.stringify(text));
    }
  }

  if (!closed) {
    throw syntaxError(source, start, `Unclosed JSX ${fragment ? "fragment" : `<${tag}>`}.`);
  }
  const type = fragment ? FRAGMENT : tagExpression(tag);
  const props = `{ ${attributes.join(", ")} }`;
  const vnode = `${JSX}(${type}, ${props}${children.length ? `, ${children.join(", ")}` : ""})`;
  if (!state.inspection) return { code: vnode, end: index };
  let low = 0, high = state.lineStarts.length;
  while (low + 1 < high) { const middle = (low + high) >>> 1; if (state.lineStarts[middle] <= start) low = middle; else high = middle; }
  return {
    code: `${SOURCE}(${vnode}, ${JSON.stringify({ file: state.file, line: low + 1, column: start - state.lineStarts[low] + 1 })})`,
    end: index,
  };
}

const LITERAL_KEYWORDS = new Set(["true", "false", "null", "undefined", "NaN", "Infinity"]);
const EVENT_ATTR_RE = /^on[A-Z]/;
const FUNC_KEYWORD_RE = /^(?:async\s+)?function\b/;
const LOWER_TAG_RE = /^[a-z]/;
const ENTITY_RE = /&(amp|lt|gt|quot|apos|#39);/g;
const LEADING_WS_RE = /^\s/;
const TRAILING_WS_RE = /\s$/;
const WS_RUN_RE = /\s+/g;

function wrapAttribute(name, code) {
  if (isLiteral(code) || isFunction(code) || code.startsWith(`${JSX}(`)) return code;
  if (name === "key" || name === "ref" || name === "use" || name === "dangerouslySetInnerHTML" || name.startsWith("bind:") || name.startsWith("on:") || EVENT_ATTR_RE.test(name)) return code;
  return `${EXPR}(() => (${code}))`;
}

function wrapChild(code) {
  if (isLiteral(code) || isFunction(code) || code.startsWith(`${JSX}(`)) return code;
  return `${EXPR}(() => (${code}))`;
}

function isFunction(code) {
  const input = code.trim();
  if (FUNC_KEYWORD_RE.test(input)) return true;
  let index = 0;
  if (input.startsWith("async") && !isAsciiIdentPart(input.charCodeAt(5))) index = skipSpace(input, 5);
  if (isAsciiIdentStart(input.charCodeAt(index))) {
    index++;
    while (index < input.length && isAsciiIdentPart(input.charCodeAt(index))) index++;
    return input.startsWith("=>", skipSpace(input, index));
  }
  if (input.charCodeAt(index) !== 40) return false;
  try {
    const parameters = readBalanced(input, index, 40, 41);
    index = skipSpace(input, parameters.end);
    if (input.startsWith("=>", index)) return true;
    if (input.charCodeAt(index) !== 58) return false;
    return input.indexOf("=>", index + 1) !== -1;
  } catch {
    return false;
  }
}

function isLiteral(code) {
  const input = code.trim();
  if (LITERAL_KEYWORDS.has(input)) return true;
  const quote = input[0];
  if (quote === '"' || quote === "'") {
    let index = 1;
    while (index < input.length) {
      if (input[index] === "\\") index += 2;
      else if (input[index] === quote) return index === input.length - 1;
      else index++;
    }
    return false;
  }
  return isNumericLiteral(input);
}

function isNumericLiteral(input) {
  let index = input[0] === "-" ? 1 : 0;
  const integerStart = index;
  while (decimalDigit(input[index])) index++;
  const integerDigits = index - integerStart;
  let fractionDigits = 0;
  if (input[index] === ".") {
    index++;
    const fractionStart = index;
    while (decimalDigit(input[index])) index++;
    fractionDigits = index - fractionStart;
  }
  if (integerDigits === 0 && fractionDigits === 0) return false;
  if (input[index] === "e" || input[index] === "E") {
    index++;
    if (input[index] === "+" || input[index] === "-") index++;
    const exponentStart = index;
    while (decimalDigit(input[index])) index++;
    if (index === exponentStart) return false;
  }
  return index === input.length;
}

function decimalDigit(character) {
  return character !== undefined && character >= "0" && character <= "9";
}

function tagExpression(tag) {
  return LOWER_TAG_RE.test(tag) || tag.includes("-") || tag.includes(":")
    ? JSON.stringify(tag)
    : tag;
}

const ENTITY_MAP = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" };

function normalizeText(value) {
  if (!value.includes("\n") && !value.includes("\r") && !value.includes("\t")) return value;
  const cleaned = value.includes("\r") ? value.replace(/\r/g, "") : value;
  const normalized = cleaned.includes("\t") ? cleaned.replace(/\t/g, " ") : cleaned;
  if (!normalized.includes("\n")) return normalized;
  const lines = normalized.split("\n");
  const words = [];
  for (let i = 0; i < lines.length; i++) {
    const compact = lines[i].trim().replace(WS_RUN_RE, " ");
    if (compact) words.push(compact);
  }
  const text = words.join(" ");
  if (!text) return "";
  return `${LEADING_WS_RE.test(value) ? " " : ""}${text}${TRAILING_WS_RE.test(value) ? " " : ""}`;
}

function decodeEntities(value) {
  if (!value.includes("&")) return value;
  return value.replace(ENTITY_RE, (entity, name) => ENTITY_MAP[name] ?? entity);
}

function readBalanced(source, start, openCode, closeCode) {
  let depth = 0;
  let index = start;
  const len = source.length;
  while (index < len) {
    const c = source.charCodeAt(index);
    if (c === 34 || c === 39 || c === 96 || c === 47) {
      const skipped = skipLiteralOrComment(source, index, c);
      if (skipped > index) { index = skipped; continue; }
    }
    if (c === openCode) depth++;
    else if (c === closeCode && --depth === 0) {
      return {
        content: source.slice(start + 1, index),
        innerStart: start + 1,
        innerEnd: index,
        end: index + 1,
      };
    }
    index++;
  }
  throw syntaxError(source, start, `Unclosed ${String.fromCharCode(openCode)}.`);
}

function skipLiteralOrComment(source, index, c) {
  const len = source.length;
  if (c === 34 || c === 39) {
    index++;
    while (index < len) {
      const ch = source.charCodeAt(index);
      if (ch === 92) index += 2;
      else if (ch === c) return index + 1;
      else index++;
    }
    return index;
  }
  if (c === 96) {
    index++;
    while (index < len) {
      const ch = source.charCodeAt(index);
      if (ch === 92) index += 2;
      else if (ch === 36 && source.charCodeAt(index + 1) === 123) {
        index = readBalanced(source, index + 1, 123, 125).end;
      } else if (ch === 96) return index + 1;
      else index++;
    }
    return index;
  }
  if (c === 47) {
    const next = source.charCodeAt(index + 1);
    if (next === 47) {
      const end = source.indexOf("\n", index + 2);
      return end === -1 ? len : end;
    }
    if (next === 42) {
      const end = source.indexOf("*/", index + 2);
      return end === -1 ? len : end + 2;
    }
  }
  return index;
}

function skipSpace(source, index) {
  const len = source.length;
  while (index < len && isSpaceCode(source.charCodeAt(index))) index++;
  return index;
}

function syntaxError(source, index, message) {
  const line = source.slice(0, index).split("\n").length;
  const column = index - source.lastIndexOf("\n", index - 1);
  return new SyntaxError(`${message} (${line}:${column})`);
}
