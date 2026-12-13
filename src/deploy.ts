const DEPLOY_UTF8_ENCODER = new TextEncoder();
const DEPLOY_STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

export interface DeployHealthConfig {
  path: string;
  timeoutMs: number;
}

export interface DeployDatabaseConfig {
  path: string;
  migrations: string;
  allowUnsafeMigrations: boolean;
  /** Trusted production policy for opt-in sanitized preview data branches. */
  previewData?: DeployPreviewDataConfig;
}

export type DeployPreviewDataTransform = "keep" | "hash" | "redact" | "email";

export interface DeployPreviewJsonTransform {
  json: {
    /** Applied to every JSON leaf not named in paths. Defaults to hash. */
    default?: DeployPreviewDataTransform;
    /** JSON Pointer to transform overrides. */
    paths?: Record<string, DeployPreviewDataTransform>;
  };
}

export interface DeployPreviewDataTableConfig {
  /** Deterministically retain at most this many rows. Defaults to 1,000. */
  rows?: number;
  /** Column overrides. Text/blob columns default to hash; numeric values remain structural. */
  columns?: Record<string, DeployPreviewDataTransform | DeployPreviewJsonTransform>;
}

export interface DeployPreviewDataConfig {
  /** Only named tables retain rows; every other non-framework table is emptied. */
  tables: Record<string, DeployPreviewDataTableConfig>;
}

export interface DeployBuildConfig {
  command: readonly string[];
}

export interface DeployJobsConfig {
  /** Compiled module that opens the backend and calls runJobProcess(). */
  entry: string;
  /** Independent worker process count. Defaults to 1. */
  workers: number;
  /** Concurrent handlers in each worker process. Defaults to 1. */
  concurrency: number;
  /** Optional queue allowlist. Empty means every queue. */
  queues: readonly string[];
  /** Run one independently leased cron scheduler process. Defaults to true. */
  scheduler: boolean;
}

export interface DeploymentConfig {
  version: 1;
  entry: string;
  include: readonly string[];
  build?: DeployBuildConfig;
  database: DeployDatabaseConfig;
  health: DeployHealthConfig;
  env: Record<string, string>;
  jobs?: DeployJobsConfig;
}

export interface DeploymentFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly mode: 0o600 | 0o644 | 0o700 | 0o755;
  readonly content: string;
}

export interface DeploymentBundle {
  readonly protocol: "clank-deploy/1";
  readonly config: DeploymentConfig;
  readonly provenance: {
    readonly builder: "clank-cli/1";
    readonly frameworkVersion: string;
    readonly nodeVersion: string;
    readonly sourceRevision?: string;
    readonly configurationSha256?: string;
    readonly materialsSha256?: string;
    readonly migrationIds?: readonly string[];
  };
  readonly files: DeploymentFile[];
}

