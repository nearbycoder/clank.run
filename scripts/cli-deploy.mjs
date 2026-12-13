import { signReleaseAttestation, encodeReleaseAttestation } from "../dist/release-attestation.js";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { chmod, cp, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { constants as fileConstants } from "node:fs";
import { homedir, hostname, platform as operatingSystem } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
const CLI_STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });
const CLI_PRICE_FORMATTERS = new Map();
import {
  createDeploymentBundle,
  decodeDeploymentBundle,
  deploymentDigest,
  readDeploymentConfig,
} from "../dist/deploy.js";
import {
  createAppPlan,
  explainApp,
  generateAppFiles,
  parseAppBlueprint,
} from "../dist/blueprint.js";
import {
  createBlueprintTrustPolicy,
  fetchBlueprintCatalog,
  generateBlueprintSigningKey,
  resolveBlueprintRelease,
  signBlueprintCatalog,
  signBlueprintRelease,
  verifyBlueprintRelease,
} from "../dist/blueprint-registry.js";
import { applyMigrations, loadMigrations, planMigrations } from "../dist/migrations.js";
import { readResponseBytes, ResponseBodyLimitError } from "../dist/security.js";
import { GENERATED_BASELINE_PATH, generatedBaseline, readGeneratedBaseline, mergeGeneratedDestination } from "./blueprint-regeneration.mjs";
import { composeApp, ComposeError, transactionalWrite } from "./cli-compose.mjs";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
const MAX_LOCAL_CONFIG_BYTES = 1024 * 1024;
const MAX_ARTIFACT_BYTES = 100 * 1024 * 1024;
const MAX_PLATFORM_RESPONSE_BYTES = 4 * 1024 * 1024;
const PLATFORM_REQUEST_TIMEOUT_MS = 30_000;
const PLATFORM_DEPLOY_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_PLATFORM_SERVER = "https://clank.run";
const PROJECT_TEMPLATES = Object.freeze([
  Object.freeze({
    id: "auth-todo",
    title: "Authenticated Todo",
    summary: "Auth, private SQLite data, SSR, hydration, Tailwind, and live sync.",
    recommended: true,
    features: Object.freeze([
      "authentication",
      "private-sqlite",
      "durable-jobs",
      "ssr",
      "hydration",
      "live-sync",
      "tailwind",
      "mcp-oauth",
      "ui-mcp-parity",
      "deterministic-fixture",
      "app-contract-tests",
      "migrations",
      "deployment",
    ]),
  }),
  Object.freeze({
    id: "minimal",
    title: "Minimal full-stack",
    summary: "A small SSR and hydrated TypeScript app with Tailwind and deployment.",
    recommended: false,
    features: Object.freeze([
      "reactivity",
      "ssr",
      "hydration",
      "tailwind",
      "app-contract-tests",
      "health-check",
      "deployment",
    ]),
  }),
  Object.freeze({ id: "approval-queue", title: "Approval queue", summary: "Authenticated workflow with typed UI, MCP actions, fixtures, and business-rule tests.", recommended: false, features: Object.freeze(["authentication", "ssr", "hydration", "live-sync", "mcp-oauth", "ui-mcp-parity", "deterministic-fixture", "app-contract-tests", "migrations", "deployment"]) }),
  Object.freeze({ id: "customer-portal", title: "Customer portal", summary: "Authenticated workflow with typed UI, MCP actions, fixtures, and business-rule tests.", recommended: false, features: Object.freeze(["authentication", "ssr", "hydration", "live-sync", "mcp-oauth", "ui-mcp-parity", "deterministic-fixture", "app-contract-tests", "migrations", "deployment"]) }),
  Object.freeze({ id: "booking", title: "Booking", summary: "Authenticated workflow with typed UI, MCP actions, fixtures, and business-rule tests.", recommended: false, features: Object.freeze(["authentication", "ssr", "hydration", "live-sync", "mcp-oauth", "ui-mcp-parity", "deterministic-fixture", "app-contract-tests", "migrations", "deployment"]) }),
]);
const COMMANDS = Object.freeze({
  templates: {
    usage: "clank templates [--json]",
    summary: "List built-in app starters and their exact capabilities.",
  },
  create: {
    usage: "clank create <directory> [--template <auth-todo|minimal|approval-queue|customer-portal|booking>] [--name <name>] [--framework <version|local|spec>] [--json]",
    summary: "Create a deploy-ready full-stack app from a built-in template.",
  },
  compose: {
    usage: "clank compose [directory] --request <text> (--proposal <clank.app.ts> | --agent <executable>) [--approve <plan-digest>] [--json]",
    summary: "Review and apply an agent-proposed application through an exact approval-bound plan.",
  },
  dev: {
    usage: "clank dev [directory] [--host <host>] [--port <port>] [--no-reload] [--json]",
    summary: "Build, supervise, restart, and live-reload a local application.",
  },
  editor: {
    usage: "clank editor [directory]",
    summary: "Start the Clank language server over standard input and output.",
  },
  plan: {
    usage: "clank plan [clank.app.ts] [--output <file>] [--framework <version|local|spec>]",
    summary: "Print a deterministic generated-file plan.",
  },
  explain: {
    usage: "clank explain [clank.app.ts]",
    summary: "Explain an app blueprint in plain language.",
  },
  generate: {
    usage: "clank generate [directory] [--blueprint <file>] [--framework <version|local|spec>] [--force]",
    summary: "Generate an app from a data-only blueprint.",
  },
  registry: {
    usage: "clank registry <keygen|sign|verify|catalog|install> [arguments] [--json]",
    summary: "Sign, verify, catalog, and install immutable data-only app blueprints.",
  },
  build: {
    usage: "clank build [input=src] [output=dist] [--jsx-import-source=@clank.run/framework] [--tailwind=src/styles.css]",
    summary: "Compile TypeScript/TSX, copy static files, and optionally build Tailwind CSS.",
  },
  watch: {
    usage: "clank watch [input=src] [output=dist] [--jsx-import-source=@clank.run/framework] [--tailwind=src/styles.css]",
    summary: "Rebuild source and optional Tailwind CSS when files change.",
  },
  jobs: {
    usage: "clank jobs <worker|scheduler|status|list|cancel|retry> [directory|job-id] [--state <state>] [--queue <name>] [--limit <count>] [--json]",
    summary: "Run job processes or inspect and operate a linked project's private queue.",
  },
  journey: {
    usage: "clank journey [journey.json|journey.mjs] [--url <app-url>] [--browser <executable> | --cdp <loopback-url>] [--headed] [--output <report.json>] [--json]",
    summary: "Replay agent-authored semantic acceptance journeys in an isolated real browser.",
  },
  workbench: {
    usage: "clank workbench <resilience|compatibility|performance|restore|migrate|policy|flag|revision|parity|schema|capacity|upgrade|provenance|promotion|rollout|export|sanitize|provider|contract|visual> [arguments] [--json]",
    summary: "Inspect, test, govern, promote, and port applications through data-only developer tools.",
  },
  doctor: {
    usage: "clank doctor [directory] [--json]",
    summary: "Check whether an app is ready to build and deploy.",
  },
  login: {
    usage: "clank login [--server <https-url>]",
    summary: "Authorize the CLI in a browser; defaults to https://clank.run.",
  },
  logout: {
    usage: "clank logout [--server <url>] [--local]",
    summary: "Revoke and remove the active CLI token.",
  },
  whoami: {
    usage: "clank whoami",
    summary: "Show the active platform account.",
  },
  org: {
    usage: "clank org <list|create|invite|accept|members|invitations|role|remove|revoke-invite>",
    summary: "Manage workspaces, invitations, members, and roles.",
  },
  project: {
    usage: "clank project <create|list|link|delete> [--placement <local|provider>]",
    summary: "Manage and link deployment projects.",
  },
  activity: {
    usage: "clank activity [--org <id>] [--limit <count>] [--before <cursor>] [--json]",
    summary: "Read the workspace audit feed.",
  },
  usage: {
    usage: "clank usage [directory] [--org <id>] [--month YYYY-MM] [--json]",
    summary: "Inspect transparent monthly workspace usage and enforced traffic limits.",
  },
  billing: {
    usage: "clank billing [--json]",
    summary: "Show the account plan, billing state, and effective entitlements.",
  },
  costs: {
    usage: "clank costs [directory] [--month YYYY-MM] [--history] [--json]",
    summary: "Read measured project costs, unknown coverage, and current budget status.",
  },
  token: {
    usage: "clank token <create|list|revoke>",
    summary: "Manage scoped automation tokens.",
  },
  domain: {
    usage: "clank domain <add|list|verify|remove>",
    summary: "Manage custom domains and DNS verification.",
  },
  deploy: {
    usage: "clank deploy [directory] [--name <name>] [--slug <slug>] [--org <id>] [--placement <local|provider>] [--dry-run] [--output <file>] [--signing-key <file>] [--builder <id>] [--build-id <id>] [--dependency-version <n>] [--dependency-check <id>] [--json]",
    summary: "Build, package, migrate, and atomically deploy in one command.",
  },
  preview: {
    usage: "clank preview <deploy|list|remove|github> [name] [directory] [--ttl <hours>] [--data <empty|sanitized>] [--fixture <database.sqlite>] [--json]",
    summary: "Deploy isolated previews with empty or policy-sanitized data, manually or through GitHub OIDC.",
  },
  environment: {
    usage: "clank environment <list|bind|unbind|promote|history|recover> [name] [project-or-key] [directory] [--expected-version <n>] [--migration-policy <apply-safe|code-only>] [--from <name>] [--release=<id>] [--digest <sha256>] [--expected-active=<id|none>] [--key <id>] [--attestation <file>] [--confirm <phrase>] [--dependency-version <n>] [--dependency-check <id>] [--json]",
    summary: "Configure independent persistent targets and promote an exact retained upload without rebuilding.",
  },
  "release-window": {
    usage: "clank release-window <list|queue|show|cancel|recover> [id] [directory] [--request <json-file>] [--expected-version <n>] [--confirm <phrase>] [--attestation <json-file>] [--json]",
    summary: "Queue, inspect, cancel or recover an exact scheduled channel promotion.",
  },
  dependency: {
    usage: "clank dependency <get|configure|check|history|activations|recover> [activation-id] [directory] [--config <file>] [--expected-version <n>] [--confirm <phrase>] [--json]",
    summary: "Configure versioned service readiness and inspect or recover gated activations.",
  },
  channel: {
    usage: "clank channel <list|get|pin|history|actions|promote|rollback|retire> [name] [directory] [--expected-version <n>] [--from <environment>] [--release=<id>] [--digest <sha256>] [--to <environment>] [--environment-version <n>] [--expected-active=<id|none>] [--from-version <n>] [--key <id>] [--attestation <file>] [--confirm <phrase>] [--version <n>] [--dependency-version <n>] [--dependency-check <id>] [--json]",
    summary: "Pin immutable channel history and explicitly promote or roll back an exact retained artifact.",
  },
  shadow: {
    usage: "clank shadow status [directory] [--session <id>] [--json]",
    summary: "Read shadow comparison and exact candidate cleanup status without changing a deployment.",
  },
  canary: {
    usage: "clank canary <status|recover> [operation-id] [directory] [--expected-epoch <n>] [--json]",
    summary: "Inspect canary measurements or retry cleanup for an exact provider candidate.",
  },
  status: {
    usage: "clank status",
    summary: "Show the linked project and active release.",
  },
  releases: {
    usage: "clank releases [delete <release-id> --confirm <phrase> [--allow-rollback-loss]]",
    summary: "List releases or remove inactive artifact storage.",
  },
  logs: {
    usage: "clank logs [--limit <count>]",
    summary: "Read bounded application logs.",
  },
  rollback: {
    usage: "clank rollback [--restore-data --confirm <phrase>] [--key <id> --expected-active=<id> --expected-activation <n>] [--dependency-version <n>] [--dependency-check <id>] [--json] -- <release-id>",
    summary: "Health-check and activate an earlier release.",
  },
  backup: {
    usage: "clank backup <create|list|verify|restore>",
    summary: "Create, verify, list, or restore encrypted backups.",
  },
  recovery: {
    usage: "clank recovery <status|checkpoint|restore-plan> [directory] [--key <id>] [--expected-version <n>] [--request <json-file>] [--json]",
    summary: "Inspect retained recovery horizons, request an exact checkpoint, or prepare a browser-approved restore.",
  },
  secrets: {
    usage: "clank secrets <list|set|delete|rotations|stage|validate|activate|rollback>",
    summary: "Manage write-only runtime secrets.",
  },
  migrate: {
    usage: "clank migrate <plan|apply> [directory]",
    summary: "Inspect or apply local SQLite migrations.",
  },
  inspect: {
    usage: "clank inspect <artifact>",
    summary: "Verify and print a deployment artifact manifest.",
  },
  version: {
    usage: "clank version",
    summary: "Print the installed Clank version.",
  },
});
const COMMAND_ALIASES = Object.freeze({
  organization: "org",
  audit: "activity",
});
const VALUE_OPTIONS = Object.freeze({
  create: ["name", "framework", "template"],
  compose: ["request", "proposal", "agent", "review", "approve", "framework", "max-turns", "agent-timeout"],
  plan: ["blueprint", "output", "framework"],
  explain: ["blueprint"],
  generate: ["blueprint", "framework"],
  registry: ["private", "trust", "key", "out", "label", "description", "path-prefix", "framework"],
  login: ["server"],
  logout: ["server"],
  org: ["slug", "role"],
  organization: ["slug", "role"],
  project: ["slug", "org", "placement", "confirm"],
  activity: ["org", "limit", "before"],
  audit: ["org", "limit", "before"],
  usage: ["org", "month"],
  costs: ["month"],
  token: ["permissions", "expires-in", "name"],
  deploy: ["name", "slug", "org", "placement", "output", "signing-key", "builder", "build-id", "dependency-version", "dependency-check"],
  environment: ["expected-version", "migration-policy", "from", "release", "digest", "expected-active", "key", "attestation", "confirm", "dependency-version", "dependency-check"],
  dependency: ["config", "expected-version", "confirm"],
  "release-window": ["request", "expected-version", "confirm", "attestation"],
  shadow: ["session"],
  canary: ["expected-epoch"],
  channel: ["expected-version", "from", "release", "digest", "to", "environment-version", "expected-active", "from-version", "key", "attestation", "confirm", "version", "dependency-version", "dependency-check"],
  preview: [
    "fixture",
    "ttl",
    "data",
    "confirm",
    "project",
    "server",
    "repository-id",
    "deploy-workflow",
    "cleanup-workflow",
    "cleanup-ref",
  ],
  jobs: ["concurrency", "queues", "state", "queue", "limit"],
  journey: ["url", "browser", "cdp", "output", "timeout"],
  releases: ["confirm"],
  logs: ["limit"],
  rollback: ["confirm", "key", "expected-active", "expected-activation", "dependency-version", "dependency-check"],
  backup: ["reason", "confirm"],
  recovery: ["key", "expected-version", "request"],
  secrets: ["from-env"],
});
const BOOLEAN_OPTIONS = Object.freeze({
  help: ["json"],
  templates: ["json"],
  create: ["json"],
  compose: ["json"],
  generate: ["force"],
  registry: ["force", "json"],
  logout: ["local"],
  project: ["acknowledge-data-loss"],
  activity: ["json"],
  audit: ["json"],
  usage: ["json"],
  billing: ["json"],
  costs: ["history", "json"],
  deploy: ["dry-run", "json"],
  environment: ["json"],
  dependency: ["json"],
  "release-window": ["json"],
  shadow: ["json"],
  canary: ["json"],
  channel: ["json"],
  recovery: ["json"],
  preview: [
    "json",
    "acknowledge-data-loss",
    "github",
    "no-workflows",
    "force",
  ],
  releases: ["allow-rollback-loss"],
  rollback: ["restore-data", "json"],
  doctor: ["json"],
  jobs: ["json"],
  journey: ["json", "headed"],
});

