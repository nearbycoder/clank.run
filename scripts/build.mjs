import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compile } from "./compiler.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let temporaryFile = 0;
const ensuredDirs = new Set();

export async function filesUnder(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const output = [];
  const subdirs = [];
  for (const entry of entries) {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) subdirs.push(entryPath);
    else if (entry.isSymbolicLink()) throw new Error(`Symbolic links are not compiled: ${entryPath}`);
    else output.push(entryPath);
  }
  if (subdirs.length > 0) {
    const nested = await Promise.all(subdirs.map(filesUnder));
    for (const list of nested) output.push(...list);
  }
  return output;
}

export async function writeFileAtomically(outputPath, contents) {
  const dir = dirname(outputPath);
  if (!ensuredDirs.has(dir)) {
    await mkdir(dir, { recursive: true });
    ensuredDirs.add(dir);
  }
  const temporaryPath = `${outputPath}.clank-build-${process.pid}-${temporaryFile++}`;
  try {
    try {
      await writeFile(temporaryPath, contents);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      await mkdir(dir, { recursive: true });
      await writeFile(temporaryPath, contents);
    }
    await rename(temporaryPath, outputPath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

async function compileFile(sourcePath, outputPath, options = {}) {
  const source = await readFile(sourcePath, "utf8");
  const sourceMap = options.sourceMap ?? process.env.CLANK_SOURCE_MAPS === "1";
  const javascript = compile(source, {
    filename: sourcePath,
    jsxImportSource: options.jsxImportSource,
    // Inline source maps duplicate most source text and made the published
    // zero-dependency package exceed its bounded release envelope. They remain
    // available explicitly for local debugging without bloating every install.
    sourceMap,
  });
  await writeFileAtomically(outputPath, options.releaseLayout && !sourceMap ? compactReleaseLayout(javascript, options.preserveInteriorSpacing) : javascript);
}

const EXPRESSION_WORDS = new Set(["return", "throw", "case", "default", "extends", "delete", "void", "typeof", "new", "instanceof", "in", "yield", "await", "else", "do"]);
const isAsciiStart = c => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 36 || c === 95;
const isAsciiWord = c => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 36 || c === 95;
const isWord = character => {
  if (!character) return false;
  const c = character.charCodeAt(0);
  return c < 128 ? isAsciiWord(c) : /[\p{ID_Continue}$\u200c\u200d]/u.test(character);
};
const isStart = character => {
  if (!character) return false;
  const c = character.charCodeAt(0);
  return c < 128 ? isAsciiStart(c) : /[\p{ID_Start}$_]/u.test(character);
};
const isLineEndCode = c => c === 10 || c === 13 || c === 0x2028 || c === 0x2029;
const isSeparatorCode = c => c === 59 || c === 44 || c === 58 || c === 40 || c === 41 || c === 91 || c === 93 || c === 123 || c === 125;

// This is deliberately private to the framework release build. Remove only
// horizontal indentation and spacing beside standalone separators in known
// code regions; keep every token,
// comment/license, newline and literal byte. Ambiguity discards all edits for
// the module, and nested template scanning has a fixed bound. The public
// compiler, example output and mapped builds retain their format contract.
function compactReleaseLayout(source, preserveInteriorSpacing = false) {
  if (source.startsWith("#!")) return source;
  const editStarts = [];
  const editEnds = [];
  const editLeading = [];
  let interiorSafe = !preserveInteriorSpacing;
  const len = source.length;

  // A regexp literal cannot cross a line terminator; without another slash
  // on this line, division is certain. Declaration types have no regex literals.
  function noClosingSlash(start) {
    for (let index = start + 1; index < len; index++) {
      const c = source.charCodeAt(index);
      if (isLineEndCode(c)) return true;
      if (c === 47) return false;
    }
    return true;
  }

  function quoted(start, quoteCode) {
    for (let index = start + 1; index < len; index++) {
      const c = source.charCodeAt(index);
      if (c === 92) {
        if (source.charCodeAt(index + 1) === 13 && source.charCodeAt(index + 2) === 10) index += 2;
        else index++;
      } else if (c === quoteCode) return index + 1;
      else if (isLineEndCode(c)) return null;
    }
    return null;
  }

  function regexp(start, ambiguous, inTemplate) {
    let characterClass = false;
    for (let index = start + 1; index < len; index++) {
      const c = source.charCodeAt(index);
      if (isLineEndCode(c)) return null;
      // At a division/regexp boundary, skip only a single-line region which
      // cannot hide a quote, template, comment opener or template brace. Keep
      // the expression boundary ambiguous afterward rather than guessing.
      if (ambiguous && (c === 34 || c === 39 || c === 96 || (inTemplate && (c === 123 || c === 125)))) return null;
      if (c === 92) { index++; continue; }
      if (c === 91) {
        // Nested Unicode-v classes need a richer grammar; leave this module.
        if (characterClass) return null;
        characterClass = true;
      } else if (c === 93) characterClass = false;
      else if (c === 47 && !characterClass) {
        const nextC = source.charCodeAt(index + 1);
        if (ambiguous && (nextC === 42 || nextC === 47)) return null;
        index++;
        while (index < len && isWord(source[index])) index++;
        return index;
      }
    }
    return null;
  }

  function template(start, depth) {
    if (depth > 64) return null;
    for (let index = start + 1; index < len;) {
      const c = source.charCodeAt(index);
      if (c === 92) { index += 2; continue; }
      if (c === 96) return index + 1;
      if (c === 36 && source.charCodeAt(index + 1) === 123) {
        const next = code(index + 2, true, depth + 1);
        if (next === null) return null;
        index = next;
      } else index++;
    }
    return null;
  }

  function code(start, inTemplate = false, depth = 0) {
    let expression = true;
    let previous = "";
    let braces = 0;
    for (let index = start; index < len;) {
      const c = source.charCodeAt(index);
      if (c === 32 || c === 9) {
        let end = index + 1;
        while (end < len && (source.charCodeAt(end) === 32 || source.charCodeAt(end) === 9)) end++;
        // These single-character separators cannot combine with a neighbour
        // into a different token. Keep other spacing, including numeric dots,
        // identifier/keyword boundaries, and adjacent operator characters.
        // Newlines remain untouched, so ASI and restricted productions keep
        // their original line terminators. Literals/comments bypass this path.
        const leading = index === 0 || isLineEndCode(source.charCodeAt(index - 1));
        if (leading || (index > 0 && isSeparatorCode(source.charCodeAt(index - 1))) || (end < len && isSeparatorCode(source.charCodeAt(end)))) {
          editStarts.push(index);
          editEnds.push(end);
          editLeading.push(leading ? 1 : 0);
        }
        index = end;
        continue;
      }
      if (c === 10 || c === 13 || c === 11 || c === 12 || (c >= 128 && /\s/u.test(source[index]))) { index++; continue; }
      if (c === 47) {
        const nextC = source.charCodeAt(index + 1);
        if (nextC === 47) {
          index += 2;
          while (index < len && !isLineEndCode(source.charCodeAt(index))) index++;
          continue;
        }
        if (nextC === 42) {
          const end = source.indexOf("*/", index + 2);
          if (end < 0) return null;
          index = end + 2;
          continue;
        }
        if (expression === false || expression === "ambiguous" && noClosingSlash(index)) {
          index += nextC === 61 ? 2 : 1;
          expression = true; previous = "/";
          continue;
        }
        const ambiguous = expression === "ambiguous";
        // The existing indentation scan may skip an ambiguous single-line
        // division/regexp region. Its trailing context is not sufficient to
        // classify interior literal spaces, so discard ALL interior edits for
        // this module, including edits queued before the ambiguity appeared.
        if (ambiguous) interiorSafe = false;
        const next = regexp(index, ambiguous, inTemplate);
        if (next === null) return null;
        index = next; expression = ambiguous ? "ambiguous" : false; previous = "literal";
        continue;
      }
      if (c === 34 || c === 39) {
        const next = quoted(index, c);
        if (next === null) return null;
        index = next; expression = false; previous = "literal";
        continue;
      }
      if (c === 96) {
        const next = template(index, depth);
        if (next === null) return null;
        index = next; expression = false; previous = "literal";
        continue;
      }
      // Escaped identifiers obscure keyword/property context. Keep them exact.
      if (c === 92) return null;
      if (c < 128 ? isAsciiStart(c) : isStart(String.fromCodePoint(source.codePointAt(index)))) {
        let end = c < 128 ? index + 1 : index + String.fromCodePoint(source.codePointAt(index)).length;
        while (end < len) {
          const nc = source.charCodeAt(end);
          if (nc < 128) {
            if (!isAsciiWord(nc)) break;
            end++;
          } else {
            const next = String.fromCodePoint(source.codePointAt(end));
            if (!isWord(next)) break;
            end += next.length;
          }
        }
        const word = source.slice(index, end);
        const property = previous === "." || previous === "#";
        // break/continue and an optional label can end at a newline. A regexp
        // on the next statement must not be mistaken for arithmetic division.
        const restricted = !property && (word === "break" || word === "continue" || word === "debugger" || previous === "break" || previous === "continue");
        // `of` is both a normal identifier and a for-of separator. Neither
        // context can justify interpreting its next slash as a proven regexp.
        expression = restricted || !property && word === "of" ? "ambiguous" : !property && EXPRESSION_WORDS.has(word);
        previous = property ? "word" : word;
        index = end;
        continue;
      }
      if (c >= 48 && c <= 57) {
        let end = index + 1;
        while (end < len) {
          const nc = source.charCodeAt(end);
          if ((nc >= 48 && nc <= 57) || (nc >= 65 && nc <= 90) || (nc >= 97 && nc <= 122) || nc === 95 || nc === 46) end++;
          else break;
        }
        index = end; expression = false; previous = "literal";
        continue;
      }
      const character = source[index];
      if (c === 123) { if (inTemplate) braces++; expression = true; }
      else if (c === 125) {
        if (inTemplate && braces === 0) return index + 1;
        if (inTemplate) braces--;
        expression = "ambiguous";
      } else if (c === 41) expression = "ambiguous";
      else if (c === 93) expression = false;
      else if (c === 46 && source.charCodeAt(index + 1) !== 46) expression = false;
      else if ((c === 43 || c === 45) && source.charCodeAt(index + 1) === c) index++; // Preserve prefix/postfix expectation.
      else expression = true;
      previous = character;
      index++;
    }
    return inTemplate ? null : len;
  }

  if (code(0) === null) return source;
  if (editStarts.length === 0) return source;
  const parts = [];
  let copied = 0;
  for (let i = 0; i < editStarts.length; i++) {
    if (!editLeading[i] && !interiorSafe) continue;
    parts.push(source.slice(copied, editStarts[i]));
    copied = editEnds[i];
  }
  parts.push(source.slice(copied));
  return parts.join("");
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

// Private Buffer-in/Buffer-out build/audit contract, not a package export.
// Mapped copies and malformed UTF-8 stay byte-exact. Eligible declarations
// remove code indentation/separator spacing, retaining every literal/comment byte.
export function declarationReleaseLayout(source, { sourceMap = process.env.CLANK_SOURCE_MAPS === "1" } = {}) {
  if (sourceMap) return source;
  let text;
  try { text = STRICT_UTF8.decode(source); }
  catch { return source; }
  return Buffer.from(compactReleaseLayout(text, false));
}

async function fileStamp(path) {
  try {
    const info = await stat(path);
    return [info.mtimeMs, info.size];
  } catch {
    return null;
  }
}

function sameStamp(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a[0] === b[0] && a[1] === b[1];
}

export async function build({ quiet = false, force = false } = {}) {
  const started = performance.now();
  const sourceRoot = join(projectRoot, "src");
  const outputRoot = join(projectRoot, "dist");
  const sourceMap = process.env.CLANK_SOURCE_MAPS === "1";
  const cachePath = join(projectRoot, ".clank", "build-cache.json");
  await mkdir(outputRoot, { recursive: true });
  ensuredDirs.add(outputRoot);

  const toolPaths = [
    fileURLToPath(import.meta.url),
    fileURLToPath(new URL("./compiler.mjs", import.meta.url)),
    fileURLToPath(new URL("./tsx.mjs", import.meta.url)),
  ];
  const [toolStamps, rawCache, sources, exampleFiles] = await Promise.all([
    Promise.all(toolPaths.map(fileStamp)),
    force ? Promise.resolve(null) : readFile(cachePath, "utf8").catch(() => null),
    filesUnder(sourceRoot),
    filesUnder(join(projectRoot, "examples")),
  ]);
  let cache = null;
  if (rawCache !== null) {
    try {
      const parsed = JSON.parse(rawCache);
      if (
        parsed?.version === 1
        && parsed.node === process.versions.node
        && parsed.sourceMap === sourceMap
        && Array.isArray(parsed.tools)
        && parsed.tools.length === toolStamps.length
        && parsed.tools.every((stamp, index) => sameStamp(stamp, toolStamps[index]))
      ) {
        cache = parsed;
      }
    } catch { /* No usable incremental cache. */ }
  }
  const prevFiles = cache?.files ?? {};
  const nextFiles = {};
  let cacheChanged = !cache;

  const expectedOutputs = new Set();
  const entries = [];
  for (const path of sources) {
    const rel = relative(sourceRoot, path);
    const output = join(outputRoot, rel);
    if (path.endsWith(".d.ts")) {
      expectedOutputs.add(output);
      entries.push({ kind: "dts", key: `src/${rel}`, path, output });
    } else if (/\.tsx?$/.test(path)) {
      const javascriptOutput = output.replace(/\.tsx?$/, ".js");
      expectedOutputs.add(javascriptOutput);
      entries.push({ kind: "ts", key: `src/${rel}`, path, output: javascriptOutput, preserve: rel === "jobs.ts" });
    }
  }

  const exampleRoot = join(projectRoot, "examples");
  for (const path of exampleFiles) {
    if (!/\.tsx?$/.test(path)) continue;
    const rel = relative(exampleRoot, path);
    entries.push({ kind: "example", key: `examples/${rel}`, path, output: path.replace(/\.tsx?$/, ".js") });
  }

  const stamps = await Promise.all(entries.map((entry) => Promise.all([fileStamp(entry.path), fileStamp(entry.output)])));
  const tasks = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const [srcStamp, outStamp] = stamps[i];
    const cached = prevFiles[entry.key];
    if (cached && sameStamp(cached[0], srcStamp) && sameStamp(cached[1], outStamp)) {
      nextFiles[entry.key] = cached;
      continue;
    }
    cacheChanged = true;
    tasks.push(async () => {
      if (entry.kind === "dts") {
        await writeFileAtomically(entry.output, declarationReleaseLayout(await readFile(entry.path), { sourceMap }));
      } else if (entry.kind === "ts") {
        await compileFile(entry.path, entry.output, {
          jsxImportSource: "./index.js",
          releaseLayout: true,
          preserveInteriorSpacing: entry.preserve,
          sourceMap,
        });
      } else {
        await compileFile(entry.path, entry.output, { jsxImportSource: "/dist/index.js", sourceMap });
      }
      nextFiles[entry.key] = [srcStamp, await fileStamp(entry.output)];
    });
  }

  const runConcurrent = async (items, limit = 16) => {
    let cursor = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) await items[cursor++]();
    });
    await Promise.all(workers);
  };
  if (tasks.length > 0) await runConcurrent(tasks);

  // Ship the same canonical prompt with the platform and the documentation site.
  const gettingStartedPath = join(projectRoot, "docs/getting-started.md");
  const promptOutput = join(outputRoot, "agent-setup-prompt.js");
  expectedOutputs.add(promptOutput);
  const [promptSrcStamp, promptOutStamp] = await Promise.all([fileStamp(gettingStartedPath), fileStamp(promptOutput)]);
  let promptEntry = cache?.prompt;
  if (!promptEntry || !sameStamp(promptEntry[0], promptSrcStamp) || !sameStamp(promptEntry[1], promptOutStamp)) {
    cacheChanged = true;
    const gettingStarted = await readFile(gettingStartedPath, "utf8");
    const setupSection = gettingStarted.split("\n## Set up with an agent\n")[1]?.split("\n## ")[0];
    const prompts = [...(setupSection ?? "").matchAll(/^```text\n([\s\S]*?)\n```$/gmu)];
    if (prompts.length !== 1 || !prompts[0][1].trim()) {
      throw new Error("Getting Started must contain one complete agent setup prompt.");
    }
    await writeFileAtomically(promptOutput, `export const agentSetupPrompt = ${JSON.stringify(prompts[0][1])};\n`);
    promptEntry = [promptSrcStamp, await fileStamp(promptOutput)];
  }

  for (const path of await filesUnder(outputRoot)) {
    if (!path.includes(".clank-build-") && !expectedOutputs.has(path)) {
      cacheChanged = true;
      await rm(path, { force: true });
    }
  }

  if (cacheChanged || Object.keys(prevFiles).length !== Object.keys(nextFiles).length) {
    try {
      await writeFileAtomically(cachePath, JSON.stringify({
        version: 1,
        node: process.versions.node,
        sourceMap,
        tools: toolStamps,
        prompt: promptEntry,
        files: nextFiles,
      }));
    } catch { /* Non-fatal if cache directory is not writable. */ }
  }
  if (!quiet) console.log(`Built Clank in ${(performance.now() - started).toFixed(1)}ms (zero dependencies).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await build();
}