export interface BundleLimits {
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export interface CreateDeploymentBundleOptions extends BundleLimits {
  frameworkRoot?: string;
  frameworkVersion?: string;
  nodeVersion?: string;
  /** Git/OIDC source revision supplied by the caller; never inferred from project files. */
  sourceRevision?: string;
}

const SENSITIVE_SEGMENTS = new Set([
  ".env",
  ".envrc",
  ".dev.vars",
  ".git",
  ".hg",
  ".clank",
  ".npmrc",
  ".yarnrc",
  ".pypirc",
  ".netrc",
  ".ssh",
  ".aws",
  ".proact",
  ".svn",
  "id_rsa",
  "id_ed25519",
]);
const SAFE_ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const SAFE_SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const PREVIEW_DATA_TRANSFORMS = new Set(["keep", "hash", "redact", "email"]);
const ATOMIC_BUILD_TEMPORARY_FILE = /\.clank-build-\d+-\d+$/u;
const MAX_SOURCE_SNAPSHOT_ATTEMPTS = 8;

class DeploymentSourceChangedError extends Error {
  constructor(path: string) {
    super(`Deployment source changed while reading ${path}.`);
    this.name = "DeploymentSourceChangedError";
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

/** Reads and strictly validates the transparent deployment contract. */
export async function readDeploymentConfig(
  root: string,
  filename = "clank.deploy.json",
): Promise<DeploymentConfig> {
  const fsName = "node:fs/promises";
  const pathName = "node:path";
  const fs = await import(fsName) as unknown as {
    readFile(path: string, encoding: "utf8"): Promise<string>;
    stat(path: string): Promise<{ size: number; isFile(): boolean }>;
  };
  const path = await import(pathName) as unknown as { resolve(...segments: string[]): string };
  let target = path.resolve(root, filename);
  let displayName = filename;
  let stats: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stats = await fs.stat(target);
  } catch (error) {
    if (filename !== "clank.deploy.json" || (error as { code?: string }).code !== "ENOENT") throw error;
    displayName = "proact.deploy.json";
    target = path.resolve(root, displayName);
    stats = await fs.stat(target);
  }
  if (!stats.isFile()) throw new Error(`${displayName} must be a regular file.`);
  if (stats.size > 64 * 1024) throw new Error(`${displayName} exceeds 64 KiB.`);
  const contents = await fs.readFile(target, "utf8");
  if (DEPLOY_UTF8_ENCODER.encode(contents).byteLength > 64 * 1024) throw new Error(`${displayName} exceeds 64 KiB.`);
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch {
    throw new Error(`${displayName} must contain valid JSON.`);
  }
  return parseDeploymentConfig(value);
}

export function parseDeploymentConfig(value: unknown): DeploymentConfig {
  const source = object(value, "Deployment config");
  exactKeys(source, ["version", "entry", "include", "build", "database", "health", "env", "jobs"], "Deployment config");
  if (source.version !== 1) throw new Error("Deployment config version must be 1.");
  const entry = safeRelativePath(string(source.entry, "entry"), "entry");
  if (!entry.endsWith(".js") && !entry.endsWith(".mjs")) {
    throw new Error("Deployment entry must be a compiled .js or .mjs module.");
  }
  const include = array(source.include, "include").map((item, index) =>
    safeRelativePath(string(item, `include[${index}]`), `include[${index}]`));
  if (include.length === 0 || include.length > 64) throw new Error("include must contain between 1 and 64 paths.");
  if (!include.some((path) => entry === path || entry.startsWith(`${path}/`))) {
    throw new Error("Deployment entry must be contained by an include path.");
  }
  let build: DeployBuildConfig | undefined;
  if (source.build !== undefined) {
    const raw = object(source.build, "build");
    exactKeys(raw, ["command"], "build");
    const command = array(raw.command, "build.command").map((item, index) =>
      string(item, `build.command[${index}]`));
    if (command.length === 0 || command.length > 32 || command.some((part) => part.length > 4_096 || part.includes("\0"))) {
      throw new Error("build.command must contain 1-32 safe arguments.");
    }
    build = { command };
  }
  const rawDatabase = source.database === undefined ? {} : object(source.database, "database");
  exactKeys(rawDatabase, ["path", "migrations", "allowUnsafeMigrations", "previewData"], "database");
  const previewData = rawDatabase.previewData === undefined
    ? undefined
    : parsePreviewDataConfig(rawDatabase.previewData);
  const database: DeployDatabaseConfig = {
    path: safeDataPath(rawDatabase.path === undefined ? "app.sqlite" : string(rawDatabase.path, "database.path")),
    migrations: safeRelativePath(
      rawDatabase.migrations === undefined ? "migrations" : string(rawDatabase.migrations, "database.migrations"),
      "database.migrations",
    ),
    allowUnsafeMigrations: rawDatabase.allowUnsafeMigrations === true,
    ...(previewData ? { previewData } : {}),
  };
  if (!include.some((path) =>
    database.migrations === path || database.migrations.startsWith(`${path}/`))) {
    throw new Error("database.migrations must be contained by an include path.");
  }
  const rawHealth = source.health === undefined ? {} : object(source.health, "health");
  exactKeys(rawHealth, ["path", "timeoutMs"], "health");
  const healthPath = rawHealth.path === undefined ? "/" : string(rawHealth.path, "health.path");
  if (!healthPath.startsWith("/") || healthPath.startsWith("//") || healthPath.includes("\0")) {
    throw new Error("health.path must be an absolute application path.");
  }
  const health: DeployHealthConfig = {
    path: healthPath,
    timeoutMs: integer(rawHealth.timeoutMs ?? 15_000, "health.timeoutMs", 1_000, 120_000),
  };
  const rawEnv = source.env === undefined ? {} : object(source.env, "env");
  const env = Object.create(null) as Record<string, string>;
  for (const [name, raw] of Object.entries(rawEnv)) {
    const capacityMaximum = name === "CLANK_AUTH_CONCURRENCY" ? 16
      : name === "CLANK_AUTH_MAX_QUEUE" ? 128 : name === "CLANK_MAX_LIVE_CONNECTIONS" ? 20_000 : null;
    if (!SAFE_ENV_NAME.test(name)
      || (name.startsWith("CLANK_") && capacityMaximum === null)
      || name.startsWith("PROACT_")
      || ["PORT", "NODE_OPTIONS", "PATH", "HOME", "HOST", "TRUST_PROXY", "NODE_ENV", "ALLOWED_HOSTS"].includes(name)) {
      throw new Error(`Environment name ${name} is reserved or invalid.`);
    }
    const value = string(raw, `env.${name}`);
    if (capacityMaximum !== null && (!/^[1-9][0-9]*$/.test(value) || Number(value) > capacityMaximum)) {
      throw new Error(`Environment ${name} must be an integer from 1 to ${capacityMaximum}.`);
    }
    if (value.length > 16_384 || value.includes("\0")) throw new Error(`Environment value ${name} is too large or invalid.`);
    env[name] = value;
  }
  let jobs: DeployJobsConfig | undefined;
  if (source.jobs !== undefined) {
    const raw = object(source.jobs, "jobs");
    exactKeys(raw, ["entry", "workers", "concurrency", "queues", "scheduler"], "jobs");
    const jobsEntry = safeRelativePath(string(raw.entry, "jobs.entry"), "jobs.entry");
    if (!jobsEntry.endsWith(".js") && !jobsEntry.endsWith(".mjs")) {
      throw new Error("jobs.entry must be a compiled .js or .mjs module.");
    }
    if (!include.some((path) => jobsEntry === path || jobsEntry.startsWith(`${path}/`))) {
      throw new Error("jobs.entry must be contained by an include path.");
    }
    const workers = integer(raw.workers ?? 1, "jobs.workers", 0, 32);
    const concurrency = integer(raw.concurrency ?? 1, "jobs.concurrency", 1, 64);
    const scheduler = raw.scheduler === undefined ? true : boolean(raw.scheduler, "jobs.scheduler");
    if (workers === 0 && !scheduler) {
      throw new Error("jobs must enable at least one worker or the scheduler.");
    }
    const queues = raw.queues === undefined
      ? []
      : array(raw.queues, "jobs.queues").map((item, index) =>
          jobQueue(string(item, `jobs.queues[${index}]`), `jobs.queues[${index}]`));
    if (queues.length > 64) throw new Error("jobs.queues cannot contain more than 64 queues.");
    jobs = Object.freeze({
      entry: jobsEntry,
      workers,
      concurrency,
      queues: Object.freeze([...new Set(queues)]),
      scheduler,
    });
  }
  return Object.freeze({
    version: 1,
    entry,
    include: Object.freeze([...new Set(include)]),
    ...(build ? { build: Object.freeze({ command: Object.freeze([...build.command]) as unknown as string[] }) } : {}),
    database: Object.freeze(database),
    health: Object.freeze(health),
    env: Object.freeze(env),
    ...(jobs ? { jobs } : {}),
  });
}

function parsePreviewDataConfig(value: unknown): DeployPreviewDataConfig {
  const source = object(value, "database.previewData");
  exactKeys(source, ["tables"], "database.previewData");
  const rawTables = object(source.tables, "database.previewData.tables");
  const tableEntries = Object.entries(rawTables);
  if (tableEntries.length === 0 || tableEntries.length > 64) {
    throw new Error("database.previewData.tables must contain between 1 and 64 tables.");
  }
  const tables = Object.create(null) as Record<string, DeployPreviewDataTableConfig>;
  for (const [tableName, rawTable] of tableEntries) {
    if (!SAFE_SQL_IDENTIFIER.test(tableName) || tableName.startsWith("sqlite_")) {
      throw new Error(`database.previewData table ${tableName} is invalid.`);
    }
    const table = object(rawTable, `database.previewData.tables.${tableName}`);
    exactKeys(table, ["rows", "columns"], `database.previewData.tables.${tableName}`);
    const rows = table.rows === undefined
      ? undefined
      : integer(table.rows, `database.previewData.tables.${tableName}.rows`, 1, 10_000);
    const columns = Object.create(null) as Record<
      string,
      DeployPreviewDataTransform | DeployPreviewJsonTransform
    >;
    if (table.columns !== undefined) {
      const rawColumns = object(table.columns, `database.previewData.tables.${tableName}.columns`);
      if (Object.keys(rawColumns).length > 128) {
        throw new Error(`database.previewData.tables.${tableName}.columns cannot exceed 128 columns.`);
      }
      for (const [columnName, rawTransform] of Object.entries(rawColumns)) {
        if (!SAFE_SQL_IDENTIFIER.test(columnName)) {
          throw new Error(`database.previewData column ${tableName}.${columnName} is invalid.`);
        }
        columns[columnName] = parsePreviewDataTransform(rawTransform, `${tableName}.${columnName}`);
      }
    }
    tables[tableName] = Object.freeze({
      ...(rows === undefined ? {} : { rows }),
      ...(Object.keys(columns).length === 0 ? {} : { columns: Object.freeze(columns) }),
    });
  }
  return Object.freeze({ tables: Object.freeze(tables) });
}

function parsePreviewDataTransform(
  value: unknown,
  path: string,
): DeployPreviewDataTransform | DeployPreviewJsonTransform {
  if (typeof value === "string") {
    if (!PREVIEW_DATA_TRANSFORMS.has(value)) {
      throw new Error(`database.previewData transform ${path} is invalid.`);
    }
    return value as DeployPreviewDataTransform;
  }
  const wrapper = object(value, `database.previewData transform ${path}`);
  exactKeys(wrapper, ["json"], `database.previewData transform ${path}`);
  const json = object(wrapper.json, `database.previewData transform ${path}.json`);
  exactKeys(json, ["default", "paths"], `database.previewData transform ${path}.json`);
  const fallback = json.default === undefined
    ? undefined
    : parsePreviewDataTransform(json.default, `${path}.json.default`);
  if (fallback !== undefined && typeof fallback !== "string") {
    throw new Error(`database.previewData transform ${path}.json.default must be scalar.`);
  }
  const paths = Object.create(null) as Record<string, DeployPreviewDataTransform>;
  if (json.paths !== undefined) {
    const rawPaths = object(json.paths, `database.previewData transform ${path}.json.paths`);
    if (Object.keys(rawPaths).length > 128) {
      throw new Error(`database.previewData transform ${path}.json.paths cannot exceed 128 entries.`);
    }
    for (const [pointer, raw] of Object.entries(rawPaths)) {
      if (pointer.length < 1 || pointer.length > 512 || !pointer.startsWith("/") || pointer.includes("\0")) {
        throw new Error(`database.previewData JSON Pointer ${path}${pointer} is invalid.`);
      }
      const transform = parsePreviewDataTransform(raw, `${path}.json.paths.${pointer}`);
      if (typeof transform !== "string") {
        throw new Error(`database.previewData JSON Pointer ${path}${pointer} must be scalar.`);
      }
      paths[pointer] = transform;
    }
  }
  return Object.freeze({
    json: Object.freeze({
      ...(fallback === undefined ? {} : { default: fallback }),
      ...(Object.keys(paths).length === 0 ? {} : { paths: Object.freeze(paths) }),
    }),
  });
}

/** Creates a deterministic gzip artifact whose files are individually checksummed. */
export async function createDeploymentBundle(
  root: string,
  config: DeploymentConfig,
  options: CreateDeploymentBundleOptions = {},
): Promise<Uint8Array> {
  const fsName = "node:fs/promises";
  const fs = await import(fsName) as unknown as { realpath(path: string): Promise<string> };
  const pathName = "node:path";
  const path = await import(pathName) as unknown as {
    resolve(...segments: string[]): string;
    join(...segments: string[]): string;
    relative(from: string, to: string): string;
    sep: string;
  };
  // Callers may intentionally enter a project through a symlink, but no include
  // path beneath that trusted root may follow one, including its ancestors.
  const base = await fs.realpath(path.resolve(root));
  let files: Map<string, DeploymentFile> | undefined;
  for (let attempt = 0; attempt < MAX_SOURCE_SNAPSHOT_ATTEMPTS; attempt++) {
    const snapshot = new Map<string, DeploymentFile>();
    const accounting = { bytes: 0 };
    try {
      for (const included of config.include) {
        await collectPath(base, path.resolve(base, included), snapshot, accounting, options, path);
      }
      if (options.frameworkRoot) {
        const framework = await fs.realpath(path.resolve(options.frameworkRoot));
        for (const included of ["dist", "package.json", "LICENSE"]) {
          await collectPath(
            framework,
            path.join(framework, included),
            snapshot,
            accounting,
            options,
            path,
            "node_modules/@clank.run/framework",
          );
        }
      }
      files = snapshot;
      break;
    } catch (error) {
      if (!(error instanceof DeploymentSourceChangedError)) throw error;
      if (attempt === MAX_SOURCE_SNAPSHOT_ATTEMPTS - 1) {
        throw new Error("Deployment source kept changing while it was packaged. Stop concurrent builds and retry.");
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, Math.min(5 * (2 ** attempt), 80));
      });
    }
  }
  if (!files) throw new Error("Deployment source could not be snapshotted.");
  if (!files.has(config.entry)) throw new Error(`Deployment entry ${config.entry} was not packaged.`);
  if (config.jobs && !files.has(config.jobs.entry)) throw new Error(`Deployment jobs entry ${config.jobs.entry} was not packaged.`);
  const sortedFiles = [...files.values()].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const configurationSha256 = await sha256(DEPLOY_UTF8_ENCODER.encode(JSON.stringify(config)));
  const materialsSha256 = await sha256(DEPLOY_UTF8_ENCODER.encode(JSON.stringify(
    sortedFiles.map(({ path, size, sha256, mode }) => ({ path, size, sha256, mode })),
  )));
  const migrationPrefix = `${config.database.migrations}/`;
  const migrationIds = sortedFiles
    .filter((file) => file.path.startsWith(migrationPrefix) && file.path.endsWith(".sql"))
    .map((file) => file.path.slice(migrationPrefix.length, -4));
  const sourceRevision = options.sourceRevision ?? "unknown";
  if (sourceRevision.length === 0 || sourceRevision.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/u.test(sourceRevision)) {
    throw new Error("Deployment source revision is invalid.");
  }
  const bundle: DeploymentBundle = {
    protocol: "clank-deploy/1",
    config,
    provenance: {
      builder: "clank-cli/1",
      frameworkVersion: options.frameworkVersion ?? "unknown",
      nodeVersion: options.nodeVersion ?? "unknown",
      sourceRevision,
      configurationSha256,
      materialsSha256,
      migrationIds: Object.freeze(migrationIds),
    },
    files: sortedFiles,
  };
  const json = DEPLOY_UTF8_ENCODER.encode(JSON.stringify(bundle));
  const zlibName = "node:zlib";
  const { gzipSync } = await import(zlibName) as unknown as {
    gzipSync(value: Uint8Array, options: { level: number; mtime: number }): Uint8Array;
  };
  return gzipSync(json, { level: 9, mtime: 0 });
}