export async function run(command, args) {
  const json = flag(args, "json");
  try {
    validateOptions(command, args);
    switch (command) {
      case "help": return help(args);
      case "version": return version();
      case "templates": return templates(args);
      case "create": return await createProject(args);
      case "compose": return await composeCommand(args);
      case "plan": return await blueprintPlan(args);
      case "generate": return await generateProject(args);
      case "registry": return await registryCommand(args);
      case "explain": return await explainBlueprint(args);
      case "doctor": return await doctor(args);
      case "jobs": return await jobsCommand(args);
      case "journey": return await journeyCommand(args);
      case "login": return await login(args);
      case "logout": return await logout(args);
      case "whoami": return await whoami(args);
      case "org":
      case "organization": return await organizationCommand(args);
      case "project": return await projectCommand(args);
      case "activity":
      case "audit": return await activity(args);
      case "usage": return await usageCommand(args);
      case "billing": return await billingCommand(args);
      case "costs": return await costsCommand(args);
      case "token": return await tokenCommand(args);
      case "domain": return await domainCommand(args);
      case "deploy": return await deploy(args);
      case "preview": return await previewCommand(args);
      case "environment": return await environmentCommand(args);
      case "dependency": return await dependencyCommand(args);
      case "release-window": return await releaseWindowCommand(args);
      case "channel": return await channelCommand(args);
      case "shadow": return await shadowCommand(args);
      case "canary": return await canaryCommand(args);
      case "status": return await status(args);
      case "releases": return await releases(args);
      case "logs": return await logs(args);
      case "rollback": return await rollback(args);
      case "backup": return await backupCommand(args);
      case "recovery": return await recoveryCommand(args);
      case "secrets": return await secrets(args);
      case "migrate": return await migrate(args);
      case "inspect": return await inspectArtifact(args);
      default: {
        const suggestion = closestCommand(command);
        throw new CliError(
          `Unknown command: ${command}.${suggestion ? ` Did you mean "clank ${suggestion}"?` : " Run clank help."}`,
          "UNKNOWN_COMMAND",
        );
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json) {
      console.error(JSON.stringify({
        ok: false,
        error: {
          code: error instanceof ApiError || error instanceof CliError || error instanceof ComposeError
            ? error.code
            : "CLANK_ERROR",
          message,
        },
      }));
    } else {
      console.error(`clank: ${message}`);
    }
    process.exitCode = 1;
  }
}

export async function runInteractive(options = {}) {
  const output = options.write ?? ((value) => process.stdout.write(value));
  const execute = options.execute ?? run;
  let terminal;
  let ask = options.ask;
  if (!ask) {
    const { createInterface } = await import("node:readline/promises");
    terminal = createInterface({ input: process.stdin, output: process.stdout });
    ask = (question) => terminal.question(question);
  }

  const choose = async (prompt, entries, fallback = 0) => {
    while (true) {
      const raw = (await ask(prompt)).trim().toLowerCase();
      if (!raw) return entries[fallback];
      const numeric = Number(raw);
      if (Number.isInteger(numeric) && numeric >= 1 && numeric <= entries.length) {
        return entries[numeric - 1];
      }
      const match = entries.find((entry) =>
        entry.id === raw || entry.title.toLowerCase() === raw);
      if (match) return match;
      output(`Choose a number from 1 to ${entries.length}.\n`);
    }
  };

  try {
    output(`\nClank ${packageJson.version}\n`);
    output("Build and deploy a TypeScript app with one package.\n\n");
    const actions = [
      { id: "compose", title: "Build with an agent", summary: "Review an agent-proposed blueprint before any application files change." },
      { id: "create", title: "Create from a starter", summary: "Choose a starter and scaffold a deploy-ready project." },
      { id: "doctor", title: "Check this app", summary: "Validate the current project before deploying." },
      { id: "login", title: "Log in", summary: `Authorize this CLI with ${DEFAULT_PLATFORM_SERVER}.` },
      { id: "deploy", title: "Deploy this app", summary: "Build, migrate, health-check, and activate this project." },
      { id: "help", title: "View every command", summary: "Print the complete CLI reference." },
      { id: "billing", title: "View plan and limits", summary: "Inspect the current account plan and effective capacity." },
    ];
    output("What would you like to do?\n");
    actions.forEach((entry, index) => output(`  ${index + 1}) ${entry.title}\n     ${entry.summary}\n`));
    const action = await choose("\nSelect [1]: ", actions);

    if (action.id === "compose") {
      const request = (await ask("Describe the application you want: ")).trim();
      if (!request) {
        output("An application description is required.\n");
        return;
      }
      let target;
      while (!target) {
        const candidate = (await ask("Project directory [my-clank-app]: ")).trim() || "my-clank-app";
        if (!candidate.startsWith("-") && !candidate.includes("\0")) target = candidate;
        else output("Enter a normal filesystem path that does not start with a dash.\n");
      }
      const sources = [
        { id: "proposal", title: "Blueprint prepared by this agent" },
        { id: "agent", title: "Configured agent executable" },
      ];
      output("\nHow will the proposal be supplied?\n");
      sources.forEach((entry, index) => output(`  ${index + 1}) ${entry.title}\n`));
      const source = await choose("\nSource [1]: ", sources);
      const sourcePath = (await ask(source.id === "proposal"
        ? "Blueprint path [clank.app.ts]: "
        : "Agent executable path: ")).trim() || (source.id === "proposal" ? "clank.app.ts" : "");
      if (!sourcePath) {
        output("An agent executable path is required.\n");
        return;
      }
      terminal?.close();
      terminal = undefined;
      output("\n");
      return await execute("compose", [target, `--request=${request}`, `--${source.id}=${sourcePath}`]);
    }

    if (action.id === "create") {
      output("\nChoose a template:\n");
      PROJECT_TEMPLATES.forEach((entry, index) =>
        output(`  ${index + 1}) ${entry.title}${entry.recommended ? " (recommended)" : ""}\n     ${entry.summary}\n`));
      const template = await choose("\nTemplate [1]: ", PROJECT_TEMPLATES);
      let target;
      while (!target) {
        const candidate = (await ask("Project directory [my-clank-app]: ")).trim() || "my-clank-app";
        if (!candidate.startsWith("-") && !candidate.includes("\0")) {
          target = candidate;
        } else {
          output("Enter a normal filesystem path that does not start with a dash.\n");
        }
      }
      output("\n");
      return await execute("create", [target, `--template=${template.id}`]);
    }

    if (action.id === "deploy") {
      const confirmation = (await ask("Deploy the current directory to Clank? [y/N]: ")).trim().toLowerCase();
      if (confirmation !== "y" && confirmation !== "yes") {
        output("Deployment cancelled.\n");
        return;
      }
      output("\n");
    }
    return await execute(action.id, []);
  } finally {
    terminal?.close();
  }
}

function version() {
  console.log(packageJson.version);
}

function help(args = []) {
  const topic = positionals(args)[0];
  if (topic) {
    const canonical = COMMAND_ALIASES[topic] ?? topic;
    const entry = COMMANDS[canonical];
    if (!entry) {
      const suggestion = closestCommand(topic);
      throw new CliError(
        `Unknown help topic: ${topic}.${suggestion ? ` Did you mean "clank help ${suggestion}"?` : ""}`,
        "UNKNOWN_COMMAND",
      );
    }
    if (flag(args, "json")) {
      console.log(JSON.stringify({
        protocol: "clank-cli-help/1",
        version: packageJson.version,
        command: canonical,
        ...entry,
      }, null, 2));
      return;
    }
    console.log(`${entry.summary}

Usage:
  ${entry.usage}

Run clank help for the complete command list.`);
    return;
  }
  if (flag(args, "json")) {
    console.log(JSON.stringify({
      protocol: "clank-cli-help/1",
      version: packageJson.version,
      commands: Object.entries(COMMANDS).map(([name, entry]) => ({ name, ...entry })),
      aliases: COMMAND_ALIASES,
    }, null, 2));
    return;
  }
  console.log(`Clank ${packageJson.version}

Start:
  clank templates                      List built-in app starters
  clank compose <directory>            Review and apply an agent-proposed app
  clank create <directory>             Create a deploy-ready full-stack app
  clank dev [directory]                Build, run, and live-reload an app
  clank doctor [directory]             Check build and deployment readiness
  clank deploy [directory]             Create, link, and deploy a project
  clank preview deploy <name>          Deploy an isolated expiring environment
  clank preview github configure <owner/repository>
                                        Add secretless GitHub pull-request previews

Build and agents:
  clank compose <directory> --request <text> --proposal <file>
                                        Freeze, review, and approve an agent proposal
  clank dev [directory]                Build, supervise, and live-reload locally
  clank plan [clank.app.ts]            Print a deterministic generated-file plan
  clank explain [clank.app.ts]         Explain an app blueprint in plain language
  clank generate [directory]           Generate from clank.app.ts without executing it
  clank build [src] [dist]             Compile TypeScript and TSX
  clank watch [src] [dist]             Rebuild when source files change
  clank editor [directory]            Start the Clank language server over stdio
  clank jobs worker [directory]        Run durable jobs outside the web process
  clank jobs scheduler [directory]     Run the leased cron scheduler
  clank jobs status                    Show linked-project queue health
  clank jobs list [--state=dead] [--queue=email]
                                        List safe operational job metadata
  clank jobs cancel <job-id>           Request cancellation
  clank jobs retry <job-id>            Retry a dead or cancelled job
  clank journey [journey.json]          Replay semantic acceptance flows in real Chrome
  clank workbench help                  Open policy, revision, schema, parity, release, and provider tools

Platform:
  clank login                          Authorize with https://clank.run
  clank login --server <url>           Use a self-hosted Clank platform
  clank logout [--server <url>]        Revoke and remove the CLI token
  clank whoami                          Show the active platform account
  clank org list                        List organizations and roles
  clank org create <name>               Create an organization
  clank org invite <org> <email>        Create and, when configured, email an invitation
  clank org accept <token>              Accept an invitation
  clank org members <org>               List organization membership
  clank org invitations <org>           List active invitations
  clank org role <org> <user> <role>    Change a member role
  clank org remove <org> <user>         Remove a member and revoke scoped tokens
  clank org revoke-invite <org> <id>    Revoke an active invitation
  clank project create <name>          Create and link a local project
  clank project create <name> --placement=provider
                                        Create on configured provider capacity
  clank project list                   List projects
  clank project link <project-id>      Link this directory
  clank project delete [project-id] --confirm="delete-site <slug>" --acknowledge-data-loss
  clank activity [--org=<id>] [--limit=100] [--before=<cursor>] [--json]
  clank usage [directory] [--org=<id>] [--month=YYYY-MM] [--json]
  clank billing [--json]               Show the account plan and effective limits
  clank token create                    Create a scoped token for the linked project
  clank token list                      List active CLI and project tokens
  clank token revoke <token-id>         Revoke a token
  clank domain add <hostname>           Begin DNS ownership verification
  clank domain list                     List custom domains
  clank domain verify <domain-id>       Verify the published TXT record
  clank domain remove <domain-id>       Remove a custom domain
  clank shadow status [directory] [--session <id>] [--json]
                                      Read shadow observations; never start or stop
  clank canary status [directory]      Inspect measured stages and candidate cleanup
  clank canary recover <operation-id> --expected-epoch <n>
  clank status                         Show the linked project and active release
  clank releases                       List release history
  clank releases delete <release-id> --confirm="delete-release <slug> <id>"
  clank logs [--limit=200]             Read application logs
  clank rollback <release-id>          Roll back code after a health check
  clank rollback <id> --restore-data --confirm="restore <slug>"
  clank backup create [--reason <text>]
  clank backup list
  clank backup verify <backup-id>
  clank backup restore <backup-id> --confirm="restore-backup <slug> <id>"
  clank recovery status [directory] --json
  clank recovery checkpoint [directory] --key <id> --expected-version <n>
  clank recovery restore-plan [directory] --request <json-file> --json
  clank secrets list
  clank secrets set NAME               Read a secret value from stdin
  clank secrets rotations              Inspect versions and running consumers
  clank secrets stage NAME             Stage a value from stdin
  clank secrets validate <rotation-id>  Validate the candidate
  clank secrets activate <rotation-id>  Activate for the next launch
  clank secrets rollback <rotation-id>  Restore the previous secret
  clank secrets delete NAME
  clank migrate plan [directory]       Inspect local SQLite migration state
  clank migrate apply [directory]      Apply local migrations
  clank registry <keygen|sign|verify|catalog|install>
                                        Sign, verify, and install blueprint packages
  clank costs [directory]              Inspect usage and projected monthly costs
  clank environment <list|create|promote>
                                        Manage staged project environments
  clank release-window <list|create|delete>
                                        Manage scheduled deployment windows
  clank dependency <get|check>         Inspect and evaluate deployment dependencies
  clank channel <status|set|promote>   Manage release channels
  clank inspect <artifact>             Verify and print an artifact manifest

Run clank help <command> or clank <command> --help for focused usage.
Use clank help --json and clank doctor --json for agent-readable output.

Deployment configuration is explicit in clank.deploy.json. No server-side
package hooks are run, and no secrets are read from the project directory.`);
}

function templates(args) {
  if (positionals(args).length > 0) {
    throw new CliError(
      "clank templates does not accept positional arguments.",
      "TOO_MANY_ARGUMENTS",
    );
  }
  const catalog = {
    protocol: "clank-template-catalog/1",
    version: packageJson.version,
    defaultTemplate: PROJECT_TEMPLATES.find((entry) => entry.recommended)?.id
      ?? PROJECT_TEMPLATES[0]?.id
      ?? null,
    templates: PROJECT_TEMPLATES.map((entry) => ({ ...entry })),
  };
  if (flag(args, "json")) {
    console.log(JSON.stringify(catalog, null, 2));
    return;
  }
  console.log(`Clank ${packageJson.version} built-in templates`);
  for (const template of catalog.templates) {
    console.log(
      `\n${template.id}${template.recommended ? " (recommended)" : ""}\n`
      + `  ${template.title} — ${template.summary}\n`
      + `  Includes: ${template.features.join(", ")}\n`
      + `  Create: clank create my-app --template=${template.id}`,
    );
  }
  console.log("\nUse clank templates --json for the stable agent-readable catalog.");
}

async function composeCommand(args) {
  const values = positionals(args);
  if (values.length > 1) {
    throw new CliError(
      "clank compose accepts at most one project directory.",
      "TOO_MANY_ARGUMENTS",
    );
  }
  const proposalPath = option(args, "proposal");
  const agentPath = option(args, "agent");
  if (proposalPath && agentPath) {
    throw new CliError(
      "Choose either --proposal or --agent, not both.",
      "COMPOSE_OPTION_CONFLICT",
    );
  }
  const json = flag(args, "json");
  const interactive = !json && process.stdin.isTTY === true && process.stdout.isTTY === true;
  let terminal;
  let askQuestion;
  if (interactive) {
    const { createInterface } = await import("node:readline/promises");
    terminal = createInterface({ input: process.stdin, output: process.stdout });
    askQuestion = (prompt) => terminal.question(prompt);
  }
  try {
    return await composeApp({
      target: values[0] ?? ".",
      request: option(args, "request"),
      proposalPath,
      agentPath,
      reviewId: option(args, "review"),
      approvalDigest: option(args, "approve"),
      generation: generationOptions(args),
      frameworkVersion: packageJson.version,
      maxTurns: positiveIntegerOption(args, "max-turns", 4, 10),
      agentTimeoutSeconds: positiveIntegerOption(args, "agent-timeout", 120, 600),
      json,
      interactive,
      ask: askQuestion,
    });
  } finally {
    terminal?.close();
  }
}

async function blueprintPlan(args) {
  const path = await blueprintPath(positionals(args)[0] ?? option(args, "blueprint"));
  const blueprint = parseAppBlueprint(await readFile(path, "utf8"), path);
  const plan = await createAppPlan(blueprint, generationOptions(args));
  const output = `${JSON.stringify(plan, null, 2)}\n`;
  const outputPath = option(args, "output");
  if (outputPath) {
    const target = resolve(outputPath);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, output, { mode: 0o600 });
    console.log(target);
  } else {
    process.stdout.write(output);
  }
}

async function explainBlueprint(args) {
  const path = await blueprintPath(positionals(args)[0] ?? option(args, "blueprint"));
  const blueprint = parseAppBlueprint(await readFile(path, "utf8"), path);
  process.stdout.write(explainApp(blueprint));
}

async function generateProject(args) {
  const target = resolve(positionals(args)[0] ?? ".");
  const path = await blueprintPath(option(args, "blueprint"));
  const blueprint = parseAppBlueprint(await readFile(path, "utf8"), path);
  const result = await writeBlueprintProject(blueprint, target, generationOptions(args), {
    force: flag(args, "force"),
    preserveBlueprintPath: path,
  });
  printGeneratedProject(blueprint, target, result);
}

