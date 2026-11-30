import { cp, mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build as buildFramework, filesUnder, writeFileAtomically as writeAtomically } from "../scripts/build.mjs";
import { compile } from "../scripts/compiler.mjs";

const siteRoot = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(siteRoot, "..");
const sourceRoot = join(siteRoot, "src");
const outputRoot = join(siteRoot, "dist");
const vendorRoot = join(siteRoot, "vendor");

await buildFramework({ quiet: true });
await Promise.all([
  rm(outputRoot, { recursive: true, force: true }),
  rm(vendorRoot, { recursive: true, force: true }),
]);
await Promise.all([
  mkdir(outputRoot, { recursive: true }),
  mkdir(vendorRoot, { recursive: true }),
]);

const [{ CLANK_THEME_PRESETS, createClankThemeStylesheet }] = await Promise.all([
  import("../dist/ui-theme.js"),
  cp(join(projectRoot, "dist"), vendorRoot, { recursive: true }),
  cp(join(projectRoot, "package.json"), join(vendorRoot, "package.json")),
  cp(join(projectRoot, "LICENSE"), join(vendorRoot, "LICENSE")),
  cp(join(projectRoot, "brand"), join(outputRoot, "brand"), { recursive: true }),
]);

await Promise.all((await filesUnder(sourceRoot)).map(async (path) => {
  const target = join(outputRoot, relative(sourceRoot, path));
  if (/\.tsx?$/u.test(path)) {
    const javascript = compile(await readFile(path, "utf8"), {
      filename: path,
      jsxImportSource: "../vendor/dom.js",
    });
    await writeAtomically(target.replace(/\.tsx?$/u, ".js"), javascript);
  } else {
    const contents = path.endsWith("styles.css")
      ? `${createClankThemeStylesheet(CLANK_THEME_PRESETS)}\n${await readFile(path, "utf8")}`
      : await readFile(path);
    await writeAtomically(target, contents);
  }
}));

console.log(`Built Clank Synth: 16-step sequencer, 6 instruments, ${CLANK_THEME_PRESETS.length} Clank themes, zero runtime dependencies.`);