/** Validates a deployment artifact before any file is written or code is executed. */
export async function decodeDeploymentBundle(
  bytes: Uint8Array,
  limits: BundleLimits = {},
): Promise<DeploymentBundle> {
  const maxTotal = limits.maxTotalBytes ?? 100 * 1024 * 1024;
  if (bytes.byteLength > maxTotal) throw new Error(`Compressed deployment exceeds ${maxTotal} bytes.`);
  const zlibName = "node:zlib";
  const { gunzipSync } = await import(zlibName) as unknown as {
    gunzipSync(value: Uint8Array, options: { maxOutputLength: number }): Uint8Array;
  };
  let decoded: Uint8Array;
  try {
    decoded = gunzipSync(bytes, { maxOutputLength: maxTotal * 2 });
  } catch {
    throw new Error("Deployment artifact is not valid bounded gzip data.");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(DEPLOY_STRICT_UTF8.decode(decoded));
  } catch {
    throw new Error("Deployment artifact payload is not valid UTF-8 JSON.");
  }
  const source = object(raw, "Deployment artifact");
  exactKeys(source, ["protocol", "config", "provenance", "files"], "Deployment artifact");
  if (source.protocol !== "clank-deploy/1" && source.protocol !== "proact-deploy/1") {
    throw new Error("Unsupported deployment artifact protocol.");
  }
  const config = parseDeploymentConfig(source.config);
  const provenanceSource = object(source.provenance, "provenance");
  exactKeys(provenanceSource, ["builder", "frameworkVersion", "nodeVersion", "sourceRevision", "configurationSha256", "materialsSha256", "migrationIds"], "provenance");
  if (provenanceSource.builder !== "clank-cli/1" && provenanceSource.builder !== "proact-cli/1") {
    throw new Error("Unsupported deployment artifact builder.");
  }
  const provenance = {
    builder: "clank-cli/1" as const,
    frameworkVersion: boundedProvenanceString(provenanceSource.frameworkVersion, "provenance.frameworkVersion"),
    nodeVersion: boundedProvenanceString(provenanceSource.nodeVersion, "provenance.nodeVersion"),
    ...(provenanceSource.sourceRevision === undefined ? {} : {
      sourceRevision: boundedProvenanceString(provenanceSource.sourceRevision, "provenance.sourceRevision"),
    }),
    ...(provenanceSource.configurationSha256 === undefined ? {} : {
      configurationSha256: provenanceDigest(provenanceSource.configurationSha256, "provenance.configurationSha256"),
    }),
    ...(provenanceSource.materialsSha256 === undefined ? {} : {
      materialsSha256: provenanceDigest(provenanceSource.materialsSha256, "provenance.materialsSha256"),
    }),
    ...(provenanceSource.migrationIds === undefined ? {} : {
      migrationIds: provenanceMigrationIds(provenanceSource.migrationIds),
    }),
  };
  const rawFiles = array(source.files, "files");
  const maxFiles = limits.maxFiles ?? 20_000;
  if (rawFiles.length === 0 || rawFiles.length > maxFiles) throw new Error(`Deployment file count must be 1-${maxFiles}.`);
  const files: DeploymentFile[] = [];
  const names = new Set<string>();
  let total = 0;
  let decodedSinceYield = 0;
  for (let index = 0; index < rawFiles.length; index++) {
    const file = object(rawFiles[index], `files[${index}]`);
    exactKeys(file, ["path", "size", "sha256", "mode", "content"], `files[${index}]`);
    const name = safeRelativePath(string(file.path, `files[${index}].path`), `files[${index}].path`);
    if (names.has(name)) throw new Error(`Duplicate deployment path: ${name}`);
    names.add(name);
    const size = integer(file.size, `files[${index}].size`, 0, limits.maxFileBytes ?? 20 * 1024 * 1024);
    const digest = string(file.sha256, `files[${index}].sha256`);
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error(`Invalid file checksum for ${name}.`);
    const mode = file.mode;
    if (mode !== 0o600 && mode !== 0o644 && mode !== 0o700 && mode !== 0o755) {
      throw new Error(`Invalid file mode for ${name}.`);
    }
    const content = string(file.content, `files[${index}].content`);
    const bytes = base64Bytes(content, name);
    if (bytes.byteLength !== size) throw new Error(`File size mismatch for ${name}.`);
    if (await sha256(bytes) !== digest) throw new Error(`File checksum mismatch for ${name}.`);
    total += size;
    if (total > maxTotal) throw new Error(`Unpacked deployment exceeds ${maxTotal} bytes.`);
    files.push({ path: name, size, sha256: digest, mode, content });
    decodedSinceYield += size;
    // Cached imports above resolve as microtasks. Keep large verified bundles
    // from starving original provider control I/O between file checks.
    if ((index + 1) % 16 === 0 || decodedSinceYield >= 4 * 1024 * 1024) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      decodedSinceYield = 0;
    }
  }
  if (!names.has(config.entry)) throw new Error("Deployment entry is missing from the artifact.");
  if (config.jobs && !names.has(config.jobs.entry)) throw new Error("Deployment jobs entry is missing from the artifact.");
  if (provenance.configurationSha256) {
    const expected = await sha256(DEPLOY_UTF8_ENCODER.encode(JSON.stringify(config)));
    if (expected !== provenance.configurationSha256) throw new Error("Deployment configuration provenance does not match the artifact.");
  }
  if (provenance.materialsSha256) {
    const expected = await sha256(DEPLOY_UTF8_ENCODER.encode(JSON.stringify(
      files.map(({ path, size, sha256, mode }) => ({ path, size, sha256, mode })),
    )));
    if (expected !== provenance.materialsSha256) throw new Error("Deployment material provenance does not match the artifact.");
  }
  if (provenance.migrationIds) {
    const prefix = `${config.database.migrations}/`;
    const expected = files
      .filter((file) => file.path.startsWith(prefix) && file.path.endsWith(".sql"))
      .map((file) => file.path.slice(prefix.length, -4));
    if (JSON.stringify(expected) !== JSON.stringify(provenance.migrationIds)) {
      throw new Error("Deployment migration provenance does not match the artifact.");
    }
  }
  return Object.freeze({
    protocol: "clank-deploy/1",
    config,
    provenance: Object.freeze(provenance),
    files: Object.freeze(files) as unknown as DeploymentFile[],
  });
}