async function writeBlueprintProject(blueprint, target, generation, options = {}) {
  const files = generateAppFiles(blueprint, generation);
  let created = 0;
  let unchanged = 0;
  let targetMetadata;
  try { targetMetadata = await lstat(target); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (targetMetadata && (targetMetadata.isSymbolicLink() || !targetMetadata.isDirectory())) {
    throw new CliError(`Generated target must be a real directory: ${target}`);
  }
  await mkdir(target, { recursive: true });
  targetMetadata = await lstat(target);
  if (targetMetadata.isSymbolicLink() || !targetMetadata.isDirectory()) {
    throw new CliError(`Generated target must be a real directory: ${target}`);
  }
  const baseline = await readGeneratedBaseline(target);
  const writes = [];
  const baselineFiles = [];
  for (const file of files) {
    const destination = resolve(target, file.path);
    if (!inside(target, destination)) throw new CliError(`Generated path escaped the target: ${file.path}`);
    // Check every ancestor before reading, including parent links beneath target.
    const segments = relative(target, destination).split(/[\\/]/u);
    let parent = target;
    for (const segment of segments.slice(0, -1)) {
      parent = join(parent, segment);
      let metadata;
      try { metadata = await lstat(parent); } catch (error) { if (error.code !== "ENOENT") throw error; }
      if (metadata && (!metadata.isDirectory() || metadata.isSymbolicLink())) throw new CliError(`Unsafe generated parent: ${parent}`);
    }
    let existing;
    try {
      const metadata = await lstat(destination);
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 8 * 1024 * 1024) throw new CliError(`Unsafe or oversized generated destination: ${destination}`);
      existing = await readFile(destination, "utf8");
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    const isSourceBlueprint = options.preserveBlueprintPath !== undefined && resolve(options.preserveBlueprintPath) === destination;
    const merged = isSourceBlueprint && existing !== undefined && !options.force
      ? { contents: existing, conflict: false }
      : options.force && !file.path.startsWith("migrations/")
        ? { contents: file.contents, conflict: false }
        : mergeGeneratedDestination(file.path, baseline[file.path], existing, file.contents);
    baselineFiles.push(file.path.startsWith("migrations/") && merged.contents !== undefined ? { ...file, contents: merged.contents } : file);
    if (merged.conflict) throw new CliError(`Refusing to overwrite ${destination}: regeneration conflict. Preserve your changes, resolve the conflict, then generate again.`);
    if (merged.deleted || merged.contents === existing) { unchanged++; continue; }
    writes.push({ path: file.path, contents: Buffer.from(merged.contents), mode: file.mode ?? 0o600, expectedSha256: existing === undefined ? null : createHash("sha256").update(existing).digest("hex") });
    created++;
  }
  const plan = await createAppPlan(blueprint, generation);
  writes.push({ path: ".clank/plan.json", contents: Buffer.from(`${JSON.stringify(plan, null, 2)}\n`), mode: 0o600 });
  writes.push({ path: GENERATED_BASELINE_PATH, contents: Buffer.from(generatedBaseline(baselineFiles)), mode: 0o600 });
  await transactionalWrite(target, writes);
  return { created, unchanged, plan };
}

function printGeneratedProject(blueprint, target, result) {
  console.log(`Generated ${blueprint.name}: ${result.created} files written, ${result.unchanged} unchanged.`);
  console.log(`Plan ${result.plan.digest}`);
  console.log(`Next: cd ${target} && npm install && npm run dev`);
  console.log("Test: npm test");
  console.log("Check: npm run doctor");
}

async function registryCommand(args) {
  const values = positionals(args);
  const subcommand = values.shift();
  const json = flag(args, "json");
  const force = flag(args, "force");
  if (subcommand === "keygen") {
    const role = values.shift();
    const scope = values.shift();
    if ((role !== "publisher" && role !== "registry") || !scope || values.length) {
      throw new CliError("Usage: clank registry keygen <publisher namespace|registry https-origin> [--private <file>] [--trust <file>] [--label <text>] [--force] [--json]");
    }
    const label = option(args, "label") ?? `${role} ${scope}`;
    const pair = await generateBlueprintSigningKey(label, {
      scope: role === "publisher"
        ? { role, namespaces: [scope] }
        : { role, registries: [scope] },
    });
    const privatePath = resolve(option(args, "private") ?? `clank-blueprint-${role}.private.json`);
    const trustPath = resolve(option(args, "trust") ?? "clank-blueprint.trust.json");
    await writeCliJson(privatePath, pair.privateKey, { force, privateFile: true });
    let trust;
    try {
      const current = await readBoundedJsonFile(trustPath, "Blueprint trust policy");
      trust = createBlueprintTrustPolicy({
        keys: [...current.keys, pair.trustKey],
        revokedKeyIds: current.revokedKeyIds,
        revokedReleaseDigests: current.revokedReleaseDigests,
        minimumCatalogSequences: current.minimumCatalogSequences,
      });
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      trust = createBlueprintTrustPolicy({ keys: [pair.trustKey] });
    }
    await writeCliJson(trustPath, trust, { force: true, privateFile: false });
    const output = {
      protocol: "clank-registry-result/1",
      operation: "keygen",
      keyId: pair.privateKey.keyId,
      role,
      privatePath,
      trustPath,
    };
    if (json) console.log(JSON.stringify(output, null, 2));
    else console.log(`Created ${role} key ${pair.privateKey.keyId}\nPrivate: ${privatePath}\nTrust: ${trustPath}`);
    return;
  }

  if (subcommand === "sign") {
    const blueprintFile = values.shift();
    const identity = values.shift();
    if (!blueprintFile || !identity || values.length) {
      throw new CliError("Usage: clank registry sign <clank.app.ts> <owner/name@version> --key <private-key.json> [--out <release.json>] [--description <text>] [--force] [--json]");
    }
    const { name, version } = registryIdentity(identity);
    const keyPath = requiredPathOption(args, "key");
    const sourcePath = resolve(blueprintFile);
    const source = await readBoundedTextFile(sourcePath, "Blueprint", MAX_LOCAL_CONFIG_BYTES);
    const key = await readBoundedJsonFile(keyPath, "Blueprint private key");
    const release = await signBlueprintRelease(parseAppBlueprint(source, sourcePath), {
      name,
      version,
      description: option(args, "description"),
      key,
    });
    const outputPath = resolve(option(args, "out") ?? `${name.replace("/", "-")}-${version}.release.json`);
    await writeCliJson(outputPath, release, { force, privateFile: false });
    const output = { protocol: "clank-registry-result/1", operation: "sign", name, version, digest: release.digest, outputPath };
    if (json) console.log(JSON.stringify(output, null, 2));
    else console.log(`Signed ${name}@${version}\nDigest ${release.digest}\nRelease: ${outputPath}`);
    return;
  }

  if (subcommand === "verify") {
    const releaseFile = values.shift();
    if (!releaseFile || values.length) throw new CliError("Usage: clank registry verify <release.json> --trust <trust.json> [--json]");
    const trust = await readBoundedJsonFile(requiredPathOption(args, "trust"), "Blueprint trust policy");
    const release = await readBoundedJsonFile(resolve(releaseFile), "Blueprint release", 2 * 1024 * 1024);
    const verified = await verifyBlueprintRelease(release, trust);
    const output = {
      protocol: "clank-registry-result/1",
      operation: "verify",
      valid: true,
      name: verified.release.name,
      version: verified.release.version,
      digest: verified.release.digest,
      publisherKeyId: verified.publisher.keyId,
    };
    if (json) console.log(JSON.stringify(output, null, 2));
    else console.log(`Verified ${output.name}@${output.version}\nDigest ${output.digest}\nPublisher ${output.publisherKeyId}`);
    return;
  }

  if (subcommand === "catalog") {
    const registry = values.shift();
    const rawSequence = values.shift();
    if (!registry || !rawSequence || !values.length) {
      throw new CliError("Usage: clank registry catalog <https-origin> <sequence> <release.json...> --key <registry-key.json> --trust <trust.json> [--path-prefix <path>] [--out <catalog.json>] [--force] [--json]");
    }
    const sequence = Number(rawSequence);
    if (!Number.isSafeInteger(sequence) || sequence < 1) throw new CliError("Catalog sequence must be a positive integer.");
    const trust = await readBoundedJsonFile(requiredPathOption(args, "trust"), "Blueprint trust policy");
    const key = await readBoundedJsonFile(requiredPathOption(args, "key"), "Blueprint registry private key");
    const prefix = registryPathPrefix(option(args, "path-prefix") ?? "releases");
    const entries = [];
    for (const releaseFile of values) {
      const value = await readBoundedJsonFile(resolve(releaseFile), "Blueprint release", 2 * 1024 * 1024);
      const verified = await verifyBlueprintRelease(value, trust);
      entries.push({
        name: verified.release.name,
        version: verified.release.version,
        description: verified.release.description,
        releaseDigest: verified.release.digest,
        publisherKeyId: verified.release.publisherKeyId,
        path: `${prefix}/${verified.release.name}/${verified.release.version}.json`,
      });
    }
    const catalog = await signBlueprintCatalog({ registry, sequence, releases: entries, key });
    const outputPath = resolve(option(args, "out") ?? "catalog.json");
    await writeCliJson(outputPath, catalog, { force, privateFile: false });
    const output = { protocol: "clank-registry-result/1", operation: "catalog", sequence, digest: catalog.digest, releases: catalog.releases.length, outputPath };
    if (json) console.log(JSON.stringify(output, null, 2));
    else console.log(`Signed catalog sequence ${sequence} with ${output.releases} releases\nDigest ${catalog.digest}\nCatalog: ${outputPath}`);
    return;
  }

  if (subcommand === "install") {
    const catalogUrl = values.shift();
    const identity = values.shift();
    const target = resolve(values.shift() ?? ".");
    if (!catalogUrl || !identity || values.length) {
      throw new CliError("Usage: clank registry install <catalog-url> <owner/name@version> [directory] --trust <trust.json> [--framework <version|local|spec>] [--force] [--json]");
    }
    const trust = await readBoundedJsonFile(requiredPathOption(args, "trust"), "Blueprint trust policy");
    const requested = registryIdentity(identity);
    const catalog = await fetchBlueprintCatalog(catalogUrl, trust);
    const verified = await resolveBlueprintRelease(catalog, requested, trust);
    const result = await writeBlueprintProject(verified.blueprint, target, generationOptions(args), { force });
    const output = {
      protocol: "clank-registry-result/1",
      operation: "install",
      name: verified.release.name,
      version: verified.release.version,
      releaseDigest: verified.release.digest,
      planDigest: result.plan.digest,
      publisherKeyId: verified.publisher.keyId,
      target,
      created: result.created,
      unchanged: result.unchanged,
    };
    if (json) console.log(JSON.stringify(output, null, 2));
    else {
      console.log(`Verified ${output.name}@${output.version} from ${catalog.catalog.registry}`);
      console.log(`Release ${output.releaseDigest}\nPublisher ${output.publisherKeyId}`);
      printGeneratedProject(verified.blueprint, target, result);
    }
    return;
  }

  throw new CliError("Usage: clank registry <keygen|sign|verify|catalog|install>");
}

async function blueprintPath(value) {
  if (value) return resolve(value);
  for (const name of ["clank.app.ts", "clank.app.json"]) {
    const path = resolve(name);
    try {
      await stat(path);
      return path;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  throw new CliError("No app blueprint found. Create clank.app.ts or pass --blueprint <path>.");
}

async function createProject(args) {
  const positional = positionals(args);
  if (positional.length > 1) {
    throw new CliError(
      "clank create accepts exactly one project directory.",
      "TOO_MANY_ARGUMENTS",
    );
  }
  const target = resolve(positional[0] ?? ".");
  const requestedName = option(args, "name");
  const title = displayName(requestedName ?? basename(target), requestedName !== undefined);
  const dependency = frameworkDependency(args);
  const template = option(args, "template") ?? "auth-todo";
  const templateDefinition = PROJECT_TEMPLATES.find((entry) =>
    entry.id === template);
  if (!templateDefinition) {
    throw new CliError(
      `Unknown template: ${template}. Choose ${PROJECT_TEMPLATES.map((entry) => entry.id).join(" or ")}.`,
      "UNKNOWN_TEMPLATE",
    );
  }
  let targetStats;
  try {
    targetStats = await lstat(target);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (targetStats && (targetStats.isSymbolicLink() || !targetStats.isDirectory())) {
    throw new CliError(
      `Target must be a real directory, not a file or symbolic link: ${target}`,
      "UNSAFE_TARGET",
    );
  }
  await mkdir(target, { recursive: true });
  targetStats = await lstat(target);
  if (targetStats.isSymbolicLink() || !targetStats.isDirectory()) {
    throw new CliError(
      `Target must be a real directory, not a file or symbolic link: ${target}`,
      "UNSAFE_TARGET",
    );
  }
  const entries = await readdir(target);
  if (entries.length) {
    throw new CliError(
      `Target directory is not empty: ${target}`,
      "TARGET_NOT_EMPTY",
    );
  }
  await cp(join(packageRoot, "templates", template), target, { recursive: true });
  await rename(join(target, "gitignore.txt"), join(target, ".gitignore"));
  await replaceInFile(join(target, "package.json"), "__PROJECT_NAME__", packageName(title));
  await replaceInFile(
    join(target, "package.json"),
    '"__CLANK_DEPENDENCY__"',
    JSON.stringify(dependency),
  );
  await replaceInFile(
    join(target, "src", "server.tsx"),
    "__PROJECT_TITLE_JSON__",
    JSON.stringify(title),
  );
  await replaceInFile(
    join(target, "src", "view.tsx"),
    "__PROJECT_TITLE_JSON__",
    JSON.stringify(title),
  );
  await replaceInFile(
    join(target, "README.md"),
    "__PROJECT_TITLE__",
    markdownText(title),
  );
  const result = {
    protocol: "clank-create-result/1",
    ok: true,
    project: {
      name: title,
      packageName: packageName(title),
      directory: target,
      frameworkDependency: dependency,
    },
    template: { ...templateDefinition },
    files: await scaffoldFiles(target),
    commands: {
      install: "npm install",
      dev: "npm run dev",
      test: "npm test",
      doctor: "npm run doctor",
      login: "clank login",
      deploy: "npm run deploy",
    },
  };
  if (flag(args, "json")) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`Created ${title} in ${target}`);
  console.log(`Next: cd ${positional[0] ?? "."} && npm install && npm run dev`);
  console.log("Test: npm test");
  console.log("Check: npm run doctor");
  console.log("Deploy: clank login && npm run deploy");
}

async function doctor(args) {
  const root = resolve(positionals(args)[0] ?? ".");
  const checks = [];
  const check = (id, status, message, fix) => {
    checks.push({ id, status, message, ...(fix ? { fix } : {}) });
  };

  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  if (major < 27 && (major > 22 || (major === 22 && minor >= 16))) {
    check("node", "pass", `Node ${process.versions.node} satisfies >=22.16 <27.`);
  } else {
    check("node", "fail", `Node ${process.versions.node} is outside the supported compiler range.`, "Install Node 22.16+, Node 24 LTS, or Node 26.");
  }

  let config;
  try {
    config = await readDeploymentConfig(root);
    check("config", "pass", "clank.deploy.json is valid.");
  } catch (error) {
    const missing = error?.code === "ENOENT";
    check(
      "config",
      "fail",
      missing ? "clank.deploy.json was not found." : `Deployment config is invalid: ${errorMessage(error)}`,
      missing ? "Run clank create or add clank.deploy.json." : "Fix the deployment config before deploying.",
    );
  }

  if (config) {
    try {
      const entry = await lstat(resolve(root, config.entry));
      if (!entry.isFile() || entry.isSymbolicLink()) {
        throw new Error("the configured entry is not a real regular file");
      }
      check("build", "pass", `${config.entry} is built.`);
    } catch (error) {
      if (config.build) {
        check(
          "build",
          "warn",
          `${config.entry} is not built yet; deploy will run ${formatCommand(config.build.command)}.`,
          "Run npm run build for a local compile check.",
        );
      } else {
        check(
          "build",
          "fail",
          `${config.entry} is unavailable and no build command is configured.`,
          "Build the entry or add build.command to clank.deploy.json.",
        );
      }
    }
    if (config.jobs) {
      try {
        const jobsEntry = await lstat(resolve(root, config.jobs.entry));
        if (!jobsEntry.isFile() || jobsEntry.isSymbolicLink()) {
          throw new Error("the configured jobs entry is not a real regular file");
        }
        check(
          "jobs",
          "pass",
          `${config.jobs.entry} is built for ${config.jobs.workers} worker process`
            + `${config.jobs.workers === 1 ? "" : "es"}`
            + `${config.jobs.scheduler ? " and one scheduler" : ""}.`,
        );
      } catch {
        check(
          "jobs",
          config.build ? "warn" : "fail",
          `${config.jobs.entry} is not built yet.`,
          config.build
            ? "Deploy or run npm run build before starting a local worker."
            : "Build jobs.entry or add build.command to clank.deploy.json.",
        );
      }
    }

    try {
      const migrations = await loadMigrations(resolve(root, config.database.migrations));
      check(
        "migrations",
        migrations.length ? "pass" : "warn",
        `${migrations.length} immutable SQL migration${migrations.length === 1 ? "" : "s"} validated.`,
        migrations.length ? undefined : "Add an ordered migration such as migrations/0001_initial.sql.",
      );
    } catch (error) {
      check("migrations", "fail", `Migrations are invalid: ${errorMessage(error)}`, "Fix migration names or SQL history.");
    }
  }

  try {
    const packageValue = await readLocalJson(join(root, "package.json"));
    const scripts = plainRecord(packageValue.scripts) ? packageValue.scripts : {};
    if (typeof scripts.build === "string" && typeof scripts.dev === "string") {
      check("scripts", "pass", "package.json exposes build and dev commands.");
    } else {
      check("scripts", "warn", "package.json does not expose both build and dev commands.", "Add build and dev scripts.");
    }
  } catch (error) {
    check(
      "scripts",
      error?.code === "ENOENT" ? "warn" : "fail",
      error?.code === "ENOENT" ? "package.json was not found." : "package.json is invalid.",
      "Add a valid package.json with build and dev scripts.",
    );
  }

  let profile;
  try {
    profile = await activeProfile();
    if (!profile) {
      check("login", "warn", "The CLI is not logged in.", "Run clank login.");
    } else if (profile.expiresAt <= Date.now()) {
      check("login", "warn", `The CLI token for ${profile.server} has expired.`, "Run clank login again.");
    } else {
      check("login", "pass", `CLI credentials for ${profile.server} are available.`);
    }
  } catch (error) {
    check("login", "fail", errorMessage(error), "Repair or remove the invalid CLI configuration.");
  }

  try {
    const link = await readLink(root);
    if (!link) {
      check("project", "warn", "This directory is not linked; the first deploy will create a project.");
    } else if (profile && link.server !== profile.server) {
      check(
        "project",
        "fail",
        `The project is linked to ${link.server}, but the active login is for ${profile.server}.`,
        "Log in to the linked platform or explicitly relink the project.",
      );
    } else {
      check("project", "pass", `Project ${link.projectId} is linked to ${link.server}.`);
    }
  } catch (error) {
    check("project", "fail", errorMessage(error), "Repair or remove .clank/project.json.");
  }

  const summary = {
    pass: checks.filter((entry) => entry.status === "pass").length,
    warn: checks.filter((entry) => entry.status === "warn").length,
    fail: checks.filter((entry) => entry.status === "fail").length,
  };
  const report = {
    protocol: "clank-doctor/1",
    ok: summary.fail === 0,
    root,
    summary,
    checks,
  };
  if (flag(args, "json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Clank doctor · ${root}`);
    for (const entry of checks) {
      const marker = entry.status === "pass" ? "✓" : entry.status === "warn" ? "!" : "✗";
      console.log(`${marker} ${entry.id.padEnd(10)} ${entry.message}`);
      if (entry.fix) console.log(`  Next: ${entry.fix}`);
    }
    console.log(`${summary.pass} passed, ${summary.warn} warnings, ${summary.fail} failed.`);
  }
  if (!report.ok) process.exitCode = 1;
}

async function journeyCommand(args) {
  const { runJourneyCommand } = await import("./cli-journey.mjs");
  return await runJourneyCommand(args);
}

async function jobsCommand(args) {
  const [role, directory = ".", ...extra] = positionals(args);
  if (["status", "list", "cancel", "retry"].includes(role)) {
    return platformJobsCommand(role, positionals(args).slice(1), args);
  }
  if (role !== "worker" && role !== "scheduler") {
    throw new CliError("Usage: clank jobs <worker|scheduler|status|list|cancel|retry>");
  }
  if (
    option(args, "state") !== undefined
    || option(args, "queue") !== undefined
    || option(args, "limit") !== undefined
    || flag(args, "json")
  ) {
    throw new CliError("--state, --queue, --limit, and --json apply only to hosted job operations.");
  }
  if (extra.length > 0) {
    throw new CliError("clank jobs accepts at most a role and directory.");
  }
  if (role === "scheduler" && (option(args, "concurrency") || option(args, "queues"))) {
    throw new CliError("--concurrency and --queues apply only to clank jobs worker.");
  }
  const root = resolve(directory);
  const config = await readDeploymentConfig(root);
  if (!config.jobs) {
    throw new CliError("clank.deploy.json does not define jobs.entry.");
  }
  if (config.build) await runBuild(config.build.command, root);
  const entry = resolve(root, config.jobs.entry);
  if (!inside(root, entry)) throw new CliError("jobs.entry escapes the project directory.");
  const entryStats = await lstat(entry).catch((error) => {
    if (error?.code === "ENOENT") {
      throw new CliError(`${config.jobs.entry} is not built. Run clank build or configure build.command.`);
    }
    throw error;
  });
  if (!entryStats.isFile() || entryStats.isSymbolicLink()) {
    throw new CliError("jobs.entry must be a regular file, not a symbolic link.");
  }
  const concurrency = role === "worker"
    ? positiveIntegerOption(args, "concurrency", config.jobs.concurrency, 64)
    : 1;
  const queueValue = role === "worker" ? option(args, "queues") : undefined;
  const queues = queueValue === undefined ? config.jobs.queues.join(",") : queueValue;
  if (queues.includes("\0") || queues.length > 8_256) {
    throw new CliError("--queues must be a comma-separated list no longer than 8 KiB.");
  }
  console.log(
    role === "worker"
      ? `Starting worker · concurrency ${concurrency}${queues ? ` · queues ${queues}` : " · all queues"}`
      : "Starting cron scheduler",
  );
  const signal = await new Promise((resolvePromise, reject) => {
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", entry],
      {
        cwd: root,
        stdio: "inherit",
        shell: false,
        env: {
          ...process.env,
          CLANK_PROCESS_ROLE: role,
          ...(role === "worker"
            ? {
                CLANK_WORKER_CONCURRENCY: String(concurrency),
                CLANK_WORKER_QUEUES: queues,
              }
            : {}),
        },
      },
    );
    child.once("error", reject);
    child.once("exit", (code, exitSignal) => {
      if (code === 0) resolvePromise(null);
      else reject(new CliError(`${role} exited with ${code ?? exitSignal}.`));
    });
  });
  return signal;
}

async function platformJobsCommand(command, values, args) {
  const { profile, link } = await linkedContext(process.cwd());
  const base = `/api/projects/${encodeURIComponent(link.projectId)}/jobs`;
  if (command === "status" || command === "list") {
    if (values.length > 0) {
      throw new CliError(
        `Usage: clank jobs ${command}`
        + (command === "list" ? " [--state <state>] [--queue <name>] [--limit <count>]" : ""),
      );
    }
    const state = option(args, "state");
    const validStates = ["queued", "running", "retry", "succeeded", "dead", "cancelled"];
    if (state !== undefined && !validStates.includes(state)) {
      throw new CliError(`--state must be one of ${validStates.join(", ")}.`);
    }
    if (command === "status" && state !== undefined) {
      throw new CliError("--state applies only to clank jobs list.");
    }
    const queue = option(args, "queue");
    if (
      queue !== undefined
      && (
        queue.length < 1
        || queue.length > 128
        || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(queue)
      )
    ) {
      throw new CliError("--queue must be a portable queue name no longer than 128 characters.");
    }
    if (command === "status" && queue !== undefined) {
      throw new CliError("--queue applies only to clank jobs list.");
    }
    if (command === "status" && option(args, "limit") !== undefined) {
      throw new CliError("--limit applies only to clank jobs list.");
    }
    const limit = positiveIntegerOption(args, "limit", command === "status" ? 1 : 100, 100);
    const search = new URLSearchParams({ limit: String(limit) });
    if (state) search.set("state", state);
    if (queue) search.set("queue", queue);
    const payload = await platformRequest(profile.server, `${base}?${search}`, {
      token: profile.token,
    });
    if (flag(args, "json")) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    if (command === "status") {
      console.log(`Job health: ${payload.health}`);
      console.log(`Compatibility: ${payload.compatibility}`);
      console.log(`Queued: ${payload.stats.queued} · retrying: ${payload.stats.retry} · running: ${payload.stats.running}`);
      console.log(`Dead: ${payload.stats.dead} · overdue: ${payload.stats.overdue} · expired leases: ${payload.stats.expiredLeases}`);
      console.log(`Schedules: ${payload.scheduleCount} · errors recorded: ${payload.stats.scheduleErrors}`);
      return;
    }
    if (payload.compatibility !== "ready") {
      console.log(
        payload.compatibility === "not_deployed"
          ? "Jobs are unavailable until the first deployment."
          : payload.compatibility === "not_configured"
            ? "This deployment has not configured durable jobs."
            : "Redeploy with the current Clank framework before inspecting jobs.",
      );
      return;
    }
    if (!payload.jobs.length) {
      console.log(state ? `No ${state} jobs.` : "No retained jobs.");
      return;
    }
    for (const job of payload.jobs) {
      const timing = job.completedAt ?? job.runAt;
      console.log(
        `${job.id}  ${job.state.padEnd(9)}  ${job.queue.padEnd(12)}  `
        + `${String(job.attempt).padStart(2)}/${job.maxAttempts}  `
        + `${new Date(timing).toISOString()}  ${job.name}`,
      );
    }
    console.log("Payloads, results, error text, and identities are intentionally hidden.");
    return;
  }
  if (
    option(args, "state") !== undefined
    || option(args, "queue") !== undefined
    || option(args, "limit") !== undefined
  ) {
    throw new CliError("--state, --queue, and --limit apply only to clank jobs list.");
  }
  if (values.length !== 1) throw new CliError(`Usage: clank jobs ${command} <job-id>`);
  const id = values[0];
  if (!/^job_[a-f0-9]{32}$/u.test(id)) throw new CliError("Job ID is invalid.");
  const payload = await platformRequest(
    profile.server,
    `${base}/${encodeURIComponent(id)}/${command}`,
    {
      method: "POST",
      token: profile.token,
      body: {},
    },
  );
  if (flag(args, "json")) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(command === "cancel"
      ? `Cancellation requested for ${id}. Current state: ${payload.job.state}.`
      : `Queued ${id} for retry.`);
  }
}

async function login(args) {
  const server = normalizeServer(
    option(args, "server") ?? (await activeProfile())?.server ?? DEFAULT_PLATFORM_SERVER,
  );
  const started = await platformRequest(server, "/api/device/start", {
    method: "POST",
    body: { clientName: `${hostname()} · ${operatingSystem()} CLI` },
    authenticate: false,
  });
  console.log(`Open ${started.verificationUri}`);
  console.log(`Enter code: ${started.userCode}`);
  const deadline = Date.now() + started.expiresIn * 1000;
  let interval = Math.max(3, Number(started.interval) || 3);
  while (Date.now() < deadline) {
    await delay(interval * 1000);
    try {
      const token = await platformRequest(server, "/api/device/token", {
        method: "POST",
        body: { deviceCode: started.deviceCode },
        authenticate: false,
      });
      await saveProfile(server, token.accessToken, token.expiresAt);
      console.log(`Authenticated with ${server}`);
      return;
    } catch (error) {
      if (error instanceof ApiError && error.code === "AUTHORIZATION_PENDING") continue;
      if (error instanceof ApiError && error.code === "SLOW_DOWN") {
        interval = Math.max(interval + 2, Number(error.retryAfter) || 5);
        continue;
      }
      throw error;
    }
  }
  throw new CliError("Device authorization expired.");
}

async function logout(args) {
  const config = await readCliConfig();
  const server = normalizeServer(option(args, "server") ?? config.current);
  if (!server || !config.profiles[server]) {
    console.log("No active login.");
    return;
  }
  if (!flag(args, "local")) {
    try {
      await platformRequest(server, "/api/tokens/current", {
        method: "DELETE",
        token: config.profiles[server].token,
      });
    } catch (error) {
      throw new CliError(`Token was not removed locally because server revocation failed: ${error.message}`);
    }
  }
  delete config.profiles[server];
  if (config.current === server) config.current = Object.keys(config.profiles)[0] ?? null;
  await writeCliConfig(config);
  console.log(`Removed local credentials for ${server}`);
}

async function whoami() {
  const profile = await requireProfile();
  const payload = await platformRequest(profile.server, "/api/account", { token: profile.token });
  console.log(`${payload.account.email} (${payload.account.id})`);
  console.log(profile.server);
}

async function organizationCommand(args) {
  const subcommand = args.shift();
  const profile = await requireProfile();
  if (subcommand === "list") {
    const payload = await platformRequest(profile.server, "/api/organizations", { token: profile.token });
    if (!payload.organizations.length) return console.log("No organizations.");
    for (const organization of payload.organizations) {
      console.log(`${organization.id}  ${organization.slug}  ${organization.role}`);
    }
    return;
  }
  if (subcommand === "create") {
    const name = positionals(args)[0];
    if (!name) throw new CliError("Usage: clank org create <name> [--slug <slug>]");
    const payload = await platformRequest(profile.server, "/api/organizations", {
      method: "POST",
      token: profile.token,
      body: { name, ...(option(args, "slug") ? { slug: option(args, "slug") } : {}) },
    });
    console.log(`Created ${payload.organization.slug} (${payload.organization.id})`);
    return;
  }
  if (subcommand === "invite") {
    const [organizationId, email] = positionals(args);
    if (!organizationId || !email) {
      throw new CliError("Usage: clank org invite <organization-id> <email> [--role developer]");
    }
    const payload = await platformRequest(
      profile.server,
      `/api/organizations/${encodeURIComponent(organizationId)}/invitations`,
      {
        method: "POST",
        token: profile.token,
        body: { email, role: option(args, "role") ?? "developer" },
      },
    );
    console.log(`Invitation for ${payload.invitation.email} (${payload.invitation.role})`);
    console.log(payload.invitation.token);
    console.log(`Expires: ${new Date(payload.invitation.expiresAt).toISOString()}`);
    console.log(`Delivery: ${invitationDeliveryLabel(payload.invitation.delivery)}`);
    return;
  }
  if (subcommand === "accept") {
    const invitationToken = positionals(args)[0];
    if (!invitationToken) throw new CliError("Usage: clank org accept <invitation-token>");
    const payload = await platformRequest(profile.server, "/api/invitations/accept", {
      method: "POST",
      token: profile.token,
      body: { token: invitationToken },
    });
    console.log(`Joined ${payload.organizationId} as ${payload.role}.`);
    return;
  }
  if (subcommand === "members") {
    const organizationId = positionals(args)[0];
    if (!organizationId) throw new CliError("Usage: clank org members <organization-id>");
    const payload = await platformRequest(
      profile.server,
      `/api/organizations/${encodeURIComponent(organizationId)}`,
      { token: profile.token },
    );
    for (const member of payload.members) console.log(`${member.id}  ${member.email}  ${member.role}`);
    return;
  }
  if (subcommand === "invitations") {
    const organizationId = positionals(args)[0];
    if (!organizationId) throw new CliError("Usage: clank org invitations <organization-id>");
    const payload = await platformRequest(
      profile.server,
      `/api/organizations/${encodeURIComponent(organizationId)}`,
      { token: profile.token },
    );
    if (!payload.invitations.length) return console.log("No pending invitations.");
    for (const invitation of payload.invitations) {
      console.log(
        `${invitation.id}  ${invitation.email}  ${invitation.role}  ${invitationDeliveryLabel(invitation.delivery)}  expires ${new Date(invitation.expiresAt).toISOString()}`,
      );
    }
    return;
  }
  if (subcommand === "role") {
    const [organizationId, userId, role] = positionals(args);
    if (!organizationId || !userId || !role) {
      throw new CliError("Usage: clank org role <organization-id> <user-id> <owner|admin|developer|viewer>");
    }
    await platformRequest(
      profile.server,
      `/api/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(userId)}`,
      { method: "PATCH", token: profile.token, body: { role } },
    );
    console.log(`Changed ${userId} to ${role}.`);
    return;
  }
  if (subcommand === "remove") {
    const [organizationId, userId] = positionals(args);
    if (!organizationId || !userId) throw new CliError("Usage: clank org remove <organization-id> <user-id>");
    await platformRequest(
      profile.server,
      `/api/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE", token: profile.token },
    );
    console.log(`Removed ${userId} and revoked its project-scoped tokens.`);
    return;
  }
  if (subcommand === "revoke-invite") {
    const [organizationId, invitationId] = positionals(args);
    if (!organizationId || !invitationId) {
      throw new CliError("Usage: clank org revoke-invite <organization-id> <invitation-id>");
    }
    await platformRequest(
      profile.server,
      `/api/organizations/${encodeURIComponent(organizationId)}/invitations/${encodeURIComponent(invitationId)}`,
      { method: "DELETE", token: profile.token },
    );
    console.log(`Revoked invitation ${invitationId}.`);
    return;
  }
  throw new CliError(
    "Usage: clank org <list|create|invite|accept|members|invitations|role|remove|revoke-invite>",
  );
}

function invitationDeliveryLabel(delivery) {
  if (!delivery || delivery.status === "manual") return "manual token";
  if (delivery.status === "sent") return delivery.sentAt
    ? `email sent ${new Date(delivery.sentAt).toISOString()}`
    : "email sent";
  if (delivery.status === "queued") return "email queued";
  if (delivery.status === "retrying") return `email retrying (${delivery.attempts ?? 0} attempts)`;
  if (delivery.status === "failed") return `email failed (${delivery.attempts ?? 0} attempts)`;
  return "manual token";
}

async function projectCommand(args) {
  const subcommand = args.shift();
  const profile = await requireProfile();
  if (subcommand === "list") {
    const payload = await platformRequest(profile.server, "/api/projects", { token: profile.token });
    if (!payload.projects.length) return console.log("No projects.");
    for (const project of payload.projects) {
      console.log(
        `${project.id}  ${project.slug}  ${project.placement ?? "local"}  `
          + `${project.activeReleaseId ?? "not deployed"}`,
      );
    }
    return;
  }
  if (subcommand === "create") {
    const name = positionals(args)[0] ?? basename(process.cwd());
    const placement = placementOption(args);
    const payload = await platformRequest(profile.server, "/api/projects", {
      method: "POST",
      token: profile.token,
      body: {
        name,
        ...(option(args, "slug") ? { slug: option(args, "slug") } : {}),
        ...(option(args, "org") ? { organizationId: option(args, "org") } : {}),
        ...(placement ? { placement } : {}),
      },
    });
    await saveLink(process.cwd(), profile.server, payload.project.id);
    console.log(
      `Created and linked ${payload.project.slug} (${payload.project.id}) `
        + `[${payload.project.placement ?? "local"}]`,
    );
    return;
  }
  if (subcommand === "link") {
    const id = positionals(args)[0];
    if (!id) throw new CliError("Usage: clank project link <project-id>");
    const payload = await platformRequest(profile.server, `/api/projects/${encodeURIComponent(id)}`, { token: profile.token });
    await saveLink(process.cwd(), profile.server, payload.project.id);
    console.log(`Linked ${payload.project.slug} (${payload.project.id})`);
    return;
  }
  if (subcommand === "delete") {
    const currentLink = await readLink(process.cwd());
    const id = positionals(args)[0] ?? currentLink?.projectId;
    const confirmation = option(args, "confirm");
    if (!id || !confirmation || !flag(args, "acknowledge-data-loss")) {
      throw new CliError(
        'Usage: clank project delete [project-id] --confirm="delete-site <slug>" --acknowledge-data-loss',
      );
    }
    const payload = await platformRequest(
      profile.server,
      `/api/projects/${encodeURIComponent(id)}`,
      {
        method: "DELETE",
        token: profile.token,
        body: { confirmation, acknowledgeDataLoss: true },
      },
    );
    if (currentLink?.server === profile.server && currentLink.projectId === id) {
      await rm(join(process.cwd(), ".clank", "project.json"), { force: true });
    }
    console.log(`Deleted ${payload.project.slug} (${payload.project.id}) and its application data.`);
    return;
  }
  throw new CliError("Usage: clank project <create|list|link|delete>");
}

async function activity(args) {
  const profile = await requireProfile();
  const limit = positiveIntegerOption(args, "limit", 100, 200);
  const before = optionalPositiveIntegerOption(args, "before");
  const organizationId = option(args, "org");
  const search = new URLSearchParams({ limit: String(limit) });
  if (before !== null) search.set("before", String(before));
  if (organizationId) search.set("organizationId", organizationId);
  const payload = await platformRequest(profile.server, `/api/audit?${search}`, {
    token: profile.token,
  });
  if (flag(args, "json")) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  if (!payload.events.length) {
    console.log("No auditable workspace events.");
    return;
  }
  for (const event of payload.events) {
    const target = event.project?.name ?? event.organization?.name ?? "Account";
    const deleted = event.project?.deleted ? " (deleted)" : "";
    const actor = event.actor?.email ?? event.actor?.id ?? "unknown";
    console.log(
      `${event.id}  ${new Date(event.createdAt).toISOString()}  ${event.action}  ${target}${deleted}  ${actor}`,
    );
  }
  if (payload.nextBefore) {
    console.log(`More events: clank activity --before=${payload.nextBefore}`);
  }
}

async function usageCommand(args) {
  const directories = positionals(args);
  if (directories.length > 1) {
    throw new CliError("Usage: clank usage [directory] [--org <id>] [--month YYYY-MM] [--json]");
  }
  const root = resolve(directories[0] ?? ".");
  const profile = await requireProfile();
  let organizationId = option(args, "org");
  if (!organizationId) {
    const link = await readLink(root);
    if (link) {
      if (link.server !== profile.server) {
        throw new CliError(`This directory is linked to ${link.server}; log in there or pass --org explicitly.`);
      }
      const detail = await platformRequest(
        profile.server,
        `/api/projects/${encodeURIComponent(link.projectId)}`,
        { token: profile.token },
      );
      organizationId = detail.project.organizationId;
    } else {
      const dashboard = await platformRequest(profile.server, "/api/dashboard", {
        token: profile.token,
      });
      if (dashboard.organizations.length !== 1) {
        throw new CliError(
          "Pass --org <workspace-id>, or run this command in a linked project directory.",
          "WORKSPACE_REQUIRED",
        );
      }
      organizationId = dashboard.organizations[0].id;
    }
  }
  if (!organizationId) {
    throw new CliError("The selected project does not belong to a workspace.", "WORKSPACE_REQUIRED");
  }
  const search = new URLSearchParams({ organizationId });
  const month = option(args, "month");
  if (month && !/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(month)) {
    throw new CliError("--month must use YYYY-MM.", "INVALID_USAGE_MONTH");
  }
  if (month) search.set("month", month);
  const payload = await platformRequest(profile.server, `/api/usage?${search}`, {
    token: profile.token,
  });
  if (flag(args, "json")) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  const completeness = payload.period.complete
    ? payload.period.current ? "current partial month" : "complete month"
    : "partial history";
  console.log(`${payload.workspace.name} · ${payload.period.key} UTC · ${completeness}`);
  console.log(
    `Requests: ${formatCliNumber(payload.usage.requests)} / ${formatCliNumber(payload.limits.requests)}`
    + ` · ${formatCliNumber(payload.usage.rejectedRequests)} rejected`,
  );
  console.log(
    `Known transfer: ${formatCliBytes(payload.usage.knownTransferBytes)}`
    + ` / ${formatCliBytes(payload.limits.knownTransferBytes)}`,
  );
  console.log(
    `Project rate ceiling: ${formatCliNumber(payload.limits.requestsPerMinutePerProject)} requests/minute`,
  );
  console.log(
    `Current resources: ${formatCliNumber(payload.resources.projects)} projects`
    + ` · ${formatCliNumber(payload.resources.previews)} previews`
    + ` · ${formatCliNumber(payload.resources.domains)} domains`
    + ` · ${formatCliBytes(payload.resources.releaseStorageBytes)} release storage`,
  );
  for (const project of payload.projects) {
    console.log(
      `${project.slug}${project.deleted ? " (deleted)" : ""}`
      + `  ${formatCliNumber(project.requests)} requests`
      + `  ${formatCliBytes(project.knownTransferBytes)} known transfer`
      + `  ${formatCliNumber(project.rejectedRequests)} rejected`,
    );
  }
  if (!payload.period.complete) {
    console.log(`History before ${new Date(payload.period.trackingStartedAt).toISOString()} may be incomplete.`);
  }
  console.log("Known transfer counts request bodies and responses that declare Content-Length; no prices or invoices are calculated.");
}

async function costsCommand(args) {
  const paths = positionals(args), month = option(args, "month");
  if (paths.length > 1 || (month !== undefined && !/^20[0-9]{2}-(?:0[1-9]|1[0-2])$/u.test(month))) throw new CliError(COMMANDS.costs.usage);
  if (flag(args, "history") && month === undefined) throw new CliError("Cost history requires --month YYYY-MM.");
  const {profile, link} = await linkedContext(resolve(paths[0] ?? "."));
  const suffix = flag(args, "history") ? "/history" : "";
  const query = month === undefined ? "" : `?month=${encodeURIComponent(month)}`;
  const payload = await platformRequest(profile.server, `/api/projects/${encodeURIComponent(link.projectId)}/costs${suffix}${query}`, {token: profile.token});
  if (flag(args, "json")) { console.log(JSON.stringify(payload, null, 2)); return; }
  if (flag(args, "history")) {
    for (const snapshot of payload.snapshots) console.log(`Revision ${snapshot.version}: ${snapshot.rateCard.currency} ${snapshot.amountMinor ?? "unknown"} smallest currency units · ${snapshot.reason}`);
  } else {
    const report = payload.report;
    console.log(`${report.projectId} · ${report.month} · ${report.status} · admission ${report.admission}`);
    console.log(report.snapshot ? `${report.snapshot.rateCard.currency} ${report.snapshot.amountMinor ?? "unknown"} smallest currency units · known subtotal ${report.snapshot.knownAmountMinor}` : "No reconciled measurement.");
  }
  console.log("Measured estimates use the operator rate card and explicit coverage; they are not invoices.");
}

async function billingCommand(args) {
  if (positionals(args).length > 0) {
    throw new CliError("Usage: clank billing [--json]");
  }
  const profile = await requireProfile();
  const payload = await platformRequest(profile.server, "/api/billing", {
    token: profile.token,
  });
  if (flag(args, "json")) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  const plan = payload.plans.find((entry) => entry.id === payload.current.planId);
  const storedPlan = payload.plans.find((entry) => entry.id === payload.current.storedPlanId);
  const name = plan?.name ?? payload.current.planId;
  const price = plan ? formatCliPrice(plan.monthlyPrice) : "price unavailable";
  const state = payload.current.entitlementsActive
    ? payload.current.status
    : `${payload.current.status}; default entitlements active`;
  console.log(`${name} · ${price}/month · ${state}`);
  if (storedPlan && storedPlan.id !== plan?.id) {
    console.log(`Stored plan: ${storedPlan.name}; its entitlements are not currently active.`);
  }
  if (payload.current.cancelAtPeriodEnd && payload.current.currentPeriodEnd) {
    console.log(`Scheduled to end ${new Date(payload.current.currentPeriodEnd).toISOString()}.`);
  } else if (payload.current.currentPeriodEnd) {
    console.log(`Current period ends ${new Date(payload.current.currentPeriodEnd).toISOString()}.`);
  }
  if (payload.current.graceUntil) {
    console.log(`Payment grace ends ${new Date(payload.current.graceUntil).toISOString()}.`);
  }
  console.log("Effective account entitlements:");
  for (const definition of [
    ["projectsPerAccount", "Projects"],
    ["organizationsPerAccount", "Workspaces"],
    ["backupsPerProject", "Backups per project"],
    ["domainsPerProject", "Domains per project"],
    ["releasesPerProject", "Releases per project"],
    ["requestsPerMonthPerOrganization", "Requests per workspace/month"],
    ["transferBytesPerMonthPerOrganization", "Known transfer per workspace/month"],
    ["requestsPerMinutePerProject", "Requests per project/minute"],
  ]) {
    const [key, label] = definition;
    const value = payload.entitlements[key];
    if (value === undefined) continue;
    console.log(`  ${label}: ${key === "transferBytesPerMonthPerOrganization"
      ? formatCliBytes(value)
      : formatCliNumber(value)}`);
  }
  const overrideCount = Object.keys(payload.operatorOverrides ?? {}).length;
  if (overrideCount > 0) {
    console.log(`${overrideCount} operator quota override${overrideCount === 1 ? "" : "s"} applied after plan entitlements.`);
  }
  console.log(`Manage billing in a browser: ${profile.server}/billing`);
}

async function tokenCommand(args) {
  const subcommand = args.shift();
  const profile = await requireProfile();
  if (subcommand === "list") {
    const payload = await platformRequest(profile.server, "/api/tokens", { token: profile.token });
    for (const token of payload.tokens) {
      const scope = token.projectId ? `project:${token.projectId}` : "account";
      console.log(`${token.id}  ${scope}  ${token.permissions.join(",") || "all accessible"}  ${token.current ? "(current)" : ""}`);
    }
    return;
  }
  if (subcommand === "create") {
    const link = await readLink(process.cwd());
    if (!link) throw new CliError("This directory is not linked to a project.");
    if (link.server !== profile.server) throw new CliError(`This directory is linked to ${link.server}.`);
    const permissions = (option(args, "permissions") ?? "read,deploy")
      .split(",")
      .map((permission) => permission.trim())
      .filter(Boolean);
    const expiresIn = option(args, "expires-in");
    const payload = await platformRequest(
      profile.server,
      `/api/projects/${encodeURIComponent(link.projectId)}/tokens`,
      {
        method: "POST",
        token: profile.token,
        body: {
          name: option(args, "name") ?? `${hostname()} project automation`,
          permissions,
          ...(expiresIn ? { expiresIn: Number(expiresIn) } : {}),
        },
      },
    );
    console.log(`Created project token ${payload.token.id}. This secret is shown once:`);
    console.log(payload.token.accessToken);
    console.log(`Expires: ${new Date(payload.token.expiresAt).toISOString()}`);
    return;
  }
  if (subcommand === "revoke") {
    const id = positionals(args)[0];
    if (!id) throw new CliError("Usage: clank token revoke <token-id>");
    await platformRequest(profile.server, `/api/tokens/${encodeURIComponent(id)}`, {
      method: "DELETE",
      token: profile.token,
    });
    console.log(`Revoked ${id}.`);
    return;
  }
  throw new CliError("Usage: clank token <create|list|revoke>");
}

async function domainCommand(args) {
  const subcommand = args.shift();
  const { profile, link } = await linkedContext(process.cwd());
  const base = `/api/projects/${encodeURIComponent(link.projectId)}/domains`;
  if (subcommand === "list") {
    const payload = await platformRequest(profile.server, base, { token: profile.token });
    if (!payload.domains.length) return console.log("No custom domains.");
    for (const domain of payload.domains) {
      console.log(`${domain.id}  ${domain.hostname}  ${domain.status}`);
    }
    return;
  }
  if (subcommand === "add") {
    const hostname = positionals(args)[0];
    if (!hostname) throw new CliError("Usage: clank domain add <hostname>");
    const payload = await platformRequest(profile.server, base, {
      method: "POST",
      token: profile.token,
      body: { hostname },
    });
    console.log(`Add this DNS record, then run clank domain verify ${payload.domain.id}:`);
    console.log(`${payload.domain.recordType} ${payload.domain.recordName} ${payload.domain.recordValue}`);
    return;
  }
  if (subcommand === "verify") {
    const id = positionals(args)[0];
    if (!id) throw new CliError("Usage: clank domain verify <domain-id>");
    const payload = await platformRequest(profile.server, `${base}/${encodeURIComponent(id)}/verify`, {
      method: "POST",
      token: profile.token,
      body: {},
    });
    console.log(`Verified ${payload.domain.hostname}.`);
    return;
  }
  if (subcommand === "remove") {
    const id = positionals(args)[0];
    if (!id) throw new CliError("Usage: clank domain remove <domain-id>");
    await platformRequest(profile.server, `${base}/${encodeURIComponent(id)}`, {
      method: "DELETE",
      token: profile.token,
    });
    console.log(`Removed ${id}.`);
    return;
  }
  throw new CliError("Usage: clank domain <add|list|verify|remove>");
}

async function deploy(args) {
  const dependencyVersion = cliDependencyVersion(args), dependencyCheck = cliDependencyCheck(args);
  const root = resolve(positionals(args)[0] ?? ".");
  const startedAt = performance.now();
  const json = flag(args, "json");
  const config = await readDeploymentConfig(root);
  const signingKeyPath = option(args, "signing-key");
  const signingKey = signingKeyPath ? await readBoundedJsonFile(resolve(signingKeyPath), "Release signing key", 4096) : undefined;
  if (signingKey) {
    if (typeof signingKey.privateKey !== "string" || !/^[A-Za-z0-9_-]{40,256}$/.test(signingKey.privateKey)) throw new CliError("Invalid release signing key.");
    const relativeKey = relative(await realpath(root), await realpath(resolve(signingKeyPath))).replaceAll("\\", "/");
    if (!isAbsolute(relativeKey) && !relativeKey.startsWith("../") && config.include.some(path => relativeKey === path || relativeKey.startsWith(`${path}/`))) {
      throw new CliError("The release signing key is inside an included artifact path. Move it outside the application or into .clank/keys.");
    }
  }
  const buildStartedAt = performance.now();
  if (config.build) await runBuild(config.build.command, root, { quiet: json });
  const buildMs = performance.now() - buildStartedAt;
  const packageStartedAt = performance.now();
  const artifact = await createDeploymentBundle(root, config, {
    frameworkRoot: packageRoot,
    frameworkVersion: packageJson.version,
    nodeVersion: process.version,
    sourceRevision: deploymentSourceRevision(),
  });
  if (signingKey) {
    const inspected = await decodeDeploymentBundle(artifact);
    if (inspected.files.some(file => Buffer.from(file.content, "base64").includes(Buffer.from(signingKey.privateKey)))) throw new CliError("The artifact contains release signing key material. Remove it from all included files.");
  }
  const digest = await deploymentDigest(artifact);
  const packageMs = performance.now() - packageStartedAt;
  let artifactPath;
  if (flag(args, "dry-run") || option(args, "output")) {
    const output = resolve(option(args, "output") ?? join(root, ".clank", "artifacts", `${digest}.clank.gz`));
    await writePrivateFile(output, artifact);
    artifactPath = output;
    if (flag(args, "dry-run")) {
      const result = {
        protocol: "clank-deploy-result/1",
        ok: true,
        dryRun: true,
        artifact: { digest, bytes: artifact.byteLength, path: output },
        timing: {
          buildMs: roundedMilliseconds(buildMs),
          packageMs: roundedMilliseconds(packageMs),
          totalMs: roundedMilliseconds(performance.now() - startedAt),
        },
      };
      if (json) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(`Verified artifact ${digest}`);
        console.log(output);
        console.log(`Ready in ${formatDuration(result.timing.totalMs)}; nothing was uploaded.`);
      }
      return;
    }
  }
  if (!json) console.log(`Packaged ${artifact.byteLength} bytes · ${digest.slice(0, 12)}`);

  const profile = await requireProfile();
  let link = await readLink(root);
  if (!link) {
    const name = option(args, "name") ?? basename(root);
    const placement = placementOption(args);
    const payload = await platformRequest(profile.server, "/api/projects", {
      method: "POST",
      token: profile.token,
      body: {
        name,
        ...(option(args, "slug") ? { slug: option(args, "slug") } : {}),
        ...(option(args, "org") ? { organizationId: option(args, "org") } : {}),
        ...(placement ? { placement } : {}),
      },
    });
    await saveLink(root, profile.server, payload.project.id);
    link = { version: 1, server: profile.server, projectId: payload.project.id };
    if (!json) console.log(`Created and linked project ${payload.project.slug}.`);
  } else if (
    (
      option(args, "name")
      || option(args, "slug")
      || option(args, "org")
      || option(args, "placement")
    )
    && !json
  ) {
    console.log(
      "Project already linked; --name, --slug, --org, and --placement are only used on the first deploy.",
    );
  }
  if (link.server !== profile.server) {
    throw new CliError(`This directory is linked to ${link.server}; log in there or relink it.`);
  }
  const idempotencyKey = await deploymentAttempt(root, {
    server: profile.server,
    projectId: link.projectId,
    digest, ...(dependencyVersion === undefined ? {} : { dependencyVersion }), ...(dependencyCheck === undefined ? {} : { dependencyCheck }),
  });
  const attestation = signingKey ? await signReleaseAttestation(artifact, signingKey, {
    projectId: link.projectId,
    builder: option(args, "builder") ?? "local",
    buildId: option(args, "build-id") ?? digest,
  }) : undefined;
  const uploadStartedAt = performance.now();
  const { response, payload } = await fetchPlatformJson(
    `${profile.server}/api/projects/${encodeURIComponent(link.projectId)}/releases`,
    {
    method: "POST",
    headers: {
      authorization: `Bearer ${profile.token}`,
      "content-type": "application/vnd.clank.deploy+gzip",
      "content-length": String(artifact.byteLength),
      "x-clank-content-sha256": digest,
      ...(attestation ? { "x-clank-release-attestation": encodeReleaseAttestation(attestation) } : {}),
      "x-clank-idempotency-key": idempotencyKey,
      ...(dependencyVersion === undefined ? {} : { "x-clank-dependency-version": String(dependencyVersion) }),
      ...(dependencyCheck === undefined ? {} : { "x-clank-dependency-check": dependencyCheck }),
    },
    body: artifact,
    },
    PLATFORM_DEPLOY_TIMEOUT_MS,
  );
  if (!response.ok) {
    const error = ApiError.from(payload, response.status);
    if (!retryableDeploymentError(error)) {
      await rm(deploymentAttemptPath(root), { force: true });
    }
    throw error;
  }
  await rm(deploymentAttemptPath(root), { force: true });
  const result = {
    protocol: "clank-deploy-result/1",
    ok: true,
    dryRun: false,
    project: {
      id: link.projectId,
      server: profile.server,
      placement: payload.release.project?.placement ?? "local",
    },
    release: {
      id: payload.release.id,
      digest: payload.release.digest,
      url: payload.release.url ?? payload.release.directUrl,
    },
    artifact: {
      digest,
      bytes: artifact.byteLength,
      ...(artifactPath ? { path: artifactPath } : {}),
    },
    timing: {
      buildMs: roundedMilliseconds(buildMs),
      packageMs: roundedMilliseconds(packageMs),
      uploadAndActivateMs: roundedMilliseconds(performance.now() - uploadStartedAt),
      totalMs: roundedMilliseconds(performance.now() - startedAt),
    },
  };
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Deployed release ${result.release.id} in ${formatDuration(result.timing.totalMs)}`);
    console.log(`Digest: ${result.release.digest}`);
    console.log(`URL: ${result.release.url}`);
  }
}

async function environmentCommand(args) {
  const action = args.shift(), values = positionals(args);
  if (!["list", "bind", "unbind", "promote", "history", "recover"].includes(action)) throw new CliError(COMMANDS.environment.usage);
  const allowed = {
    list: ["json"], bind: ["json", "expected-version", "migration-policy"], unbind: ["json", "expected-version"],
    promote: ["json", "expected-version", "from", "release", "digest", "expected-active", "key", "attestation", "dependency-version", "dependency-check"],
    history: ["json"], recover: ["json", "confirm"],
  }[action];
  for (const argument of optionArguments(args)) {
    if (!argument.startsWith("--")) continue;
    const name = argument.slice(2).split("=", 1)[0];
    if (!allowed.includes(name)) throw new CliError(`--${name} does not apply to environment ${action}.`);
  }
  const named = action !== "list", name = named ? values.shift() : null;
  if (named && !["development", "staging", "production"].includes(name)) throw new CliError("Choose development, staging or production.");
  const identity = action === "bind" || action === "recover" ? values.shift() : null;
  if ((action === "bind" || action === "recover") && !identity) throw new CliError(COMMANDS.environment.usage);
  if (values.length > 1) throw new CliError(COMMANDS.environment.usage);
  const version = () => {
    const value = option(args, "expected-version");
    if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new CliError("Pass an exact --expected-version from environment list; use 0 for an unconfigured target.");
    return Number(value);
  };
  const required = key => { const value = option(args, key); if (!value) throw new CliError(`Pass --${key} explicitly.`); return value; };
  let body, method = "GET", suffix = "";
  if (action === "bind") {
    const policy = option(args, "migration-policy");
    if (policy && !["apply-safe", "code-only"].includes(policy)) throw new CliError("Choose apply-safe or code-only for --migration-policy.");
    body = { projectId: identity, expectedVersion: version(), ...(policy ? { migrationPolicy: policy } : {}) }; method = "PUT";
  } else if (action === "unbind") { body = { expectedVersion: version() }; method = "DELETE"; }
  else if (action === "promote") {
    const source = required("from"), active = required("expected-active"), digest = required("digest"), key = required("key");
    if (!["development", "staging", "production"].includes(source) || source === name) throw new CliError("Choose a different --from environment.");
    if (!/^[a-f0-9]{64}$/.test(digest) || !/^[A-Za-z0-9_-]{16,128}$/.test(key)) throw new CliError("Pass an exact artifact SHA-256 and a 16–128 character --key.");
    body = { sourceEnvironment: source, releaseId: required("release"), digest, expectedVersion: version(), expectedActiveReleaseId: active === "none" ? null : active, idempotencyKey: key };
    method = "POST"; suffix = "/promotions";
  } else if (action === "history") suffix = "/promotions";
  else if (action === "recover") {
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(identity)) throw new CliError("Pass the exact promotion key from environment history.");
    body = { confirmation: required("confirm") }; method = "POST"; suffix = `/promotions/${encodeURIComponent(identity)}/recover`;
  }
  const dependencyVersion = cliDependencyVersion(args), dependencyCheck = cliDependencyCheck(args);
  if (action === "promote" && dependencyVersion !== undefined) body.expectedDependencyVersion = dependencyVersion;
  if (action === "promote" && dependencyCheck !== undefined) body.dependencyCheckId = dependencyCheck;
  const attestationFile = option(args, "attestation");
  if (attestationFile && action !== "promote") throw new CliError("--attestation applies only to environment promote.");
  const attestation = attestationFile ? encodeReleaseAttestation(await readBoundedJsonFile(resolve(attestationFile), "Target release attestation", 16384)) : null;
  const { profile, link } = await linkedContext(resolve(values[0] ?? "."));
  const payload = await platformRequest(profile.server, `/api/projects/${encodeURIComponent(link.projectId)}/environments${named ? '/' + name : ''}${suffix}`, {
    token: profile.token, method, ...(body ? { body } : {}), ...(attestation ? { headers: { "x-clank-release-attestation": attestation } } : {}),
    ...(action === "promote" || action === "recover" ? { timeoutMs: PLATFORM_DEPLOY_TIMEOUT_MS } : {}),
  });
  if (flag(args, "json")) { console.log(JSON.stringify(payload, null, 2)); return; }
  if (payload.environments) {
    if (!payload.environments.length) console.log("No persistent environment targets configured.");
    for (const environment of payload.environments) console.log(`${environment.name}  ${environment.projectId ?? 'unbound'}  version ${environment.version}  ${environment.migrationPolicy}`);
  } else if (payload.promotions) {
    if (!payload.promotions.length) console.log("No visible promotions retained.");
    for (const promotion of payload.promotions) console.log(`${promotion.idempotencyKey}  ${promotion.state}  ${promotion.sourceEnvironment} → ${promotion.targetEnvironment}  ${promotion.digest}  ${promotion.targetReleaseId ?? 'not staged'}`);
  } else if (payload.environment) console.log(`${payload.environment.name}: ${payload.environment.projectId ?? 'unbound'} at version ${payload.environment.version}.`);
  else console.log(`${payload.promotion.targetEnvironment}: ${payload.promotion.state} (${payload.promotion.idempotencyKey}).`);
}

function cliDependencyCheck(args) {
  const value = option(args, "dependency-check");
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(value)) throw new CliError("Pass the exact --dependency-check ID from dependency check.");
  return value;
}

