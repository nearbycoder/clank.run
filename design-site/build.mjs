import { cp, mkdir, readFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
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

await Promise.all([
  cp(join(projectRoot, "dist"), vendorRoot, { recursive: true }),
  cp(join(projectRoot, "package.json"), join(vendorRoot, "package.json")),
  cp(join(projectRoot, "LICENSE"), join(vendorRoot, "LICENSE")),
  cp(join(projectRoot, "brand"), join(outputRoot, "brand"), { recursive: true }),
]);

const vendorPaths = (await filesUnder(vendorRoot)).sort();
const vendorBuffers = await Promise.all(vendorPaths.map((p) => readFile(p)));
const vendorHash = createHash("sha256");
for (let i = 0; i < vendorPaths.length; i++) {
  vendorHash.update(relative(vendorRoot, vendorPaths[i]));
  vendorHash.update(vendorBuffers[i]);
}
const vendorVersion = vendorHash.digest("hex").slice(0, 16);

function versionRelativeImports(javascript) {
  return javascript.replace(/(["'])((?:\.\.\/|\.\/)[^"'?]+\.js)\1/gu, (_match, quote, path) => `${quote}${path}?v=${vendorVersion}${quote}`);
}

await Promise.all(vendorPaths.map((path, i) => {
  if (!path.endsWith(".js")) return;
  const original = vendorBuffers[i].toString("utf8");
  const updated = versionRelativeImports(original);
  if (updated !== original) return writeAtomically(path, updated);
}));

function versionVendorImports(javascript) {
  return javascript.replace(/(["'])((?:\.\.\/)+vendor\/[^"'?]+\.js)\1/gu, (_match, quote, path) => `${quote}${path}?v=${vendorVersion}${quote}`);
}

await Promise.all((await filesUnder(sourceRoot)).map(async (path) => {
  const target = join(outputRoot, relative(sourceRoot, path));
  if (/\.tsx?$/u.test(path)) {
    const javascript = compile(await readFile(path, "utf8"), {
      filename: path,
      jsxImportSource: "../vendor/dom.js",
    });
    await writeAtomically(target.replace(/\.tsx?$/u, ".js"), versionVendorImports(javascript));
  } else {
    await writeAtomically(target, await readFile(path));
  }
}));

const [{ CLANK_THEME_PRESETS, createClankThemeStylesheet }, { UI_COMPONENT_COUNT }, sourceStyles, packageRaw] = await Promise.all([
  import("../dist/ui-theme.js"),
  import("../dist/ui-catalog.js"),
  readFile(join(sourceRoot, "styles.css"), "utf8"),
  readFile(join(projectRoot, "package.json"), "utf8"),
]);
await writeAtomically(join(outputRoot, "styles.css"), `${createClankThemeStylesheet(CLANK_THEME_PRESETS)}\n${sourceStyles}`);

const packageJson = JSON.parse(packageRaw);
const outputPaths = (await filesUnder(outputRoot)).sort().filter((p) => !p.endsWith("manifest.json"));
const outputBuffers = await Promise.all(outputPaths.map((p) => readFile(p)));
const assetHash = createHash("sha256");
for (let i = 0; i < outputPaths.length; i++) {
  assetHash.update(relative(siteRoot, outputPaths[i]));
  assetHash.update(outputBuffers[i]);
}
const assetVersion = assetHash.digest("hex").slice(0, 16);
await writeAtomically(join(outputRoot, "manifest.json"), `${JSON.stringify({
  protocol: "clank-design/1",
  frameworkVersion: packageJson.version,
  assetVersion,
  vendorVersion,
  componentCount: UI_COMPONENT_COUNT,
  themeCount: CLANK_THEME_PRESETS.length,
}, null, 2)}\n`);

console.log(`Built Clank Design Studio: ${UI_COMPONENT_COUNT} components, ${CLANK_THEME_PRESETS.length} themes, zero dependencies.`);