/** Extracts an already validated bundle into a new release directory. */
export async function extractDeploymentBundle(bundle: DeploymentBundle, directory: string): Promise<void> {
  const fsName = "node:fs/promises";
  const pathName = "node:path";
  const fs = await import(fsName) as unknown as {
    mkdir(path: string, options: { recursive: boolean; mode?: number }): Promise<void>;
    writeFile(path: string, data: Uint8Array, options: { flag: "wx"; mode: number }): Promise<void>;
    chmod(path: string, mode: number): Promise<void>;
  };
  const path = await import(pathName) as unknown as {
    resolve(...segments: string[]): string;
    dirname(value: string): string;
    sep: string;
  };
  const root = path.resolve(directory);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  for (const file of bundle.files) {
    const target = path.resolve(root, file.path);
    if (target === root || !target.startsWith(root + path.sep)) throw new Error(`Unsafe deployment path: ${file.path}`);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fs.writeFile(target, base64Bytes(file.content, file.path), { flag: "wx", mode: file.mode });
    // File creation applies the provider's umask. Restore the already verified
    // artifact mode so release validation and executable files remain exact.
    await fs.chmod(target, file.mode);
  }
}

export async function deploymentDigest(bytes: Uint8Array): Promise<string> {
  return sha256(bytes);
}