function cliDependencyVersion(args) {
  const value = option(args, "dependency-version");
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new CliError("Pass an exact --dependency-version from dependency get.");
  return Number(value);
}

async function releaseWindowCommand(args) {
  const action=args.shift(),values=positionals(args);
  const allowed={list:["json"],queue:["json","request","attestation"],show:["json"],cancel:["json","expected-version"],recover:["json","expected-version","confirm"]}[action];
  if(!allowed)throw new CliError(COMMANDS["release-window"].usage);
  for(const argument of optionArguments(args)){if(!argument.startsWith("--"))continue;const name=argument.slice(2).split("=",1)[0];if(!allowed.includes(name))throw new CliError(`--${name} does not apply to release-window ${action}.`)}
  const named=["show","cancel","recover"].includes(action),id=named?values.shift():null;
  if(named&&(typeof id!=="string"||!/^window_[A-Za-z0-9_-]{16,128}$/.test(id)))throw new CliError("Pass the exact schedule ID from release-window list.");
  if(values.length>1)throw new CliError(COMMANDS["release-window"].usage);
  let method="GET",body,suffix=named?"/"+encodeURIComponent(id):"";
  if(action==="queue"){
    const file=option(args,"request");if(!file)throw new CliError("Pass --request with the data-only exact schedule JSON.");
    body=await readBoundedJsonFile(resolve(file),"Scheduled promotion request",8192);
    const fields=["channel","targetEnvironment","expectedVersion","expectedEnvironmentVersion","expectedActiveReleaseId","expectedDependencyVersion","idempotencyKey","startsAt","expiresAt","timeZone"];
    if(!body||typeof body!=="object"||Array.isArray(body)||Object.keys(body).some(key=>!fields.includes(key)))throw new CliError("The schedule JSON contains only the documented exact promotion, UTC instants and timezone fields.");
    method="POST";
  }
  if(action==="cancel"||action==="recover"){
    const version=option(args,"expected-version");
    if(typeof version!=="string"||!/^[1-9]\d*$/.test(version)||!Number.isSafeInteger(Number(version)))throw new CliError("Pass the exact --expected-version from release-window show.");
    body={expectedVersion:Number(version)};method="POST";suffix+="/"+action;
    if(action==="recover"){const confirmation=option(args,"confirm");if(!confirmation)throw new CliError("Pass the exact --confirm recover-release-window phrase.");body.confirmation=confirmation}
  }
  const file=option(args,"attestation"),attestation=file?encodeReleaseAttestation(await readBoundedJsonFile(resolve(file),"Target release attestation",16384)):null;
  const {profile,link}=await linkedContext(resolve(values[0]??"."));
  const payload=await platformRequest(profile.server,`/api/projects/${encodeURIComponent(link.projectId)}/release-windows${suffix}`,{token:profile.token,method,...(body?{body}:{}),...(attestation?{headers:{"x-clank-release-attestation":attestation}}:{}),...(action==="recover"?{timeoutMs:PLATFORM_DEPLOY_TIMEOUT_MS}:{})});
  if(flag(args,"json")){console.log(JSON.stringify(payload,null,2));return}
  const rows=payload.schedules??[payload.schedule];if(!rows.length)console.log("No authorized scheduled promotions retained.");
  for(const row of rows)console.log(`${row.id}  version ${row.version}  ${row.state}  ${row.channel} → ${row.targetEnvironment}  ${row.preview.startsAt} – ${row.preview.expiresAt} (${row.timeZone})${row.targetReleaseId?'  '+row.targetReleaseId:''}`);
}

