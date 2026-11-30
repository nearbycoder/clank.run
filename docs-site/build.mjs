import { cp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build as buildFramework, filesUnder, writeFileAtomically as writeAtomically } from "../scripts/build.mjs";
import { compile } from "../scripts/compiler.mjs";
import { groups } from "./content-manifest.mjs";
import { browserAssetCopies } from "./browser-assets.mjs";

const siteRoot = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(siteRoot, "..");
const sourceRoot = join(siteRoot, "src");
const outputRoot = join(siteRoot, "dist");
const contentRoot = join(siteRoot, "content");
const vendorRoot = join(siteRoot, "vendor");

function plainText(markdown) {
  return markdown
    .replace(/^---[\s\S]*?---\s*/u, "")
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/!\[([^\]]*)\]\([^)]+\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/<[^>]+>/gu, " ")
    .replace(/[`*_>#|~-]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function documentMetadata(slug, source, markdown, group) {
  const title = markdown.match(/^#\s+(.+)$/mu)?.[1]?.trim() ?? slug.replaceAll("-", " ");
  const paragraphs = markdown
    .replace(/^#\s+.+$/mu, "")
    .split(/\n\s*\n/u)
    .map((entry) => plainText(entry))
    .filter((entry) => entry.length > 50 && !entry.startsWith("```"));
  const description = (paragraphs[0] ?? `Documentation for ${title}.`).slice(0, 240);
  const headings = [...markdown.matchAll(/^#{2,4}\s+(.+)$/gmu)].map((match) => plainText(match[1])).filter(Boolean);
  const words = plainText(markdown).split(/\s+/u).filter(Boolean).length;
  return {
    slug,
    source,
    groupId: group.id,
    groupTitle: group.title,
    title,
    description,
    headings,
    words,
    readingMinutes: Math.max(1, Math.ceil(words / 220))
  };
}

await buildFramework({ quiet: true });
await Promise.all([
  rm(outputRoot, { recursive: true, force: true }),
  rm(contentRoot, { recursive: true, force: true }),
  rm(join(siteRoot, "vendor"), { recursive: true, force: true })
]);
await Promise.all([
  mkdir(outputRoot, { recursive: true }),
  mkdir(contentRoot, { recursive: true }),
  mkdir(vendorRoot, { recursive: true })
]);

await Promise.all((await filesUnder(sourceRoot)).map(async (path) => {
  const target = join(outputRoot, relative(sourceRoot, path));
  if (/\.tsx?$/u.test(path)) {
    await writeAtomically(
      target.replace(/\.tsx?$/u, ".js"),
      compile(await readFile(path, "utf8"), {
        filename: path,
        jsxImportSource: "../vendor/dom.js"
      })
    );
  } else {
    await writeAtomically(target, await readFile(path));
  }
}));

const [{ createClankThemeStylesheet, getClankTheme }, sourceStyles] = await Promise.all([
  import("../dist/ui-theme.js"),
  readFile(join(sourceRoot, "styles.css"), "utf8"),
  cp(join(projectRoot, "brand"), join(outputRoot, "brand"), { recursive: true }),
  cp(join(projectRoot, "dist"), vendorRoot, { recursive: true }),
  cp(join(projectRoot, "package.json"), join(vendorRoot, "package.json")),
  cp(join(projectRoot, "LICENSE"), join(vendorRoot, "LICENSE")),
]);
await writeAtomically(join(outputRoot, "styles.css"), `${createClankThemeStylesheet([getClankTheme("clank")])}\n${sourceStyles}`);

const canonicalDocs = new Set((await readdir(join(projectRoot, "docs")))
  .filter((name) => extname(name) === ".md")
  .map((name) => `docs/${name}`));
const listedDocs = new Set();
const seenSlugs = new Set();
const docEntries = [];
for (const group of groups) {
  for (const [slug, source] of group.entries) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(slug)) throw new Error(`Invalid documentation slug: ${slug}`);
    if (seenSlugs.has(slug)) throw new Error(`Duplicate documentation slug: ${slug}`);
    seenSlugs.add(slug);
    if (source.startsWith("docs/")) listedDocs.add(source);
    docEntries.push({ slug, source, group });
  }
}
const metadata = await Promise.all(docEntries.map(async ({ slug, source, group }) => {
  const markdown = await readFile(join(projectRoot, source), "utf8");
  await writeAtomically(join(contentRoot, `${slug}.md`), markdown);
  return documentMetadata(slug, source, markdown, group);
}));
const missing = [...canonicalDocs].filter((source) => !listedDocs.has(source));
const unknown = [...listedDocs].filter((source) => !canonicalDocs.has(source));
if (missing.length || unknown.length) {
  throw new Error(`Documentation manifest drift. Missing: ${missing.join(", ") || "none"}. Unknown: ${unknown.join(", ") || "none"}.`);
}

const packageJson = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"));
const assetHash = createHash("sha256");
const dirFileLists = await Promise.all([outputRoot, contentRoot, vendorRoot].map(async (dir) => (await filesUnder(dir)).sort()));
const allAssetPaths = dirFileLists.flat();
const allAssetBuffers = await Promise.all(allAssetPaths.map((p) => readFile(p)));
const moduleSources = new Map();
for (let i = 0; i < allAssetPaths.length; i++) {
  const p = allAssetPaths[i];
  const buf = allAssetBuffers[i];
  assetHash.update(relative(siteRoot, p));
  assetHash.update(buf);
  if (i < dirFileLists[0].length && p.endsWith(".js")) {
    moduleSources.set(relative(outputRoot, p), buf.toString("utf8"));
  }
}
const assetVersion = assetHash.digest("hex").slice(0, 16);
const browserAssets = { [`styles.${assetVersion}.css`]: "styles.css" };
await Promise.all(browserAssetCopies(moduleSources, assetVersion).map((copy) => {
  browserAssets[copy.asset] = copy.filename;
  return writeAtomically(join(outputRoot, copy.filename), copy.source);
}));
await writeAtomically(join(contentRoot, "manifest.json"), `${JSON.stringify({
  protocol: "clank-docs/1",
  frameworkVersion: packageJson.version,
  assetVersion,
  browserAssets,
  groups: groups.map(({ id, title, description, entries }) => ({
    id,
    title,
    description,
    slugs: entries.map(([slug]) => slug)
  })),
  docs: metadata
}, null, 2)}\n`);

console.log(`Built Clank Docs: ${metadata.length} guides, ${metadata.reduce((sum, entry) => sum + entry.words, 0).toLocaleString()} words, zero dependencies.`);