async function collectPath(
  root: string,
  target: string,
  files: Map<string, DeploymentFile>,
  accounting: { bytes: number },
  limits: BundleLimits,
  path: {
    resolve(...segments: string[]): string;
    join(...segments: string[]): string;
    relative(from: string, to: string): string;
    sep: string;
  },
  prefix = "",
  required = true,
): Promise<void> {
  const fsName = "node:fs/promises";
  type FileStats = {
    ctimeMs: number;
    dev: number;
    ino: number;
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
    mtimeMs: number;
    size: number;
    mode: number;
  };
  type DirectoryEntry = { name: string };
  const fs = await import(fsName) as unknown as {
    constants: { O_RDONLY: number; O_NOFOLLOW?: number };
    lstat(path: string): Promise<FileStats>;
    realpath(path: string): Promise<string>;
    open(path: string, flags: number): Promise<{
      stat(): Promise<FileStats>;
      readFile(): Promise<Uint8Array>;
      close(): Promise<void>;
    }>;
    readdir(path: string, options: { withFileTypes: true }): Promise<DirectoryEntry[]>;
  };
  const resolved = path.resolve(target);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) throw new Error("Included paths must stay inside the project.");
  const name = resolved.slice(resolved.lastIndexOf(path.sep) + 1);
  if (ATOMIC_BUILD_TEMPORARY_FILE.test(name)) return;
  let stats: FileStats;
  try {
    stats = await fs.lstat(resolved);
  } catch (error) {
    if (!required && errorCode(error) === "ENOENT") throw new DeploymentSourceChangedError(resolved);
    throw error;
  }
  if (stats.isSymbolicLink()) throw new Error(`Deployment symbolic links are not allowed: ${resolved}`);
  if (await fs.realpath(resolved) !== resolved) {
    throw new Error(`Deployment symbolic links are not allowed in include paths: ${resolved}`);
  }
  if (stats.isDirectory()) {
    let entries: DirectoryEntry[];
    try {
      entries = (await fs.readdir(resolved, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      if (errorCode(error) === "ENOENT") throw new DeploymentSourceChangedError(resolved);
      throw error;
    }
    for (const entry of entries) {
      await collectPath(root, path.join(resolved, entry.name), files, accounting, limits, path, prefix, false);
    }
    let confirmedEntries: DirectoryEntry[];
    try {
      confirmedEntries = (await fs.readdir(resolved, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      if (errorCode(error) === "ENOENT") throw new DeploymentSourceChangedError(resolved);
      throw error;
    }
    if (entries.length !== confirmedEntries.length
      || entries.some((entry, entryIndex) => entry.name !== confirmedEntries[entryIndex]?.name)) {
      throw new DeploymentSourceChangedError(resolved);
    }
    return;
  }
  if (!stats.isFile()) throw new Error(`Deployment includes a special file: ${resolved}`);
  const relative = safeRelativePath(path.relative(root, resolved).replaceAll(path.sep, "/"), "file path");
  assertNotSensitive(relative);
  const artifactName = prefix ? `${prefix}/${relative}` : relative;
  if (files.has(artifactName)) throw new Error(`Duplicate deployment path: ${artifactName}`);
  const maxFile = limits.maxFileBytes ?? 20 * 1024 * 1024;
  if (stats.size > maxFile) throw new Error(`Deployment file ${artifactName} exceeds ${maxFile} bytes.`);
  if (files.size >= (limits.maxFiles ?? 20_000)) throw new Error("Deployment has too many files.");
  let bytes: Uint8Array;
  let confirmed: FileStats;
  try {
    const handle = await fs.open(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== stats.dev || opened.ino !== stats.ino
        || opened.size !== stats.size || await fs.realpath(resolved) !== resolved) {
        throw new DeploymentSourceChangedError(resolved);
      }
      bytes = await handle.readFile();
      const read = await handle.stat();
      if (read.size !== stats.size || read.mtimeMs !== stats.mtimeMs || read.ctimeMs !== stats.ctimeMs) {
        throw new DeploymentSourceChangedError(resolved);
      }
    } finally {
      await handle.close();
    }
    confirmed = await fs.lstat(resolved);
  } catch (error) {
    if (errorCode(error) === "ENOENT") throw new DeploymentSourceChangedError(resolved);
    throw error;
  }
  if (!confirmed.isFile()
    || confirmed.isSymbolicLink()
    || confirmed.dev !== stats.dev
    || confirmed.ino !== stats.ino
    || confirmed.size !== stats.size
    || confirmed.mtimeMs !== stats.mtimeMs
    || confirmed.ctimeMs !== stats.ctimeMs
    || confirmed.mode !== stats.mode
    || bytes.byteLength !== stats.size) {
    throw new DeploymentSourceChangedError(resolved);
  }
  const total = accounting.bytes + bytes.byteLength;
  if (total > (limits.maxTotalBytes ?? 100 * 1024 * 1024)) throw new Error("Deployment is too large.");
  files.set(artifactName, Object.freeze({
    path: artifactName,
    size: bytes.byteLength,
    sha256: await sha256(bytes),
    mode: stats.mode & 0o111 ? 0o755 : 0o644,
    content: bytesToBase64(bytes),
  }));
  accounting.bytes = total;
}

function safeRelativePath(value: string, label: string): string {
  if (!value || value.length > 1_024 || value.includes("\\") || value.includes("\0") || value.startsWith("/")) {
    throw new Error(`${label} must be a safe relative POSIX path.`);
  }
  const segments = value.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`${label} must not contain empty, dot, or parent segments.`);
  }
  return value;
}