async function dependencyCommand(args) {
  const action = args.shift(), values = positionals(args);
  const allowed = { get: ["json"], configure: ["json", "config", "expected-version"], check: ["json", "expected-version"],
    history: ["json"], activations: ["json"], recover: ["json", "confirm"] }[action];
  if (!allowed) throw new CliError(COMMANDS.dependency.usage);
  for (const argument of optionArguments(args)) {
    if (!argument.startsWith("--")) continue;
    const name = argument.slice(2).split("=", 1)[0];
    if (!allowed.includes(name)) throw new CliError(`--${name} does not apply to dependency ${action}.`);
  }
  const identity = action === "recover" ? values.shift() : null;
  if (action === "recover" && (typeof identity !== "string" || !/^(deploy|rollback)_[A-Za-z0-9_-]{16,128}$/.test(identity))) throw new CliError("Pass the exact activation ID from dependency activations.");
  if (values.length > 1) throw new CliError(COMMANDS.dependency.usage);
  const { profile, link } = await linkedContext(resolve(values[0] ?? "."));
  const version = () => {
    const value = option(args, "expected-version");
    if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new CliError("Pass an exact --expected-version from dependency get.");
    return Number(value);
  };
  let body, method = "GET", suffix = "";
  if (action === "configure") {
    const file = option(args, "config"); if (!file) throw new CliError("Pass --config with the data-only dependency configuration.");
    const configuration = await readBoundedJsonFile(file, "Dependency configuration", 16 * 1024);
    if (!configuration || typeof configuration !== "object" || Array.isArray(configuration) || Object.keys(configuration).some(key => !["requirements", "timeoutMs", "overridePolicy"].includes(key))) throw new CliError("The configuration declares only requirements, timeoutMs and overridePolicy.");
    body = { ...configuration, expectedVersion: version() }; method = "PUT";
  } else if (action === "check") { body = { expectedVersion: version() }; method = "POST"; suffix = "/check"; }
  else if (action === "history") suffix = "/checks";
  else if (action === "activations") suffix = "/activations";
  else if (action === "recover") { const confirmation = option(args, "confirm"); if (!confirmation) throw new CliError("Pass the exact --confirm recover-dependencies phrase."); body = { confirmation }; method = "POST"; suffix = `/activations/${encodeURIComponent(identity)}/recover`; }
  const payload = await platformRequest(profile.server, `/api/projects/${encodeURIComponent(link.projectId)}/dependencies${suffix}`, { token: profile.token, method,
    ...(body ? { body } : {}), ...(action === "recover" ? { timeoutMs: PLATFORM_DEPLOY_TIMEOUT_MS } : {}) });
  if (flag(args, "json")) { console.log(JSON.stringify(payload, null, 2)); return; }
  if (payload.configuration) {
    console.log(`Dependency version ${payload.configuration.version}; timeout ${payload.configuration.timeoutMs}ms; override ${payload.configuration.overridePolicy}.`);
    for (const row of payload.configuration.requirements) console.log(`${row.projectId}  ${row.readiness}  ${row.digest ?? "any accepted upload"}`);
    if (payload.target) console.log(`Target ${payload.target.releaseId ?? "not deployed"}; activation sequence ${payload.target.activationSequence ?? "none"}.`);
  } else if (payload.check || payload.checks) {
    for (const report of payload.checks ?? [payload.check]) {
      console.log(`Version ${report.version}: ${report.ready ? "ready" : "blocked"} at ${new Date(report.checkedAt).toISOString()}.`);
      for (const row of report.observations) console.log(`${row.projectId}  ${row.reason}  ${row.releaseId ?? "no accepted release"}`);
    }
  } else for (const row of payload.activations ?? [payload.activation]) console.log(`${row.id}  ${row.state}  ${row.detailsAvailable === false ? "current dependency access required" : row.candidateReleaseId ?? "not staged"}`);
}

async function channelCommand(args) {
  const action = args.shift(), values = positionals(args);
  const allowed = {
    list: ["json"], get: ["json"], history: ["json", "version"], actions: ["json"],
    pin: ["json", "from", "release", "digest", "expected-version"],
    promote: ["json", "to", "expected-version", "environment-version", "expected-active", "key", "attestation", "dependency-version", "dependency-check"],
    rollback: ["json", "to", "expected-version", "environment-version", "expected-active", "from-version", "key", "attestation", "dependency-version", "dependency-check"],
    retire: ["json", "expected-version", "confirm"],
  }[action];
  if (!allowed) throw new CliError(COMMANDS.channel.usage);
  for (const argument of optionArguments(args)) {
    if (!argument.startsWith("--")) continue;
    const name = argument.slice(2).split("=", 1)[0];
    if (!allowed.includes(name)) throw new CliError(`--${name} does not apply to channel ${action}.`);
  }
  const name = action === "list" ? null : values.shift();
  if (action !== "list" && (typeof name !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(name))) {
    throw new CliError("Choose a 1–64 character channel name beginning with a lowercase letter.");
  }
  if (values.length > 1) throw new CliError(COMMANDS.channel.usage);
  const required = key => {
    const value = option(args, key);
    if (!value) throw new CliError(`Pass --${key} explicitly.`);
    return value;
  };
  const integer = (key, minimum = 1, maximum = Number.MAX_SAFE_INTEGER - 1) => {
    const value = required(key), number = Number(value);
    if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(number) || number < minimum || number > maximum) {
      throw new CliError(`Pass an exact --${key} between ${minimum} and ${maximum}.`);
    }
    return number;
  };
  const environment = key => {
    const value = required(key);
    if (!["development", "staging", "production"].includes(value)) throw new CliError(`Choose development, staging or production for --${key}.`);
    return value;
  };
  let body, method = "GET", suffix = "";
  if (action === "pin") {
    const digest = required("digest");
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new CliError("Pass an exact artifact SHA-256.");
    body = { sourceEnvironment: environment("from"), releaseId: required("release"), digest, expectedVersion: integer("expected-version", 0) };
    method = "PUT";
  } else if (action === "retire") {
    body = { expectedVersion: integer("expected-version"), confirmation: required("confirm") };
    method = "DELETE";
  } else if (action === "promote" || action === "rollback") {
    const active = required("expected-active"), key = required("key"), expectedVersion = integer("expected-version");
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(key)) throw new CliError("Pass a 16–128 character exact --key.");
    body = { targetEnvironment: environment("to"), expectedVersion,
      expectedEnvironmentVersion: integer("environment-version", 1, Number.MAX_SAFE_INTEGER),
      expectedActiveReleaseId: active === "none" ? null : active, idempotencyKey: key,
      ...(action === "rollback" ? { fromVersion: integer("from-version", 1, expectedVersion - 1) } : {}) };
    method = "POST"; suffix = "/" + action;
  } else if (action === "history" || action === "actions") {
    suffix = "/" + action;
    if (action === "history" && option(args, "version")) suffix += "/" + integer("version", 1, Number.MAX_SAFE_INTEGER);
  }
  const dependencyVersion = cliDependencyVersion(args), dependencyCheck = cliDependencyCheck(args);
  if (["promote", "rollback"].includes(action) && dependencyVersion !== undefined) body.expectedDependencyVersion = dependencyVersion;
  if (["promote", "rollback"].includes(action) && dependencyCheck !== undefined) body.dependencyCheckId = dependencyCheck;
  const attestationFile = option(args, "attestation");
  const attestation = attestationFile
    ? encodeReleaseAttestation(await readBoundedJsonFile(resolve(attestationFile), "Target release attestation", 16384)) : null;
  const { profile, link } = await linkedContext(resolve(values[0] ?? "."));
  const payload = await platformRequest(profile.server, `/api/projects/${encodeURIComponent(link.projectId)}/channels${name ? '/' + name : ''}${suffix}`, {
    token: profile.token, method, ...(body ? { body } : {}),
    ...(attestation ? { headers: { "x-clank-release-attestation": attestation } } : {}),
    ...(action === "promote" || action === "rollback" ? { timeoutMs: PLATFORM_DEPLOY_TIMEOUT_MS } : {}),
  });
  if (flag(args, "json")) { console.log(JSON.stringify(payload, null, 2)); return; }
  if (payload.channels) {
    if (!payload.channels.length) console.log("No authorized channels retained.");
    for (const channel of payload.channels) console.log(`${channel.name}  version ${channel.version}  ${channel.current?.digest ?? 'retired'}`);
  } else if (payload.entries) {
    if (!payload.entries.length) console.log("No authorized channel entries retained.");
    for (const entry of payload.entries) console.log(`version ${entry.version}  ${entry.sourceEnvironment}  ${entry.sourceReleaseId}  ${entry.digest}`);
  } else if (payload.actions) {
    if (!payload.actions.length) console.log("No authorized channel actions retained.");
    for (const entry of payload.actions) console.log(`${entry.idempotencyKey}  ${entry.kind}  ${entry.state}  version ${entry.entryVersion} → ${entry.targetEnvironment}  ${entry.targetReleaseId ?? 'not staged'}`);
  } else if (payload.entry) console.log(`version ${payload.entry.version}  ${payload.entry.sourceEnvironment}  ${payload.entry.sourceReleaseId}  ${payload.entry.digest}`);
  else if (payload.channel) console.log(`${payload.channel.name}: version ${payload.channel.version} (${payload.channel.current?.digest ?? 'retired'}).`);
  else console.log(`${payload.action.name}: ${payload.action.kind} ${payload.action.state} at version ${payload.action.appliedVersion ?? 'not accepted'} (${payload.action.idempotencyKey}).`);
}

