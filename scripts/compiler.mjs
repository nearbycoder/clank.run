import { stripTypeScriptTypes } from "node:module";
import { transformTSX } from "./tsx.mjs";

export { transformTSX } from "./tsx.mjs";

const STRIP_ONLY = Number(process.versions.node.split(".")[0]) >= 26;
const TS_IMPORT_RE = /(\bfrom\s+|\bimport\s*(?:\(\s*)?)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;
const QUERY_OR_HASH_RE = /[?#]/u;

/** Compile one TypeScript or TSX module without a package dependency. */
export function compile(source, options = {}) {
  const filename = options.filename ?? "module.ts";
  const transformed = filename.endsWith(".tsx")
    ? transformTSX(source, { importSource: options.jsxImportSource, filename, hydrationDiagnostics: options.hydrationDiagnostics }).code
    : source;
  let stripped = STRIP_ONLY || options.sourceMap === false;
  let javascript;
  try {
    javascript = emit(stripped ? "strip" : "transform");
  } catch (error) {
    if (!stripped || error?.code !== "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") throw error;
    if (STRIP_ONLY) throw new SyntaxError(`${filename}: ${error.message}. On Node 26 use erasable TypeScript: explicit constructor fields, object literals instead of enums, and ES modules instead of runtime namespaces. Node 22/24 retain transform support.`, { cause: error });
    // Older supported runtimes still transform syntax with runtime semantics.
    stripped = false;
    javascript = emit("transform");
  }
  if (stripped && options.sourceMap === false) javascript = compactErasedPadding(transformed, javascript);
  // Strip mode preserves line positions. TSX maps to the lowered module just as
  // transform mode does; supply line mappings without the removed Node option.
  if (STRIP_ONLY && options.sourceMap !== false) {
    let newlines = 0;
    for (let i = 0; i < transformed.length; i++) if (transformed.charCodeAt(i) === 10) newlines++;
    const map = { version: 3, sources: [filename], sourcesContent: [transformed], names: [],
      mappings: newlines ? `AAAA${";AACA".repeat(newlines)}` : "AAAA" };
    javascript += `\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString("base64")}`;
  }
  // Match each quoted specifier once. Searching for a .ts extension inside an
  // open-ended quoted region repeatedly backtracked on hostile editor input.
  if (javascript.includes(".ts")) {
    javascript = javascript.replace(
      TS_IMPORT_RE,
      (match, prefix, literal) => {
        const specifier = literal.slice(1, -1);
        const suffixAt = specifier.search(QUERY_OR_HASH_RE);
        const pathname = suffixAt < 0 ? specifier : specifier.slice(0, suffixAt);
        const suffix = suffixAt < 0 ? "" : specifier.slice(suffixAt);
        const extensionLength = pathname.endsWith(".tsx") ? 4 : pathname.endsWith(".ts") ? 3 : 0;
        if (!extensionLength) return match;
        return `${prefix}${literal[0]}${pathname.slice(0, -extensionLength)}.js${suffix}${literal[0]}`;
      },
    );
  }
  return javascript;

  function emit(mode) {
    return withoutStripTypesWarning(() => stripTypeScriptTypes(transformed, mode === "strip"
      ? { mode }
      : { mode, sourceMap: options.sourceMap !== false,
        // Do not rename emitted files when measuring dist coverage.
        ...(options.sourceMap === false ? {} : { sourceUrl: filename }),
      }));
  }
}

// Native stripping replaces type syntax with spaces. A horizontal whitespace
// run containing erased syntax is outside runtime literals/comments. Keep a
// separator between tokens and every newline, including ASI-sensitive ones.
// Whitespace-only runtime literal lines match the source and remain untouched.
function compactErasedPadding(source, javascript) {
  const len = javascript.length;
  if (source.length !== len) return javascript;
  const parts = [];
  let copied = 0;
  for (let index = 0; index < len; index++) {
    const c = javascript.charCodeAt(index);
    if (c !== 32 && c !== 9) continue;
    let end = index + 1;
    while (end < len) {
      const nc = javascript.charCodeAt(end);
      if (nc !== 32 && nc !== 9) break;
      end++;
    }
    let differs = false;
    for (let k = index; k < end; k++) {
      if (source.charCodeAt(k) !== javascript.charCodeAt(k)) { differs = true; break; }
    }
    if (differs) {
      const blankLine = (index === 0 || javascript.charCodeAt(index - 1) === 10)
        && (end === len || javascript.charCodeAt(end) === 10
          || (javascript.charCodeAt(end) === 13 && javascript.charCodeAt(end + 1) === 10));
      parts.push(javascript.slice(copied, index), blankLine ? "" : " ");
      copied = end;
    }
    index = end - 1;
  }
  if (!copied) return javascript;
  parts.push(javascript.slice(copied));
  return parts.join("");
}

function withoutStripTypesWarning(operation) {
  const emitWarning = process.emitWarning;
  process.emitWarning = function filteredWarning(warning, ...details) {
    const options = details[0];
    const type = typeof options === "string" ? options : options?.type;
    if (type === "ExperimentalWarning"
      && String(warning).includes("stripTypeScriptTypes")) return;
    return Reflect.apply(emitWarning, this, [warning, ...details]);
  };
  try {
    return operation();
  } finally {
    process.emitWarning = emitWarning;
  }
}