function safeDataPath(value: string): string {
  const path = safeRelativePath(value, "database.path");
  assertNotSensitive(path);
  if (!path.endsWith(".sqlite") && !path.endsWith(".db")) {
    throw new Error("database.path must end in .sqlite or .db.");
  }
  return path;
}

function assertNotSensitive(path: string): void {
  for (const segment of path.toLowerCase().split("/")) {
    if (SENSITIVE_SEGMENTS.has(segment) || segment.startsWith(".env.")) {
      throw new Error(`Sensitive path ${path} cannot be deployed. Use platform secrets.`);
    }
  }
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const cryptoName = "node:crypto";
  const { createHash } = await import(cryptoName) as unknown as {
    createHash(name: string): { update(value: Uint8Array): { digest(encoding: "hex"): string } };
  };
  return createHash("sha256").update(bytes).digest("hex");
}

function bytesToBase64(bytes: Uint8Array): string {
  const Buffer = (globalThis as any).process?.getBuiltinModule?.("node:buffer")?.Buffer;
  if (Buffer) return Buffer.from(bytes).toString("base64");
  const binary = Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
  return btoa(binary);
}

function base64Bytes(value: string, name: string): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error(`Invalid base64 content for ${name}.`);
  }
  const Buffer = (globalThis as any).process?.getBuiltinModule?.("node:buffer")?.Buffer;
  if (Buffer) return new Uint8Array(Buffer.from(value, "base64"));
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error(`${label} must be a plain object.`);
  return value as Record<string, unknown>;
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
  return value;
}