async function previewCommand(args) {
  const subcommand = args.shift();
  if (subcommand === "github") return githubPreviewCommand(args);
  const values = positionals(args);
  if (subcommand === "list") {
    if (flag(args, "github")) {
      throw new CliError("GitHub federation is only valid for preview deploy and remove.");
    }
    const root = resolve(values[0] ?? ".");
    const { profile, link } = await linkedContext(root);
    const payload = await platformRequest(
      profile.server,
      `/api/projects/${encodeURIComponent(link.projectId)}/previews`,
      { token: profile.token },
    );
    if (flag(args, "json")) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    if (!payload.previews.length) {
      console.log("No active preview environments.");
      return;
    }
    for (const preview of payload.previews) {
      console.log(
        `${preview.previewName}  ${preview.runtimeStatus}  ${preview.dataBranch?.mode ?? "empty"} data  ${preview.url}  expires ${new Date(preview.previewExpiresAt).toISOString()}`,
      );
    }
    return;
  }
  if (subcommand === "deploy") {
    const github = flag(args, "github");
    const requestedName = github ? undefined : values[0];
    const root = resolve(github ? values[0] ?? "." : values[1] ?? ".");
    if (!github && !requestedName) {
      throw new CliError(
        "Usage: clank preview deploy <name> [directory] [--ttl <hours>] [--data=empty|sanitized] [--json]",
      );
    }
    const json = flag(args, "json");
    const startedAt = performance.now();
    const config = await readDeploymentConfig(root);
    const buildStartedAt = performance.now();
    if (config.build) await runBuild(config.build.command, root, { quiet: json });
    const buildMs = performance.now() - buildStartedAt;
    const packageStartedAt = performance.now();
    const artifact = await createDeploymentBundle(root, config, {
      frameworkRoot: packageRoot,
      frameworkVersion: packageJson.version,
      nodeVersion: process.version,
      sourceRevision: deploymentSourceRevision(),
    });
    const digest = await deploymentDigest(artifact);
    const packageMs = performance.now() - packageStartedAt;
    if (!json) console.log(`Packaged ${artifact.byteLength} bytes · ${digest.slice(0, 12)}`);

    const context = github
      ? await githubPreviewContext(args, "deploy")
      : await linkedContext(root);
    const { profile, link } = context;
    const name = github ? context.previewName : requestedName;
    const ttl = option(args, "ttl");
    const dataMode = option(args, "data") ?? "empty";
    if (!["empty", "sanitized"].includes(dataMode)) {
      throw new CliError("--data must be empty or sanitized.");
    }
    const fixturePath = option(args, "fixture");
    let fixtureBytes;
    let fixtureDigest;
    if (fixturePath !== undefined) {
      if (dataMode !== "empty") throw new CliError("Choose either --fixture or --data=sanitized.");
      const file = resolve(root, fixturePath);
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 32 * 1024 * 1024) throw new CliError("Fixture must be a regular SQLite file of at most 32 MiB.");
      fixtureBytes = await readFile(file);
      if (fixtureBytes.byteLength > 32 * 1024 * 1024 || fixtureBytes.subarray(0, 16).toString() !== "SQLite format 3\0") throw new CliError("Fixture is not a bounded SQLite database.");
      fixtureDigest = await deploymentDigest(fixtureBytes);
    }
    const created = await platformRequest(
      profile.server,
      `/api/projects/${encodeURIComponent(link.projectId)}/previews`,
      {
        method: "POST",
        token: profile.token,
        body: {
          name,
          ...(ttl === undefined
            ? {}
            : { ttlHours: positiveIntegerOption(args, "ttl", 168, 24 * 365) }),
        },
      },
    );
    const preview = created.preview;
    const idempotencyKey = await deploymentAttempt(root, {
      server: profile.server,
      projectId: preview.id,
      digest,
    });
    const uploadStartedAt = performance.now();
    const { response, payload } = await fetchPlatformJson(
      `${profile.server}/api/projects/${encodeURIComponent(preview.id)}/releases`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${profile.token}`,
          "content-type": "application/vnd.clank.deploy+gzip",
          "content-length": String(artifact.byteLength),
          "x-clank-content-sha256": digest,
          "x-clank-idempotency-key": idempotencyKey,
        },
        body: artifact,
      },
      PLATFORM_DEPLOY_TIMEOUT_MS,
    );
    if (!response.ok) {
      const error = ApiError.from(payload, response.status);
      if (!retryableDeploymentError(error)) {
        await rm(deploymentAttemptPath(root), { force: true });
      }
      throw error;
    }
    await rm(deploymentAttemptPath(root), { force: true });
    let data = { mode: "empty" };
    if (dataMode === "sanitized") {
      if (!json) console.log("Branching production data through the trusted sanitization policy…");
      const branched = await platformRequest(
        profile.server,
        `/api/projects/${encodeURIComponent(link.projectId)}/previews/${encodeURIComponent(preview.id)}/data`,
        {
          method: "POST",
          token: profile.token,
          body: {
            mode: "sanitized",
            confirmation: `branch-sanitized-data ${preview.previewName}`,
          },
        },
      );
      data = branched.data;
    }
    if (fixtureBytes) {
      if (!json) console.log("Seeding the isolated preview from the synthetic fixture…");
      const seeded = await fetchPlatformJson(`${profile.server}/api/projects/${encodeURIComponent(link.projectId)}/previews/${encodeURIComponent(preview.id)}/fixture`, {
        method: "POST", headers: { authorization: `Bearer ${profile.token}`,
          "content-type": "application/vnd.clank.preview-fixture+sqlite", "x-clank-content-sha256": fixtureDigest,
          "x-clank-fixture-confirmation": `seed-preview ${preview.previewName}` }, body: fixtureBytes,
      }, PLATFORM_DEPLOY_TIMEOUT_MS);
      if (!seeded.response.ok) throw ApiError.from(seeded.payload, seeded.response.status);
      data = seeded.payload.data;
    }
    const result = {
      protocol: "clank-preview-result/1",
      ok: true,
      preview: {
        id: preview.id,
        name: preview.previewName,
        parentProjectId: link.projectId,
        expiresAt: preview.previewExpiresAt,
        created: created.created,
      },
      release: {
        id: payload.release.id,
        digest: payload.release.digest,
        url: payload.release.url ?? payload.release.directUrl,
      },
      artifact: { digest, bytes: artifact.byteLength },
      data,
      identity: github ? "github_actions_oidc" : "cli_profile",
      timing: {
        buildMs: roundedMilliseconds(buildMs),
        packageMs: roundedMilliseconds(packageMs),
        uploadAndActivateMs: roundedMilliseconds(performance.now() - uploadStartedAt),
        totalMs: roundedMilliseconds(performance.now() - startedAt),
      },
    };
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`${created.created ? "Created" : "Refreshed"} preview ${result.preview.name}.`);
      console.log(`Deployed release ${result.release.id} in ${formatDuration(result.timing.totalMs)}`);
      console.log(`URL: ${result.release.url}`);
      console.log(`Expires: ${new Date(result.preview.expiresAt).toISOString()}`);
    }
    return;
  }
  if (subcommand === "remove") {
    const name = values[0];
    const github = flag(args, "github");
    const root = resolve(values[1] ?? ".");
    const confirmation = github
      ? name && `delete-preview ${name}`
      : option(args, "confirm");
    if (
      !name
      || !confirmation
      || (!github && !flag(args, "acknowledge-data-loss"))
    ) {
      throw new CliError(
        'Usage: clank preview remove <name> [directory] --confirm="delete-preview <name>" --acknowledge-data-loss',
      );
    }
    const context = github
      ? await githubPreviewContext(args, "remove", name)
      : await linkedContext(root);
    const { profile, link } = context;
    const listed = await platformRequest(
      profile.server,
      `/api/projects/${encodeURIComponent(link.projectId)}/previews`,
      { token: profile.token },
    );
    const preview = listed.previews.find((candidate) => candidate.previewName === name);
    if (!preview) throw new CliError(`Preview not found: ${name}`);
    const payload = await platformRequest(
      profile.server,
      `/api/projects/${encodeURIComponent(link.projectId)}/previews/${encodeURIComponent(preview.id)}`,
      {
        method: "DELETE",
        token: profile.token,
        body: { confirmation, acknowledgeDataLoss: true },
      },
    );
    if (flag(args, "json")) console.log(JSON.stringify(payload, null, 2));
    else console.log(`Deleted preview ${name} (${preview.id}) and its isolated data.`);
    return;
  }
  throw new CliError("Usage: clank preview <deploy|list|remove|github>");
}

async function githubPreviewCommand(args) {
  const action = args.shift();
  const values = positionals(args);
  if (action === "status") {
    if (values.length > 1) {
      throw new CliError("Usage: clank preview github status [directory] [--json]");
    }
    const root = resolve(values[0] ?? ".");
    const { profile, link } = await linkedContext(root);
    const result = await platformRequest(
      profile.server,
      `/api/projects/${encodeURIComponent(link.projectId)}/github-previews`,
      { token: profile.token },
    );
    if (flag(args, "json")) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (!result.binding) {
      console.log("GitHub pull-request previews are not connected.");
      console.log(
        `Runtime eligible: ${result.policy.eligible ? "yes" : "no"} · isolated runtime required`,
      );
      return;
    }
    console.log(`Repository: ${result.binding.repository} (${result.binding.repositoryId})`);
    console.log(`Deploy workflow: ${result.binding.deployWorkflow}`);
    console.log(`Cleanup workflow: ${result.binding.cleanupWorkflow}`);
    console.log(`Trusted base ref: ${result.binding.cleanupRef}`);
    console.log("Authentication: GitHub Actions OIDC · no static Clank token");
    return;
  }
  if (action === "configure") {
    if (values.length < 1 || values.length > 2) {
      throw new CliError(
        "Usage: clank preview github configure <owner/repository> [directory] [--repository-id <id> --cleanup-ref refs/heads/<branch>] [--no-workflows]",
      );
    }
    const repository = githubRepository(values[0]);
    const root = resolve(values[1] ?? ".");
    const deployWorkflow = githubWorkflowPath(
      option(args, "deploy-workflow") ?? ".github/workflows/clank-preview.yml",
    );
    const cleanupWorkflow = githubWorkflowPath(
      option(args, "cleanup-workflow")
        ?? ".github/workflows/clank-preview-cleanup.yml",
    );
    if (deployWorkflow === cleanupWorkflow) {
      throw new CliError(
        "Deploy and cleanup must use separate GitHub workflow files.",
        "INVALID_GITHUB_WORKFLOW",
      );
    }
    const repositoryIdentity = await resolveGithubRepository(
      repository,
      option(args, "repository-id"),
    );
    const cleanupRef = githubBranchRef(
      option(args, "cleanup-ref") ?? repositoryIdentity.defaultRef,
    );
    const { profile, link } = await linkedContext(root);
    const generated = flag(args, "no-workflows")
      ? []
      : githubPreviewWorkflows({
        server: profile.server,
        projectId: link.projectId,
        deployWorkflow,
        cleanupWorkflow,
        cleanupRef,
      });
    for (const file of generated) {
      await inspectGeneratedWorkflow(root, file, flag(args, "force"));
    }
    const connected = await platformRequest(
      profile.server,
      `/api/projects/${encodeURIComponent(link.projectId)}/github-previews`,
      {
        method: "PUT",
        token: profile.token,
        body: {
          repository,
          repositoryId: repositoryIdentity.repositoryId,
          cleanupRef,
          deployWorkflow,
          cleanupWorkflow,
        },
      },
    );
    const writes = [];
    for (const file of generated) {
      writes.push(await writeGeneratedWorkflow(root, file, flag(args, "force")));
    }
    const result = {
      protocol: "clank-github-preview-configuration/1",
      ok: true,
      projectId: link.projectId,
      server: profile.server,
      binding: connected.binding,
      authentication: {
        method: "github_actions_oidc",
        staticSecretRequired: false,
      },
      workflows: writes,
    };
    if (flag(args, "json")) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`Connected ${repository} to project ${link.projectId}.`);
    console.log("Authentication: GitHub Actions OIDC (no Clank token or GitHub secret).");
    for (const write of writes) {
      console.log(`${write.changed ? "Wrote" : "Unchanged"} ${write.path}`);
    }
    console.log("Commit and push the workflow files to begin creating pull-request previews.");
    return;
  }
  if (action === "disconnect") {
    if (values.length > 1) {
      throw new CliError(
        'Usage: clank preview github disconnect [directory] --confirm="disconnect-github-previews <owner/repository>"',
      );
    }
    const confirmation = option(args, "confirm");
    if (!confirmation) {
      throw new CliError(
        'Pass --confirm="disconnect-github-previews <owner/repository>".',
        "CONFIRMATION_REQUIRED",
      );
    }
    const root = resolve(values[0] ?? ".");
    const { profile, link } = await linkedContext(root);
    const result = await platformRequest(
      profile.server,
      `/api/projects/${encodeURIComponent(link.projectId)}/github-previews`,
      {
        method: "DELETE",
        token: profile.token,
        body: { confirmation },
      },
    );
    if (flag(args, "json")) console.log(JSON.stringify(result, null, 2));
    else console.log("Disconnected GitHub pull-request previews and revoked their temporary identities.");
    return;
  }
  throw new CliError("Usage: clank preview github <configure|status|disconnect>");
}

async function githubPreviewContext(args, operation, requestedPreviewName) {
  if (process.env.GITHUB_ACTIONS !== "true") {
    throw new CliError(
      "--github can only exchange an identity inside GitHub Actions.",
      "GITHUB_ACTIONS_REQUIRED",
    );
  }
  const server = normalizeServer(option(args, "server") ?? DEFAULT_PLATFORM_SERVER);
  const serverUrl = new URL(server);
  if (serverUrl.protocol !== "https:" || server !== serverUrl.origin) {
    throw new CliError(
      "GitHub preview federation requires --server to be an HTTPS origin.",
      "GITHUB_OIDC_HTTPS_REQUIRED",
    );
  }
  const projectId = option(args, "project");
  if (!projectId || !/^[A-Za-z0-9_-]{8,128}$/u.test(projectId)) {
    throw new CliError(
      "GitHub preview federation requires a valid --project <id>.",
      "INVALID_PROJECT_ID",
    );
  }
  if (
    requestedPreviewName !== undefined
    && !/^pull-[1-9][0-9]{0,9}$/u.test(requestedPreviewName)
  ) {
    throw new CliError(
      "GitHub cleanup preview names must use pull-<number>.",
      "INVALID_PREVIEW_NAME",
    );
  }
  const identity = await requestGithubActionsOidcToken(server);
  const exchanged = await platformRequest(
    server,
    "/api/preview-identities/github",
    {
      method: "POST",
      body: {
        token: identity,
        projectId,
        operation,
        ...(requestedPreviewName === undefined
          ? {}
          : { previewName: requestedPreviewName }),
      },
    },
  );
  if (
    exchanged.protocol !== "clank-github-preview-identity/1"
    || exchanged.projectId !== projectId
    || exchanged.operation !== operation
    || typeof exchanged.accessToken !== "string"
    || !/^pull-[1-9][0-9]{0,9}$/u.test(exchanged.previewName)
    || (
      requestedPreviewName !== undefined
      && exchanged.previewName !== requestedPreviewName
    )
    || !Number.isSafeInteger(exchanged.expiresAt)
    || exchanged.expiresAt <= Date.now()
  ) {
    throw new CliError(
      "The platform returned an invalid GitHub preview identity.",
      "INVALID_PLATFORM_RESPONSE",
    );
  }
  return {
    profile: {
      server,
      token: exchanged.accessToken,
      expiresAt: exchanged.expiresAt,
    },
    link: { version: 1, server, projectId },
    previewName: exchanged.previewName,
  };
}

export async function requestGithubActionsOidcToken(
  audience,
  environment = process.env,
  fetcher = fetch,
) {
  const requestUrlValue = environment.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = environment.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (
    typeof requestUrlValue !== "string"
    || requestUrlValue.length < 20
    || requestUrlValue.length > 4_096
    || typeof requestToken !== "string"
    || requestToken.length < 20
    || requestToken.length > 16 * 1024
    || /[^\x21-\x7e]/u.test(requestToken)
  ) {
    throw new CliError(
      "GitHub did not provide an OIDC request identity. Grant the job id-token: write.",
      "GITHUB_OIDC_UNAVAILABLE",
    );
  }
  let requestUrl;
  try {
    requestUrl = new URL(requestUrlValue);
  } catch {
    throw new CliError("GitHub provided an invalid OIDC endpoint.", "GITHUB_OIDC_UNAVAILABLE");
  }
  if (
    requestUrl.protocol !== "https:"
    || requestUrl.username
    || requestUrl.password
    || requestUrl.hash
    || (
      requestUrl.hostname !== "token.actions.githubusercontent.com"
      && !requestUrl.hostname.endsWith(".actions.githubusercontent.com")
    )
  ) {
    throw new CliError("GitHub provided an invalid OIDC endpoint.", "GITHUB_OIDC_UNAVAILABLE");
  }
  requestUrl.searchParams.set("audience", audience);
  const signal = AbortSignal.timeout(10_000);
  let response;
  try {
    response = await fetcher(requestUrl, {
      method: "GET",
      redirect: "error",
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal,
      headers: {
        accept: "application/json",
        "accept-encoding": "identity",
        authorization: `Bearer ${requestToken}`,
      },
    });
  } catch (error) {
    if (signal.aborted || error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new CliError("GitHub OIDC request timed out.", "GITHUB_OIDC_UNAVAILABLE");
    }
    throw new CliError("Could not request a GitHub OIDC identity.", "GITHUB_OIDC_UNAVAILABLE");
  }
  if (
    response.status !== 200
    || response.redirected
    || response.url !== requestUrl.href
    || response.headers.has("content-encoding")
    || !response.headers.get("content-type")?.toLowerCase().startsWith("application/json")
  ) {
    await response.body?.cancel();
    throw new CliError("GitHub returned an invalid OIDC response.", "GITHUB_OIDC_UNAVAILABLE");
  }
  let payload;
  try {
    const bytes = await readResponseBytes(response, 32 * 1024);
    payload = JSON.parse(CLI_STRICT_UTF8.decode(bytes));
  } catch {
    throw new CliError("GitHub returned an invalid OIDC response.", "GITHUB_OIDC_UNAVAILABLE");
  }
  if (
    !plainRecord(payload)
    || Object.keys(payload).some((key) => key !== "value")
    || typeof payload.value !== "string"
    || payload.value.length < 100
    || payload.value.length > 16 * 1024
    || /[^A-Za-z0-9_.-]/u.test(payload.value)
  ) {
    throw new CliError("GitHub returned an invalid OIDC response.", "GITHUB_OIDC_UNAVAILABLE");
  }
  return payload.value;
}

function githubRepository(value) {
  if (
    typeof value !== "string"
    || value.length > 201
    || !/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,99})\/[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,99})$/u
      .test(value)
  ) {
    throw new CliError(
      "GitHub repository must use owner/repository.",
      "INVALID_GITHUB_REPOSITORY",
    );
  }
  return value.toLowerCase();
}

function githubWorkflowPath(value) {
  if (
    typeof value !== "string"
    || value.length > 200
    || !/^\.github\/workflows\/[A-Za-z0-9][A-Za-z0-9_.-]{0,159}\.ya?ml$/u.test(value)
  ) {
    throw new CliError(
      "GitHub workflow paths must be files directly under .github/workflows.",
      "INVALID_GITHUB_WORKFLOW",
    );
  }
  return value;
}

function githubBranchRef(value) {
  if (
    typeof value !== "string"
    || value.length > 300
    || !/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(value)
    || value.includes("..")
    || value.includes("//")
    || value.includes("@{")
    || value.includes("/.")
    || value.endsWith("/")
    || value.endsWith(".")
    || value.endsWith(".lock")
  ) {
    throw new CliError(
      "Pass the trusted base branch as --cleanup-ref=refs/heads/<branch>.",
      "INVALID_GITHUB_REF",
    );
  }
  return value;
}

async function resolveGithubRepository(repository, explicit) {
  if (explicit !== undefined) {
    if (!/^[1-9][0-9]{0,19}$/u.test(explicit)) {
      throw new CliError(
        "--repository-id must be GitHub's immutable numeric repository ID.",
        "INVALID_GITHUB_REPOSITORY",
      );
    }
    return {
      repositoryId: explicit,
      defaultRef: undefined,
    };
  }
  const endpoint = `https://api.github.com/repos/${repository
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
  const signal = AbortSignal.timeout(10_000);
  let response;
  try {
    response = await fetch(endpoint, {
      method: "GET",
      redirect: "error",
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal,
      headers: {
        accept: "application/vnd.github+json",
        "accept-encoding": "identity",
        "user-agent": `clank-cli/${packageJson.version}`,
        "x-github-api-version": "2022-11-28",
      },
    });
  } catch {
    throw new CliError(
      "Could not resolve the GitHub repository ID. Pass --repository-id <id> for private repositories.",
      "GITHUB_REPOSITORY_LOOKUP_FAILED",
    );
  }
  if (
    response.status !== 200
    || response.redirected
    || response.url !== endpoint
    || response.headers.has("content-encoding")
    || !response.headers.get("content-type")?.toLowerCase().startsWith("application/json")
  ) {
    await response.body?.cancel();
    throw new CliError(
      "Could not resolve the GitHub repository ID. Pass --repository-id <id> for private repositories.",
      "GITHUB_REPOSITORY_LOOKUP_FAILED",
    );
  }
  let payload;
  try {
    payload = JSON.parse(CLI_STRICT_UTF8.decode(
      await readResponseBytes(response, 256 * 1024),
    ));
  } catch {
    throw new CliError(
      "GitHub returned an invalid repository response. Pass --repository-id <id>.",
      "GITHUB_REPOSITORY_LOOKUP_FAILED",
    );
  }
  if (
    !plainRecord(payload)
    || !Number.isSafeInteger(payload.id)
    || payload.id < 1
    || typeof payload.full_name !== "string"
    || payload.full_name.toLowerCase() !== repository
  ) {
    throw new CliError(
      "GitHub returned a mismatched repository. Pass --repository-id <id>.",
      "GITHUB_REPOSITORY_LOOKUP_FAILED",
    );
  }
  if (
    typeof payload.default_branch !== "string"
    || payload.default_branch.length < 1
    || payload.default_branch.length > 280
  ) {
    throw new CliError(
      "GitHub did not return a safe default branch. Pass --cleanup-ref=refs/heads/<branch>.",
      "GITHUB_REPOSITORY_LOOKUP_FAILED",
    );
  }
  return {
    repositoryId: String(payload.id),
    defaultRef: `refs/heads/${payload.default_branch}`,
  };
}

function githubPreviewWorkflows(options) {
  const project = shellSingleQuote(options.projectId);
  const server = shellSingleQuote(options.server);
  const packageSpec = shellSingleQuote(`@clank.run/framework@${packageJson.version}`);
  const baseBranch = JSON.stringify(options.cleanupRef.slice("refs/heads/".length));
  return [{
    path: options.deployWorkflow,
    contents: `# Generated by Clank. Re-run "clank preview github configure" to update.
name: Clank pull-request preview

on:
  pull_request:
    types: [opened, reopened, synchronize]
    branches: [${baseBranch}]

permissions:
  contents: read
  id-token: write

concurrency:
  group: clank-preview-\${{ github.repository_id }}-\${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  deploy:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - name: Check out the pull-request merge revision
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - name: Select supported Node
        uses: actions/setup-node@820762786026740c76f36085b0efc47a31fe5020 # v7.0.0
        with:
          node-version: "24"
          package-manager-cache: false

      - name: Install the locked dependency graph without lifecycle scripts
        run: npm ci --ignore-scripts --no-audit --no-fund

      - name: Build and deploy the isolated preview
        run: npx --no-install clank preview deploy --github --project=${project} --server=${server} --json
`,
  }, {
    path: options.cleanupWorkflow,
    contents: `# Generated by Clank. This trusted-base workflow never checks out pull-request code.
name: Remove Clank pull-request preview

on:
  pull_request_target:
    types: [closed]
    branches: [${baseBranch}]

permissions:
  contents: none
  id-token: write

concurrency:
  group: clank-preview-\${{ github.repository_id }}-\${{ github.event.pull_request.number }}
  cancel-in-progress: false

jobs:
  remove:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - name: Select supported Node
        uses: actions/setup-node@820762786026740c76f36085b0efc47a31fe5020 # v7.0.0
        with:
          node-version: "24"
          package-manager-cache: false

      - name: Remove the isolated preview and its data
        run: npm exec --yes --package=${packageSpec} -- clank preview remove 'pull-\${{ github.event.pull_request.number }}' --github --project=${project} --server=${server} --json
`,
  }];
}

async function inspectGeneratedWorkflow(root, file, force) {
  const rootMetadata = await lstat(root);
  if (rootMetadata.isSymbolicLink() || !rootMetadata.isDirectory()) {
    throw new CliError("Workflow target must be a real project directory.", "UNSAFE_TARGET");
  }
  const destination = resolve(root, file.path);
  if (!inside(root, destination)) {
    throw new CliError("Generated workflow escaped the project.", "UNSAFE_TARGET");
  }
  await inspectWorkflowParents(root, file.path, false);
  try {
    const metadata = await lstat(destination);
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      throw new CliError(`Refusing unsafe workflow target: ${file.path}`, "UNSAFE_TARGET");
    }
    const existing = await readFile(destination, "utf8");
    if (existing !== file.contents && !force) {
      throw new CliError(
        `Refusing to overwrite ${file.path}. Re-run with --force after reviewing it.`,
        "WORKFLOW_EXISTS",
      );
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function writeGeneratedWorkflow(root, file, force) {
  await inspectGeneratedWorkflow(root, file, force);
  await inspectWorkflowParents(root, file.path, true);
  const destination = resolve(root, file.path);
  try {
    if (await readFile(destination, "utf8") === file.contents) {
      return { path: file.path, changed: false };
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temporary = `${destination}.clank-${process.pid}-${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, file.contents, {
      encoding: "utf8",
      mode: 0o644,
      flag: "wx",
    });
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
  return { path: file.path, changed: true };
}

async function inspectWorkflowParents(root, path, create) {
  const parts = relative(root, resolve(root, dirname(path))).split(/[\\/]/u)
    .filter(Boolean);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    let metadata;
    try {
      metadata = await lstat(current);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      if (!create) return;
      await mkdir(current, { mode: 0o755 });
      metadata = await lstat(current);
    }
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      throw new CliError(
        `Refusing unsafe workflow directory: ${relative(root, current)}`,
        "UNSAFE_TARGET",
      );
    }
  }
}

function shellSingleQuote(value) {
  return `'${String(value).replaceAll("'", "'\"'\"'")}'`;
}

function validateShadowStatus(payload, selected) {
  const invalid = () => { throw new CliError("Shadow status is unavailable: the platform returned an invalid status document.", "SHADOW_UNAVAILABLE"); };
  const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const shape = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
  const integer = (value, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= minimum && value <= maximum;
  const id = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  const timestamp = value => integer(value,1);
  const canonicalBase64 = value => /^[A-Za-z0-9_-]+$/.test(value) && value.length%4!==1
    && (value.length%4!==2 || /[AQgw]$/.test(value)) && (value.length%4!==3 || /[AEIMQUYcgkosw048]$/.test(value));
  const cursor = value => { if(typeof value!=="string" || value.length>512)return false;const parts=value.split(".");return parts.length===3 && parts[0]==="clankshc1" && canonicalBase64(parts[1]) && parts[2].length===43 && canonicalBase64(parts[2]); };
  const policy = (value, configured = false) => {
    const bounds = configured ? {maxDurationMs:1_800_000,maxAttempts:10_000,maxConcurrent:16,maxResponseBytes:65_536,maxRequestMs:10_000,maxReports:100} : {durationMs:1_800_000,maxAttempts:10_000,maxConcurrent:16,maxResponseBytes:65_536,requestMs:10_000};
    const percent = configured ? "maxSamplePercent" : "samplePercent";
    return shape(value, ["readPaths","methods",percent,...Object.keys(bounds),...(configured ? ["revision"] : [])])
      && Array.isArray(value.readPaths) && value.readPaths.length > 0 && value.readPaths.length <= 32
      && new Set(value.readPaths).size === value.readPaths.length
      && value.readPaths.every((path,index) => (index===0 || value.readPaths[index-1]<path) && typeof path === "string" && path.length <= 256 && /^\/[A-Za-z0-9/_.~-]*$/u.test(path)
        && !path.includes("//") && !path.split("/").some(segment => segment === "." || segment === ".."))
      && Array.isArray(value.methods) && value.methods.length > 0 && value.methods.length <= 2 && new Set(value.methods).size === value.methods.length && value.methods.every((method,index) => (method === "GET" || method === "HEAD") && (index===0 || value.methods[index-1]<method))
      && Number.isFinite(value[percent]) && value[percent] >= 0.01 && value[percent] <= 100
      && Object.entries(bounds).every(([key,max]) => integer(value[key],1,max)) && (!configured || integer(value.revision,1));
  };
  const report = (value, maxAttempts) => {
    const versioned=object(value)&&Object.hasOwn(value,"protocol");
    if (!shape(value,versioned?["protocol","counters","latency","skips"]:["counters","latency"])) return false;
    const skipNames=["ineligible","sampled-out","capacity","attempt-limit","handoff-timeout","withdrawn"];
    if(versioned && (value.protocol!==2 || !shape(value.skips,skipNames) || !skipNames.every(key=>integer(value.skips[key],0,2147483647))))return false;
    const counts = value.counters, names = ["reserved","settled","comparable","statusClassEqual","statusClassDifferent","mediaTypeEqual","mediaTypeDifferent","bothComplete"];
    const reasons = ["not-submitted","candidate-timeout","candidate-oversized","candidate-error","primary-incomplete","primary-oversized","cancelled","authority-lost","interrupted","persistence-uncertain","content-type-invalid"];
    if (!shape(counts,[...names,"unknown"]) || !names.every(name => integer(counts[name],0,maxAttempts)) || !shape(counts.unknown,reasons)
      || !reasons.every(reason => integer(counts.unknown[reason],0,counts.settled))) return false;
    const incomplete = counts.unknown["not-submitted"] + counts.unknown["candidate-timeout"] + counts.unknown["candidate-oversized"]
      + counts.unknown["candidate-error"] + counts.unknown["primary-incomplete"] + counts.unknown["primary-oversized"];
    if (counts.settled > counts.reserved || counts.bothComplete > counts.settled - incomplete || counts.comparable > counts.bothComplete
      || counts.statusClassEqual + counts.statusClassDifferent !== counts.comparable || counts.mediaTypeEqual + counts.mediaTypeDifferent !== counts.comparable
      || counts.comparable + Object.values(counts.unknown).reduce((total,count) => total + count,0) !== counts.settled || !shape(value.latency,["primary","candidate"])) return false;
    return [value.latency.primary,value.latency.candidate].every(latency => shape(latency,["cumulative","overflow","unknown"])
      && Array.isArray(latency.cumulative) && latency.cumulative.length === 12
      && latency.cumulative.every((count,index) => integer(count,0,counts.settled) && (index === 0 || count >= latency.cumulative[index-1]))
      && integer(latency.overflow,0,counts.settled) && integer(latency.unknown,0,counts.settled)
      && latency.cumulative[11] + latency.overflow + latency.unknown === counts.settled);
  };
  const session = row => {
    if (!shape(row,["sessionId","operationId","controllerEpoch","epoch","policyRevision","releaseId","artifactSha256","primary","phase","outcome","stopRequested","cleanupRequired","reportAvailable","policy","snapshot","report","createdAt","expiresAt","updatedAt","nextAction"])
      || !id(row.sessionId) || !id(row.operationId) || !id(row.releaseId) || !digest(row.artifactSha256)
      || !integer(row.controllerEpoch,1) || !integer(row.epoch,row.controllerEpoch,payload.epoch) || !integer(row.policyRevision,1)
      || !shape(row.primary,["releaseId","generation"]) || !id(row.primary.releaseId) || !integer(row.primary.generation,1)
      || !["binding","preparing","observing","retiring","retired","complete"].includes(row.phase)
      || !(row.outcome === null || ["stopped","expired","attempt-limit","interrupted","authority-revoked","policy-changed","primary-changed","provider-error"].includes(row.outcome))
      || typeof row.stopRequested !== "boolean" || typeof row.cleanupRequired !== "boolean" || typeof row.reportAvailable !== "boolean"
      || !policy(row.policy) || ![row.createdAt,row.expiresAt,row.updatedAt].every(timestamp) || !["none","wait","stop","recover","review"].includes(row.nextAction)) invalid();
    if (row.snapshot !== null && (!shape(row.snapshot,["sha256","bytes","providerStartedAt","providerCompletedAt","platformObservedAt","elapsedSinceObservationMs","crossHostFreshness"])
      || !digest(row.snapshot.sha256) || !integer(row.snapshot.bytes,1,2*1024*1024*1024-2*1024*1024-100*1024*1024-32) || ![row.snapshot.providerStartedAt,row.snapshot.providerCompletedAt,row.snapshot.platformObservedAt].every(timestamp) || !(row.snapshot.elapsedSinceObservationMs===null || integer(row.snapshot.elapsedSinceObservationMs))
      || row.snapshot.crossHostFreshness !== "unknown")) invalid();
    if (row.reportAvailable !== (row.report!==null) || row.report !== null && !report(row.report,row.policy.maxAttempts)) invalid();
    const terminal=["retiring","retired","complete"].includes(row.phase);
    if ((row.outcome!==null)!==terminal || row.cleanupRequired!==(row.phase!=="complete") || row.releaseId===row.primary.releaseId
      || row.updatedAt<row.createdAt || row.expiresAt!==row.createdAt+row.policy.durationMs
      || row.nextAction!==(row.phase==="complete"?"none":row.phase==="retiring"||row.phase==="retired"?"recover":row.stopRequested?"wait":"stop")
      || row.phase==="observing" && row.snapshot===null || row.phase==="binding" && (row.snapshot!==null || row.report===null || row.report.counters.reserved!==0 || row.report.protocol===2 && Object.values(row.report.skips).some(Boolean))
      || row.phase!=="complete" && row.report===null
      || ["retired","complete"].includes(row.phase) && row.report!==null && row.report.counters.reserved!==row.report.counters.settled)invalid();
    if(row.snapshot && (row.snapshot.providerCompletedAt<row.snapshot.providerStartedAt || row.snapshot.platformObservedAt<row.createdAt || row.snapshot.platformObservedAt>row.updatedAt))invalid();
  };
  if (!object(payload) || payload.ok !== true || typeof payload.enabled !== "boolean" || !integer(payload.epoch)) invalid();
  if (selected !== undefined) {
    if (!shape(payload,["ok","enabled","epoch","session"])) invalid();
    session(payload.session); if (payload.session.sessionId !== selected) invalid();
  } else {
    if (!shape(payload,["ok","enabled","epoch","policy","sessions","nextBefore"]) || !(payload.enabled ? policy(payload.policy,true) : payload.policy === null)
      || !Array.isArray(payload.sessions) || payload.sessions.length > 20
      || !(payload.nextBefore === null || payload.sessions.length>0 && cursor(payload.nextBefore))) invalid();
    payload.sessions.forEach(session);
    if (new Set(payload.sessions.map(row => row.sessionId)).size !== payload.sessions.length || payload.sessions.some((row,index)=>index>0 && row.controllerEpoch>=payload.sessions[index-1].controllerEpoch)) invalid();
  }
}

async function shadowCommand(args) {
  const action = args.shift(), values = positionals(args), session = option(args, "session");
  if (action !== "status" || values.length > 1) throw new CliError(COMMANDS.shadow.usage);
  if (optionArguments(args).filter(value => value === "--session" || value.startsWith("--session=")).length > 1) throw new CliError("Pass --session only once.");
  if (session !== undefined && (typeof session !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(session))) throw new CliError("Pass an exact shadow session ID from status.");
  const { profile, link } = await linkedContext(resolve(values[0] ?? "."));
  const payload = await platformRequest(profile.server, `/api/projects/${encodeURIComponent(link.projectId)}/shadow${session === undefined ? "" : "/" + encodeURIComponent(session)}`, { token: profile.token });
  validateShadowStatus(payload, session);
  // The launcher exits after this command returns: keep the real pipe write owned.
  const output = [], line = value => output.push(stripVTControlCharacters(String(value)));
  const publish = text => new Promise((resolve, reject) => {
    const failed = error => reject(error);
    process.stdout.once("error", failed);
    try { process.stdout.write(text, error => {
      if (error) { reject(error); return; }
      process.stdout.removeListener("error", failed); resolve();
    }); } catch (error) { process.stdout.removeListener("error", failed); reject(error); }
  });
  if (flag(args, "json")) { await publish(JSON.stringify(payload, null, 2) + "\n"); return; }
  line(`Shadow policy: ${payload.enabled ? "enabled" : "disabled"}. Status version: ${payload.epoch}.`);
  const sessions = payload.session ? [payload.session] : payload.sessions ?? [];
  if (!sessions.length) line("No shadow sessions retained.");
  for (const row of sessions) {
    line(`${row.sessionId}  ${row.phase}${row.outcome ? " · " + row.outcome : ""}`);
    line(`Operation: ${row.operationId}; original controller epoch: ${row.controllerEpoch}; status version: ${row.epoch}.`);
    line(`Candidate: ${row.releaseId}; artifact: ${row.artifactSha256}. Primary: ${row.primary?.releaseId ?? "not bound"}; generation: ${row.primary?.generation ?? "unknown"}.`);
    line(`Policy revision: ${row.policyRevision}; limits: ${JSON.stringify(row.policy)}.`);
    line(`Cleanup: ${row.cleanupRequired ? "required or uncertain" : "acknowledged"}. Stop requested: ${Boolean(row.stopRequested)}. Next action: ${row.nextAction}.`);
    if (row.snapshot) {
      const checkpoint = row.snapshot;
      line(`Isolated checkpoint: ${checkpoint.sha256}; ${checkpoint.bytes} bytes. Provider acquisition: ${checkpoint.providerStartedAt ?? "unknown"} through ${checkpoint.providerCompletedAt ?? "unknown"}.`);
      line(`Platform observed: ${checkpoint.platformObservedAt ?? "unknown"}; elapsed since observation: ${checkpoint.elapsedSinceObservationMs === null ? "unavailable after restart" : checkpoint.elapsedSinceObservationMs + "ms"}. Cross-host freshness is unknown.`);
    } else line("No verified checkpoint reported. Cross-host freshness is unknown.");
    if (!row.reportAvailable) line("Full report unavailable; retained state and replay receipts remain authoritative.");
    if (row.report) {
      const counts = row.report.counters;
      line(`${counts.reserved} reserved; ${counts.settled} settled; ${counts.comparable} comparable; ${counts.bothComplete} both complete.`);
      line(`Comparable denominator ${counts.comparable}: status ${counts.statusClassEqual} equal / ${counts.statusClassDifferent} different; media type ${counts.mediaTypeEqual} equal / ${counts.mediaTypeDifferent} different.`);
      line(`Unknown outcomes: ${JSON.stringify(counts.unknown)}.`);
      if(row.report.protocol===2)line(`Skipped observations (best-effort lower bounds, excluded from comparison denominators): ${JSON.stringify(row.report.skips)}.`);
      const limits = [1,5,10,25,50,100,250,500,1000,2500,5000,10000];
      for (const side of ["primary", "candidate"]) {
        const latency = row.report.latency[side];
        line(`${side} cumulative latency counts (population ${counts.settled} settled): ${limits.map((ms,index) => "<=" + ms + "ms:" + latency.cumulative[index]).join(" ")}; overflow:${latency.overflow}; unknown:${latency.unknown}.`);
      }
    }
  }
  if (payload.nextBefore) line("Older sessions are available in the Console; use --session for an exact retained session.");
  line("Transport aggregates do not establish semantic correctness or deployment approval. This command is read-only; use the Console for exact-session stop.");
  await publish(output.join("\n") + "\n");
}

async function canaryCommand(args) {
  const action = args.shift(), values = positionals(args);
  const allowed = { status: ["json"], recover: ["json", "expected-epoch"] }[action];
  if (!allowed) throw new CliError(COMMANDS.canary.usage);
  for (const argument of optionArguments(args)) {
    if (argument.startsWith("--") && !allowed.includes(argument.slice(2).split("=", 1)[0])) {
      throw new CliError(`Option ${argument.split("=", 1)[0]} does not apply to canary ${action}.`);
    }
  }
  let body;
  if (action === "recover") {
    const operationId = values.shift(), epoch = option(args, "expected-epoch");
    if (typeof operationId !== "string" || !/^canary_[A-Za-z0-9_-]{1,121}$/.test(operationId)) throw new CliError("Pass the exact operation ID from canary status.");
    if (typeof epoch !== "string" || !/^[1-9]\d*$/.test(epoch) || !Number.isSafeInteger(Number(epoch))) throw new CliError("Pass the exact --expected-epoch from canary status.");
    body = { operationId, expectedEpoch: Number(epoch) };
  }
  if (values.length > 1) throw new CliError(COMMANDS.canary.usage);
  const { profile, link } = await linkedContext(resolve(values[0] ?? "."));
  const payload = await platformRequest(profile.server, `/api/projects/${encodeURIComponent(link.projectId)}/canary${body ? "/recover" : ""}`, {
    token: profile.token, ...(body ? { method: "POST", body, timeoutMs: PLATFORM_DEPLOY_TIMEOUT_MS } : {}),
  });
  if (flag(args, "json")) { console.log(JSON.stringify(payload, null, 2)); return; }
  if (action === "status") console.log(`Measurement policy: ${payload.enabled ? "enabled" : "disabled"}.`);
  if (payload.provider) {
    const row = payload.provider;
    console.log(`${row.operationId}  epoch ${row.controllerEpoch}  ${row.phase}${row.outcome ? " · " + row.outcome : ""}`);
    console.log(`Release: ${row.releaseId}. Cleanup: ${row.cleanupRequired ? "required" : "acknowledged"}.`);
    if (row.reason) console.log(row.reason);
  } else console.log("No provider canary operation retained.");
  for (const row of payload.canaries ?? []) console.log(`${row.releaseId}  ${row.state}  stage ${row.stage + 1}  ${row.trafficPercent}% traffic  ${row.samples} samples  ${(row.errorRate * 100).toFixed(2)}% errors  p95 ${row.p95Ms}ms${row.reason ? " · " + row.reason : ""}`);
  if (action === "recover") console.log("Cleanup was requested for the exact candidate; this command does not promote a release. Inspect status before another action.");
}

async function status() {
  const { profile, link } = await linkedContext(process.cwd());
  const payload = await platformRequest(profile.server, `/api/projects/${link.projectId}`, { token: profile.token });
  console.log(`${payload.project.slug} (${payload.project.id})`);
  console.log(`Active release: ${payload.activeRelease?.id ?? "none"}`);
  console.log(`Status: ${payload.activeRelease?.status ?? "not deployed"}`);
  console.log(`Port: ${payload.project.port}`);
}

async function releases(args) {
  const { profile, link } = await linkedContext(process.cwd());
  const values = positionals(args);
  if (values[0] === "delete") {
    const releaseId = values[1];
    const confirmation = option(args, "confirm");
    if (!releaseId || !confirmation) {
      throw new CliError('Usage: clank releases delete <release-id> --confirm="delete-release <slug> <release-id>"');
    }
    await platformRequest(
      profile.server,
      `/api/projects/${link.projectId}/releases/${encodeURIComponent(releaseId)}`,
      {
        method: "DELETE",
        token: profile.token,
        body: {
          confirmation,
          allowRollbackLoss: flag(args, "allow-rollback-loss"),
        },
      },
    );
    console.log(`Removed release storage ${releaseId}.`);
    return;
  }
  if (values.length) throw new CliError("Usage: clank releases");
  const payload = await platformRequest(profile.server, `/api/projects/${link.projectId}/releases`, { token: profile.token });
  for (const release of payload.releases) {
    console.log(`${release.id}  ${release.status.padEnd(8)}  ${release.artifactAvailable ? `${release.storageBytes} bytes` : "removed"}  ${release.digest.slice(0, 12)}  ${new Date(release.createdAt).toISOString()}`);
  }
  console.log(`Usage: ${payload.usage.releases}/${payload.limits.releases} artifacts, ${payload.usage.storageBytes}/${payload.limits.storageBytes} bytes.`);
}

async function logs(args) {
  const { profile, link } = await linkedContext(process.cwd());
  const limit = option(args, "limit") ?? "200";
  const payload = await platformRequest(profile.server, `/api/projects/${link.projectId}/logs?limit=${encodeURIComponent(limit)}`, { token: profile.token });
  for (const entry of payload.logs) {
    console.log(`${new Date(entry.createdAt).toISOString()} ${entry.stream.padEnd(8)} ${entry.message}`);
  }
}

async function rollback(args) {
  const releaseId = positionals(args)[0];
  if (!releaseId) throw new CliError("Usage: clank rollback <release-id>");
  const { profile, link } = await linkedContext(process.cwd());
  let reviewed = {};
  if (["key", "expected-active", "expected-activation"].some(name => option(args, name))) {
    const key = option(args, "key"), active = option(args, "expected-active"), sequence = option(args, "expected-activation");
    if (typeof key !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(key) || typeof active !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(active)
      || typeof sequence !== "string" || !/^[1-9]\d*$/.test(sequence) || !Number.isSafeInteger(Number(sequence))) throw new CliError("For gated rollback pass --key, --expected-active and --expected-activation from dependency get; keep them unchanged on retry.");
    reviewed = { idempotencyKey: key, expectedActiveReleaseId: active, expectedActivationSequence: Number(sequence) };
  }
  const payload = await platformRequest(profile.server, `/api/projects/${link.projectId}/rollback`, {
    method: "POST",
    token: profile.token,
    timeoutMs: PLATFORM_DEPLOY_TIMEOUT_MS,
    body: {
      releaseId, ...reviewed, ...(cliDependencyVersion(args) === undefined ? {} : { expectedDependencyVersion: cliDependencyVersion(args) }), ...(cliDependencyCheck(args) === undefined ? {} : { dependencyCheckId: cliDependencyCheck(args) }),
      restoreData: flag(args, "restore-data"),
      ...(option(args, "confirm") ? { confirmation: option(args, "confirm") } : {}),
    },
  });
  if (flag(args, "json")) console.log(JSON.stringify(payload, null, 2));
  else console.log(`Active release: ${payload.release.id}`);
}

async function recoveryCommand(args) {
  const action=args.shift(),allowed={status:["json"],checkpoint:["key","expected-version","json"],"restore-plan":["request","json"]}[action];
  if(!allowed)throw new CliError(COMMANDS.recovery.usage);
  for(const argument of optionArguments(args)){const name=argument.slice(2).split("=",1)[0];if(argument.startsWith("--")&&!allowed.includes(name))throw new CliError(`--${name} does not apply to recovery ${action}.`);}
  const values=positionals(args);if(values.length>1)throw new CliError(COMMANDS.recovery.usage);
  let request;
  if(action==="restore-plan"){
    const file=option(args,"request");if(!file)throw new CliError("Pass --request with the proposed operationId, checkpointId, expectedVersion, throughSequence, name and slug.");
    request=await readBoundedJsonFile(resolve(file),"Recovery restore plan",8192);
    const keys=["operationId","checkpointId","expectedVersion","throughSequence","name","slug"];
    if(!request||typeof request!=="object"||Array.isArray(request)||Object.keys(request).length!==keys.length||keys.some(key=>!Object.hasOwn(request,key))||typeof request.operationId!=="string"||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(request.operationId)||typeof request.checkpointId!=="string"||!/^pitr_[0-9a-f]{64}$/u.test(request.checkpointId)||!Number.isSafeInteger(request.expectedVersion)||request.expectedVersion<1||!Number.isSafeInteger(request.throughSequence)||request.throughSequence<0||typeof request.name!=="string"||!request.name.trim()||request.name.length>100||typeof request.slug!=="string"||request.slug.length>50||!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(request.slug))throw new CliError("Use an exact bounded recovery plan with a canonical destination slug and retained checkpoint.");
  }
  let checkpoint;
  if(action==="checkpoint"){
    const operationId=option(args,"key"),expectedVersion=positiveIntegerOption(args,"expected-version",undefined,Number.MAX_SAFE_INTEGER);
    if(typeof operationId!=="string"||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(operationId)||expectedVersion===undefined)throw new CliError("Pass a stable --key and the current --expected-version from recovery status.");checkpoint={operationId,expectedVersion};
  }
  const {profile,link}=await linkedContext(resolve(values[0]??".")),base=`/api/projects/${encodeURIComponent(link.projectId)}/point-in-time`;
  let payload=await platformRequest(profile.server,base+(checkpoint?"/checkpoints":""),{token:profile.token,...(checkpoint?{method:"POST",body:checkpoint,timeoutMs:PLATFORM_DEPLOY_TIMEOUT_MS}:{})});
  if(request){
    const retained=payload.checkpoints?.find(value=>value.id===request.checkpointId);
    if(payload.policy?.version!==request.expectedVersion||!retained||!Number.isSafeInteger(retained.sequence)||request.throughSequence>retained.sequence)throw new CliError("Refresh the recovery horizon and policy version before preparing this restore.");
    const source=await platformRequest(profile.server,`/api/projects/${encodeURIComponent(link.projectId)}`,{token:profile.token});
    if(typeof source.project?.slug!=="string")throw new CliError("Current recovery source metadata is unavailable.");
    payload={ok:true,browserOnly:true,method:"POST",path:base+"/restores",request:{...request,confirmation:`restore-recovery ${source.project.slug} ${request.checkpointId} ${request.throughSequence} ${request.slug}`},authorization:"Fresh current human browser administration required; no restore was submitted."};
  }
  if(flag(args,"json")||request){console.log(JSON.stringify(payload,null,2));return;}
  if(payload.checkpoint){console.log(`Retained ${payload.checkpoint.id} through sequence ${payload.checkpoint.sequence}.`);return;}
  console.log(`Recovery policy ${payload.policy?.version??0}: ${payload.policy?.enabled?"enabled":"disabled"}.`);
  for(const retained of payload.checkpoints??[])console.log(`${retained.id}  epoch ${retained.epoch}  through sequence ${retained.sequence}`);
  for(const restore of payload.restores??[])console.log(`${restore.operationId}  ${restore.state}  destination ${restore.destinationProjectId}`);
}

async function backupCommand(args) {
  const subcommand = args.shift();
  const { profile, link } = await linkedContext(process.cwd());
  const base = `/api/projects/${encodeURIComponent(link.projectId)}/backups`;
  if (subcommand === "list") {
    const payload = await platformRequest(profile.server, base, { token: profile.token });
    if (!payload.backups.length) return console.log("No backups.");
    for (const backup of payload.backups) {
      console.log(`${backup.id}  ${new Date(backup.createdAt).toISOString()}  ${backup.databaseBytes} bytes  ${backup.reason}`);
    }
    return;
  }
  if (subcommand === "create") {
    const payload = await platformRequest(profile.server, base, {
      method: "POST",
      token: profile.token,
      timeoutMs: PLATFORM_DEPLOY_TIMEOUT_MS,
      body: { ...(option(args, "reason") ? { reason: option(args, "reason") } : {}) },
    });
    console.log(`Created and verified ${payload.backup.id}`);
    console.log(`SHA-256: ${payload.backup.databaseSha256}`);
    return;
  }
  if (subcommand === "verify") {
    const id = positionals(args)[0];
    if (!id) throw new CliError("Usage: clank backup verify <backup-id>");
    const payload = await platformRequest(profile.server, `${base}/${encodeURIComponent(id)}/verify`, {
      method: "POST",
      token: profile.token,
      timeoutMs: PLATFORM_DEPLOY_TIMEOUT_MS,
      body: {},
    });
    console.log(`Verified ${payload.verification.id} in ${payload.verification.durationMs}ms`);
    return;
  }
  if (subcommand === "restore") {
    const id = positionals(args)[0];
    const confirmation = option(args, "confirm");
    if (!id || !confirmation) {
      throw new CliError("Usage: clank backup restore <backup-id> --confirm=\"restore-backup <slug> <backup-id>\"");
    }
    const payload = await platformRequest(profile.server, `${base}/${encodeURIComponent(id)}/restore`, {
      method: "POST",
      token: profile.token,
      timeoutMs: PLATFORM_DEPLOY_TIMEOUT_MS,
      body: { confirmation },
    });
    console.log(`Restored ${payload.verification.id}`);
    console.log(`Safety backup: ${payload.safetyBackupId}`);
    if (Number.isSafeInteger(payload.generation)) {
      console.log(`Provider generation: ${payload.generation}`);
    }
    return;
  }
  throw new CliError("Usage: clank backup <create|list|verify|restore>");
}

async function secrets(args) {
  const subcommand = args.shift();
  const { profile, link } = await linkedContext(process.cwd());
  const path = `/api/projects/${link.projectId}/secrets`;
  if (subcommand === "rotations") {
    const payload = await platformRequest(profile.server, `${path}/rotations`, { token: profile.token });
    console.log(JSON.stringify(payload, null, 2)); return;
  }
  if (subcommand === "stage") {
    const name = positionals(args)[0]; if (!name) throw new CliError("Usage: clank secrets stage NAME (value is read from stdin)");
    const envName = option(args, "from-env");
    const value = envName ? (Object.hasOwn(process.env, envName) ? process.env[envName] : undefined) : await readStandardInput();
    if (value === undefined) throw new CliError("Secret value was not provided.");
    const result = await platformRequest(profile.server, `${path}/rotations`, { method: "POST", token: profile.token, body: { name, value: value.replace(/\r?\n$/, "") } });
    console.log(JSON.stringify(result, null, 2)); return;
  }
  if (["validate", "activate", "rollback"].includes(subcommand)) {
    const id = positionals(args)[0]; if (!id || !/^[a-f0-9-]{36}$/.test(id)) throw new CliError(`Usage: clank secrets ${subcommand} <rotation-id>`);
    const result = await platformRequest(profile.server, `${path}/rotations/${id}/${subcommand}`, { method: "POST", token: profile.token, body: {} });
    console.log(JSON.stringify(result, null, 2)); return;
  }
  if (subcommand === "list") {
    const payload = await platformRequest(profile.server, path, { token: profile.token });
    for (const secret of payload.secrets) console.log(`${secret.name}  ${new Date(secret.updatedAt).toISOString()}`);
    return;
  }
  if (subcommand === "set") {
    const name = positionals(args)[0];
    if (!name) throw new CliError("Usage: clank secrets set NAME (value is read from stdin)");
    const envName = option(args, "from-env");
    const value = envName
      ? (Object.hasOwn(process.env, envName) ? process.env[envName] : undefined)
      : await readStandardInput();
    if (value === undefined) throw new CliError("Secret value was not provided.");
    await platformRequest(profile.server, path, {
      method: "PUT",
      token: profile.token,
      body: { values: { [name]: value.replace(/\r?\n$/, "") } },
    });
    console.log(`Stored ${name}. It will be injected on the next release or restart; values are never returned.`);
    return;
  }
  if (subcommand === "delete") {
    const name = positionals(args)[0];
    if (!name) throw new CliError("Usage: clank secrets delete NAME");
    await platformRequest(profile.server, `${path}/${encodeURIComponent(name)}`, {
      method: "DELETE",
      token: profile.token,
    });
    console.log(`Deleted ${name}.`);
    return;
  }
  throw new CliError("Usage: clank secrets <list|set|delete|rotations|stage|validate|activate|rollback>");
}

async function migrate(args) {
  const subcommand = args.shift();
  const root = resolve(positionals(args)[0] ?? ".");
  const config = await readDeploymentConfig(root);
  const database = resolve(root, config.database.path);
  const directory = resolve(root, config.database.migrations);
  const migrations = await loadMigrations(directory);
  if (subcommand === "plan") {
    const plan = await planMigrations(database, migrations);
    console.log(`${plan.applied.length} applied, ${plan.pending.length} pending`);
    for (const migration of plan.pending) console.log(`pending ${migration.id}_${migration.name}`);
    return;
  }
  if (subcommand === "apply") {
    const result = await applyMigrations({
      path: database,
      directory,
      allowUnsafe: config.database.allowUnsafeMigrations,
    });
    console.log(`Applied ${result.pending.length} migration(s).`);
    return;
  }
  throw new CliError("Usage: clank migrate <plan|apply> [directory]");
}

async function inspectArtifact(args) {
  const filename = positionals(args)[0];
  if (!filename) throw new CliError("Usage: clank inspect <artifact>");
  const target = resolve(filename);
  const stats = await lstat(target);
  if (!stats.isFile() || stats.size > MAX_ARTIFACT_BYTES) throw new CliError("Artifact must be a regular file of at most 100 MiB.");
  const handle = await open(target, fileConstants.O_RDONLY | (fileConstants.O_NOFOLLOW ?? 0) | (fileConstants.O_NONBLOCK ?? 0));
  let bytes;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== stats.dev || opened.ino !== stats.ino || opened.size !== stats.size) {
      throw new CliError("Artifact changed while being inspected. Retry with a stable file.");
    }
    // One extra byte detects growth without permitting readFile to allocate an
    // unbounded buffer after the initial file-size check.
    const buffer = Buffer.allocUnsafe(stats.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await handle.stat();
    if (length !== stats.size || after.size !== stats.size || after.mtimeMs !== stats.mtimeMs || after.ctimeMs !== stats.ctimeMs) {
      throw new CliError("Artifact changed while being inspected. Retry with a stable file.");
    }
    bytes = buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
  const bundle = await decodeDeploymentBundle(bytes);
  console.log(JSON.stringify({
    protocol: bundle.protocol,
    config: bundle.config,
    provenance: bundle.provenance,
    files: bundle.files.map(({ path, size, sha256, mode }) => ({ path, size, sha256, mode })),
    digest: await deploymentDigest(bytes),
  }, null, 2));
}

async function runBuild(command, cwd, options = {}) {
  const [rawExecutable, ...rawArguments] = command;
  const frameworkCommand = rawExecutable === "clank" || rawExecutable === "proact";
  const executable = frameworkCommand ? process.execPath : rawExecutable;
  const arguments_ = frameworkCommand
    ? [resolve(process.argv[1]), ...rawArguments]
    : rawArguments;
  await new Promise((resolvePromise, reject) => {
    let diagnostics = "";
    let settled = false;
    let drainTimer;
    const child = spawn(executable, arguments_, {
      cwd,
      stdio: options.quiet ? ["ignore", "ignore", "pipe"] : "inherit",
      shell: false,
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk) => {
      diagnostics = (diagnostics + chunk).slice(-8_192);
    });
    const finish = (code, signal, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(drainTimer);
      child.stderr?.destroy();
      if (error) { reject(error); return; }
      if (code === 0) { resolvePromise(); return; }
      const detail = stripVTControlCharacters(diagnostics).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "").trim();
      reject(new CliError(`Build exited with ${code ?? signal}.${detail ? `\n${detail}` : ""}`));
    };
    child.once("error", (error) => finish(null, null, error));
    child.once("exit", (code, signal) => {
      // A descendant can inherit stderr after the build itself exits. Keep the
      // normal close/drain path, but do not wait indefinitely for that child.
      if (!settled) drainTimer = setTimeout(() => finish(code, signal), 100);
    });
    child.once("close", (code, signal) => finish(code, signal));
  });
}

async function platformRequest(server, path, options = {}) {
  const headers = new Headers(options.headers);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  const { response, payload } = await fetchPlatformJson(`${server}${path}`, {
    method: options.method ?? "GET",
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  }, options.timeoutMs ?? PLATFORM_REQUEST_TIMEOUT_MS);
  if (!response.ok) throw ApiError.from(payload, response.status);
  return payload;
}

async function fetchPlatformJson(url, init, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetch(url, {
      ...init,
      signal,
      redirect: "error",
      credentials: "omit",
    });
  } catch (error) {
    if (signal.aborted || error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new CliError(`Platform request timed out after ${Math.ceil(timeoutMs / 1_000)} seconds.`);
    }
    throw new CliError(`Could not reach the platform: ${error instanceof Error ? error.message : String(error)}`);
  }

  let bytes;
  try {
    bytes = await readResponseBytes(response, MAX_PLATFORM_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof ResponseBodyLimitError) {
      throw new CliError(`Platform response exceeds ${MAX_PLATFORM_RESPONSE_BYTES} bytes.`);
    }
    if (signal.aborted || error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new CliError(`Platform response timed out after ${Math.ceil(timeoutMs / 1_000)} seconds.`);
    }
    throw error;
  }

  let text;
  try {
    text = CLI_STRICT_UTF8.decode(bytes);
  } catch {
    throw new CliError(`Platform returned invalid UTF-8 (${response.status}).`);
  }

  try {
    return { response, payload: JSON.parse(text) };
  } catch {
    throw new CliError(`Platform returned a non-JSON response (${response.status}).`);
  }
}

async function linkedContext(root) {
  const profile = await requireProfile();
  const link = await readLink(root);
  if (!link) throw new CliError("This directory is not linked. Run clank project create <name> or clank deploy.");
  if (link.server !== profile.server) throw new CliError(`This directory is linked to ${link.server}.`);
  return { profile, link };
}

async function requireProfile() {
  const profile = await activeProfile();
  if (!profile?.token) throw new CliError("Not authenticated. Run clank login.");
  if (profile.expiresAt <= Date.now()) throw new CliError("CLI token expired. Run clank login again.");
  return profile;
}

async function activeProfile() {
  const config = await readCliConfig();
  if (!config.current) return null;
  const profile = config.profiles[config.current];
  return profile ? { server: config.current, ...profile } : null;
}

async function saveProfile(server, token, expiresAt) {
  const config = await readCliConfig();
  config.current = server;
  config.profiles[server] = { token, expiresAt };
  await writeCliConfig(config);
}

async function readCliConfig() {
  const path = cliConfigPath();
  try {
    return await parseCliConfig(path);
  } catch (error) {
    if (error.code === "ENOENT") {
      const legacy = legacyCliConfigPath();
      try {
        const migrated = await parseCliConfig(legacy);
        await writeCliConfig(migrated);
        return migrated;
      } catch (legacyError) {
        if (legacyError.code === "ENOENT") return { version: 1, current: null, profiles: {} };
        throw new CliError(`Invalid legacy CLI configuration at ${legacy}.`);
      }
    }
    throw new CliError(`Invalid CLI configuration at ${path}.`);
  }
}

async function parseCliConfig(path) {
  const parsed = await readLocalJson(path);
  if (!plainRecord(parsed) || parsed.version !== 1 || !plainRecord(parsed.profiles)) {
    throw new Error("invalid");
  }
  const entries = Object.entries(parsed.profiles);
  if (entries.length > 100) throw new Error("invalid");
  const profiles = Object.create(null);
  for (const [rawServer, rawProfile] of entries) {
    if (!plainRecord(rawProfile)
      || typeof rawProfile.token !== "string"
      || !/^[\x21-\x7e]{1,16384}$/u.test(rawProfile.token)
      || !Number.isSafeInteger(rawProfile.expiresAt)
      || rawProfile.expiresAt <= 0) {
      throw new Error("invalid");
    }
    const server = normalizeServer(rawServer);
    if (profiles[server]) throw new Error("invalid");
    profiles[server] = { token: rawProfile.token, expiresAt: rawProfile.expiresAt };
  }
  const current = parsed.current === null
    ? null
    : typeof parsed.current === "string"
      ? normalizeServer(parsed.current)
      : undefined;
  if (current === undefined || (current !== null && !profiles[current])) throw new Error("invalid");
  return { version: 1, current, profiles };
}

async function writeCliConfig(config) {
  const path = cliConfigPath();
  await writePrivateJson(path, config);
}

function cliConfigPath() {
  return resolve(process.env.CLANK_HOME ?? join(homedir(), ".clank"), "config.json");
}

function legacyCliConfigPath() {
  return resolve(process.env.PROACT_HOME ?? join(homedir(), ".proact"), "config.json");
}

async function readLink(root) {
  const path = join(root, ".clank", "project.json");
  try {
    return parseProjectLink(await readLocalJson(path));
  } catch (error) {
    if (error.code === "ENOENT") {
      const legacyPath = join(root, ".proact", "project.json");
      try {
        const value = parseProjectLink(await readLocalJson(legacyPath));
        await saveLink(root, value.server, value.projectId);
        return value;
      } catch (legacyError) {
        if (legacyError.code === "ENOENT") return null;
        throw new CliError("Invalid legacy .proact/project.json.");
      }
    }
    throw new CliError("Invalid .clank/project.json.");
  }
}

async function saveLink(root, server, projectId) {
  const directory = join(root, ".clank");
  await writePrivateJson(join(directory, "project.json"), parseProjectLink({
    version: 1,
    server,
    projectId,
  }));
}

function deploymentAttemptPath(root) {
  return join(root, ".clank", "deploy-attempt.json");
}

function retryableDeploymentError(error) {
  return error.status === 429
    || error.status >= 500
    || [
      "PROVIDER_DEPLOYMENT_PENDING",
      "PROVIDER_DEPLOYMENT_IN_PROGRESS",
      "PROVIDER_ENDPOINT_UNAVAILABLE",
      "PLATFORM_CLOSING",
    ].includes(error.code);
}

async function deploymentAttempt(root, expected) {
  const path = deploymentAttemptPath(root);
  try {
    const saved = await readLocalJson(path);
    const valid = plainRecord(saved)
      && saved.version === 1
      && typeof saved.server === "string"
      && typeof saved.projectId === "string"
      && typeof saved.digest === "string"
      && typeof saved.idempotencyKey === "string"
      && Number.isSafeInteger(saved.createdAt)
      && saved.createdAt > 0
      && /^[a-f0-9]{64}$/u.test(saved.digest)
      && /^[A-Za-z0-9_-]{16,128}$/u.test(saved.idempotencyKey);
    if (!valid) throw new Error("invalid");
    if (saved.server === expected.server
      && saved.projectId === expected.projectId
      && saved.digest === expected.digest
      && (saved.dependencyVersion ?? null) === (expected.dependencyVersion ?? null)
      && (saved.dependencyCheck ?? null) === (expected.dependencyCheck ?? null)
      && Date.now() - saved.createdAt <= 24 * 60 * 60 * 1_000) {
      return saved.idempotencyKey;
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw new CliError(
        "Invalid .clank/deploy-attempt.json. Remove it after confirming no deployment is still running.",
        "INVALID_DEPLOY_ATTEMPT",
      );
    }
  }
  const idempotencyKey = randomToken();
  await writePrivateJson(path, {
    version: 1,
    ...expected,
    idempotencyKey,
    createdAt: Date.now(),
  });
  return idempotencyKey;
}

function normalizeServer(value) {
  if (!value) return null;
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new CliError("Platform URL must use HTTPS, except for loopback development.");
  }
  url.pathname = trimTrailingSlashes(url.pathname);
  return trimTrailingSlashes(url.href);
}

function parseProjectLink(value) {
  if (!plainRecord(value)
    || value.version !== 1
    || typeof value.server !== "string"
    || typeof value.projectId !== "string"
    || !/^[A-Za-z0-9_-]{8,128}$/u.test(value.projectId)) {
    throw new Error("invalid");
  }
  return {
    version: 1,
    server: normalizeServer(value.server),
    projectId: value.projectId,
  };
}

async function readLocalJson(path) {
  const metadata = await stat(path);
  if (!metadata.isFile() || metadata.size > MAX_LOCAL_CONFIG_BYTES) throw new Error("invalid");
  return JSON.parse(await readFile(path, "utf8"));
}

async function writePrivateJson(path, value) {
  await writePrivateFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function readBoundedTextFile(path, label, maximum = MAX_LOCAL_CONFIG_BYTES) {
  const handle = await open(path, fileConstants.O_RDONLY | (fileConstants.O_NOFOLLOW ?? 0) | (fileConstants.O_NONBLOCK ?? 0));
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > maximum) throw new CliError(`${label} must be a regular file of at most ${maximum} bytes.`);
    const buffer = Buffer.allocUnsafe(maximum + 1); let length = 0;
    while (length < buffer.length) { const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null); if (!bytesRead) break; length += bytesRead; }
    if (length > maximum) throw new CliError(`${label} exceeds ${maximum} bytes.`);
    return CLI_STRICT_UTF8.decode(buffer.subarray(0, length));
  } finally { await handle.close(); }
}