function string(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} must be a string.`);
  return value;
}

function boundedProvenanceString(value: unknown, label: string): string {
  const result = string(value, label);
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/u.test(result)) throw new Error(`${label} is invalid.`);
  return result;
}

function provenanceDigest(value: unknown, label: string): string {
  const result = string(value, label);
  if (!/^[a-f0-9]{64}$/u.test(result)) throw new Error(`${label} is invalid.`);
  return result;
}

function provenanceMigrationIds(value: unknown): readonly string[] {
  const values = array(value, "provenance.migrationIds");
  if (values.length > 20_000) throw new Error("provenance.migrationIds exceeds 20,000 entries.");
  const output = values.map((item, index) => boundedProvenanceString(item, `provenance.migrationIds[${index}]`));
  if (new Set(output).size !== output.length) throw new Error("provenance.migrationIds contains duplicates.");
  return Object.freeze(output);
}

function integer(value: unknown, label: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) {
    throw new Error(`${label} must be an integer from ${minimum} to ${maximum}.`);
  }
  return Number(value);
}

function boolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean.`);
  return value;
}

function jobQueue(value: string, label: string): string {
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(value)) {
    throw new Error(`${label} must be a valid queue name.`);
  }
  return value;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const accepted = new Set(allowed);
  for (const key of Object.keys(value)) if (!accepted.has(key)) throw new Error(`${label} contains unknown key ${key}.`);
}