async function readBoundedJsonFile(path, label, maximum = MAX_LOCAL_CONFIG_BYTES) {
  const source = await readBoundedTextFile(path, label, maximum);
  try { return JSON.parse(source); }
  catch { throw new CliError(`${label} is not valid JSON: ${path}`); }
}

async function writeCliJson(path, value, options) {
  let metadata;
  try { metadata = await lstat(path); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (metadata?.isSymbolicLink()) throw new CliError(`Refusing to replace a symbolic link: ${path}`);
  if (metadata && !options.force) throw new CliError(`Refusing to overwrite ${path}. Re-run with --force after reviewing it.`);
  await writePrivateJson(path, value);
  await chmod(path, options.privateFile ? 0o600 : 0o644);
}

function requiredPathOption(args, name) {
  const value = option(args, name);
  if (!value) throw new CliError(`--${name} requires a file path.`);
  return resolve(value);
}

function registryIdentity(value) {
  const separator = value.lastIndexOf("@");
  if (separator <= 0 || separator === value.length - 1) throw new CliError("Blueprint identity must be owner/name@exact-version.");
  return { name: value.slice(0, separator), version: value.slice(separator + 1) };
}

function registryPathPrefix(value) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(value) || value.includes("//") || value.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new CliError("--path-prefix must be a safe registry-relative path without traversal.");
  }
  return value.replace(/\/$/u, "");
}

async function writePrivateFile(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, value, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

function plainRecord(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function optionArguments(args) {
  const end = args.indexOf("--");
  return end === -1 ? args : args.slice(0, end);
}

function option(args, name) {
  args = optionArguments(args);
  const exactIndex = args.indexOf(`--${name}`);
  if (exactIndex !== -1) return args[exactIndex + 1];
  return args.find((entry) => entry.startsWith(`--${name}=`))?.slice(name.length + 3);
}

function placementOption(args) {
  const placement = option(args, "placement");
  if (placement === undefined) return undefined;
  if (placement !== "local" && placement !== "provider") {
    throw new CliError(
      '--placement must be "local" or "provider".',
      "INVALID_PLACEMENT",
    );
  }
  return placement;
}

function validateOptions(command, args) {
  args = optionArguments(args);
  const valueOptions = new Set(VALUE_OPTIONS[command] ?? []);
  const booleanOptions = new Set(BOOLEAN_OPTIONS[command] ?? []);
  const knownOptions = [...valueOptions, ...booleanOptions];
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (!argument.startsWith("--")) continue;
    const separator = argument.indexOf("=");
    const name = argument.slice(2, separator === -1 ? undefined : separator);
    if (booleanOptions.has(name)) {
      if (separator !== -1) {
        throw new CliError(`--${name} is a flag and does not take a value.`, "INVALID_OPTION");
      }
      continue;
    }
    if (!valueOptions.has(name)) {
      const suggestion = closestValue(name, knownOptions);
      throw new CliError(
        `Unknown option --${name} for clank ${command}.${suggestion ? ` Did you mean --${suggestion}?` : ""}`,
        "UNKNOWN_OPTION",
      );
    }
    if (separator !== -1) {
      if (argument.slice(separator + 1) === "") {
        throw new CliError(`--${name} requires a value.`, "MISSING_OPTION_VALUE");
      }
      continue;
    }
    if (index + 1 >= args.length || args[index + 1].startsWith("--")) {
      throw new CliError(`--${name} requires a value.`, "MISSING_OPTION_VALUE");
    }
    index++;
  }
}

function flag(args, name) {
  return optionArguments(args).includes(`--${name}`);
}

function positionals(args) {
  const output = [];
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === "--") { output.push(...args.slice(index + 1)); break; }
    if (argument.startsWith("--")) {
      if (!argument.includes("=") && ![
        "--dry-run",
        "--restore-data",
        "--local",
        "--force",
        "--allow-rollback-loss",
        "--acknowledge-data-loss",
        "--github",
        "--no-workflows",
        "--json",
        "--history",
      ].includes(argument)) index++;
      continue;
    }
    output.push(argument);
  }
  return output;
}

function positiveIntegerOption(args, name, fallback, maximum) {
  const raw = option(args, name);
  if (raw === undefined) return fallback;
  if (!/^[1-9][0-9]*$/u.test(raw)) {
    throw new CliError(`--${name} must be an integer from 1 to ${maximum}.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > maximum) {
    throw new CliError(`--${name} must be an integer from 1 to ${maximum}.`);
  }
  return value;
}

function optionalPositiveIntegerOption(args, name) {
  const raw = option(args, name);
  if (raw === undefined) return null;
  if (!/^[1-9][0-9]*$/u.test(raw)) {
    throw new CliError(`--${name} must be a positive integer.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new CliError(`--${name} must be a positive integer.`);
  }
  return value;
}

function generationOptions(args) {
  return {
    frameworkVersion: packageJson.version,
    frameworkDependency: frameworkDependency(args),
  };
}

function frameworkDependency(args) {
  const value = option(args, "framework");
  if (value === undefined) return `^${packageJson.version}`;
  if (value === "local") return `file:${packageRoot}`;
  if (value.length > 2_048 || /[\u0000-\u001f"\\]/u.test(value)) {
    throw new CliError("--framework must be a safe npm dependency spec or the word local.", "INVALID_FRAMEWORK");
  }
  return value;
}

function inside(parent, child) {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

async function scaffoldFiles(root, directory = root) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      throw new CliError(
        `Generated template contains a symbolic link: ${relative(root, path)}`,
        "UNSAFE_TEMPLATE",
      );
    }
    if (entry.isDirectory()) {
      files.push(...await scaffoldFiles(root, path));
      continue;
    }
    if (!entry.isFile()) {
      throw new CliError(
        `Generated template contains an unsupported entry: ${relative(root, path)}`,
        "UNSAFE_TEMPLATE",
      );
    }
    const bytes = await readFile(path);
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", bytes),
    );
    files.push({
      path: relative(root, path).replaceAll("\\", "/"),
      bytes: bytes.byteLength,
      sha256: [...digest]
        .map((value) => value.toString(16).padStart(2, "0"))
        .join(""),
    });
  }
  return files.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

async function replaceInFile(path, search, replacement) {
  await writeFile(path, (await readFile(path, "utf8")).replaceAll(search, replacement));
}

function packageName(value) {
  return trimBoundaryHyphens(value.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-")) || "clank-app";
}

function trimTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(0, end);
}

function trimBoundaryHyphens(value) {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 45) start++;
  while (end > start && value.charCodeAt(end - 1) === 45) end--;
  return value.slice(start, end);
}

function displayName(value, preserveCase = false) {
  if (
    typeof value !== "string"
    || value.length > 512
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)
  ) {
    throw new CliError(
      "Project name must be ordinary text with at most 100 characters.",
      "INVALID_PROJECT_NAME",
    );
  }
  const normalized = value
    .trim()
    .replace(/[-_]+/gu, " ")
    .replace(/\s+/gu, " ");
  if (!normalized || [...normalized].length > 100) {
    throw new CliError(
      "Project name must contain from 1 to 100 visible characters.",
      "INVALID_PROJECT_NAME",
    );
  }
  return preserveCase
    ? normalized
    : normalized.replace(/\b\w/gu, (letter) => letter.toUpperCase());
}

function markdownText(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function randomToken() {
  return crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
}

function deploymentSourceRevision() {
  return process.env.CLANK_SOURCE_REVISION
    ?? process.env.GITHUB_SHA
    ?? process.env.RAILWAY_GIT_COMMIT_SHA
    ?? "unknown";
}

function roundedMilliseconds(value) {
  return Math.round(value * 10) / 10;
}

function formatDuration(milliseconds) {
  return milliseconds < 1_000
    ? `${Math.round(milliseconds)}ms`
    : `${(milliseconds / 1_000).toFixed(1)}s`;
}

function formatCliNumber(value) {
  return Number(value ?? 0).toLocaleString("en-US");
}

function formatCliBytes(value) {
  const bytes = Math.max(0, Number(value) || 0);
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let amount = bytes;
  let unit = 0;
  while (amount >= 1_000 && unit < units.length - 1) {
    amount /= 1_000;
    unit++;
  }
  return `${amount.toFixed(unit === 0 || amount >= 100 ? 0 : amount >= 10 ? 1 : 2)} ${units[unit]}`;
}

function formatCliPrice(value) {
  const currency = String(value?.currency ?? "").toUpperCase();
  const amount = Number(value?.amount);
  let formatter = CLI_PRICE_FORMATTERS.get(currency);
  if (!formatter) {
    formatter = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      currencyDisplay: "narrowSymbol",
    });
    if (CLI_PRICE_FORMATTERS.size < 64) CLI_PRICE_FORMATTERS.set(currency, formatter);
  }
  const digits = formatter.resolvedOptions().maximumFractionDigits;
  return formatter.format(amount / (10 ** digits));
}

function formatCommand(command) {
  return command.map((argument) => JSON.stringify(argument)).join(" ");
}

function closestCommand(value) {
  return closestValue(value, [...Object.keys(COMMANDS), ...Object.keys(COMMAND_ALIASES)]);
}

function closestValue(value, choices) {
  let best;
  let distance = Infinity;
  for (const choice of choices) {
    const current = editDistance(value, choice);
    if (current < distance) {
      best = choice;
      distance = current;
    }
  }
  return distance <= Math.max(2, Math.floor(value.length / 3)) ? best : undefined;
}

function editDistance(left, right) {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex++) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex++) {
      current[rightIndex] = Math.min(
        current[rightIndex - 1] + 1,
        previous[rightIndex] + 1,
        previous[rightIndex - 1] + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[right.length];
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function delay(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

async function readStandardInput(maxBytes = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) throw new CliError(`Standard input exceeds ${maxBytes} bytes.`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

class CliError extends Error {
  constructor(message, code = "CLI_ERROR") {
    super(message);
    this.code = code;
  }
}

class ApiError extends Error {
  constructor(message, code, status, retryAfter) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
  static from(payload, status) {
    return new ApiError(
      payload?.error?.message ?? `Platform request failed (${status}).`,
      payload?.error?.code ?? "PLATFORM_ERROR",
      status,
      payload?.error?.retryAfter,
    );
  }
}
