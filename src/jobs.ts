import { parseTraceparent, formatTraceparent, type Tracer, type TraceContext } from "./observability.ts";
import { s, type InferSchema, type InferSchemaShape, type Schema, type SchemaShape } from "./ai.ts";
import {
  type DatabaseSchema,
  type DatabaseScope,
  type ReadDatabase,
  type SQLiteDatabase,
  type WriteDatabase,
} from "./backend.ts";
import { SQLITE_INTERNAL, currentReviewedExecution, schemaLookup, type SQLiteInternal } from "./sqlite-internal.ts";

export type JobArgs = Schema<any> | SchemaShape;
export type InferJobArgs<Args extends JobArgs> = Args extends Schema<any>
  ? InferSchema<Args>
  : Args extends SchemaShape
    ? InferSchemaShape<Args>
    : never;

export type JobState = "queued" | "running" | "retry" | "succeeded" | "dead" | "cancelled";
const jobAttemptChecks = new WeakMap<object, () => void>();
/** @internal Consult the actual current claim; a copied context grants no authority. */
export function assertJobAttemptCurrent(context: JobHandlerContext<any, any>): void {
  const check = jobAttemptChecks.get(context);
  if (!check) throw new Error("An active native job attempt is required.");
  check();
}
export type CronConcurrency = "allow" | "forbid" | "replace";

export interface JobRetryOptions {
  /** Total attempts including the first execution. Defaults to 5. */
  maxAttempts?: number;
  /** Delay before the second attempt. Defaults to 1 second. */
  initialDelayMs?: number;
  /** Exponential multiplier. Defaults to 2. */
  factor?: number;
  /** Maximum retry delay. Defaults to 15 minutes. */
  maxDelayMs?: number;
  /** Random delay ratio from 0 through 1. Defaults to 0.2. */
  jitter?: number;
}

export interface CronDefinition<Input> {
  /** Stable name within this job. */
  name: string;
  /** Five-field cron expression or @hourly/@daily/@weekly/@monthly/@yearly. */
  cron: string;
  /** IANA time zone. Defaults to Etc/UTC. */
  timezone?: string;
  /** Validated arguments enqueued for each occurrence. */
  args: Input;
  /** Behavior when an earlier occurrence is still active. Defaults to allow. */
  concurrency?: CronConcurrency;
  /** Do not start an occurrence later than this. Defaults to 1 hour. */
  startingDeadlineMs?: number;
  /** Maximum missed occurrences created by one scheduler pass. Defaults to 10. */
  maxCatchUp?: number;
  /** Keep future occurrences disabled without deleting the definition. */
  suspended?: boolean;
}

export interface JobMetadata {
  readonly id: string;
  readonly name: string;
  readonly queue: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly createdAt: number;
  readonly scheduledAt: number | null;
  readonly cron: string | null;
  readonly ownerId: string | null;
}

export interface JobDatabase<Schema extends DatabaseSchema<any>> {
  read<Value>(handler: (db: ReadDatabase<Schema>) => Value): Value;
  transaction<Value>(handler: (db: WriteDatabase<Schema>) => Value): Value;
}

export interface JobHandlerContext<
  Schema extends DatabaseSchema<any>,
  Definition extends JobSystemDefinition<Schema, any>,
> {
  readonly db: JobDatabase<Schema>;
  readonly job: JobMetadata;
  readonly signal: AbortSignal;
  readonly jobs: JobPublisher<Definition>;
}

export interface JobAgentOptions {
  /** Human-readable title for manifests and operator tools. */
  title?: string;
  /** Human-readable behavior and side-effect description. */
  description?: string;
  /** Whether the job communicates outside this application. */
  openWorld?: boolean;
  /** Whether duplicate delivery is safe. */
  idempotent?: boolean;
}

export interface JobDefinition<
  Input,
  Output,
  DB extends DatabaseSchema<any>,
  Definition extends JobSystemDefinition<DB, any> = JobSystemDefinition<DB, any>,
> {
  readonly kind: "job";
  readonly args: SchemaType<Input>;
  readonly returns?: Schema<Output>;
  readonly queue: string;
  readonly priority: number;
  readonly timeoutMs: number;
  readonly retry: Readonly<Required<JobRetryOptions>>;
  readonly schedules: readonly Readonly<CronDefinition<Input>>[];
  readonly description?: string;
  readonly agent: false | Readonly<JobAgentOptions>;
  readonly handler: (context: JobHandlerContext<DB, Definition>, args: Input) => Output | Promise<Output>;
}

type SchemaType<Value> = Schema<Value>;
export type AnyJobDefinition = JobDefinition<any, any, any, any>;
export type JobTree = { readonly [key: string]: AnyJobDefinition | JobTree };
export type JobOfTree<Tree> = Tree extends AnyJobDefinition
  ? Tree
  : Tree extends Readonly<Record<string, unknown>>
    ? { [Key in keyof Tree]: JobOfTree<Tree[Key]> }[keyof Tree]
    : never;

export interface JobBuilders<
  DB extends DatabaseSchema<any>,
  Definition extends JobSystemDefinition<DB, any> = JobSystemDefinition<DB, any>,
> {
  job<const Args extends JobArgs, Output>(definition: {
    args: Args;
    returns?: Schema<Output>;
    queue?: string;
    priority?: number;
    timeoutMs?: number;
    retry?: JobRetryOptions;
    schedules?: readonly CronDefinition<InferJobArgs<Args>>[];
    description?: string;
    agent?: false | JobAgentOptions;
    handler: (
      context: JobHandlerContext<DB, Definition>,
      args: InferJobArgs<Args>,
    ) => Output | Promise<Output>;
  }): JobDefinition<InferJobArgs<Args>, Output, DB, Definition>;
}

export interface JobSystemDefinition<
  DB extends DatabaseSchema<any>,
  Jobs extends JobTree,
  Workflows extends WorkflowTree = {},
> {
  readonly schema: DB;
  readonly jobs: Jobs;
  readonly workflows: Workflows;
}

export interface JobSystemBuilder<DB extends DatabaseSchema<any>> {
  jobs<const Jobs extends JobTree>(
    define: (builders: JobBuilders<DB>) => Jobs,
  ): JobSystemDefinition<DB, Jobs>;
}

const JOB_PATH = Symbol.for("clank.job.path");
const WORKFLOW_PATH = Symbol.for("clank.workflow.path");

export function defineJobs<DB extends DatabaseSchema<any>>(
  options: { schema: DB },
): JobSystemBuilder<DB> {
  const builder: JobBuilders<DB> = {
    job(definition) {
      return createJobDefinition(definition) as any;
    },
  };
  return {
    jobs(define) {
      const jobs = define(builder);
      const registry = flattenJobs(jobs);
      if (registry.size > 1_000) throw new TypeError("A job system cannot contain more than 1,000 jobs.");
      const definitions = new Set<AnyJobDefinition>();
      for (const [path, job] of registry) {
        if (path.length > 512) throw new TypeError(`Job path exceeds 512 characters: ${path}`);
        if (definitions.has(job)) {
          throw new TypeError(`A job definition cannot be reused at more than one path: ${path}`);
        }
        definitions.add(job);
        Object.defineProperty(job, JOB_PATH, { value: path, enumerable: false });
        Object.freeze(job);
      }
      return Object.freeze({
        schema: options.schema,
        jobs: freezeJobTree(jobs) as typeof jobs,
        workflows: Object.freeze({}),
      });
    },
  };
}

function createJobDefinition(definition: {
  args: JobArgs;
  returns?: Schema<any>;
  queue?: string;
  priority?: number;
  timeoutMs?: number;
  retry?: JobRetryOptions;
  schedules?: readonly CronDefinition<any>[];
  description?: string;
  agent?: false | JobAgentOptions;
  handler: (context: any, args: any) => unknown;
}): AnyJobDefinition {
  if (typeof definition.handler !== "function") throw new TypeError("job requires a handler.");
  const queue = identifier(definition.queue ?? "default", "job queue", 128);
  const priority = integer(definition.priority ?? 0, "job priority", -1_000, 1_000);
  const timeoutMs = integer(definition.timeoutMs ?? 5 * 60_000, "job timeoutMs", 100, 24 * 60 * 60_000);
  const retry = normalizeRetry(definition.retry);
  const args = toSchema(definition.args);
  if ((definition.schedules?.length ?? 0) > 100) {
    throw new TypeError("A job cannot contain more than 100 schedules.");
  }
  const schedules = (definition.schedules ?? []).map((schedule, index) =>
    normalizeSchedule(schedule, args, index));
  const names = new Set<string>();
  for (const schedule of schedules) {
    if (names.has(schedule.name)) throw new TypeError(`Duplicate job schedule: ${schedule.name}`);
    names.add(schedule.name);
  }
  const description = optionalText(definition.description, "job description", 16 * 1024);
  const agent = normalizeAgent(definition.agent);
  const job = {
    kind: "job" as const,
    args,
    ...(definition.returns ? { returns: definition.returns } : {}),
    queue,
    priority,
    timeoutMs,
    retry,
    schedules: Object.freeze(schedules),
    ...(description ? { description } : {}),
    agent,
    handler: definition.handler,
  };
  return job as AnyJobDefinition;
}

export type JobInput<Job> = Job extends JobDefinition<infer Input, any, any, any> ? Input : never;
export type JobOutput<Job> = Job extends JobDefinition<any, infer Output, any, any> ? Output : never;

export interface WorkflowAgentOptions {
  /** Human-readable title for manifests and agent planning. */
  title?: string;
  /** Human-readable business outcome and side-effect description. */
  description?: string;
  /** Whether one or more steps communicate outside this application. */
  openWorld?: boolean;
  /** Whether repeated starts with the same key safely converge. */
  idempotent?: boolean;
}

export interface WorkflowStepContext<Input> {
  readonly input: Input;
  /** Read the validated result of a declared dependency. */
  result<Step extends AnyWorkflowStepDefinition>(step: Step): WorkflowStepOutput<Step>;
}

export interface WorkflowCompensationContext<Input, Output> {
  readonly input: Input;
  readonly workflowId: string;
  readonly step: string;
  readonly forwardJobId: string;
  /** Pass this stable occurrence key to the provider's durable idempotency contract. */
  readonly operationKey: string;
  readonly outcome: Readonly<{ state: "succeeded"; result: Output extends void ? null : Output } | { state: "failed" | "cancelled" }>;
}

export type WorkflowCompensationDefinition<Input, Output, Job extends AnyJobDefinition = AnyJobDefinition> =
  Readonly<{ job: Job; args: (context: WorkflowCompensationContext<Input, Output>) => JobInput<Job> }>
  | Readonly<{ manual: string }>;

export interface WorkflowStepDefinition<Input, Job extends AnyJobDefinition> {
  readonly kind: "workflow-step";
  readonly job: Job;
  readonly needs: readonly AnyWorkflowStepDefinition[];
  readonly description?: string;
  readonly args: (context: WorkflowStepContext<Input>) => JobInput<Job>;
  readonly compensate?: WorkflowCompensationDefinition<Input, JobOutput<Job>>;
}

export interface WorkflowWaitRequest { readonly title: string; readonly data?: unknown; }
export interface WorkflowWaitStepDefinition<Input, Output> {
  readonly kind: "workflow-wait";
  readonly mode: "decision" | "event";
  readonly needs: readonly AnyWorkflowStepDefinition[];
  readonly description?: string;
  readonly timeoutMs: number;
  readonly returns: Schema<Output>;
  readonly request: (context: WorkflowStepContext<Input>) => WorkflowWaitRequest;
}
export type AnyWorkflowStepDefinition = WorkflowStepDefinition<any, AnyJobDefinition> | WorkflowWaitStepDefinition<any, any>;
export type WorkflowStepOutput<Step> = Step extends WorkflowStepDefinition<any, infer Job> ? JobOutput<Job>
  : Step extends WorkflowWaitStepDefinition<any, infer Output> ? Output : never;
export type WorkflowStepTree = Readonly<Record<string, AnyWorkflowStepDefinition>>;
export type WorkflowResults<Steps extends WorkflowStepTree> = Readonly<{
  [Name in keyof Steps]: WorkflowStepOutput<Steps[Name]>;
}>;

export interface WorkflowOutputContext<Input, Steps extends WorkflowStepTree> {
  readonly input: Input;
  readonly results: WorkflowResults<Steps>;
  result<Step extends Steps[keyof Steps]>(step: Step): WorkflowStepOutput<Step>;
}

export interface WorkflowDefinition<
  Input,
  Output,
  Steps extends WorkflowStepTree = WorkflowStepTree,
> {
  readonly kind: "workflow";
  readonly args: Schema<Input>;
  readonly returns?: Schema<Output>;
  readonly steps: Steps;
  readonly description?: string;
  readonly agent: false | Readonly<WorkflowAgentOptions>;
  readonly output: (context: WorkflowOutputContext<Input, Steps>) => Output;
}

export type AnyWorkflowDefinition = WorkflowDefinition<any, any, any>;
// Runtime graphs retain their step shape even when input/output types are erased.
type RuntimeWorkflowDefinition = Omit<AnyWorkflowDefinition, "steps"> & { readonly steps: WorkflowStepTree };
export type WorkflowTree = {
  readonly [key: string]: AnyWorkflowDefinition | WorkflowTree;
};
export type WorkflowOfTree<Tree> = Tree extends AnyWorkflowDefinition
  ? Tree
  : Tree extends Readonly<Record<string, unknown>>
    ? { [Key in keyof Tree]: WorkflowOfTree<Tree[Key]> }[keyof Tree]
    : never;
export type WorkflowInput<Workflow> = Workflow extends WorkflowDefinition<infer Input, any, any>
  ? Input
  : never;
export type WorkflowOutput<Workflow> = Workflow extends WorkflowDefinition<any, infer Output, any>
  ? Output
  : never;

export interface WorkflowGraphBuilder<Input> {
  wait<Output>(definition: {
    mode: "decision" | "event";
    needs?: readonly AnyWorkflowStepDefinition[];
    description?: string;
    timeoutMs: number;
    returns: Schema<Output>;
    request: (context: WorkflowStepContext<Input>) => WorkflowWaitRequest;
  }): WorkflowWaitStepDefinition<Input, Output>;
  step<Job extends AnyJobDefinition, CompensationJob extends AnyJobDefinition = AnyJobDefinition>(
    job: Job,
    definition: {
      needs?: readonly AnyWorkflowStepDefinition[];
      description?: string;
      args: (context: WorkflowStepContext<Input>) => JobInput<Job>;
      compensate?: WorkflowCompensationDefinition<Input, JobOutput<Job>, CompensationJob>;
    },
  ): WorkflowStepDefinition<Input, Job>;
}

export function defineWorkflow<
  const Args extends JobArgs,
  const Steps extends WorkflowStepTree,
  Output = WorkflowResults<Steps>,
>(definition: {
  args: Args;
  graph: (builder: WorkflowGraphBuilder<InferJobArgs<Args>>) => Steps;
  returns?: Schema<Output>;
  description?: string;
  agent?: false | WorkflowAgentOptions;
  output?: (context: WorkflowOutputContext<InferJobArgs<Args>, Steps>) => Output;
}): WorkflowDefinition<InferJobArgs<Args>, Output, Steps> {
  const args = toSchema(definition.args);
  const created = new Set<AnyWorkflowStepDefinition>();
  const builder = Object.freeze<WorkflowGraphBuilder<InferJobArgs<Args>>>({
    wait(waitDefinition) {
      if (!waitDefinition || !["decision", "event"].includes(waitDefinition.mode)
        || typeof waitDefinition.returns?.parse !== "function" || typeof waitDefinition.request !== "function") {
        throw new TypeError("Workflow waits require a mode, result schema and synchronous request mapper.");
      }
      const timeoutMs = integer(waitDefinition.timeoutMs, "workflow wait timeoutMs", 1_000, 30 * 24 * 60 * 60_000);
      if ((waitDefinition.needs?.length ?? 0) > 100) throw new TypeError("A workflow wait cannot have more than 100 dependencies.");
      const description = optionalText(waitDefinition.description, "workflow step description", 16 * 1024);
      const step = Object.freeze({ kind: "workflow-wait" as const, mode: waitDefinition.mode, timeoutMs,
        needs: Object.freeze([...(waitDefinition.needs ?? [])]), returns: waitDefinition.returns,
        request: waitDefinition.request, ...(description ? { description } : {}) });
      created.add(step);
      return step;
    },
    step(job, stepDefinition) {
      if (!isJobDefinition(job)) throw new TypeError("Workflow steps require a job from defineJobs().");
      if (typeof stepDefinition?.args !== "function") throw new TypeError("Workflow steps require an args mapper.");
      if ((stepDefinition.needs?.length ?? 0) > 100) {
        throw new TypeError("A workflow step cannot have more than 100 dependencies.");
      }
      const description = optionalText(stepDefinition.description, "workflow step description", 16 * 1024);
      let compensate: WorkflowCompensationDefinition<any, any> | undefined;
      if (stepDefinition.compensate !== undefined) {
        const value = stepDefinition.compensate;
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Workflow compensation must declare an idempotent job or a manual reason.");
        if ("manual" in value) {
          if (Object.keys(value).some(key => key !== "manual") || typeof value.manual !== "string" || !value.manual.trim() || value.manual.length > 2000) {
            throw new TypeError("Manual compensation requires one bounded nonempty reason.");
          }
          compensate = Object.freeze({ manual: value.manual });
        } else {
          if (Object.keys(value).some(key => !["job", "args"].includes(key)) || !isJobDefinition(value.job)
            || value.job.agent === false || value.job.agent.idempotent !== true || typeof value.args !== "function") {
            throw new TypeError("Automatic compensation requires a registered job declaring agent.idempotent=true and a synchronous args mapper.");
          }
          compensate = Object.freeze({ job: value.job, args: value.args });
        }
      }
      const step = {
        kind: "workflow-step" as const,
        job,
        needs: Object.freeze([...(stepDefinition.needs ?? [])]),
        ...(description ? { description } : {}),
        args: stepDefinition.args,
        ...(compensate ? { compensate } : {}),
      };
      created.add(step);
      return Object.freeze(step) as WorkflowStepDefinition<InferJobArgs<Args>, typeof job>;
    },
  });
  const steps = definition.graph(builder);
  if (!steps || typeof steps !== "object" || Array.isArray(steps)) {
    throw new TypeError("Workflow graph must return a named step object.");
  }
  const entries = Object.entries(steps);
  if (entries.length === 0 || entries.length > 100) {
    throw new TypeError("A workflow must contain from 1 through 100 steps.");
  }
  const names = new Map<AnyWorkflowStepDefinition, string>();
  for (const [name, step] of entries) {
    identifier(name, "workflow step name", 128);
    if (!created.has(step)) throw new TypeError(`Workflow step ${name} was not created by this graph.`);
    if (names.has(step)) throw new TypeError(`Workflow step ${name} is reused as ${names.get(step)}.`);
    names.set(step, name);
  }
  for (const [name, step] of entries) {
    const dependencies = new Set<AnyWorkflowStepDefinition>();
    for (const dependency of step.needs) {
      if (!names.has(dependency)) throw new TypeError(`Workflow step ${name} depends on a step outside its graph.`);
      if (dependency === step) throw new TypeError(`Workflow step ${name} cannot depend on itself.`);
      if (dependencies.has(dependency)) throw new TypeError(`Workflow step ${name} repeats a dependency.`);
      dependencies.add(dependency);
    }
  }
  assertAcyclicWorkflow(entries, names);
  const frozenSteps = Object.freeze(Object.fromEntries(entries)) as Steps;
  const description = optionalText(definition.description, "workflow description", 16 * 1024);
  const agent = normalizeWorkflowAgent(definition.agent);
  const output = definition.output ?? ((context: WorkflowOutputContext<any, any>) => context.results as Output);
  if (typeof output !== "function") throw new TypeError("Workflow output must be a function.");
  return {
    kind: "workflow" as const,
    args,
    ...(definition.returns ? { returns: definition.returns } : {}),
    steps: frozenSteps,
    ...(description ? { description } : {}),
    agent,
    output,
  } as WorkflowDefinition<InferJobArgs<Args>, Output, Steps>;
}

export function defineWorkflows<
  DB extends DatabaseSchema<any>,
  Jobs extends JobTree,
  const Workflows extends WorkflowTree,
>(
  definition: JobSystemDefinition<DB, Jobs, any>,
  workflows: Workflows,
): JobSystemDefinition<DB, Jobs, Workflows> {
  const registry = flattenWorkflows(workflows);
  const jobs = flattenJobs(definition.jobs);
  if (registry.size > 1_000) throw new TypeError("A job system cannot contain more than 1,000 workflows.");
  const seen = new Set<AnyWorkflowDefinition>();
  for (const [path, workflow] of registry) {
    if (path.length > 512) throw new TypeError(`Workflow path exceeds 512 characters: ${path}`);
    if (seen.has(workflow)) throw new TypeError(`A workflow definition cannot be reused at more than one path: ${path}`);
    seen.add(workflow);
    for (const [stepName, step] of Object.entries(workflow.steps)) {
      if (step.kind === "workflow-wait") continue;
      const jobName = jobPath(step.job);
      if (jobs.get(jobName) !== step.job) {
        throw new TypeError(`Workflow step ${path}.${stepName} uses a job outside this job system.`);
      }
      if (step.compensate && "job" in step.compensate && jobs.get(jobPath(step.compensate.job)) !== step.compensate.job) {
        throw new TypeError(`Workflow compensation ${path}.${stepName} uses a job outside this job system.`);
      }
    }
    Object.defineProperty(workflow, WORKFLOW_PATH, { value: path, enumerable: false });
    Object.freeze(workflow);
  }
  return Object.freeze({
    schema: definition.schema,
    jobs: definition.jobs,
    workflows: freezeWorkflowTree(workflows) as Workflows,
  });
}

export interface EnqueueOptions {
  /** Earliest execution time as an epoch millisecond timestamp. */
  runAt?: number;
  /** Delay from now; mutually exclusive with runAt. */
  delayMs?: number;
  /** Higher values are claimed first. */
  priority?: number;
  /** Queue override for operational partitioning. */
  queue?: string;
  /** Stable caller key. Repeated enqueue returns the existing retained job. */
  idempotencyKey?: string;
  /** Serializes active jobs sharing the same group. */
  group?: string;
}

export interface JobHandle {
  readonly id: string;
  readonly deduplicated: boolean;
}

export type WorkflowState = "running" | "waiting" | "succeeded" | "failed" | "cancelled";
export type WorkflowStepState = "blocked" | "queued" | "running" | "awaiting-decision" | "awaiting-event" | "succeeded" | "failed" | "cancelled";
export type WorkflowWaitState = "pending" | "resumed" | "denied" | "timed-out" | "cancelled";
export interface WorkflowWaitTicket {
  readonly id: string; readonly workflowId: string; readonly step: string;
  readonly mode: "decision" | "event"; readonly state: WorkflowWaitState;
  readonly request: WorkflowWaitRequest; readonly ownerId: string | null;
  readonly version: number; readonly createdAt: number; readonly deadline: number;
  /** Trusted server only. Never expose without independently checking current access. */
  readonly resumeToken: string;
}
export interface WorkflowWaitResume {
  waitId: string; expectedVersion: number; resumeToken: string;
  idempotencyKey: string; choice: "resume" | "deny"; result?: unknown;
}
export interface WorkflowWaitReceipt {
  readonly waitId: string; readonly workflowId: string; readonly step: string;
  readonly state: "resumed" | "denied"; readonly version: number; readonly acceptedAt: number;
  readonly reviewPlanId: string | null; readonly requester: string | null; readonly approver: string | null;
}
export class WorkflowWaitError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.name = "WorkflowWaitError"; this.code = code; }
}

export interface WorkflowStartOptions {
  /** Stable caller key. Repeated starts return the existing retained run. */
  idempotencyKey?: string;
}

export interface WorkflowHandle {
  readonly id: string;
  readonly deduplicated: boolean;
}

export interface StoredWorkflowStep {
  readonly name: string;
  readonly job: string;
  readonly needs: readonly string[];
  readonly state: WorkflowStepState;
  readonly jobId: string | null;
  readonly result?: unknown;
  readonly error?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
}

export interface StoredWorkflowRun {
  readonly id: string;
  readonly name: string;
  readonly state: WorkflowState;
  readonly input: unknown;
  readonly output?: unknown;
  readonly error?: string;
  readonly ownerId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt: number | null;
  readonly cancelRequested: boolean;
  readonly steps: readonly StoredWorkflowStep[];
  readonly compensation?: StoredWorkflowCompensation;
}

export type WorkflowCompensationState = "dormant" | "waiting" | "running" | "succeeded" | "manual" | "not-needed";
export type WorkflowCompensationStepState = "dormant" | "blocked" | "queued" | "running" | "succeeded" | "failed" | "manual" | "skipped";
export interface StoredWorkflowCompensationStep {
  readonly step: string;
  readonly position: number;
  readonly state: WorkflowCompensationStepState;
  readonly job: string | null;
  readonly jobId: string | null;
  readonly forwardJobId: string | null;
  readonly operationKey: string;
  readonly result?: unknown;
  readonly error?: string;
  readonly updatedAt: number;
  readonly completedAt: number | null;
}
export interface StoredWorkflowCompensation {
  readonly state: WorkflowCompensationState;
  readonly steps: readonly StoredWorkflowCompensationStep[];
  readonly updatedAt: number;
  readonly completedAt: number | null;
}

export interface WorkflowListOptions {
  state?: WorkflowState;
  name?: string;
  limit?: number;
}

export interface WorkflowEvent {
  readonly id: number;
  readonly workflowId: string;
  readonly event: string;
  readonly step: string | null;
  readonly details: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
}

export interface WorkflowPurgeOptions {
  /** Terminal run states to remove. Defaults to succeeded and cancelled. */
  states?: readonly Extract<WorkflowState, "succeeded" | "failed" | "cancelled">[];
  /** Remove runs completed before this timestamp. Defaults to now. */
  before?: number;
  /** Maximum runs removed in this transaction. Defaults to 1,000. */
  limit?: number;
  /** Explicit trusted-operator deletion of manual recovery evidence. Never permits active recovery. */
  includeUnresolvedCompensations?: boolean;
}

export interface JobPublisher<Definition extends JobSystemDefinition<any, any>> {
  enqueue<Job extends JobOfTree<Definition["jobs"]>>(
    job: Job,
    args: JobInput<Job>,
    options?: EnqueueOptions,
  ): JobHandle;
  startWorkflow<Workflow extends WorkflowOfTree<Definition["workflows"]>>(
    workflow: Workflow,
    input: WorkflowInput<Workflow>,
    options?: WorkflowStartOptions,
  ): WorkflowHandle;
}

export interface StoredJob {
  readonly id: string;
  readonly name: string;
  readonly queue: string;
  readonly state: JobState;
  readonly args: unknown;
  readonly result?: unknown;
  readonly error?: string;
  readonly ownerId: string | null;
  readonly priority: number;
  readonly group: string | null;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly runAt: number;
  readonly scheduledAt: number | null;
  readonly cron: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
  readonly leaseOwner: string | null;
  readonly leaseUntil: number | null;
  readonly cancelRequested: boolean;
}

export interface JobListOptions {
  state?: JobState;
  queue?: string;
  name?: string;
  limit?: number;
}

export interface JobStats {
  readonly queued: number;
  readonly running: number;
  readonly retry: number;
  readonly succeeded: number;
  readonly dead: number;
  readonly cancelled: number;
  readonly due: number;
  readonly oldestDueAt: number | null;
}

export interface JobEvent {
  readonly id: number;
  readonly jobId: string;
  readonly event: string;
  readonly details: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
}

export interface JobPurgeOptions {
  /** Terminal states to remove. Defaults to succeeded and cancelled. */
  states?: readonly Extract<JobState, "succeeded" | "dead" | "cancelled">[];
  /** Remove jobs completed before this epoch millisecond. Defaults to now. */
  before?: number;
  /** Maximum jobs removed in this transaction. Defaults to 1,000. */
  limit?: number;
}

export interface JobRetentionOptions {
  /** Successful-job history retention. Defaults to 7 days. False keeps it indefinitely. */
  succeededMs?: number | false;
  /** Cancelled-job history retention. Defaults to 7 days. False keeps it indefinitely. */
  cancelledMs?: number | false;
  /** Dead-letter retention. Defaults to indefinite. */
  deadMs?: number | false;
  /** Successful workflow history retention. Defaults to 30 days. */
  workflowSucceededMs?: number | false;
  /** Cancelled workflow history retention. Defaults to 7 days. */
  workflowCancelledMs?: number | false;
  /** Failed workflow history retention. Defaults to indefinite. */
  workflowFailedMs?: number | false;
  /** Opportunistic cleanup interval. Defaults to 1 hour. */
  cleanupIntervalMs?: number;
}

export interface JobManifestEntry {
  readonly name: string;
  readonly queue: string;
  readonly description?: string;
  readonly args: Record<string, unknown>;
  readonly returns?: Record<string, unknown>;
  readonly retry: Readonly<Required<JobRetryOptions>>;
  readonly timeoutMs: number;
  readonly schedules: readonly {
    readonly name: string;
    readonly cron: string;
    readonly timezone: string;
    readonly concurrency: CronConcurrency;
    readonly suspended: boolean;
  }[];
  readonly agent: false | Readonly<JobAgentOptions>;
}

export interface WorkflowManifestEntry {
  readonly name: string;
  readonly description?: string;
  readonly args: Record<string, unknown>;
  readonly returns?: Record<string, unknown>;
  readonly steps: readonly {
    readonly name: string;
    readonly job: string;
    readonly needs: readonly string[];
    readonly description?: string;
    readonly wait?: { readonly mode: "decision" | "event"; readonly timeoutMs: number; readonly returns: Record<string, unknown> };
  }[];
  readonly agent: false | Readonly<WorkflowAgentOptions>;
}

export interface JobWorkerOptions {
  /** Parallel handlers inside this worker process. Defaults to 1. */
  concurrency?: number;
  /** Claim only these queues. Defaults to all queues. */
  queues?: readonly string[];
  /** Visibility lease length. Defaults to 30 seconds. */
  leaseMs?: number;
  /** Empty-queue polling interval. Defaults to 500 ms. */
  pollIntervalMs?: number;
  /** Stable process identity used in diagnostics. */
  workerId?: string;
}

export interface JobSchedulerOptions {
  /** Scheduler lease length. Defaults to 30 seconds. */
  leaseMs?: number;
  /** Due-schedule polling interval. Defaults to 1 second. */
  pollIntervalMs?: number;
  /** Maximum schedule claims in one pass. Defaults to 50. */
  batchSize?: number;
  /** Stable process identity used in diagnostics. */
  schedulerId?: string;
}

export interface JobProcessHandle {
  readonly role: "worker" | "scheduler";
  readonly id: string;
  close(): Promise<void>;
}

export type JobProcessRole = "worker" | "scheduler";

export interface RunJobProcessOptions {
  /** Defaults to CLANK_PROCESS_ROLE and must be worker or scheduler. */
  role?: JobProcessRole;
  worker?: JobWorkerOptions;
  scheduler?: JobSchedulerOptions;
  /** Called after the process loop is ready. */
  onReady?: (role: JobProcessRole, id: string) => void;
}

export interface OpenJobsOptions {
  /** Explicit persistent secret and increasing revision shared by all controllers/workers. */
  workflowWaits?: { signingKey: string; policyRevision: number };
  /** Propagate request traces through durable jobs and across worker processes. */
  tracer?: Tracer;
  now?: () => number;
  random?: () => number;
  onError?: (error: unknown, job?: StoredJob) => void;
  maxPayloadBytes?: number;
  maxResultBytes?: number;
  maxErrorBytes?: number;
  retention?: JobRetentionOptions;
}

export interface JobRuntime<Definition extends JobSystemDefinition<any, any>>
  extends JobPublisher<Definition> {
  readonly definition: Definition;
  readonly database: SQLiteDatabase<Definition["schema"]>;
  publisher(scope?: DatabaseScope): JobPublisher<Definition>;
  get(id: string): StoredJob | null;
  list(options?: JobListOptions): StoredJob[];
  events(id: string, options?: { limit?: number }): JobEvent[];
  getWorkflow(id: string): StoredWorkflowRun | null;
  listWorkflows(options?: WorkflowListOptions): StoredWorkflowRun[];
  workflowEvents(id: string, options?: { limit?: number }): WorkflowEvent[];
  /** Trusted server inventory; tokens are excluded from ordinary workflow manifests/events. */
  getWorkflowWait(workflowId: string, step: string): WorkflowWaitTicket | null;
  /** Human decisions require execution inside an accepted current reviewed action. */
  resumeWorkflowWait(input: WorkflowWaitResume): WorkflowWaitReceipt;
  cancelWorkflow(id: string): boolean;
  purgeWorkflows(options?: WorkflowPurgeOptions): number;
  /** Reconcile bounded durable workflow state; workers call this automatically. */
  advanceWorkflows(options?: { limit?: number }): number;
  stats(): JobStats;
  cancel(id: string): boolean;
  retry(id: string, options?: { runAt?: number }): boolean;
  purge(options?: JobPurgeOptions): number;
  workOnce(options?: Omit<JobWorkerOptions, "concurrency" | "pollIntervalMs">): Promise<boolean>;
  scheduleOnce(options?: Omit<JobSchedulerOptions, "pollIntervalMs">): Promise<number>;
  startWorker(options?: JobWorkerOptions): JobProcessHandle;
  startScheduler(options?: JobSchedulerOptions): JobProcessHandle;
  close(): void;
}

interface JobRow extends Record<string, unknown> {
  id: string;
  name: string;
  queue: string;
  state: JobState;
  payload: string;
  trace_context: string | null;
  result: string | null;
  error: string | null;
  owner_id: string | null;
  priority: number;
  group_key: string | null;
  attempts: number;
  max_attempts: number;
  timeout_ms: number;
  run_at: number;
  scheduled_at: number | null;
  cron_name: string | null;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  completed_at: number | null;
  lease_token: string | null;
  lease_owner: string | null;
  lease_until: number | null;
  cancel_requested: number;
}

interface ClaimedJob {
  row: JobRow;
  token: string;
}

interface ScheduleRow extends Record<string, unknown> {
  name: string;
  job_name: string;
  expression: string;
  timezone: string;
  payload: string;
  concurrency: CronConcurrency;
  starting_deadline_ms: number;
  max_catch_up: number;
  next_run_at: number;
  last_scheduled_at: number | null;
  lease_token: string | null;
  lease_owner: string | null;
  lease_until: number | null;
}

interface WorkflowRow extends Record<string, unknown> {
  id: string;
  name: string;
  definition_hash: string;
  trace_context: string | null;
  state: WorkflowState;
  input: string;
  output: string | null;
  error: string | null;
  owner_id: string | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  cancel_requested: number;
}

interface WorkflowStepRow extends Record<string, unknown> {
  workflow_id: string;
  step_name: string;
  job_name: string;
  needs: string;
  state: WorkflowStepState;
  job_id: string | null;
  result: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  completed_at: number | null;
}

interface WorkflowWaitRow extends Record<string, unknown> {
  id: string; workflow_id: string; step_name: string; mode: "decision" | "event";
  state: WorkflowWaitState; request: string; nonce: string; version: number;
  created_at: number; deadline: number;
}

interface WorkflowCompensationRow extends Record<string, unknown> {
  workflow_id: string; step_name: string; position: number; state: WorkflowCompensationStepState;
  job_name: string | null; job_id: string | null; forward_job_id: string | null;
  payload: string | null; result: string | null; error: string | null;
  updated_at: number; completed_at: number | null;
}

export function openJobs<Definition extends JobSystemDefinition<any, any>>(
  definition: Definition,
  options: OpenJobsOptions & { database: SQLiteDatabase<Definition["schema"]> },
): JobRuntime<Definition> {
  const database = options.database;
  if (database.schema !== definition.schema) {
    throw new TypeError("The job definition and backend must use the same database schema.");
  }
  const internal = database[SQLITE_INTERNAL];
  ensureJobSchema(internal);
  const registry = flattenJobs(definition.jobs);
  const workflowRegistry = flattenWorkflows(definition.workflows ?? {});
  const compensationsEnabled = [...workflowRegistry.values()].some(workflow => Object.values(workflow.steps).some(step => step.kind === "workflow-step" && step.compensate))
    || Boolean(internal.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='clank_workflow_compensation_state'").get());
  if (compensationsEnabled) ensureWorkflowCompensationSchema(internal);
  const waitConfig = options.workflowWaits ? Object.freeze({ ...options.workflowWaits }) : undefined;
  if (waitConfig && (typeof waitConfig.signingKey !== "string" || waitConfig.signingKey.length < 32
    || waitConfig.signingKey.length > 1024 || !Number.isSafeInteger(waitConfig.policyRevision) || waitConfig.policyRevision < 1)) {
    throw new TypeError("workflowWaits requires a 32–1024 character signingKey and positive safe policyRevision.");
  }
  if (!waitConfig && [...workflowRegistry.values()].some(workflow => Object.values(workflow.steps).some(step => step.kind === "workflow-wait"))) {
    throw new TypeError("Workflow wait definitions require workflowWaits configuration.");
  }
  const waitsEnabled = Boolean(waitConfig) || Boolean(internal.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='clank_workflow_wait_state'").get());
  const waitCrypto = waitsEnabled ? (globalThis as any).process.getBuiltinModule("node:crypto") : undefined;
  const waitFingerprint = waitConfig ? waitCrypto.createHash("sha256").update(waitConfig.signingKey).digest("hex") as string : null;
  if (waitsEnabled) internal.transaction(() => {
    internal.exec(`CREATE TABLE IF NOT EXISTS clank_workflow_wait_state (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), protocol INTEGER NOT NULL,
      revision INTEGER NOT NULL, fingerprint TEXT NOT NULL, enabled INTEGER NOT NULL)`);
    internal.exec(`CREATE TABLE IF NOT EXISTS clank_workflow_waits (
      id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, step_name TEXT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('decision','event')),
      state TEXT NOT NULL CHECK(state IN ('pending','resumed','denied','timed-out','cancelled')),
      request TEXT NOT NULL CHECK(json_valid(request)), nonce TEXT NOT NULL,
      version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
      created_at INTEGER NOT NULL, deadline INTEGER NOT NULL,
      UNIQUE(workflow_id,step_name))`);
    internal.exec(`CREATE TABLE IF NOT EXISTS clank_workflow_wait_receipts (
      wait_id TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL, requester TEXT,
      receipt TEXT NOT NULL CHECK(json_valid(receipt)), PRIMARY KEY(wait_id,key)) WITHOUT ROWID`);
    const previous = internal.prepare("SELECT * FROM clank_workflow_wait_state WHERE singleton=1").get();
    if (previous && previous.protocol !== 1) throw new Error("Unsupported persisted workflow wait protocol.");
    if (waitConfig && previous && (Number(previous.revision) > waitConfig.policyRevision
      || Number(previous.revision) === waitConfig.policyRevision && previous.fingerprint !== waitFingerprint)) {
      throw new Error("Workflow wait policy must increase when changing the signing key.");
    }
    if (waitConfig) internal.prepare(`INSERT INTO clank_workflow_wait_state VALUES(1,1,?,?,1)
      ON CONFLICT(singleton) DO UPDATE SET revision=excluded.revision,fingerprint=excluded.fingerprint,enabled=1`)
      .run(waitConfig.policyRevision, waitFingerprint);
    else internal.prepare("UPDATE clank_workflow_wait_state SET enabled=0 WHERE singleton=1").run();
  });
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const maxPayloadBytes = integer(options.maxPayloadBytes ?? 256 * 1024, "maxPayloadBytes", 1_024, 4 * 1024 * 1024);
  const maxResultBytes = integer(options.maxResultBytes ?? 256 * 1024, "maxResultBytes", 1_024, 4 * 1024 * 1024);
  const maxErrorBytes = integer(options.maxErrorBytes ?? 16 * 1024, "maxErrorBytes", 256, 256 * 1024);
  const retention = normalizeRetention(options.retention);
  const handles = new Set<{ abort: AbortController; done: Promise<void> }>();
  let lastCleanupAt = now();
  let closed = false;

  const ensureOpen = () => {
    if (closed) throw new Error("Job runtime is closed.");
  };
  const requireWaitPolicy = () => {
    ensureOpen();
    const policy = waitsEnabled ? internal.prepare("SELECT * FROM clank_workflow_wait_state WHERE singleton=1").get() : undefined;
    if (!waitConfig || !policy || policy.protocol !== 1 || policy.enabled !== 1
      || policy.revision !== waitConfig.policyRevision || policy.fingerprint !== waitFingerprint) {
      throw new WorkflowWaitError("WAIT_POLICY", "Current workflow wait policy is required.");
    }
  };
  const waitToken = (row: WorkflowWaitRow): string => waitCrypto.createHmac("sha256", waitConfig!.signingKey)
    .update(JSON.stringify(["clank-workflow-wait/1", row.id, row.workflow_id, row.step_name, row.nonce,
      row.deadline, waitConfig!.policyRevision, waitFingerprint])).digest("base64url");
  const closePendingWaits = (workflowIdValue: string) => {
    if (waitsEnabled) internal.prepare("UPDATE clank_workflow_waits SET state='cancelled',version=version+1 WHERE workflow_id=? AND state='pending'").run(workflowIdValue);
  };

  const report = (error: unknown, row?: JobRow) => {
    try { void Promise.resolve(options.onError?.(error, row ? storedJob(row) : undefined)).catch(() => undefined); } catch { /* Reporting must not change queue state. */ }
  };

  const enqueue = (
    scope: DatabaseScope | undefined,
    job: AnyJobDefinition,
    input: unknown,
    enqueueOptions: EnqueueOptions = {},
    cron?: { name: string; scheduledAt: number },
    inheritedTrace?: string | null,
  ): JobHandle => {
    ensureOpen();
    const name = jobPath(job);
    if (registry.get(name) !== job) throw new TypeError(`Job ${name} does not belong to this runtime.`);
    const args = job.args.parse(input ?? {});
    const payload = boundedJson(args, maxPayloadBytes, "Job arguments");
    if (enqueueOptions.runAt !== undefined && enqueueOptions.delayMs !== undefined) {
      throw new TypeError("enqueue runAt and delayMs are mutually exclusive.");
    }
    const queuedAt = now();
    const runAt = enqueueOptions.runAt === undefined
      ? queuedAt + integer(enqueueOptions.delayMs ?? 0, "job delayMs", 0, 365 * 24 * 60 * 60_000)
      : integer(enqueueOptions.runAt, "job runAt", 0, Number.MAX_SAFE_INTEGER);
    const queue = identifier(enqueueOptions.queue ?? job.queue, "job queue", 128);
    const priority = integer(enqueueOptions.priority ?? job.priority, "job priority", -1_000, 1_000);
    const idempotencyKey = enqueueOptions.idempotencyKey === undefined
      ? cron ? `${cron.name}:${cron.scheduledAt}` : null
      : identifier(enqueueOptions.idempotencyKey, "job idempotencyKey", 512, true);
    const group = enqueueOptions.group === undefined
      ? null
      : identifier(enqueueOptions.group, "job group", 512, true);
    const id = jobId();
    const result = internal.prepare(`INSERT OR IGNORE INTO clank_jobs (
      id, name, queue, state, payload, owner_id, priority, group_key,
      attempts, max_attempts, timeout_ms, run_at, idempotency_key,
      scheduled_at, cron_name, created_at, updated_at, cancel_requested, trace_context
    ) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`).run(
      id,
      name,
      queue,
      payload,
      scope?.userId ?? null,
      priority,
      group,
      job.retry.maxAttempts,
      job.timeoutMs,
      runAt,
      idempotencyKey,
      cron?.scheduledAt ?? null,
      cron?.name ?? null,
      queuedAt,
      queuedAt,
      inheritedTrace ?? serializeJobTrace(options.tracer),
    );
    if (Number(result.changes) === 1) {
      event(internal, id, "enqueued", queuedAt, {
        name,
        queue,
        runAt,
        ...(cron ? { cron: cron.name, scheduledAt: cron.scheduledAt } : {}),
      });
      return Object.freeze({ id, deduplicated: false });
    }
    if (idempotencyKey === null) throw new Error("Could not allocate a unique job ID.");
    const existing = internal.prepare(
      "SELECT id FROM clank_jobs WHERE name = ? AND owner_id IS ? AND idempotency_key = ?",
    ).get(name, scope?.userId ?? null, idempotencyKey);
    if (!existing) throw new Error("Job enqueue lost its idempotency record.");
    return Object.freeze({ id: String(existing.id), deduplicated: true });
  };

  const startWorkflow = (
    scope: DatabaseScope | undefined,
    workflow: RuntimeWorkflowDefinition,
    rawInput: unknown,
    startOptions: WorkflowStartOptions = {},
  ): WorkflowHandle => {
    ensureOpen();
    const name = workflowPath(workflow);
    if (workflowRegistry.get(name) !== workflow) {
      throw new TypeError(`Workflow ${name} does not belong to this runtime.`);
    }
    const input = workflow.args.parse(rawInput ?? {});
    const serializedInput = boundedJson(input, maxPayloadBytes, "Workflow input");
    const idempotencyKey = startOptions.idempotencyKey === undefined
      ? null
      : identifier(startOptions.idempotencyKey, "workflow idempotencyKey", 512, true);
    const ownerId = scope?.userId ?? null;
    const startedAt = now();
    const create = (): WorkflowHandle => {
      if (compensationsEnabled && workflowCompensationOrder(workflow).length
        && internal.prepare("SELECT protocol FROM clank_workflow_compensation_state WHERE singleton=1").get()?.protocol !== 1) {
        throw new Error("Current workflow compensation protocol is required.");
      }
      const id = workflowId();
      const inserted = internal.prepare(`INSERT OR IGNORE INTO clank_workflow_runs (
        id, name, definition_hash, state, input, output, error, owner_id, idempotency_key,
        created_at, updated_at, completed_at, cancel_requested, trace_context
      ) VALUES (?, ?, ?, 'running', ?, NULL, NULL, ?, ?, ?, ?, NULL, 0, ?)`).run(
        id,
        name,
        workflowDefinitionRevision(workflow),
        serializedInput,
        ownerId,
        idempotencyKey,
        startedAt,
        startedAt,
        serializeJobTrace(options.tracer),
      );
      if (Number(inserted.changes) !== 1) {
        if (idempotencyKey === null) throw new Error("Could not allocate a unique workflow ID.");
        const existing = internal.prepare(`SELECT id FROM clank_workflow_runs
          WHERE name = ? AND owner_id IS ? AND idempotency_key = ?`).get(
          name,
          ownerId,
          idempotencyKey,
        );
        if (!existing) throw new Error("Workflow start lost its idempotency record.");
        return Object.freeze({ id: String(existing.id), deduplicated: true });
      }
      const names = workflowStepNames(workflow);
      for (const [stepName, step] of Object.entries(workflow.steps)) {
        internal.prepare(`INSERT INTO clank_workflow_steps (
          workflow_id, step_name, job_name, needs, state, job_id, result, error,
          created_at, updated_at, started_at, completed_at
        ) VALUES (?, ?, ?, ?, 'blocked', NULL, NULL, NULL, ?, ?, NULL, NULL)`).run(
          id,
          stepName,
          workflowStepJobName(step),
          JSON.stringify(step.needs.map((dependency) => names.get(dependency))),
          startedAt,
          startedAt,
        );
      }
      if (compensationsEnabled) reserveWorkflowCompensations(internal, id, workflow, startedAt);
      workflowEvent(internal, id, "started", null, startedAt, { name });
      reconcileWorkflow(id);
      return Object.freeze({ id, deduplicated: false });
    };
    return internal.inTransaction ? create() : internal.transaction(create);
  };

  const publisher = (
    scope?: DatabaseScope,
    run: <Value>(handler: () => Value) => Value = handler => handler(),
  ): JobPublisher<Definition> => Object.freeze<JobPublisher<Definition>>({
    enqueue<Job extends JobOfTree<Definition["jobs"]>>(job: Job, args: JobInput<Job>, enqueueOptions?: EnqueueOptions) {
      return run(() => enqueue(scope, job, args, enqueueOptions));
    },
    startWorkflow(workflow, input, startOptions) {
      return run(() => startWorkflow(scope, workflow, input, startOptions));
    },
  });

  const requestJobCancellation = (jobId: string, requestedAt: number): boolean => {
    const result = internal.prepare(`UPDATE clank_jobs
      SET cancel_requested = 1,
        state = CASE WHEN state IN ('queued', 'retry') THEN 'cancelled' ELSE state END,
        completed_at = CASE WHEN state IN ('queued', 'retry') THEN ? ELSE completed_at END,
        updated_at = ?
      WHERE id = ? AND state IN ('queued', 'retry', 'running') AND cancel_requested = 0`).run(
      requestedAt,
      requestedAt,
      jobId,
    );
    if (Number(result.changes) === 1) event(internal, jobId, "cancel_requested", requestedAt, {});
    return Number(result.changes) === 1;
  };

  const cancelWorkflowChildren = (workflowIdValue: string, requestedAt: number): void => {
    closePendingWaits(workflowIdValue);
    const rows = internal.prepare(`SELECT * FROM clank_workflow_steps
      WHERE workflow_id = ?`).all(workflowIdValue) as WorkflowStepRow[];
    for (const step of rows) {
      if ((step.state === "queued" || step.state === "running") && step.job_id) {
        const job = internal.prepare("SELECT state FROM clank_jobs WHERE id = ?").get(step.job_id);
        requestJobCancellation(step.job_id, requestedAt);
        if (job?.state === "queued" || job?.state === "retry") {
          updateWorkflowStep(internal, step, "cancelled", requestedAt);
        }
      }
      if (step.state === "blocked") updateWorkflowStep(internal, step, "cancelled", requestedAt);
    }
  };

  const reconcileWorkflowCore = (workflowIdValue: string): number => {
    const row = internal.prepare("SELECT * FROM clank_workflow_runs WHERE id = ?").get(
      workflowIdValue,
    ) as WorkflowRow | undefined;
    if (!row || row.state !== "running") return 0;
    const current = now();
    const workflow = workflowRegistry.get(row.name);
    if (!workflow) {
      const message = "Workflow definition is not present in this release.";
      cancelWorkflowChildren(row.id, current);
      internal.prepare(`UPDATE clank_workflow_runs SET state = 'failed', error = ?,
        updated_at = ?, completed_at = ? WHERE id = ? AND state = 'running'`).run(
        message,
        current,
        current,
        row.id,
      );
      workflowEvent(internal, row.id, "failed", null, current, { error: message });
      return 1;
    }
    if (row.definition_hash !== workflowDefinitionRevision(workflow)) {
      const message = "Workflow definition changed before the retained run completed.";
      cancelWorkflowChildren(row.id, current);
      failWorkflowRun(internal, row.id, message, current);
      return 1;
    }
    const definitionEntries = Object.entries(workflow.steps);
    const names = workflowStepNames(workflow);
    const rows = internal.prepare(`SELECT * FROM clank_workflow_steps
      WHERE workflow_id = ? ORDER BY step_name ASC`).all(row.id) as WorkflowStepRow[];
    const byName = new Map(rows.map((step) => [step.step_name, step]));
    if (rows.length !== definitionEntries.length
      || definitionEntries.some(([name, step]) => byName.get(name)?.job_name !== workflowStepJobName(step))) {
      const message = "Workflow graph does not match the retained run.";
      cancelWorkflowChildren(row.id, current);
      failWorkflowRun(internal, row.id, message, current);
      return 1;
    }
    let changed = 0;
    const cancellationRequested = Number(row.cancel_requested) === 1;
    if (waitsEnabled && !cancellationRequested) {
      for (const wait of internal.prepare("SELECT * FROM clank_workflow_waits WHERE workflow_id=? AND state='pending' AND deadline<=?").all(row.id, current) as WorkflowWaitRow[]) {
        const stepRow = byName.get(wait.step_name);
        if (!stepRow || stepRow.state !== "blocked") throw new Error("Workflow wait state does not match its step.");
        internal.prepare("UPDATE clank_workflow_waits SET state='timed-out',version=version+1 WHERE id=? AND state='pending'").run(wait.id);
        updateWorkflowStep(internal, stepRow, "failed", current, { error: "Workflow wait deadline expired." });
        workflowEvent(internal, row.id, "wait_timed_out", wait.step_name, current, { waitId: wait.id });
        changed++;
      }
    }

    for (const [stepName] of definitionEntries) {
      const stepRow = byName.get(stepName)!;
      if ((stepRow.state !== "queued" && stepRow.state !== "running") || !stepRow.job_id) continue;
      const job = internal.prepare("SELECT * FROM clank_jobs WHERE id = ?").get(stepRow.job_id) as JobRow | undefined;
      if (!job) {
        updateWorkflowStep(internal, stepRow, "failed", current, {
          error: "Workflow step job was removed before the run completed.",
        });
        changed++;
        continue;
      }
      if (cancellationRequested && (job.state === "queued" || job.state === "retry" || job.state === "running")) {
        if (requestJobCancellation(job.id, current)) changed++;
        if (job.state === "queued" || job.state === "retry") {
          updateWorkflowStep(internal, stepRow, "cancelled", current);
          workflowEvent(internal, row.id, "step_cancelled", stepName, current, { jobId: job.id });
          changed++;
          continue;
        }
      }
      if (job.state === "running" && stepRow.state !== "running") {
        updateWorkflowStep(internal, stepRow, "running", current, {
          startedAt: job.started_at ?? current,
        });
        changed++;
      } else if (job.state === "succeeded") {
        const result = job.result === null ? null : JSON.parse(job.result);
        updateWorkflowStep(internal, stepRow, "succeeded", current, { result });
        workflowEvent(internal, row.id, "step_succeeded", stepName, current, { jobId: job.id });
        changed++;
      } else if (job.state === "dead") {
        updateWorkflowStep(internal, stepRow, "failed", current, {
          error: job.error ?? "Workflow step exhausted its retries.",
        });
        workflowEvent(internal, row.id, "step_failed", stepName, current, { jobId: job.id });
        changed++;
      } else if (job.state === "cancelled") {
        const state = cancellationRequested ? "cancelled" : "failed";
        updateWorkflowStep(internal, stepRow, state, current, {
          ...(state === "failed" ? { error: "Workflow step was cancelled outside its workflow." } : {}),
        });
        workflowEvent(internal, row.id, `step_${state}`, stepName, current, { jobId: job.id });
        changed++;
      }
    }

    const refreshed = () => internal.prepare(`SELECT * FROM clank_workflow_steps
      WHERE workflow_id = ? ORDER BY step_name ASC`).all(row.id) as WorkflowStepRow[];
    let currentRows = refreshed();
    const currentByName = () => new Map(currentRows.map((step) => [step.step_name, step]));

    if (cancellationRequested) {
      closePendingWaits(row.id);
      for (const stepRow of currentRows) {
        if (stepRow.state === "blocked") {
          updateWorkflowStep(internal, stepRow, "cancelled", current);
          changed++;
        }
      }
      currentRows = refreshed();
      if (currentRows.every((step) => isTerminalWorkflowStep(step.state))) {
        internal.prepare(`UPDATE clank_workflow_runs SET state = 'cancelled', updated_at = ?,
          completed_at = ? WHERE id = ? AND state = 'running'`).run(current, current, row.id);
        workflowEvent(internal, row.id, "cancelled", null, current, {});
        changed++;
      }
      return changed;
    }

    const failed = currentRows.find((step) => step.state === "failed" || step.state === "cancelled");
    if (failed) {
      closePendingWaits(row.id);
      for (const stepRow of currentRows) {
        if (stepRow.state === "queued" || stepRow.state === "running") {
          if (stepRow.job_id && requestJobCancellation(stepRow.job_id, current)) changed++;
        } else if (stepRow.state === "blocked") {
          updateWorkflowStep(internal, stepRow, "cancelled", current);
          changed++;
        }
      }
      const message = failed.error ?? `Workflow step ${failed.step_name} did not succeed.`;
      failWorkflowRun(internal, row.id, message, current);
      return changed + 1;
    }

    const parsedInput = workflow.args.parse(JSON.parse(row.input));
    for (const [stepName, step] of definitionEntries) {
      const stepRow = currentByName().get(stepName)!;
      if (stepRow.state !== "blocked") continue;
      const dependencyNames = step.needs.map((dependency) => names.get(dependency)!);
      if (!dependencyNames.every((name) => currentByName().get(name)?.state === "succeeded")) continue;
      try {
        if (step.kind === "workflow-wait") {
          if (internal.prepare("SELECT 1 FROM clank_workflow_waits WHERE workflow_id=? AND step_name=?").get(row.id, stepName)) continue;
          requireWaitPolicy();
          if (Number(internal.prepare("SELECT count(*) AS count FROM clank_workflow_waits").get()?.count) >= 10_000) {
            throw new WorkflowWaitError("WAIT_CAPACITY", "Retained workflow wait capacity is full.");
          }
          const request = step.request(workflowStepContext(parsedInput, workflow, step, currentByName()));
          if (request && typeof (request as any).then === "function") {
            void Promise.resolve(request).catch(() => undefined);
            throw new TypeError("Workflow wait request mappers must be synchronous.");
          }
          if (!request || typeof request !== "object" || Array.isArray(request) || Object.keys(request).some(key => !["title", "data"].includes(key))
            || typeof request.title !== "string" || !request.title.trim() || request.title.length > 1000) throw new TypeError("Workflow wait requests require a bounded title and optional data.");
          const payload = boundedJson(request, 16 * 1024, "Workflow wait request");
          const deadline = current + step.timeoutMs;
          if (!Number.isSafeInteger(deadline)) throw new RangeError("Workflow wait deadline exceeds the timestamp range.");
          const id = `wait_${waitCrypto.randomUUID()}`;
          internal.prepare(`INSERT INTO clank_workflow_waits VALUES(?,?,?,?,'pending',?,?,1,?,?)`)
            .run(id, row.id, stepName, step.mode, payload, waitCrypto.randomBytes(32).toString("base64url"), current, deadline);
          workflowEvent(internal, row.id, "wait_started", stepName, current, { waitId: id, mode: step.mode, deadline });
          changed++;
          continue;
        }
        const rawArgs = step.args(workflowStepContext(
          parsedInput,
          workflow,
          step,
          currentByName(),
        ));
        const parsedArgs = step.job.args.parse(rawArgs);
        const handle = enqueue(
          row.owner_id === null ? undefined : { userId: row.owner_id },
          step.job,
          parsedArgs,
          { idempotencyKey: `workflow:${row.id}:${stepName}` },
          undefined, row.trace_context,
        );
        internal.prepare(`UPDATE clank_workflow_steps SET state = 'queued', job_id = ?,
          updated_at = ? WHERE workflow_id = ? AND step_name = ? AND state = 'blocked'`).run(
          handle.id,
          current,
          row.id,
          stepName,
        );
        workflowEvent(internal, row.id, "step_queued", stepName, current, { jobId: handle.id });
        changed++;
      } catch (error) {
        closePendingWaits(row.id);
        const message = safeError(error, maxErrorBytes);
        updateWorkflowStep(internal, stepRow, "failed", current, { error: message });
        workflowEvent(internal, row.id, "step_failed", stepName, current, { error: message });
        for (const remaining of refreshed()) {
          if ((remaining.state === "queued" || remaining.state === "running") && remaining.job_id) {
            requestJobCancellation(remaining.job_id, current);
          } else if (remaining.state === "blocked" && remaining.step_name !== stepName) {
            updateWorkflowStep(internal, remaining, "cancelled", current);
          }
        }
        failWorkflowRun(internal, row.id, message, current);
        return changed + 2;
      }
    }

    currentRows = refreshed();
    if (currentRows.every((step) => step.state === "succeeded")) {
      try {
        const context = workflowOutputContext(parsedInput, workflow, new Map(
          currentRows.map((step) => [step.step_name, step]),
        ));
        const rawOutput = workflow.output(context);
        const output = workflow.returns ? workflow.returns.parse(rawOutput) : rawOutput;
        const serialized = boundedJson(output ?? null, maxResultBytes, "Workflow output");
        internal.prepare(`UPDATE clank_workflow_runs SET state = 'succeeded', output = ?,
          error = NULL, updated_at = ?, completed_at = ?
          WHERE id = ? AND state = 'running'`).run(serialized, current, current, row.id);
        workflowEvent(internal, row.id, "succeeded", null, current, {});
        changed++;
      } catch (error) {
        const message = safeError(error, maxErrorBytes);
        failWorkflowRun(internal, row.id, message, current);
        changed++;
      }
    }
    return changed;
  };

  const markCompensationManual = (id: string, message: string): number => {
    const current = now();
    for (const row of internal.prepare("SELECT job_id FROM clank_workflow_compensations WHERE workflow_id=? AND state IN ('queued','running')").all(id)) {
      if (row.job_id) requestJobCancellation(String(row.job_id), current);
    }
    internal.prepare(`UPDATE clank_workflow_compensations SET state='manual',error=coalesce(error,?),updated_at=?
      WHERE workflow_id=? AND state IN ('dormant','blocked','queued','running')`).run(message, current, id);
    const changed = internal.prepare("UPDATE clank_workflow_compensation_runs SET state='manual',updated_at=?,completed_at=NULL WHERE workflow_id=? AND state!='manual'").run(current,id);
    if (Number(changed.changes)) workflowEvent(internal,id,"compensation_manual",null,current,{error:message});
    return Number(changed.changes);
  };

  const settleCompensationForwards = (id: string, current: number): { changed: number; settling: boolean } => {
    let changed = 0, settling = false;
    for (const forward of internal.prepare("SELECT * FROM clank_workflow_steps WHERE workflow_id=?").all(id) as WorkflowStepRow[]) {
      if (forward.state === "blocked") {
        updateWorkflowStep(internal,forward,"cancelled",current); changed++;
      } else if (forward.state === "queued" || forward.state === "running") {
        if (!forward.job_id) return { changed: changed + markCompensationManual(id,"An unfinished forward step has no retained job."), settling: true };
        requestJobCancellation(forward.job_id,current);
        const job = internal.prepare("SELECT * FROM clank_jobs WHERE id=?").get(forward.job_id) as JobRow | undefined;
        if (!job) return { changed: changed + markCompensationManual(id,"A forward job was removed before compensation captured its outcome."), settling: true };
        if (["queued","retry","running"].includes(job.state)) { settling=true; continue; }
        const state = job.state === "succeeded" ? "succeeded" : job.state === "dead" ? "failed" : "cancelled";
        updateWorkflowStep(internal,forward,state,current,{
          ...(state === "succeeded" ? { result:job.result === null ? null : JSON.parse(job.result) } : {}),
          ...(job.error ? {error:job.error} : {}),
        });
        changed++;
      }
    }
    return { changed, settling };
  };

  const reconcileCompensationCore = (id: string): number => {
    if (!compensationsEnabled) return 0;
    const recovery = internal.prepare("SELECT * FROM clank_workflow_compensation_runs WHERE workflow_id=?").get(id);
    if (!recovery || ["succeeded","not-needed"].includes(String(recovery.state))) return 0;
    if (internal.prepare("SELECT protocol FROM clank_workflow_compensation_state WHERE singleton=1").get()?.protocol !== 1) {
      throw new Error("Current workflow compensation protocol is required.");
    }
    const run = internal.prepare("SELECT * FROM clank_workflow_runs WHERE id=?").get(id) as WorkflowRow | undefined;
    if (!run) throw new Error("Compensation has no retained workflow.");
    if (run.state === "running") return 0;
    const current = now();
    if (recovery.state === "manual") return settleCompensationForwards(id,current).changed;
    if (run.state === "succeeded") {
      internal.prepare("UPDATE clank_workflow_compensations SET state='skipped',updated_at=?,completed_at=? WHERE workflow_id=? AND state='dormant'").run(current,current,id);
      internal.prepare("UPDATE clank_workflow_compensation_runs SET state='not-needed',updated_at=?,completed_at=? WHERE workflow_id=?").run(current,current,id);
      return 1;
    }
    const workflow = workflowRegistry.get(run.name);
    if (!workflow || run.definition_hash !== recovery.definition_hash || run.definition_hash !== workflowDefinitionRevision(workflow)) {
      cancelWorkflowChildren(id,current);
      return markCompensationManual(id,"Current retained workflow definition is required for automatic compensation.");
    }
    let { changed, settling } = settleCompensationForwards(id,current);
    const forwards = internal.prepare("SELECT * FROM clank_workflow_steps WHERE workflow_id=?").all(id) as WorkflowStepRow[];
    const forwardByName = new Map(forwards.map(row=>[row.step_name,row]));
    if (internal.prepare("SELECT state FROM clank_workflow_compensation_runs WHERE workflow_id=?").get(id)?.state === "manual") return changed;
    if (recovery.state === "dormant") {
      internal.prepare("UPDATE clank_workflow_compensation_runs SET state='waiting',updated_at=? WHERE workflow_id=?").run(current,id);
      workflowEvent(internal,id,"compensation_started",null,current,{outcome:run.state});changed++;
    }
    if (settling) return changed;
    const rows = internal.prepare("SELECT * FROM clank_workflow_compensations WHERE workflow_id=? ORDER BY position").all(id) as WorkflowCompensationRow[];
    const order = workflowCompensationOrder(workflow);
    if (rows.length !== order.length || rows.some((row,index)=>row.step_name!==order[index] || row.position!==index
      || row.job_name !== ("job" in (workflow.steps[row.step_name] as WorkflowStepDefinition<any,AnyJobDefinition>).compensate!
        ? jobPath(((workflow.steps[row.step_name] as WorkflowStepDefinition<any,AnyJobDefinition>).compensate as {job:AnyJobDefinition}).job) : null))) {
      return markCompensationManual(id,"Retained compensation declarations do not match the current graph.") + changed;
    }
    for (const row of rows) {
      if (row.state !== "dormant") continue;
      const forward=forwardByName.get(row.step_name)!;
      const job=forward.job_id ? internal.prepare("SELECT * FROM clank_jobs WHERE id=?").get(forward.job_id) as JobRow | undefined : undefined;
      if (forward.job_id && !job) return markCompensationManual(id,"A retained forward job is required to establish compensation identity.") + changed;
      row.forward_job_id=forward.job_id;
      row.state=!job || Number(job.attempts)===0 ? "skipped" : row.job_name === null ? "manual" : "blocked";
      internal.prepare("UPDATE clank_workflow_compensations SET state=?,forward_job_id=?,updated_at=?,completed_at=? WHERE workflow_id=? AND step_name=?")
        .run(row.state,row.forward_job_id,current,row.state === "skipped" ? current : null,id,row.step_name);
      changed++;
    }
    for (const row of rows) {
      if (!["queued","running"].includes(row.state)) continue;
      const job=row.job_id ? internal.prepare("SELECT * FROM clank_jobs WHERE id=?").get(row.job_id) as JobRow | undefined : undefined;
      if (!job) return markCompensationManual(id,"A compensation job was removed before its outcome was retained.") + changed;
      if (job.state === "queued" || job.state === "retry") return changed;
      if (job.state === "running") {
        if (row.state !== "running") {
          internal.prepare("UPDATE clank_workflow_compensations SET state='running',updated_at=? WHERE workflow_id=? AND step_name=?").run(current,id,row.step_name);changed++;
        }
        return changed;
      }
      row.state=job.state === "succeeded" ? "succeeded" : "failed";
      internal.prepare("UPDATE clank_workflow_compensations SET state=?,result=?,error=?,updated_at=?,completed_at=? WHERE workflow_id=? AND step_name=?")
        .run(row.state,job.result,job.error ?? (row.state === "failed" ? "Compensation job was cancelled." : null),current,current,id,row.step_name);
      workflowEvent(internal,id,`compensation_${row.state}`,row.step_name,current,{jobId:row.job_id});changed++;
    }
    const next=rows.find(row=>row.state !== "succeeded" && row.state !== "skipped");
    if (!next) {
      internal.prepare("UPDATE clank_workflow_compensation_runs SET state='succeeded',updated_at=?,completed_at=? WHERE workflow_id=?").run(current,current,id);
      workflowEvent(internal,id,"compensation_completed",null,current,{});
      return changed+1;
    }
    if (next.state === "manual" || next.state === "failed") {
      return markCompensationManual(id,next.error ?? "Compensation requires manual intervention.") + changed;
    }
    if (next.state !== "blocked") return changed;
    try {
      const forward=forwardByName.get(next.step_name)!;
      const step=workflow.steps[next.step_name] as WorkflowStepDefinition<any,AnyJobDefinition>;
      const compensation=step.compensate!;
      if (!("job" in compensation) || !next.forward_job_id) throw new Error("Automatic compensation requires its original job identity.");
      const raw=compensation.args(Object.freeze({ input:workflow.args.parse(JSON.parse(run.input)),workflowId:id,
        step:next.step_name,forwardJobId:next.forward_job_id,operationKey:`workflow-compensation:${id}:${next.step_name}`,
        outcome:Object.freeze(forward.state === "succeeded" ? {state:"succeeded" as const,result:forward.result === null ? null : JSON.parse(forward.result)}
          : {state:forward.state === "cancelled" ? "cancelled" as const : "failed" as const}),
      }));
      if (raw && typeof (raw as any).then === "function") {
        void Promise.resolve(raw).catch(()=>undefined);throw new TypeError("Compensation args mappers must be synchronous.");
      }
      const payload=boundedJson(compensation.job.args.parse(raw),Math.min(maxPayloadBytes,64*1024),"Compensation arguments");
      const handle=enqueue(run.owner_id === null ? undefined : {userId:run.owner_id},compensation.job,JSON.parse(payload),
        {idempotencyKey:`workflow-compensation:${id}:${next.step_name}`},undefined,run.trace_context);
      if (handle.deduplicated) throw new Error("Compensation occurrence key already belongs to another retained job.");
      internal.prepare("UPDATE clank_workflow_compensations SET state='queued',job_id=?,payload=?,updated_at=? WHERE workflow_id=? AND step_name=? AND state='blocked'")
        .run(handle.id,payload,current,id,next.step_name);
      internal.prepare("UPDATE clank_workflow_compensation_runs SET state='running',updated_at=? WHERE workflow_id=?").run(current,id);
      workflowEvent(internal,id,"compensation_queued",next.step_name,current,{jobId:handle.id});
      return changed+1;
    } catch (error) {
      const message=safeError(error,maxErrorBytes);
      internal.prepare("UPDATE clank_workflow_compensations SET state='failed',error=?,updated_at=?,completed_at=? WHERE workflow_id=? AND step_name=?")
        .run(message,current,current,id,next.step_name);
      return markCompensationManual(id,message)+changed+1;
    }
  };

  const reconcileWorkflow = (workflowIdValue: string): number => {
    const reconcile=()=>reconcileWorkflowCore(workflowIdValue)+reconcileCompensationCore(workflowIdValue);
    return internal.inTransaction ? reconcile() : internal.transaction(reconcile);
  };

  // A finite sweep prevents idle runs or continuous new arrivals from starving
  // earlier deadlines. Cursor movement is not progress for worker polling.
  type WorkflowPosition = { updatedAt: number; id: string };
  let workflowCursor: WorkflowPosition | undefined;
  let workflowSweepEnd: WorkflowPosition | undefined;
  const workflowCandidates = `state = 'running' ${compensationsEnabled ? `OR EXISTS(SELECT 1 FROM clank_workflow_compensation_runs c
    WHERE c.workflow_id=clank_workflow_runs.id AND (c.state IN ('dormant','waiting','running')
      OR c.state='manual' AND EXISTS(SELECT 1 FROM clank_workflow_steps s JOIN clank_jobs j ON j.id=s.job_id
        WHERE s.workflow_id=c.workflow_id AND s.state IN ('queued','running') AND j.state NOT IN ('queued','retry','running'))))` : ""}`;
  const advanceWorkflows = (advanceOptions: { limit?: number } = {}): number => {
    ensureOpen();
    const limit = integer(advanceOptions.limit ?? 100, "workflow advance limit", 1, 1_000);
    const beginSweep = () => {
      const last = internal.prepare(`SELECT id,updated_at FROM clank_workflow_runs WHERE ${workflowCandidates}
        ORDER BY updated_at DESC,id DESC LIMIT 1`).get();
      workflowCursor = undefined;
      workflowSweepEnd = last ? { updatedAt: Number(last.updated_at), id: String(last.id) } : undefined;
    };
    const batch = (after: WorkflowPosition | undefined, end: WorkflowPosition) => internal.prepare(`SELECT id,updated_at FROM clank_workflow_runs
      WHERE (${workflowCandidates})
      ${after ? "AND (updated_at > ? OR (updated_at = ? AND id > ?))" : ""}
      AND (updated_at < ? OR (updated_at = ? AND id <= ?))
      ORDER BY updated_at ASC, id ASC LIMIT ?`).all(...(after ? [after.updatedAt, after.updatedAt, after.id] : []),
        end.updatedAt, end.updatedAt, end.id, limit);
    if (!workflowSweepEnd) beginSweep();
    if (!workflowSweepEnd) return 0;
    let rows = batch(workflowCursor, workflowSweepEnd);
    if (rows.length === 0 && workflowCursor) {
      beginSweep();
      if (!workflowSweepEnd) return 0;
      rows = batch(undefined, workflowSweepEnd);
    }
    let changed = 0;
    for (const row of rows) {
      workflowCursor = { updatedAt: Number(row.updated_at), id: String(row.id) };
      changed += reconcileWorkflow(workflowCursor.id);
    }
    if (rows.length < limit || workflowCursor?.updatedAt === workflowSweepEnd.updatedAt && workflowCursor.id === workflowSweepEnd.id) {
      workflowCursor = undefined;
      workflowSweepEnd = undefined;
    }
    return changed;
  };

  const getWorkflowWait = (workflowIdValue: string, stepName: string): WorkflowWaitTicket | null => {
    requireWaitPolicy();
    identifier(workflowIdValue, "workflow id", 128, true);
    identifier(stepName, "workflow step name", 128);
    const wait = internal.prepare("SELECT * FROM clank_workflow_waits WHERE workflow_id=? AND step_name=?").get(workflowIdValue, stepName) as WorkflowWaitRow | undefined;
    if (!wait) return null;
    const run = internal.prepare("SELECT owner_id FROM clank_workflow_runs WHERE id=?").get(workflowIdValue);
    if (!run) throw new Error("Workflow wait has no retained run.");
    return Object.freeze({ id: wait.id, workflowId: wait.workflow_id, step: wait.step_name,
      mode: wait.mode, state: wait.state, request: Object.freeze(JSON.parse(wait.request)),
      ownerId: run.owner_id === null ? null : String(run.owner_id), version: wait.version,
      createdAt: wait.created_at, deadline: wait.deadline, resumeToken: waitToken(wait) });
  };

  const resumeWorkflowWait = (input: WorkflowWaitResume): WorkflowWaitReceipt => {
    requireWaitPolicy();
    if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).some(key => !["waitId", "expectedVersion", "resumeToken", "idempotencyKey", "choice", "result"].includes(key))
      || typeof input.waitId !== "string" || !/^wait_[a-f0-9-]{36}$/.test(input.waitId)
      || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1
      || typeof input.resumeToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(input.resumeToken)
      || typeof input.idempotencyKey !== "string" || !/^[A-Za-z0-9_.:-]{16,128}$/.test(input.idempotencyKey)
      || !["resume", "deny"].includes(input.choice) || input.choice === "deny" && input.result !== undefined) {
      throw new WorkflowWaitError("WAIT_INPUT", "An exact wait token, version, choice and bounded idempotency key are required.");
    }
    const accept = (): WorkflowWaitReceipt => {
      requireWaitPolicy();
      const wait = internal.prepare("SELECT * FROM clank_workflow_waits WHERE id=?").get(input.waitId) as WorkflowWaitRow | undefined;
      if (!wait) throw new WorkflowWaitError("WAIT_UNKNOWN", "Workflow wait is not retained.");
      const run = internal.prepare("SELECT * FROM clank_workflow_runs WHERE id=?").get(wait.workflow_id) as WorkflowRow | undefined;
      const workflow = run ? workflowRegistry.get(run.name) : undefined;
      const step = workflow?.steps[wait.step_name];
      if (!run || !workflow || step?.kind !== "workflow-wait" || run.definition_hash !== workflowDefinitionRevision(workflow)
        || step.mode !== wait.mode) throw new WorkflowWaitError("WAIT_DEFINITION", "Current workflow definition is required.");
      const expected = waitToken(wait);
      if (!waitCrypto.timingSafeEqual(JOBS_UTF8_ENCODER.encode(expected), JOBS_UTF8_ENCODER.encode(input.resumeToken))) {
        throw new WorkflowWaitError("WAIT_TOKEN", "Workflow wait token is invalid.");
      }
      const review = currentReviewedExecution(internal);
      if (wait.mode === "decision" && (!review || run.owner_id !== null && review.requester !== run.owner_id)) {
        throw new WorkflowWaitError("WAIT_REVIEW_REQUIRED", "A current accepted reviewed action by the workflow owner is required.");
      }
      const result = input.choice === "resume" ? step.returns.parse(input.result) : null;
      const payload = boundedJson(result ?? null, Math.min(maxResultBytes, 64 * 1024), "Workflow wait result");
      const digest = waitCrypto.createHash("sha256").update(workflowWaitCanonical({
        waitId: input.waitId, expectedVersion: input.expectedVersion,
        token: waitCrypto.createHash("sha256").update(input.resumeToken).digest("hex"),
        choice: input.choice, result: JSON.parse(payload),
      })).digest("hex");
      const old = internal.prepare("SELECT * FROM clank_workflow_wait_receipts WHERE wait_id=? AND key=?").get(wait.id, input.idempotencyKey);
      const requester = wait.mode === "decision" ? review!.requester : null;
      if (old) {
        if (old.digest !== digest || old.requester !== requester) throw new WorkflowWaitError("WAIT_RETRY_CHANGED", "Workflow wait retry differs from the accepted request.");
        return Object.freeze(JSON.parse(String(old.receipt))) as WorkflowWaitReceipt;
      }
      if (wait.state !== "pending" || wait.version !== input.expectedVersion || run.state !== "running" || run.cancel_requested !== 0) {
        throw new WorkflowWaitError("WAIT_CLOSED", "Workflow wait is no longer pending at that version.");
      }
      const acceptedAt = now();
      if (acceptedAt >= wait.deadline) throw new WorkflowWaitError("WAIT_EXPIRED", "Workflow wait deadline expired.");
      if (Number(internal.prepare("SELECT count(*) AS count FROM clank_workflow_wait_receipts").get()?.count) >= 20_000) {
        throw new WorkflowWaitError("WAIT_CAPACITY", "Retained workflow wait receipt capacity is full.");
      }
      const stepRow = internal.prepare("SELECT * FROM clank_workflow_steps WHERE workflow_id=? AND step_name=?").get(run.id, wait.step_name) as WorkflowStepRow | undefined;
      if (!stepRow || stepRow.state !== "blocked" || stepRow.job_id !== null) throw new Error("Workflow wait step is not blocked.");
      const state = input.choice === "resume" ? "resumed" : "denied";
      internal.prepare("UPDATE clank_workflow_waits SET state=?,version=version+1 WHERE id=? AND state='pending' AND version=?").run(state, wait.id, wait.version);
      updateWorkflowStep(internal, stepRow, state === "resumed" ? "succeeded" : "failed", acceptedAt,
        state === "resumed" ? { result: JSON.parse(payload), startedAt: wait.created_at } : { error: "Workflow wait was denied.", startedAt: wait.created_at });
      const receipt: WorkflowWaitReceipt = Object.freeze({ waitId: wait.id, workflowId: run.id, step: wait.step_name,
        state, version: wait.version + 1, acceptedAt, reviewPlanId: wait.mode === "decision" ? review!.planId : null,
        requester, approver: wait.mode === "decision" ? review!.approver : null });
      internal.prepare("INSERT INTO clank_workflow_wait_receipts VALUES(?,?,?,?,?)").run(wait.id, input.idempotencyKey, digest, requester, JSON.stringify(receipt));
      workflowEvent(internal, run.id, state === "resumed" ? "wait_resumed" : "wait_denied", wait.step_name, acceptedAt, { waitId: wait.id, version: receipt.version, reviewPlanId: receipt.reviewPlanId });
      reconcileWorkflow(run.id);
      return receipt;
    };
    return internal.inTransaction ? accept() : internal.transaction(accept);
  };

  const purgeWorkflows = (purgeOptions: WorkflowPurgeOptions = {}): number => {
    ensureOpen();
    if (purgeOptions.includeUnresolvedCompensations !== undefined && typeof purgeOptions.includeUnresolvedCompensations !== "boolean") {
      throw new TypeError("includeUnresolvedCompensations must be an explicit boolean.");
    }
    const states = purgeOptions.states ?? ["succeeded", "cancelled"];
    if (states.length === 0) return 0;
    const normalizedStates = [...new Set(states.map((state) => {
      if (state !== "succeeded" && state !== "failed" && state !== "cancelled") {
        throw new TypeError(`Only terminal workflows can be purged: ${String(state)}`);
      }
      return state;
    }))];
    const before = integer(purgeOptions.before ?? now(), "workflow purge before", 0, Number.MAX_SAFE_INTEGER);
    const limit = integer(purgeOptions.limit ?? 1_000, "workflow purge limit", 1, 10_000);
    return internal.transaction(() => {
      const rows = internal.prepare(`SELECT id FROM clank_workflow_runs
        WHERE state IN (${normalizedStates.map(() => "?").join(", ")})
          AND completed_at IS NOT NULL AND completed_at < ?
          ${compensationsEnabled ? `AND NOT EXISTS (SELECT 1 FROM clank_workflow_compensation_runs c WHERE c.workflow_id=clank_workflow_runs.id
            AND c.state NOT IN ('succeeded','not-needed'${purgeOptions.includeUnresolvedCompensations === true ? ",'manual'" : ""}))
            AND NOT EXISTS (SELECT 1 FROM clank_workflow_compensations c JOIN clank_jobs j ON j.id=c.job_id OR j.id=c.forward_job_id
              WHERE c.workflow_id=clank_workflow_runs.id AND j.state IN ('queued','retry','running'))
            AND NOT EXISTS (SELECT 1 FROM clank_workflow_steps s JOIN clank_jobs j ON j.id=s.job_id
              WHERE s.workflow_id=clank_workflow_runs.id AND j.state IN ('queued','retry','running'))` : ""}
        ORDER BY completed_at ASC, id ASC LIMIT ?`).all(...normalizedStates, before, limit);
      if (rows.length === 0) return 0;
      const ids = rows.map((row) => String(row.id));
      const placeholders = ids.map(() => "?").join(", ");
      if (compensationsEnabled) {
        internal.prepare(`DELETE FROM clank_workflow_compensations WHERE workflow_id IN (${placeholders})`).run(...ids);
        internal.prepare(`DELETE FROM clank_workflow_compensation_runs WHERE workflow_id IN (${placeholders})`).run(...ids);
      }
      if (waitsEnabled) {
        internal.prepare(`DELETE FROM clank_workflow_wait_receipts WHERE wait_id IN (SELECT id FROM clank_workflow_waits WHERE workflow_id IN (${placeholders}))`).run(...ids);
        internal.prepare(`DELETE FROM clank_workflow_waits WHERE workflow_id IN (${placeholders})`).run(...ids);
      }
      internal.prepare(`DELETE FROM clank_workflow_events
        WHERE workflow_id IN (${placeholders})`).run(...ids);
      internal.prepare(`DELETE FROM clank_workflow_steps
        WHERE workflow_id IN (${placeholders})`).run(...ids);
      internal.prepare(`DELETE FROM clank_workflow_runs
        WHERE id IN (${placeholders})`).run(...ids);
      return ids.length;
    });
  };

  const purge = (purgeOptions: JobPurgeOptions = {}): number => {
    ensureOpen();
    const states = purgeOptions.states ?? ["succeeded", "cancelled"];
    if (states.length === 0) return 0;
    const normalizedStates = [...new Set(states.map((state) => {
      if (state !== "succeeded" && state !== "dead" && state !== "cancelled") {
        throw new TypeError(`Only terminal jobs can be purged: ${String(state)}`);
      }
      return state;
    }))];
    const before = integer(purgeOptions.before ?? now(), "job purge before", 0, Number.MAX_SAFE_INTEGER);
    const limit = integer(purgeOptions.limit ?? 1_000, "job purge limit", 1, 10_000);
    return internal.transaction(() => {
      const rows = internal.prepare(`SELECT id FROM clank_jobs
        WHERE state IN (${normalizedStates.map(() => "?").join(", ")})
          AND completed_at IS NOT NULL AND completed_at < ?
          ${compensationsEnabled ? `AND NOT EXISTS (SELECT 1 FROM clank_workflow_compensations c
            JOIN clank_workflow_compensation_runs r ON r.workflow_id=c.workflow_id
            WHERE (c.job_id=clank_jobs.id OR c.forward_job_id=clank_jobs.id
              OR EXISTS(SELECT 1 FROM clank_workflow_steps s WHERE s.workflow_id=c.workflow_id AND s.job_id=clank_jobs.id))
              AND r.state NOT IN ('succeeded','not-needed'))` : ""}
        ORDER BY completed_at ASC, id ASC LIMIT ?`).all(
        ...normalizedStates,
        before,
        limit,
      );
      if (rows.length === 0) return 0;
      const ids = rows.map((row) => String(row.id));
      const placeholders = ids.map(() => "?").join(", ");
      internal.prepare(`DELETE FROM clank_job_events WHERE job_id IN (${placeholders})`).run(...ids);
      internal.prepare(`DELETE FROM clank_jobs WHERE id IN (${placeholders})`).run(...ids);
      return ids.length;
    });
  };

  const maybeCleanup = () => {
    const current = now();
    if (current < lastCleanupAt || current - lastCleanupAt < retention.cleanupIntervalMs) return;
    lastCleanupAt = current;
    for (const [state, duration] of [
      ["succeeded", retention.succeededMs],
      ["cancelled", retention.cancelledMs],
      ["dead", retention.deadMs],
    ] as const) {
      if (duration === false) continue;
      // One bounded batch per tick keeps cleanup from delaying normal claims.
      purge({ states: [state], before: Math.max(0, current - duration), limit: 1_000 });
    }
    for (const [state, duration] of [
      ["succeeded", retention.workflowSucceededMs],
      ["cancelled", retention.workflowCancelledMs],
      ["failed", retention.workflowFailedMs],
    ] as const) {
      if (duration === false) continue;
      purgeWorkflows({ states: [state], before: Math.max(0, current - duration), limit: 1_000 });
    }
  };

  const assertCompensationClaim = (job: JobRow): "compensation" | "forward" | null => {
    if (!compensationsEnabled) return null;
    const forward=internal.prepare(`SELECT w.*,r.definition_hash AS recovery_hash,r.state AS recovery_state
      FROM clank_workflow_steps s JOIN clank_workflow_runs w ON w.id=s.workflow_id
      JOIN clank_workflow_compensation_runs r ON r.workflow_id=w.id WHERE s.job_id=?`).get(job.id);
    if (forward) {
      const workflow=workflowRegistry.get(String(forward.name));
      if (internal.prepare("SELECT protocol FROM clank_workflow_compensation_state WHERE singleton=1").get()?.protocol !== 1
        || !workflow || workflowDefinitionRevision(workflow) !== forward.definition_hash || forward.recovery_hash !== forward.definition_hash
        || forward.state !== "running" || forward.cancel_requested !== 0 || forward.recovery_state !== "dormant" || forward.owner_id !== job.owner_id) {
        throw new Error("Current forward workflow occurrence and compensation protocol are required.");
      }
      return "forward";
    }
    const row = internal.prepare(`SELECT c.*,r.state AS recovery_state,r.definition_hash AS recovery_hash,
      w.name AS workflow_name,w.definition_hash AS workflow_hash,w.state AS workflow_state,w.owner_id AS workflow_owner
      FROM clank_workflow_compensations c JOIN clank_workflow_compensation_runs r ON r.workflow_id=c.workflow_id
      JOIN clank_workflow_runs w ON w.id=c.workflow_id WHERE c.job_id=?`).get(job.id);
    if (!row) return null;
    const workflow=workflowRegistry.get(String(row.workflow_name));
    if (internal.prepare("SELECT protocol FROM clank_workflow_compensation_state WHERE singleton=1").get()?.protocol !== 1
      || !workflow || workflowDefinitionRevision(workflow) !== row.workflow_hash || row.recovery_hash !== row.workflow_hash
      || !["failed","cancelled"].includes(String(row.workflow_state)) || !["waiting","running"].includes(String(row.recovery_state))
      || !["queued","running"].includes(String(row.state)) || row.job_name !== job.name || row.workflow_owner !== job.owner_id
      || row.payload !== job.payload
      || job.idempotency_key !== `workflow-compensation:${row.workflow_id}:${row.step_name}`
      || internal.prepare("SELECT 1 FROM clank_workflow_compensations WHERE workflow_id=? AND position<? AND state NOT IN ('succeeded','skipped')").get(row.workflow_id,row.position)) {
      throw new Error("Current workflow compensation occurrence and definition are required.");
    }
    return "compensation";
  };

  const claim = (workerId: string, queues: readonly string[], leaseMs: number): ClaimedJob | null => {
    maybeCleanup();
    return internal.transaction(() => {
      const claimedAt = now();
      reclaimExpired(internal, registry, claimedAt, random, maxErrorBytes);
      const queueClause = queues.length
        ? ` AND queue IN (${queues.map(() => "?").join(", ")})`
        : "";
      const row = internal.prepare(`SELECT * FROM clank_jobs AS candidate
        WHERE state IN ('queued', 'retry')
          AND run_at <= ?
          AND cancel_requested = 0
          ${queueClause}
          AND (
            group_key IS NULL OR NOT EXISTS (
              SELECT 1 FROM clank_jobs AS active
              WHERE active.queue = candidate.queue
                AND active.group_key = candidate.group_key
                AND active.state = 'running'
                AND active.lease_until > ?
            )
          )
        ORDER BY priority DESC, run_at ASC, created_at ASC, id ASC
        LIMIT 1`).get(claimedAt, ...queues, claimedAt) as JobRow | undefined;
      if (!row) return null;
      try { assertCompensationClaim(row); }
      catch (error) {
        const compensation=internal.prepare("SELECT workflow_id FROM clank_workflow_compensations WHERE job_id=?").get(row.id);
        if (compensation) markCompensationManual(String(compensation.workflow_id),safeError(error,maxErrorBytes));
        requestJobCancellation(row.id,claimedAt);
        return null;
      }
      const token = crypto.randomUUID();
      const updated = internal.prepare(`UPDATE clank_jobs
        SET state = 'running', attempts = attempts + 1, lease_token = ?,
          lease_owner = ?, lease_until = ?, started_at = coalesce(started_at, ?),
          updated_at = ?
        WHERE id = ? AND state IN ('queued', 'retry') AND cancel_requested = 0`).run(
        token,
        workerId,
        claimedAt + leaseMs,
        claimedAt,
        claimedAt,
        row.id,
      );
      if (Number(updated.changes) !== 1) return null;
      const claimed = internal.prepare("SELECT * FROM clank_jobs WHERE id = ?").get(row.id) as JobRow;
      event(internal, row.id, "claimed", claimedAt, {
        workerId,
        attempt: Number(claimed.attempts),
        leaseUntil: claimedAt + leaseMs,
      });
      return { row: claimed, token };
    });
  };

  const workOnce = async (
    workerOptions: Omit<JobWorkerOptions, "concurrency" | "pollIntervalMs"> = {},
  ): Promise<boolean> => {
    ensureOpen();
    const workflowChanges = advanceWorkflows();
    const workerId = identifier(
      workerOptions.workerId ?? `worker-${processId()}-${crypto.randomUUID()}`,
      "workerId",
      256,
      true,
    );
    const queues = workerQueues(workerOptions.queues);
    const leaseMs = integer(workerOptions.leaseMs ?? 30_000, "worker leaseMs", 1_000, 60 * 60_000);
    const claimed = claim(workerId, queues, leaseMs);
    if (!claimed) return workflowChanges > 0;
    await executeClaim(claimed, workerId, leaseMs);
    advanceWorkflows();
    return true;
  };

  const executeClaim = async (claimed: ClaimedJob, workerId: string, leaseMs: number): Promise<void> => {
    let compensationClaim: "compensation" | "forward" | null = null;
    try { compensationClaim=internal.transaction(()=>assertCompensationClaim(claimed.row)); }
    catch (error) {
      internal.transaction(()=>{
        const compensation=internal.prepare("SELECT workflow_id FROM clank_workflow_compensations WHERE job_id=?").get(claimed.row.id);
        if (compensation) markCompensationManual(String(compensation.workflow_id),safeError(error,maxErrorBytes));
        requestJobCancellation(claimed.row.id,now());
      });
      return;
    }
    const definition = registry.get(claimed.row.name);
    if (!definition) {
      settleFailure(internal, claimed, now(), "Job definition is not present in this release.", 0, true, maxErrorBytes);
      return;
    }
    let input: unknown;
    try {
      input = definition.args.parse(JSON.parse(claimed.row.payload));
    } catch (error) {
      settleFailure(internal, claimed, now(), safeError(error, maxErrorBytes), 0, true, maxErrorBytes);
      return;
    }
    const controller = new AbortController();
    let active = true;
    const assertClaim = () => {
      ensureOpen();
      controller.signal.throwIfAborted();
      if (compensationClaim) assertCompensationClaim(claimed.row);
      if (!active || !internal.prepare(`SELECT id FROM clank_jobs
        WHERE id = ? AND state = 'running' AND lease_token = ? AND lease_owner = ?
          AND cancel_requested = 0 AND lease_until > ?`).get(claimed.row.id, claimed.token, workerId, now())) {
        throw new Error("Job attempt no longer owns an active lease.");
      }
    };
    // The claim check and durable effect share SQLite's write lock. Checking
    // outside the transaction would let another worker replace the claim first.
    const publish = <Value>(handler: () => Value): Value => {
      const run = () => { assertClaim(); const value = handler(); assertClaim(); return value; };
      return internal.inTransaction ? run() : internal.transaction(run);
    };
    const heartbeatMs = Math.max(250, Math.floor(leaseMs / 3));
    let stale = false;
    const heartbeat = setInterval(() => {
      try {
        const renewedAt = now();
        const renewed = internal.prepare(`UPDATE clank_jobs
          SET lease_until = ?, updated_at = ?
          WHERE id = ? AND state = 'running' AND lease_token = ?
            AND lease_owner = ? AND cancel_requested = 0`).run(
          renewedAt + leaseMs,
          renewedAt,
          claimed.row.id,
          claimed.token,
          workerId,
        );
        if (Number(renewed.changes) !== 1) {
          stale = true;
          controller.abort(new Error("Job lease was lost or cancellation was requested."));
        }
      } catch (error) {
        stale = true;
        controller.abort(error);
      }
    }, heartbeatMs);
    (heartbeat as any).unref?.();
    const timeout = setTimeout(() => {
      controller.abort(new Error(`Job exceeded its ${definition.timeoutMs}ms timeout.`));
    }, definition.timeoutMs);
    (timeout as any).unref?.();
    const scope = claimed.row.owner_id === null ? undefined : { userId: claimed.row.owner_id };
    const scopedPublisher = publisher(scope, publish);
    const context: JobHandlerContext<any, any> = Object.freeze({
      db: Object.freeze({
        read<Value>(handler: (db: ReadDatabase<any>) => Value): Value {
          return compensationClaim ? publish(()=>database.read(handler,scope)) : database.read(handler, scope);
        },
        transaction<Value>(handler: (db: WriteDatabase<any>) => Value): Value {
          return database.transaction(db => {
            assertClaim();
            const value = handler(db);
            assertClaim();
            return value;
          }, scope);
        },
      }),
      job: jobMetadata(claimed.row),
      signal: controller.signal,
      jobs: scopedPublisher,
    });
    jobAttemptChecks.set(context, assertClaim);
    const span = options.tracer?.startSpan(`job ${claimed.row.name}`.slice(0, 200), {
      kind: "consumer", parent: parseJobTrace(claimed.row.trace_context),
      attributes: { "clank.job.id": claimed.row.id, "clank.job.name": claimed.row.name, "clank.job.attempt": Number(claimed.row.attempts) },
    });
    span?.setStatus("error");
    try {
      const execute = () => definition.handler(context, input);
      const output = await Promise.race([
        Promise.resolve(span ? options.tracer!.withSpan(span, execute) : execute()),
        aborted(controller.signal),
      ]);
      if (stale) return;
      const parsed = definition.returns ? definition.returns.parse(output) : output;
      const result = boundedJson(parsed ?? null, compensationClaim === "compensation" ? Math.min(maxResultBytes,64*1024) : maxResultBytes, "Job result");
      const completedAt = now();
      const settle = () => {
        if (compensationClaim) assertClaim();
        return internal.prepare(`UPDATE clank_jobs
        SET state = 'succeeded', result = ?, error = NULL, completed_at = ?,
          updated_at = ?, lease_token = NULL, lease_owner = NULL, lease_until = NULL
        WHERE id = ? AND state = 'running' AND lease_token = ? AND lease_owner = ?
          AND cancel_requested = 0`).run(
        result,
        completedAt,
        completedAt,
        claimed.row.id,
        claimed.token,
        workerId,
        );
      };
      const settled=compensationClaim ? internal.transaction(settle) : settle();
      if (Number(settled.changes) === 1) {
        span?.setStatus("ok");
        event(internal, claimed.row.id, "succeeded", completedAt, {
          workerId,
          attempt: Number(claimed.row.attempts),
        });
      } else {
        const cancelled = Number(internal.prepare(
          "SELECT cancel_requested FROM clank_jobs WHERE id = ?",
        ).get(claimed.row.id)?.cancel_requested ?? 0) === 1;
        if (cancelled) settleCancelled(internal, claimed, completedAt, workerId);
      }
    } catch (error) {
      const failedAt = now();
      const cancelled = Number(internal.prepare(
        "SELECT cancel_requested FROM clank_jobs WHERE id = ?",
      ).get(claimed.row.id)?.cancel_requested ?? 0) === 1;
      if (cancelled) {
        settleCancelled(internal, claimed, failedAt, workerId);
      } else if (!stale) {
        const delay = retryDelay(definition.retry, Number(claimed.row.attempts), random);
        settleFailure(
          internal,
          claimed,
          failedAt,
          safeError(error, maxErrorBytes),
          delay,
          false,
          maxErrorBytes,
          workerId,
        );
        report(error, claimed.row);
      }
    } finally {
      active = false;
      jobAttemptChecks.delete(context);
      clearInterval(heartbeat);
      clearTimeout(timeout);
      span?.end();
    }
  };

  const scheduleOnce = async (
    schedulerOptions: Omit<JobSchedulerOptions, "pollIntervalMs"> = {},
  ): Promise<number> => {
    ensureOpen();
    maybeCleanup();
    syncSchedules(internal, registry, now());
    const schedulerId = identifier(
      schedulerOptions.schedulerId ?? `scheduler-${processId()}-${crypto.randomUUID()}`,
      "schedulerId",
      256,
      true,
    );
    const leaseMs = integer(schedulerOptions.leaseMs ?? 30_000, "scheduler leaseMs", 1_000, 10 * 60_000);
    const batchSize = integer(schedulerOptions.batchSize ?? 50, "scheduler batchSize", 1, 1_000);
    let created = 0;
    for (let index = 0; index < batchSize; index++) {
      const claimed = claimSchedule(internal, schedulerId, now(), leaseMs);
      if (!claimed) break;
      try {
        created += processSchedule(internal, registry, claimed, now(), enqueue);
      } catch (error) {
        report(error);
        releaseSchedule(internal, claimed, now(), safeError(error, maxErrorBytes));
      }
    }
    return created;
  };

  const startLoop = (
    role: "worker" | "scheduler",
    id: string,
    concurrency: number,
    pollIntervalMs: number,
    tick: () => Promise<boolean>,
  ): JobProcessHandle => {
    ensureOpen();
    const abort = new AbortController();
    const loops = Array.from({ length: concurrency }, async () => {
      while (!abort.signal.aborted) {
        let progressed = false;
        try {
          progressed = await tick();
        } catch (error) {
          report(error);
        }
        if (!progressed && !abort.signal.aborted) {
          await delay(pollIntervalMs, abort.signal);
        }
      }
    });
    const done = Promise.allSettled(loops).then(() => undefined);
    const tracked = { abort, done };
    handles.add(tracked);
    void done.finally(() => handles.delete(tracked));
    return Object.freeze({
      role,
      id,
      async close() {
        abort.abort();
        await done;
      },
    });
  };

  syncSchedules(internal, registry, now());

  const runtime: JobRuntime<Definition> = {
    definition,
    database,
    enqueue(job, args, enqueueOptions) {
      return enqueue(undefined, job, args, enqueueOptions);
    },
    startWorkflow(workflow, input, startOptions) {
      return startWorkflow(undefined, workflow, input, startOptions);
    },
    publisher,
    get(id) {
      ensureOpen();
      const row = internal.prepare("SELECT * FROM clank_jobs WHERE id = ?").get(
        identifier(id, "job id", 128, true),
      ) as JobRow | undefined;
      return row ? storedJob(row) : null;
    },
    list(listOptions = {}) {
      ensureOpen();
      const clauses: string[] = [];
      const values: unknown[] = [];
      if (listOptions.state !== undefined) {
        if (!JOB_STATES.has(listOptions.state)) throw new TypeError(`Invalid job state: ${listOptions.state}`);
        clauses.push("state = ?");
        values.push(listOptions.state);
      }
      if (listOptions.queue !== undefined) {
        clauses.push("queue = ?");
        values.push(identifier(listOptions.queue, "job queue", 128));
      }
      if (listOptions.name !== undefined) {
        clauses.push("name = ?");
        values.push(identifier(listOptions.name, "job name", 512, true));
      }
      const limit = integer(listOptions.limit ?? 100, "job list limit", 1, 1_000);
      return (internal.prepare(`SELECT * FROM clank_jobs
        ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
        ORDER BY created_at DESC, id DESC LIMIT ?`).all(...values, limit) as JobRow[]).map(storedJob);
    },
    events(id, eventOptions = {}) {
      ensureOpen();
      const jobId = identifier(id, "job id", 128, true);
      const limit = integer(eventOptions.limit ?? 100, "job event limit", 1, 1_000);
      return internal.prepare(`SELECT id, job_id, event, details, created_at
        FROM clank_job_events WHERE job_id = ?
        ORDER BY id DESC LIMIT ?`).all(jobId, limit).map((row) => Object.freeze({
          id: Number(row.id),
          jobId: String(row.job_id),
          event: String(row.event),
          details: Object.freeze(JSON.parse(String(row.details)) as Record<string, unknown>),
          createdAt: Number(row.created_at),
        }));
    },
    getWorkflowWait,
    resumeWorkflowWait,
    getWorkflow(id) {
      ensureOpen();
      const workflowIdValue = identifier(id, "workflow id", 128, true);
      const row = internal.prepare("SELECT * FROM clank_workflow_runs WHERE id = ?").get(
        workflowIdValue,
      ) as WorkflowRow | undefined;
      return row ? storedWorkflow(internal, row) : null;
    },
    listWorkflows(listOptions = {}) {
      ensureOpen();
      const clauses: string[] = [];
      const values: unknown[] = [];
      if (listOptions.state !== undefined) {
        if (!WORKFLOW_STATES.has(listOptions.state)) {
          throw new TypeError(`Invalid workflow state: ${listOptions.state}`);
        }
        if (listOptions.state === "waiting") {
          clauses.push(waitsEnabled ? "state='running' AND EXISTS(SELECT 1 FROM clank_workflow_waits w WHERE w.workflow_id=clank_workflow_runs.id AND w.state='pending')" : "0");
        } else {
          clauses.push("state = ?"); values.push(listOptions.state);
          if (listOptions.state === "running" && waitsEnabled) clauses.push("NOT EXISTS(SELECT 1 FROM clank_workflow_waits w WHERE w.workflow_id=clank_workflow_runs.id AND w.state='pending')");
        }
      }
      if (listOptions.name !== undefined) {
        clauses.push("name = ?");
        values.push(identifier(listOptions.name, "workflow name", 512, true));
      }
      const limit = integer(listOptions.limit ?? 100, "workflow list limit", 1, 1_000);
      return (internal.prepare(`SELECT * FROM clank_workflow_runs
        ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
        ORDER BY created_at DESC, id DESC LIMIT ?`).all(...values, limit) as WorkflowRow[])
        .map((entry) => storedWorkflow(internal, entry));
    },
    workflowEvents(id, eventOptions = {}) {
      ensureOpen();
      const workflowIdValue = identifier(id, "workflow id", 128, true);
      const limit = integer(eventOptions.limit ?? 100, "workflow event limit", 1, 1_000);
      return internal.prepare(`SELECT id, workflow_id, event, step_name, details, created_at
        FROM clank_workflow_events WHERE workflow_id = ?
        ORDER BY id DESC LIMIT ?`).all(workflowIdValue, limit).map((entry) => Object.freeze({
          id: Number(entry.id),
          workflowId: String(entry.workflow_id),
          event: String(entry.event),
          step: entry.step_name === null ? null : String(entry.step_name),
          details: Object.freeze(JSON.parse(String(entry.details)) as Record<string, unknown>),
          createdAt: Number(entry.created_at),
        }));
    },
    cancelWorkflow(id) {
      ensureOpen();
      const workflowIdValue = identifier(id, "workflow id", 128, true);
      const cancelledAt = now();
      const changed = internal.transaction(() => {
        const result = internal.prepare(`UPDATE clank_workflow_runs
          SET cancel_requested = 1, updated_at = ?
          WHERE id = ? AND state = 'running' AND cancel_requested = 0`).run(
          cancelledAt,
          workflowIdValue,
        );
        if (Number(result.changes) === 1) {
          workflowEvent(internal, workflowIdValue, "cancel_requested", null, cancelledAt, {});
          reconcileWorkflow(workflowIdValue);
        }
        return Number(result.changes) === 1;
      });
      return changed;
    },
    purgeWorkflows,
    advanceWorkflows,
    stats() {
      ensureOpen();
      const current = now();
      const rows = internal.prepare(
        "SELECT state, count(*) AS count FROM clank_jobs GROUP BY state",
      ).all();
      const counts = Object.fromEntries(rows.map((row) => [String(row.state), Number(row.count)]));
      const due = internal.prepare(`SELECT count(*) AS count, min(run_at) AS oldest
        FROM clank_jobs WHERE state IN ('queued', 'retry') AND run_at <= ?`).get(current);
      return Object.freeze({
        queued: counts.queued ?? 0,
        running: counts.running ?? 0,
        retry: counts.retry ?? 0,
        succeeded: counts.succeeded ?? 0,
        dead: counts.dead ?? 0,
        cancelled: counts.cancelled ?? 0,
        due: Number(due?.count ?? 0),
        oldestDueAt: due?.oldest === null || due?.oldest === undefined ? null : Number(due.oldest),
      });
    },
    cancel(id) {
      ensureOpen();
      const cancelledAt = now();
      const cancel = () => {
        return requestJobCancellation(identifier(id, "job id", 128, true), cancelledAt);
      };
      return internal.inTransaction ? cancel() : internal.transaction(cancel);
    },
    retry(id, retryOptions = {}) {
      ensureOpen();
      const retriedAt = now();
      const runAt = integer(retryOptions.runAt ?? retriedAt, "job retry runAt", 0, Number.MAX_SAFE_INTEGER);
      const retry = () => {
        const jobIdValue = identifier(id, "job id", 128, true);
        if (compensationsEnabled && (internal.prepare("SELECT 1 FROM clank_workflow_compensations WHERE job_id=?").get(jobIdValue)
          || internal.prepare(`SELECT 1 FROM clank_workflow_steps s JOIN clank_workflow_compensation_runs r
            ON r.workflow_id=s.workflow_id WHERE s.job_id=?`).get(jobIdValue))) return false;
        const result = internal.prepare(`UPDATE clank_jobs
          SET state = 'queued', attempts = 0, run_at = ?, result = NULL, error = NULL,
            completed_at = NULL, lease_token = NULL, lease_owner = NULL, lease_until = NULL,
            cancel_requested = 0, updated_at = ?
          WHERE id = ? AND state IN ('dead', 'cancelled')`).run(
          runAt,
          retriedAt,
          jobIdValue,
        );
        if (Number(result.changes) === 1) event(internal, id, "retried", retriedAt, { runAt });
        return Number(result.changes) === 1;
      };
      return internal.inTransaction ? retry() : internal.transaction(retry);
    },
    purge,
    workOnce,
    scheduleOnce,
    startWorker(workerOptions = {}) {
      const workerId = identifier(
        workerOptions.workerId ?? `worker-${processId()}-${crypto.randomUUID()}`,
        "workerId",
        256,
        true,
      );
      const concurrency = integer(workerOptions.concurrency ?? 1, "worker concurrency", 1, 64);
      const pollIntervalMs = integer(workerOptions.pollIntervalMs ?? 500, "worker pollIntervalMs", 10, 60_000);
      const queues = workerQueues(workerOptions.queues);
      const leaseMs = integer(workerOptions.leaseMs ?? 30_000, "worker leaseMs", 1_000, 60 * 60_000);
      return startLoop("worker", workerId, concurrency, pollIntervalMs, async () => {
        const workflowChanges = advanceWorkflows();
        const claimed = claim(workerId, queues, leaseMs);
        if (!claimed) return workflowChanges > 0;
        await executeClaim(claimed, workerId, leaseMs);
        advanceWorkflows();
        return true;
      });
    },
    startScheduler(schedulerOptions = {}) {
      const schedulerId = identifier(
        schedulerOptions.schedulerId ?? `scheduler-${processId()}-${crypto.randomUUID()}`,
        "schedulerId",
        256,
        true,
      );
      const pollIntervalMs = integer(schedulerOptions.pollIntervalMs ?? 1_000, "scheduler pollIntervalMs", 50, 60_000);
      return startLoop("scheduler", schedulerId, 1, pollIntervalMs, async () =>
        (await scheduleOnce({ ...schedulerOptions, schedulerId })) > 0);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const handle of handles) handle.abort.abort();
      handles.clear();
    },
  };
  return runtime;
}

/**
 * Runs one long-lived provider-neutral job process until SIGTERM or SIGINT.
 *
 * Cloud providers only need to run the same compiled entry with
 * CLANK_PROCESS_ROLE=worker or CLANK_PROCESS_ROLE=scheduler.
 */
export async function runJobProcess(
  runtime: JobRuntime<any>,
  options: RunJobProcessOptions = {},
): Promise<void> {
  const processObject = (globalThis as any).process;
  const role = options.role ?? processObject?.env?.CLANK_PROCESS_ROLE;
  if (role !== "worker" && role !== "scheduler") {
    throw new TypeError("Job process role must be worker or scheduler.");
  }
  const handle = role === "worker"
    ? runtime.startWorker({
        ...options.worker,
        concurrency: environmentInteger(
          processObject?.env?.CLANK_WORKER_CONCURRENCY,
          options.worker?.concurrency,
          "CLANK_WORKER_CONCURRENCY",
          1,
          64,
        ),
        queues: options.worker?.queues
          ?? environmentList(processObject?.env?.CLANK_WORKER_QUEUES, "CLANK_WORKER_QUEUES"),
      })
    : runtime.startScheduler(options.scheduler);
  options.onReady?.(role, handle.id);
  await new Promise<void>((resolve) => {
    let finished = false;
    const stop = () => {
      if (finished) return;
      finished = true;
      processObject?.removeListener?.("SIGTERM", stop);
      processObject?.removeListener?.("SIGINT", stop);
      resolve();
    };
    processObject?.once?.("SIGTERM", stop);
    processObject?.once?.("SIGINT", stop);
  });
  await handle.close();
}

const JOB_STATES = new Set<JobState>(["queued", "running", "retry", "succeeded", "dead", "cancelled"]);
const WORKFLOW_STATES = new Set<WorkflowState>(["running", "waiting", "succeeded", "failed", "cancelled"]);

function ensureJobSchema(internal: SQLiteInternal): void {
  migrateLegacyServiceJobs(internal);
  internal.exec(`CREATE TABLE IF NOT EXISTS clank_jobs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 512),
    queue TEXT NOT NULL CHECK (length(queue) BETWEEN 1 AND 128),
    state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'retry', 'succeeded', 'dead', 'cancelled')),
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    result TEXT CHECK (result IS NULL OR json_valid(result)),
    error TEXT,
    owner_id TEXT,
    priority INTEGER NOT NULL,
    group_key TEXT,
    attempts INTEGER NOT NULL CHECK (attempts >= 0),
    max_attempts INTEGER NOT NULL CHECK (max_attempts BETWEEN 1 AND 100),
    timeout_ms INTEGER NOT NULL CHECK (timeout_ms BETWEEN 100 AND 86400000),
    run_at INTEGER NOT NULL,
    idempotency_key TEXT,
    scheduled_at INTEGER,
    cron_name TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    started_at INTEGER,
    completed_at INTEGER,
    lease_token TEXT,
    lease_owner TEXT,
    lease_until INTEGER,
    cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1))
  )`);
  if (!internal.prepare("PRAGMA table_info(clank_jobs)").all().some((column) => column.name === "trace_context")) {
    internal.exec("ALTER TABLE clank_jobs ADD COLUMN trace_context TEXT");
  }
  // Migrate the former global key without leaving a window with no uniqueness guard.
  internal.transaction(() => {
    internal.exec(`CREATE UNIQUE INDEX IF NOT EXISTS clank_jobs_owner_idempotency
      ON clank_jobs (name, owner_id IS NULL, coalesce(owner_id, ''), idempotency_key)
      WHERE idempotency_key IS NOT NULL`);
    internal.exec("DROP INDEX IF EXISTS clank_jobs_idempotency");
  });
  internal.exec(`CREATE INDEX IF NOT EXISTS clank_jobs_claim
    ON clank_jobs (state, run_at, priority DESC, created_at)`);
  internal.exec(`CREATE INDEX IF NOT EXISTS clank_jobs_groups
    ON clank_jobs (queue, group_key, state, lease_until) WHERE group_key IS NOT NULL`);
  internal.exec(`CREATE INDEX IF NOT EXISTS clank_jobs_cron_active
    ON clank_jobs (cron_name, state) WHERE cron_name IS NOT NULL`);
  internal.exec(`CREATE TABLE IF NOT EXISTS clank_job_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL,
    event TEXT NOT NULL,
    details TEXT NOT NULL CHECK (json_valid(details)),
    created_at INTEGER NOT NULL
  )`);
  internal.exec(`CREATE INDEX IF NOT EXISTS clank_job_events_job
    ON clank_job_events (job_id, id)`);
  internal.exec(`CREATE TABLE IF NOT EXISTS clank_job_schedules (
    name TEXT PRIMARY KEY,
    job_name TEXT NOT NULL,
    expression TEXT NOT NULL,
    timezone TEXT NOT NULL,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    concurrency TEXT NOT NULL CHECK (concurrency IN ('allow', 'forbid', 'replace')),
    starting_deadline_ms INTEGER NOT NULL,
    max_catch_up INTEGER NOT NULL,
    definition_hash TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    next_run_at INTEGER NOT NULL,
    last_scheduled_at INTEGER,
    last_error TEXT,
    lease_token TEXT,
    lease_owner TEXT,
    lease_until INTEGER,
    updated_at INTEGER NOT NULL
  )`);
  internal.exec(`CREATE INDEX IF NOT EXISTS clank_job_schedules_due
    ON clank_job_schedules (enabled, next_run_at, lease_until)`);
  internal.exec(`CREATE TABLE IF NOT EXISTS clank_workflow_runs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 512),
    definition_hash TEXT NOT NULL CHECK (length(definition_hash) = 16),
    state TEXT NOT NULL CHECK (state IN ('running', 'succeeded', 'failed', 'cancelled')),
    input TEXT NOT NULL CHECK (json_valid(input)),
    output TEXT CHECK (output IS NULL OR json_valid(output)),
    error TEXT,
    owner_id TEXT,
    idempotency_key TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER,
    cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1))
  )`);
  if (!internal.prepare("PRAGMA table_info(clank_workflow_runs)").all().some((column) => column.name === "trace_context")) {
    internal.exec("ALTER TABLE clank_workflow_runs ADD COLUMN trace_context TEXT");
  }
  internal.exec(`CREATE UNIQUE INDEX IF NOT EXISTS clank_workflow_runs_idempotency
    ON clank_workflow_runs (name, coalesce(owner_id, ''), idempotency_key)
    WHERE idempotency_key IS NOT NULL`);
  internal.exec(`CREATE INDEX IF NOT EXISTS clank_workflow_runs_active
    ON clank_workflow_runs (state, updated_at, id)`);
  internal.exec(`CREATE TABLE IF NOT EXISTS clank_workflow_steps (
    workflow_id TEXT NOT NULL,
    step_name TEXT NOT NULL CHECK (length(step_name) BETWEEN 1 AND 128),
    job_name TEXT NOT NULL CHECK (length(job_name) BETWEEN 1 AND 512),
    needs TEXT NOT NULL CHECK (json_valid(needs)),
    state TEXT NOT NULL CHECK (state IN ('blocked', 'queued', 'running', 'succeeded', 'failed', 'cancelled')),
    job_id TEXT,
    result TEXT CHECK (result IS NULL OR json_valid(result)),
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    started_at INTEGER,
    completed_at INTEGER,
    PRIMARY KEY (workflow_id, step_name)
  ) WITHOUT ROWID`);
  internal.exec(`CREATE INDEX IF NOT EXISTS clank_workflow_steps_job
    ON clank_workflow_steps (job_id) WHERE job_id IS NOT NULL`);
  internal.exec(`CREATE TABLE IF NOT EXISTS clank_workflow_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workflow_id TEXT NOT NULL,
    event TEXT NOT NULL,
    step_name TEXT,
    details TEXT NOT NULL CHECK (json_valid(details)),
    created_at INTEGER NOT NULL
  )`);
  internal.exec(`CREATE INDEX IF NOT EXISTS clank_workflow_events_run
    ON clank_workflow_events (workflow_id, id)`);
}

function migrateLegacyServiceJobs(internal: SQLiteInternal): void {
  const existing = internal.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'clank_jobs'",
  ).get();
  if (!existing) return;
  const columns = new Set(
    internal.prepare("PRAGMA table_info(clank_jobs)").all().map((column) => String(column.name)),
  );
  if (!columns.has("type") || columns.has("name")) return;
  const target = internal.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'clank_service_jobs'",
  ).get();
  if (target) {
    throw new Error("Both legacy and current service job tables exist; migrate them before startup.");
  }
  internal.exec("ALTER TABLE clank_jobs RENAME TO clank_service_jobs");
}

function syncSchedules(
  internal: SQLiteInternal,
  registry: ReadonlyMap<string, AnyJobDefinition>,
  current: number,
): void {
  const present = new Set<string>();
  internal.transaction(() => {
    for (const [jobName, job] of registry) {
      for (const schedule of job.schedules) {
        const name = `${jobName}:${schedule.name}`;
        present.add(name);
        const payload = JSON.stringify(schedule.args);
        const hash = scheduleHash(jobName, schedule, payload);
        const existing = internal.prepare(
          "SELECT definition_hash, next_run_at FROM clank_job_schedules WHERE name = ?",
        ).get(name);
        const next = !existing || String(existing.definition_hash) !== hash
          ? nextCronOccurrence(schedule.cron, current, schedule.timezone)
          : Number(existing.next_run_at);
        internal.prepare(`INSERT INTO clank_job_schedules (
          name, job_name, expression, timezone, payload, concurrency,
          starting_deadline_ms, max_catch_up, definition_hash, enabled,
          next_run_at, last_scheduled_at, last_error, lease_token, lease_owner,
          lease_until, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?)
        ON CONFLICT(name) DO UPDATE SET
          job_name = excluded.job_name,
          expression = excluded.expression,
          timezone = excluded.timezone,
          payload = excluded.payload,
          concurrency = excluded.concurrency,
          starting_deadline_ms = excluded.starting_deadline_ms,
          max_catch_up = excluded.max_catch_up,
          enabled = excluded.enabled,
          next_run_at = CASE
            WHEN clank_job_schedules.definition_hash = excluded.definition_hash
              THEN clank_job_schedules.next_run_at
            ELSE excluded.next_run_at
          END,
          definition_hash = excluded.definition_hash,
          lease_token = CASE
            WHEN clank_job_schedules.definition_hash = excluded.definition_hash
              THEN clank_job_schedules.lease_token
            ELSE NULL
          END,
          lease_owner = CASE
            WHEN clank_job_schedules.definition_hash = excluded.definition_hash
              THEN clank_job_schedules.lease_owner
            ELSE NULL
          END,
          lease_until = CASE
            WHEN clank_job_schedules.definition_hash = excluded.definition_hash
              THEN clank_job_schedules.lease_until
            ELSE NULL
          END,
          last_error = CASE
            WHEN clank_job_schedules.definition_hash = excluded.definition_hash
              THEN clank_job_schedules.last_error
            ELSE NULL
          END,
          updated_at = excluded.updated_at`).run(
          name,
          jobName,
          schedule.cron,
          schedule.timezone,
          payload,
          schedule.concurrency,
          schedule.startingDeadlineMs,
          schedule.maxCatchUp,
          hash,
          schedule.suspended ? 0 : 1,
          next,
          current,
        );
      }
    }
    if (present.size === 0) {
      internal.prepare("UPDATE clank_job_schedules SET enabled = 0, updated_at = ?").run(current);
    } else {
      const parameters = [...present];
      internal.prepare(`UPDATE clank_job_schedules SET enabled = 0, updated_at = ?
        WHERE name NOT IN (${parameters.map(() => "?").join(", ")})`).run(current, ...parameters);
    }
  });
}

function claimSchedule(
  internal: SQLiteInternal,
  schedulerId: string,
  current: number,
  leaseMs: number,
): { row: ScheduleRow; token: string } | null {
  return internal.transaction(() => {
    const row = internal.prepare(`SELECT * FROM clank_job_schedules
      WHERE enabled = 1 AND next_run_at <= ?
        AND (lease_until IS NULL OR lease_until <= ?)
      ORDER BY next_run_at ASC, name ASC LIMIT 1`).get(current, current) as ScheduleRow | undefined;
    if (!row) return null;
    const token = crypto.randomUUID();
    const result = internal.prepare(`UPDATE clank_job_schedules
      SET lease_token = ?, lease_owner = ?, lease_until = ?, updated_at = ?
      WHERE name = ? AND enabled = 1 AND next_run_at = ?
        AND (lease_until IS NULL OR lease_until <= ?)`).run(
      token,
      schedulerId,
      current + leaseMs,
      current,
      row.name,
      row.next_run_at,
      current,
    );
    if (Number(result.changes) !== 1) return null;
    return {
      row: internal.prepare("SELECT * FROM clank_job_schedules WHERE name = ?").get(row.name) as ScheduleRow,
      token,
    };
  });
}

function processSchedule(
  internal: SQLiteInternal,
  registry: ReadonlyMap<string, AnyJobDefinition>,
  claim: { row: ScheduleRow; token: string },
  current: number,
  enqueue: (
    scope: DatabaseScope | undefined,
    job: AnyJobDefinition,
    input: unknown,
    options: EnqueueOptions,
    cron: { name: string; scheduledAt: number },
  ) => JobHandle,
): number {
  const job = registry.get(claim.row.job_name);
  if (!job) {
    releaseSchedule(internal, claim, current, "Scheduled job definition is not present in this release.");
    return 0;
  }
  let occurrence = Number(claim.row.next_run_at);
  let considered = 0;
  let created = 0;
  let lastScheduled = claim.row.last_scheduled_at === null ? null : Number(claim.row.last_scheduled_at);
  while (occurrence <= current && considered < Number(claim.row.max_catch_up)) {
    considered++;
    const lateBy = current - occurrence;
    if (lateBy <= Number(claim.row.starting_deadline_ms)) {
      const active = Number(internal.prepare(`SELECT count(*) AS count FROM clank_jobs
        WHERE cron_name = ? AND state IN ('queued', 'retry', 'running')`).get(claim.row.name)?.count ?? 0);
      if (claim.row.concurrency === "replace" && active > 0) {
        internal.prepare(`UPDATE clank_jobs
          SET cancel_requested = 1,
            state = CASE WHEN state IN ('queued', 'retry') THEN 'cancelled' ELSE state END,
            completed_at = CASE WHEN state IN ('queued', 'retry') THEN ? ELSE completed_at END,
            updated_at = ?
          WHERE cron_name = ? AND state IN ('queued', 'retry', 'running')`).run(
          current,
          current,
          claim.row.name,
        );
      }
      if (claim.row.concurrency === "allow" || active === 0 || claim.row.concurrency === "replace") {
        const result = enqueue(
          undefined,
          job,
          JSON.parse(claim.row.payload),
          {},
          { name: claim.row.name, scheduledAt: occurrence },
        );
        if (!result.deduplicated) created++;
      }
      lastScheduled = occurrence;
    }
    occurrence = nextCronOccurrence(claim.row.expression, occurrence, claim.row.timezone);
  }
  // Bound catch-up even when the configured deadline is large. Skipped
  // occurrences are intentionally advanced so one stale schedule cannot starve
  // every other schedule forever.
  if (occurrence <= current) {
    occurrence = nextCronOccurrence(claim.row.expression, current, claim.row.timezone);
  }
  const result = internal.prepare(`UPDATE clank_job_schedules
    SET next_run_at = ?, last_scheduled_at = ?, last_error = NULL,
      lease_token = NULL, lease_owner = NULL, lease_until = NULL, updated_at = ?
    WHERE name = ? AND lease_token = ?`).run(
    occurrence,
    lastScheduled,
    current,
    claim.row.name,
    claim.token,
  );
  if (Number(result.changes) !== 1) throw new Error("Schedule lease was lost before completion.");
  return created;
}

function releaseSchedule(
  internal: SQLiteInternal,
  claim: { row: ScheduleRow; token: string },
  current: number,
  error: string,
): void {
  internal.prepare(`UPDATE clank_job_schedules
    SET last_error = ?, lease_token = NULL, lease_owner = NULL,
      lease_until = NULL, updated_at = ?
    WHERE name = ? AND lease_token = ?`).run(
    error,
    current,
    claim.row.name,
    claim.token,
  );
}

function reclaimExpired(
  internal: SQLiteInternal,
  registry: ReadonlyMap<string, AnyJobDefinition>,
  current: number,
  random: () => number,
  maxErrorBytes: number,
): void {
  const rows = internal.prepare(`SELECT * FROM clank_jobs
    WHERE state = 'running' AND lease_until <= ?
    ORDER BY lease_until ASC LIMIT 100`).all(current) as JobRow[];
  for (const row of rows) {
    const definition = registry.get(row.name);
    const cancelled = Number(row.cancel_requested) === 1;
    const exhausted = Number(row.attempts) >= Number(row.max_attempts) || !definition;
    const retryAt = exhausted
      ? current
      : current + retryDelay(definition.retry, Number(row.attempts), random);
    const error = safeError(
      new Error("The worker lease expired before the job settled."),
      maxErrorBytes,
    );
    const result = internal.prepare(`UPDATE clank_jobs
      SET state = ?, run_at = ?, error = ?, completed_at = ?,
        lease_token = NULL, lease_owner = NULL, lease_until = NULL, updated_at = ?
      WHERE id = ? AND state = 'running' AND lease_token = ? AND lease_until <= ?`).run(
      cancelled ? "cancelled" : exhausted ? "dead" : "retry",
      retryAt,
      error,
      cancelled || exhausted ? current : null,
      current,
      row.id,
      row.lease_token,
      current,
    );
    if (Number(result.changes) === 1) {
      event(internal, row.id, cancelled ? "cancelled" : exhausted ? "dead" : "lease_expired", current, {
        attempt: Number(row.attempts),
        ...(cancelled || exhausted ? {} : { retryAt }),
      });
    }
  }
}

function settleFailure(
  internal: SQLiteInternal,
  claimed: ClaimedJob,
  failedAt: number,
  rawError: string,
  retryMs: number,
  forceDead: boolean,
  maxErrorBytes: number,
  workerId?: string,
): void {
  const exhausted = forceDead || Number(claimed.row.attempts) >= Number(claimed.row.max_attempts);
  const error = rawError.slice(0, maxErrorBytes);
  const retryAt = failedAt + Math.max(0, retryMs);
  const result = internal.prepare(`UPDATE clank_jobs
    SET state = ?, run_at = ?, error = ?, completed_at = ?,
      updated_at = ?, lease_token = NULL, lease_owner = NULL, lease_until = NULL
    WHERE id = ? AND state = 'running' AND lease_token = ?`).run(
    exhausted ? "dead" : "retry",
    retryAt,
    error,
    exhausted ? failedAt : null,
    failedAt,
    claimed.row.id,
    claimed.token,
  );
  if (Number(result.changes) === 1) {
    event(internal, claimed.row.id, exhausted ? "dead" : "failed", failedAt, {
      attempt: Number(claimed.row.attempts),
      ...(workerId ? { workerId } : {}),
      ...(exhausted ? {} : { retryAt }),
      error,
    });
  }
}

function settleCancelled(
  internal: SQLiteInternal,
  claimed: ClaimedJob,
  cancelledAt: number,
  workerId: string,
): void {
  const result = internal.prepare(`UPDATE clank_jobs
    SET state = 'cancelled', completed_at = ?, updated_at = ?,
      lease_token = NULL, lease_owner = NULL, lease_until = NULL
    WHERE id = ? AND state = 'running' AND lease_token = ?`).run(
    cancelledAt,
    cancelledAt,
    claimed.row.id,
    claimed.token,
  );
  if (Number(result.changes) === 1) {
    event(internal, claimed.row.id, "cancelled", cancelledAt, { workerId });
  }
}

function event(
  internal: SQLiteInternal,
  jobId: string,
  name: string,
  createdAt: number,
  details: Record<string, unknown>,
): void {
  internal.prepare(
    "INSERT INTO clank_job_events (job_id, event, details, created_at) VALUES (?, ?, ?, ?)",
  ).run(jobId, name, JSON.stringify(details), createdAt);
  internal.prepare(`DELETE FROM clank_job_events WHERE id <= (
    SELECT max(id) - 100000 FROM clank_job_events
  )`).run();
}

function storedJob(row: JobRow): StoredJob {
  return Object.freeze({
    id: String(row.id),
    name: String(row.name),
    queue: String(row.queue),
    state: String(row.state) as JobState,
    args: JSON.parse(String(row.payload)),
    ...(row.result === null || row.result === undefined ? {} : { result: JSON.parse(String(row.result)) }),
    ...(row.error === null || row.error === undefined ? {} : { error: String(row.error) }),
    ownerId: row.owner_id === null || row.owner_id === undefined ? null : String(row.owner_id),
    priority: Number(row.priority),
    group: row.group_key === null || row.group_key === undefined ? null : String(row.group_key),
    attempt: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    runAt: Number(row.run_at),
    scheduledAt: row.scheduled_at === null || row.scheduled_at === undefined ? null : Number(row.scheduled_at),
    cron: row.cron_name === null || row.cron_name === undefined ? null : String(row.cron_name),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    startedAt: row.started_at === null || row.started_at === undefined ? null : Number(row.started_at),
    completedAt: row.completed_at === null || row.completed_at === undefined ? null : Number(row.completed_at),
    leaseOwner: row.lease_owner === null || row.lease_owner === undefined ? null : String(row.lease_owner),
    leaseUntil: row.lease_until === null || row.lease_until === undefined ? null : Number(row.lease_until),
    cancelRequested: Number(row.cancel_requested) === 1,
  });
}

function storedWorkflow(internal: SQLiteInternal, row: WorkflowRow): StoredWorkflowRun {
  const steps = internal.prepare(`SELECT * FROM clank_workflow_steps
    WHERE workflow_id = ? ORDER BY step_name ASC`).all(row.id) as WorkflowStepRow[];
  const waits = schemaLookup(internal, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='clank_workflow_waits'")
    ? internal.prepare("SELECT step_name,mode FROM clank_workflow_waits WHERE workflow_id=? AND state='pending'").all(row.id) : [];
  const pending = new Map(waits.map(wait => [String(wait.step_name), String(wait.mode)]));
  const compensation = storedWorkflowCompensation(internal, row.id);
  return Object.freeze({
    id: String(row.id),
    name: String(row.name),
    state: row.state === "running" && pending.size ? "waiting" : String(row.state) as WorkflowState,
    input: JSON.parse(String(row.input)),
    ...(row.output === null || row.output === undefined ? {} : { output: JSON.parse(String(row.output)) }),
    ...(row.error === null || row.error === undefined ? {} : { error: String(row.error) }),
    ownerId: row.owner_id === null || row.owner_id === undefined ? null : String(row.owner_id),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    completedAt: row.completed_at === null || row.completed_at === undefined ? null : Number(row.completed_at),
    cancelRequested: Number(row.cancel_requested) === 1,
    ...(compensation ? { compensation } : {}),
    steps: Object.freeze(steps.map((step) => Object.freeze({
      name: String(step.step_name),
      job: String(step.job_name),
      needs: Object.freeze(JSON.parse(String(step.needs)) as string[]),
      state: step.state === "blocked" && pending.has(step.step_name) ? pending.get(step.step_name) === "decision" ? "awaiting-decision" : "awaiting-event" : String(step.state) as WorkflowStepState,
      jobId: step.job_id === null || step.job_id === undefined ? null : String(step.job_id),
      ...(step.result === null || step.result === undefined ? {} : { result: JSON.parse(String(step.result)) }),
      ...(step.error === null || step.error === undefined ? {} : { error: String(step.error) }),
      createdAt: Number(step.created_at),
      updatedAt: Number(step.updated_at),
      startedAt: step.started_at === null || step.started_at === undefined ? null : Number(step.started_at),
      completedAt: step.completed_at === null || step.completed_at === undefined ? null : Number(step.completed_at),
    }))),
  });
}

function updateWorkflowStep(
  internal: SQLiteInternal,
  row: WorkflowStepRow,
  state: WorkflowStepState,
  updatedAt: number,
  options: { result?: unknown; error?: string; startedAt?: number } = {},
): void {
  const terminal = isTerminalWorkflowStep(state);
  internal.prepare(`UPDATE clank_workflow_steps SET state = ?, result = ?, error = ?,
    started_at = coalesce(started_at, ?), completed_at = ?, updated_at = ?
    WHERE workflow_id = ? AND step_name = ?`).run(
    state,
    Object.hasOwn(options, "result") ? JSON.stringify(options.result ?? null) : row.result,
    options.error ?? null,
    options.startedAt ?? (state === "running" ? updatedAt : null),
    terminal ? updatedAt : null,
    updatedAt,
    row.workflow_id,
    row.step_name,
  );
}

function failWorkflowRun(
  internal: SQLiteInternal,
  workflowIdValue: string,
  error: string,
  failedAt: number,
): void {
  const result = internal.prepare(`UPDATE clank_workflow_runs SET state = 'failed', error = ?,
    updated_at = ?, completed_at = ? WHERE id = ? AND state = 'running'`).run(
    error,
    failedAt,
    failedAt,
    workflowIdValue,
  );
  if (Number(result.changes) === 1) {
    workflowEvent(internal, workflowIdValue, "failed", null, failedAt, { error });
  }
}

function workflowEvent(
  internal: SQLiteInternal,
  workflowIdValue: string,
  name: string,
  step: string | null,
  createdAt: number,
  details: Record<string, unknown>,
): void {
  internal.prepare(`INSERT INTO clank_workflow_events
    (workflow_id, event, step_name, details, created_at) VALUES (?, ?, ?, ?, ?)`).run(
    workflowIdValue,
    name,
    step,
    JSON.stringify(details),
    createdAt,
  );
  internal.prepare(`DELETE FROM clank_workflow_events WHERE id <= (
    SELECT max(id) - 100000 FROM clank_workflow_events
  )`).run();
}

function isTerminalWorkflowStep(state: WorkflowStepState): boolean {
  return state === "succeeded" || state === "failed" || state === "cancelled";
}

function jobMetadata(row: JobRow): JobMetadata {
  return Object.freeze({
    id: String(row.id),
    name: String(row.name),
    queue: String(row.queue),
    attempt: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    createdAt: Number(row.created_at),
    scheduledAt: row.scheduled_at === null || row.scheduled_at === undefined ? null : Number(row.scheduled_at),
    cron: row.cron_name === null || row.cron_name === undefined ? null : String(row.cron_name),
    ownerId: row.owner_id === null || row.owner_id === undefined ? null : String(row.owner_id),
  });
}

function normalizeRetry(options: JobRetryOptions = {}): Readonly<Required<JobRetryOptions>> {
  const initialDelayMs = integer(options.initialDelayMs ?? 1_000, "job retry initialDelayMs", 0, 24 * 60 * 60_000);
  const maxDelayMs = integer(options.maxDelayMs ?? 15 * 60_000, "job retry maxDelayMs", 0, 7 * 24 * 60 * 60_000);
  if (maxDelayMs < initialDelayMs) throw new TypeError("job retry maxDelayMs must be at least initialDelayMs.");
  const factor = finite(options.factor ?? 2, "job retry factor", 1, 100);
  const jitter = finite(options.jitter ?? 0.2, "job retry jitter", 0, 1);
  return Object.freeze({
    maxAttempts: integer(options.maxAttempts ?? 5, "job retry maxAttempts", 1, 100),
    initialDelayMs,
    factor,
    maxDelayMs,
    jitter,
  });
}

function normalizeRetention(options: JobRetentionOptions = {}): Readonly<{
  succeededMs: number | false;
  cancelledMs: number | false;
  deadMs: number | false;
  workflowSucceededMs: number | false;
  workflowCancelledMs: number | false;
  workflowFailedMs: number | false;
  cleanupIntervalMs: number;
}> {
  const duration = (value: number | false | undefined, fallback: number | false, name: string) => {
    const selected = value === undefined ? fallback : value;
    return selected === false
      ? false
      : integer(selected, name, 0, 10 * 365 * 24 * 60 * 60_000);
  };
  return Object.freeze({
    succeededMs: duration(options.succeededMs, 7 * 24 * 60 * 60_000, "job retention succeededMs"),
    cancelledMs: duration(options.cancelledMs, 7 * 24 * 60 * 60_000, "job retention cancelledMs"),
    deadMs: duration(options.deadMs, false, "job retention deadMs"),
    workflowSucceededMs: duration(
      options.workflowSucceededMs,
      30 * 24 * 60 * 60_000,
      "job retention workflowSucceededMs",
    ),
    workflowCancelledMs: duration(
      options.workflowCancelledMs,
      7 * 24 * 60 * 60_000,
      "job retention workflowCancelledMs",
    ),
    workflowFailedMs: duration(
      options.workflowFailedMs,
      false,
      "job retention workflowFailedMs",
    ),
    cleanupIntervalMs: integer(
      options.cleanupIntervalMs ?? 60 * 60_000,
      "job retention cleanupIntervalMs",
      10_000,
      30 * 24 * 60 * 60_000,
    ),
  });
}

function retryDelay(options: Required<JobRetryOptions>, attempt: number, random: () => number): number {
  const exponential = Math.min(
    options.maxDelayMs,
    options.initialDelayMs * (options.factor ** Math.max(0, attempt - 1)),
  );
  const sampled = Number(random());
  const ratio = Number.isFinite(sampled) ? Math.max(0, Math.min(1, sampled)) : 0.5;
  return Math.round(exponential * (1 - options.jitter + ratio * options.jitter * 2));
}

function normalizeSchedule<Input>(
  schedule: CronDefinition<Input>,
  args: Schema<Input>,
  index: number,
): Readonly<CronDefinition<Input>> & {
  timezone: string;
  concurrency: CronConcurrency;
  startingDeadlineMs: number;
  maxCatchUp: number;
  suspended: boolean;
} {
  if (!schedule || typeof schedule !== "object" || Array.isArray(schedule)) {
    throw new TypeError(`job schedule[${index}] must be an object.`);
  }
  const name = identifier(schedule.name, `job schedule[${index}].name`, 128);
  const cron = normalizeCron(schedule.cron);
  const timezone = validateTimezone(schedule.timezone ?? "Etc/UTC");
  const concurrency = schedule.concurrency ?? "allow";
  if (!["allow", "forbid", "replace"].includes(concurrency)) {
    throw new TypeError(`job schedule ${name} has an invalid concurrency policy.`);
  }
  const startingDeadlineMs = integer(
    schedule.startingDeadlineMs ?? 60 * 60_000,
    `job schedule ${name} startingDeadlineMs`,
    0,
    365 * 24 * 60 * 60_000,
  );
  const maxCatchUp = integer(schedule.maxCatchUp ?? 10, `job schedule ${name} maxCatchUp`, 1, 100);
  const parsed = args.parse(schedule.args);
  boundedJson(parsed, 256 * 1024, `job schedule ${name} args`);
  return Object.freeze({
    name,
    cron,
    timezone,
    args: parsed,
    concurrency,
    startingDeadlineMs,
    maxCatchUp,
    suspended: schedule.suspended === true,
  });
}

function normalizeAgent(value: false | JobAgentOptions | undefined): false | Readonly<JobAgentOptions> {
  if (value === false) return false;
  const source = value ?? {};
  if (source.idempotent !== undefined && typeof source.idempotent !== "boolean") {
    throw new TypeError("job agent idempotent must be boolean.");
  }
  if (source.openWorld !== undefined && typeof source.openWorld !== "boolean") {
    throw new TypeError("job agent openWorld must be boolean.");
  }
  const title = optionalText(source.title, "job agent title", 256);
  const description = optionalText(source.description, "job agent description", 16 * 1024);
  return Object.freeze({
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(source.idempotent === undefined ? {} : { idempotent: source.idempotent }),
    ...(source.openWorld === undefined ? {} : { openWorld: source.openWorld }),
  });
}

function normalizeWorkflowAgent(
  value: false | WorkflowAgentOptions | undefined,
): false | Readonly<WorkflowAgentOptions> {
  if (value === false) return false;
  const source = value ?? {};
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new TypeError("workflow agent metadata must be an object or false.");
  }
  if (source.idempotent !== undefined && typeof source.idempotent !== "boolean") {
    throw new TypeError("workflow agent idempotent must be boolean.");
  }
  if (source.openWorld !== undefined && typeof source.openWorld !== "boolean") {
    throw new TypeError("workflow agent openWorld must be boolean.");
  }
  const title = optionalText(source.title, "workflow agent title", 256);
  const description = optionalText(source.description, "workflow agent description", 16 * 1024);
  return Object.freeze({
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(source.idempotent === undefined ? {} : { idempotent: source.idempotent }),
    ...(source.openWorld === undefined ? {} : { openWorld: source.openWorld }),
  });
}

function flattenJobs(
  tree: JobTree,
  prefix: string[] = [],
  output = new Map<string, AnyJobDefinition>(),
  stack = new Set<object>(),
): Map<string, AnyJobDefinition> {
  if (!tree || typeof tree !== "object" || Array.isArray(tree)) {
    throw new TypeError(`Job namespace ${prefix.join(".") || "<root>"} must be an object.`);
  }
  if (stack.has(tree)) throw new TypeError("Job trees cannot contain cycles.");
  if (prefix.length > 16) throw new TypeError("Job namespaces cannot be deeper than 16 segments.");
  stack.add(tree);
  try {
    for (const [key, value] of Object.entries(tree)) {
      identifier(key, "job segment", 128);
      const path = [...prefix, key];
      if (path.length > 16) throw new TypeError("Job namespaces cannot be deeper than 16 segments.");
      if (isJobDefinition(value)) {
        const name = path.join(".");
        if (output.has(name)) throw new TypeError(`Duplicate job path: ${name}`);
        output.set(name, value);
      } else {
        flattenJobs(value, path, output, stack);
      }
    }
  } finally {
    stack.delete(tree);
  }
  return output;
}

function isJobDefinition(value: AnyJobDefinition | JobTree): value is AnyJobDefinition {
  return Boolean(
    value
    && typeof value === "object"
    && !Array.isArray(value)
    && (value as AnyJobDefinition).kind === "job"
    && typeof (value as AnyJobDefinition).handler === "function"
    && typeof (value as AnyJobDefinition).args?.parse === "function",
  );
}

function freezeJobTree(tree: JobTree): JobTree {
  return Object.freeze(Object.fromEntries(
    Object.entries(tree).map(([key, value]) => [
      key,
      isJobDefinition(value) ? value : freezeJobTree(value),
    ]),
  ));
}

function flattenWorkflows(
  tree: WorkflowTree,
  prefix: string[] = [],
  output = new Map<string, RuntimeWorkflowDefinition>(),
  stack = new Set<object>(),
): Map<string, RuntimeWorkflowDefinition> {
  if (!tree || typeof tree !== "object" || Array.isArray(tree)) {
    throw new TypeError(`Workflow namespace ${prefix.join(".") || "<root>"} must be an object.`);
  }
  if (stack.has(tree)) throw new TypeError("Workflow trees cannot contain cycles.");
  if (prefix.length > 16) throw new TypeError("Workflow namespaces cannot be deeper than 16 segments.");
  stack.add(tree);
  try {
    for (const [key, value] of Object.entries(tree)) {
      identifier(key, "workflow segment", 128);
      const path = [...prefix, key];
      if (path.length > 16) throw new TypeError("Workflow namespaces cannot be deeper than 16 segments.");
      if (isWorkflowDefinition(value)) {
        const name = path.join(".");
        if (output.has(name)) throw new TypeError(`Duplicate workflow path: ${name}`);
        output.set(name, value);
      } else {
        flattenWorkflows(value, path, output, stack);
      }
    }
  } finally {
    stack.delete(tree);
  }
  return output;
}

function isWorkflowDefinition(value: AnyWorkflowDefinition | WorkflowTree): value is AnyWorkflowDefinition {
  return Boolean(
    value
    && typeof value === "object"
    && !Array.isArray(value)
    && (value as AnyWorkflowDefinition).kind === "workflow"
    && typeof (value as AnyWorkflowDefinition).args?.parse === "function"
    && typeof (value as AnyWorkflowDefinition).output === "function",
  );
}

function freezeWorkflowTree(tree: WorkflowTree): WorkflowTree {
  return Object.freeze(Object.fromEntries(
    Object.entries(tree).map(([key, value]) => [
      key,
      isWorkflowDefinition(value) ? value : freezeWorkflowTree(value),
    ]),
  ));
}

function workflowStepNames(workflow: RuntimeWorkflowDefinition): Map<AnyWorkflowStepDefinition, string> {
  return new Map(Object.entries(workflow.steps).map(([name, step]) => [step, name]));
}

function workflowStepJobName(step: AnyWorkflowStepDefinition): string {
  return step.kind === "workflow-wait" ? `@wait:${step.mode}` : jobPath(step.job);
}
function workflowWaitCanonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(workflowWaitCanonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${workflowWaitCanonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function ensureWorkflowCompensationSchema(internal: SQLiteInternal): void {
  internal.transaction(() => {
    internal.exec(`CREATE TABLE IF NOT EXISTS clank_workflow_compensation_state (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), protocol INTEGER NOT NULL)`);
    const previous = internal.prepare("SELECT protocol FROM clank_workflow_compensation_state WHERE singleton=1").get();
    if (previous && previous.protocol !== 1) throw new Error("Unsupported persisted workflow compensation protocol.");
    internal.prepare("INSERT OR IGNORE INTO clank_workflow_compensation_state VALUES(1,1)").run();
    internal.exec(`CREATE TABLE IF NOT EXISTS clank_workflow_compensation_runs (
      workflow_id TEXT PRIMARY KEY, definition_hash TEXT NOT NULL CHECK(length(definition_hash)=16),
      state TEXT NOT NULL CHECK(state IN ('dormant','waiting','running','succeeded','manual','not-needed')),
      updated_at INTEGER NOT NULL, completed_at INTEGER)`);
    internal.exec(`CREATE INDEX IF NOT EXISTS clank_workflow_compensation_runs_active
      ON clank_workflow_compensation_runs(state,updated_at,workflow_id)`);
    internal.exec(`CREATE TABLE IF NOT EXISTS clank_workflow_compensations (
      workflow_id TEXT NOT NULL, step_name TEXT NOT NULL, position INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('dormant','blocked','queued','running','succeeded','failed','manual','skipped')),
      job_name TEXT, job_id TEXT, forward_job_id TEXT,
      payload TEXT CHECK(payload IS NULL OR json_valid(payload)),
      result TEXT CHECK(result IS NULL OR json_valid(result)), error TEXT,
      updated_at INTEGER NOT NULL, completed_at INTEGER,
      PRIMARY KEY(workflow_id,step_name), UNIQUE(workflow_id,position)) WITHOUT ROWID`);
    internal.exec(`CREATE INDEX IF NOT EXISTS clank_workflow_compensations_job
      ON clank_workflow_compensations(job_id) WHERE job_id IS NOT NULL`);
  });
}

function workflowCompensationOrder(workflow: RuntimeWorkflowDefinition): string[] {
  const names = workflowStepNames(workflow);
  const visited = new Set<string>();
  const order: string[] = [];
  const visit = (name: string) => {
    if (visited.has(name)) return;
    visited.add(name);
    const step = workflow.steps[name]!;
    for (const dependency of step.needs.map(value => names.get(value)!).sort()) visit(dependency);
    if (step.kind === "workflow-step" && step.compensate) order.push(name);
  };
  for (const name of Object.keys(workflow.steps).sort()) visit(name);
  return order.reverse();
}

function reserveWorkflowCompensations(internal: SQLiteInternal, id: string, workflow: RuntimeWorkflowDefinition, createdAt: number): void {
  const order = workflowCompensationOrder(workflow);
  if (!order.length) return;
  if (internal.prepare("SELECT protocol FROM clank_workflow_compensation_state WHERE singleton=1").get()?.protocol !== 1) {
    throw new Error("Current workflow compensation protocol is required.");
  }
  if (Number(internal.prepare("SELECT count(*) AS count FROM clank_workflow_compensations").get()?.count) + order.length > 10_000) {
    throw new RangeError("Retained workflow compensation capacity is full.");
  }
  internal.prepare("INSERT INTO clank_workflow_compensation_runs VALUES(?,?,'dormant',?,NULL)")
    .run(id, workflowDefinitionRevision(workflow), createdAt);
  order.forEach((name, position) => {
    const step = workflow.steps[name] as WorkflowStepDefinition<any, AnyJobDefinition>;
    const compensation = step.compensate!;
    internal.prepare(`INSERT INTO clank_workflow_compensations
      VALUES(?,?,?,'dormant',?,NULL,NULL,NULL,NULL,?,?,NULL)`)
      .run(id, name, position, "job" in compensation ? jobPath(compensation.job) : null,
        "manual" in compensation ? compensation.manual : null, createdAt);
  });
}

function storedWorkflowCompensation(internal: SQLiteInternal, id: string): StoredWorkflowCompensation | undefined {
  if (!schemaLookup(internal, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='clank_workflow_compensation_runs'")) return;
  const run = internal.prepare("SELECT * FROM clank_workflow_compensation_runs WHERE workflow_id=?").get(id);
  if (!run) return;
  const rows = internal.prepare("SELECT * FROM clank_workflow_compensations WHERE workflow_id=? ORDER BY position").all(id) as WorkflowCompensationRow[];
  return Object.freeze({ state: run.state as WorkflowCompensationState, updatedAt: Number(run.updated_at),
    completedAt: run.completed_at === null ? null : Number(run.completed_at),
    steps: Object.freeze(rows.map(row => Object.freeze({
      step: row.step_name, position: row.position, state: row.state, job: row.job_name,
      jobId: row.job_id, forwardJobId: row.forward_job_id,
      operationKey: `workflow-compensation:${id}:${row.step_name}`,
      ...(row.result === null ? {} : { result: JSON.parse(row.result) }),
      ...(row.error === null ? {} : { error: row.error }),
      updatedAt: row.updated_at, completedAt: row.completed_at,
    }))),
  });
}

function workflowDefinitionRevision(workflow: RuntimeWorkflowDefinition): string {
  const names = workflowStepNames(workflow);
  const hasCompensation = Object.values(workflow.steps).some(step=>step.kind === "workflow-step" && step.compensate);
  const source = JSON.stringify({
    args: workflow.args.toJSONSchema(),
    returns: workflow.returns?.toJSONSchema() ?? null,
    output: Function.prototype.toString.call(workflow.output),
    steps: Object.entries(workflow.steps).sort(([left], [right]) => left.localeCompare(right)).map(([name, step]) => step.kind === "workflow-wait" ? ({
      name, wait: step.mode, timeoutMs: step.timeoutMs, returns: step.returns.toJSONSchema(),
      needs: step.needs.map(dependency => names.get(dependency)).sort(), mapper: Function.prototype.toString.call(step.request),
    }) : ({
      name,
      job: jobPath(step.job),
      args: step.job.args.toJSONSchema(),
      returns: step.job.returns?.toJSONSchema() ?? null,
      needs: step.needs.map((dependency) => names.get(dependency)).sort(),
      mapper: Function.prototype.toString.call(step.args),
      ...(hasCompensation ? { handler: Function.prototype.toString.call(step.job.handler) } : {}),
      ...(step.compensate ? { compensate: "manual" in step.compensate ? { manual: step.compensate.manual } : {
        job: jobPath(step.compensate.job), args: step.compensate.job.args.toJSONSchema(),
        returns: step.compensate.job.returns?.toJSONSchema() ?? null,
        mapper: Function.prototype.toString.call(step.compensate.args),
        handler: Function.prototype.toString.call(step.compensate.job.handler),
      } } : {}),
    })),
  });
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < source.length; index++) {
    const code = source.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193) >>> 0;
    second = Math.imul(second ^ code, 0x85ebca6b) >>> 0;
  }
  return first.toString(16).padStart(8, "0") + second.toString(16).padStart(8, "0");
}

function workflowStepContext(
  input: unknown,
  workflow: RuntimeWorkflowDefinition,
  currentStep: AnyWorkflowStepDefinition,
  rows: ReadonlyMap<string, WorkflowStepRow>,
): WorkflowStepContext<any> {
  const names = workflowStepNames(workflow);
  return Object.freeze({
    input,
    result(step: AnyWorkflowStepDefinition) {
      if (!currentStep.needs.includes(step)) {
        throw new Error("A workflow step can only read results from its declared dependencies.");
      }
      const name = names.get(step);
      const row = name ? rows.get(name) : undefined;
      if (!row || row.state !== "succeeded" || row.result === null) {
        throw new Error(`Workflow dependency ${name ?? "<unknown>"} has no successful result.`);
      }
      return JSON.parse(row.result);
    },
  });
}

function workflowOutputContext(
  input: unknown,
  workflow: RuntimeWorkflowDefinition,
  rows: ReadonlyMap<string, WorkflowStepRow>,
): WorkflowOutputContext<any, any> {
  const names = workflowStepNames(workflow);
  const result = (step: AnyWorkflowStepDefinition) => {
    const name = names.get(step);
    const row = name ? rows.get(name) : undefined;
    if (!row || row.state !== "succeeded" || row.result === null) {
      throw new Error(`Workflow step ${name ?? "<unknown>"} has no successful result.`);
    }
    return JSON.parse(row.result);
  };
  return Object.freeze({
    input,
    results: Object.freeze(Object.fromEntries(
      Object.entries(workflow.steps).map(([name, step]) => [name, result(step)]),
    )),
    result,
  });
}

function assertAcyclicWorkflow(
  entries: readonly [string, AnyWorkflowStepDefinition][],
  names: ReadonlyMap<AnyWorkflowStepDefinition, string>,
): void {
  const visiting = new Set<AnyWorkflowStepDefinition>();
  const visited = new Set<AnyWorkflowStepDefinition>();
  const visit = (step: AnyWorkflowStepDefinition) => {
    if (visited.has(step)) return;
    if (visiting.has(step)) throw new TypeError(`Workflow graph contains a cycle at ${names.get(step)}.`);
    visiting.add(step);
    for (const dependency of step.needs) visit(dependency);
    visiting.delete(step);
    visited.add(step);
  };
  for (const [, step] of entries) visit(step);
}

export function jobPath(job: AnyJobDefinition): string {
  const value = (job as unknown as Record<PropertyKey, unknown>)[JOB_PATH];
  if (typeof value !== "string" || !value) throw new TypeError("Expected a job from defineJobs().");
  return value;
}

export function workflowPath(workflow: AnyWorkflowDefinition): string {
  const value = (workflow as unknown as Record<PropertyKey, unknown>)[WORKFLOW_PATH];
  if (typeof value !== "string" || !value) {
    throw new TypeError("Expected a workflow registered with defineWorkflows().");
  }
  return value;
}

/** Returns the agent- and operator-readable background work contract. */
export function jobManifest(
  definition: JobSystemDefinition<any, any>,
): readonly JobManifestEntry[] {
  return Object.freeze([...flattenJobs(definition.jobs)].map(([name, job]) => Object.freeze({
    name,
    queue: job.queue,
    ...(job.description ? { description: job.description } : {}),
    args: job.args.toJSONSchema(),
    ...(job.returns ? { returns: job.returns.toJSONSchema() } : {}),
    retry: job.retry,
    timeoutMs: job.timeoutMs,
    schedules: Object.freeze(job.schedules.map((schedule) => Object.freeze({
      name: schedule.name,
      cron: schedule.cron,
      timezone: schedule.timezone ?? "Etc/UTC",
      concurrency: schedule.concurrency ?? "allow",
      suspended: schedule.suspended === true,
    }))),
    agent: job.agent,
  })));
}

/** Returns the agent- and operator-readable durable workflow graph contract. */
export function workflowManifest(
  definition: JobSystemDefinition<any, any, any>,
): readonly WorkflowManifestEntry[] {
  return Object.freeze([...flattenWorkflows(definition.workflows ?? {})]
    .sort(([left], [right]) => left.localeCompare(right)).map(([name, workflow]) => {
    const names = workflowStepNames(workflow);
    return Object.freeze({
      name,
      ...(workflow.description ? { description: workflow.description } : {}),
      args: workflow.args.toJSONSchema(),
      ...(workflow.returns ? { returns: workflow.returns.toJSONSchema() } : {}),
      steps: Object.freeze(Object.entries(workflow.steps)
        .sort(([left], [right]) => left.localeCompare(right)).map(([stepName, step]) => Object.freeze({
        name: stepName,
        job: workflowStepJobName(step),
        ...(step.kind === "workflow-wait" ? { wait: Object.freeze({ mode: step.mode, timeoutMs: step.timeoutMs, returns: step.returns.toJSONSchema() }) } : {}),
        needs: Object.freeze(step.needs.map((dependency) => names.get(dependency)!).sort()),
        ...(step.description ? { description: step.description } : {}),
      }))),
      agent: workflow.agent,
    });
  }));
}

const CRON_MACROS: Readonly<Record<string, string>> = Object.freeze(Object.assign(Object.create(null), {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
}));
const MONTH_NAMES = Object.freeze(Object.assign(Object.create(null), { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 }));
const WEEKDAY_NAMES = Object.freeze(Object.assign(Object.create(null), { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 }));

interface ParsedCron {
  minute: ReadonlySet<number>;
  hour: ReadonlySet<number>;
  day: ReadonlySet<number>;
  month: ReadonlySet<number>;
  weekday: ReadonlySet<number>;
  anyDay: boolean;
  anyWeekday: boolean;
}

const cronCache = new Map<string, ParsedCron>();
const timezoneFormatters = new Map<string, Intl.DateTimeFormat>();

export function normalizeCron(input: string): string {
  if (typeof input !== "string") throw new TypeError("Cron expression must be a string.");
  const value = input.trim().toLowerCase().replace(/\s+/g, " ");
  const expanded = CRON_MACROS[value] ?? value;
  const fields = expanded.split(" ");
  if (fields.length !== 5) throw new TypeError("Cron expressions must contain exactly five fields.");
  parseCron(expanded);
  return expanded;
}

export function nextCronOccurrence(
  expression: string,
  after: number | Date,
  timezone = "Etc/UTC",
): number {
  const normalized = normalizeCron(expression);
  const parsed = parseCron(normalized);
  const zone = validateTimezone(timezone);
  const afterMs = after instanceof Date ? after.getTime() : Number(after);
  if (!Number.isFinite(afterMs)) throw new TypeError("Cron cursor must be a finite timestamp.");
  let candidate = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const deadline = candidate + 5 * 366 * 24 * 60 * 60_000;
  while (candidate <= deadline) {
    const parts = zonedParts(candidate, zone);
    const dayMatches = parsed.day.has(parts.day);
    const weekdayMatches = parsed.weekday.has(parts.weekday);
    const calendarMatches = parsed.anyDay && parsed.anyWeekday
      ? true
      : parsed.anyDay
        ? weekdayMatches
        : parsed.anyWeekday
          ? dayMatches
          : dayMatches || weekdayMatches;
    if (
      parsed.minute.has(parts.minute)
      && parsed.hour.has(parts.hour)
      && parsed.month.has(parts.month)
      && calendarMatches
    ) {
      return candidate;
    }
    candidate += 60_000;
  }
  throw new Error(`Cron expression ${normalized} has no occurrence within five years.`);
}

function parseCron(expression: string): ParsedCron {
  const cached = cronCache.get(expression);
  if (cached) return cached;
  const [minute, hour, day, month, weekday] = expression.split(" ");
  const parsed = Object.freeze({
    minute: parseCronField(minute!, 0, 59, undefined, "minute"),
    hour: parseCronField(hour!, 0, 23, undefined, "hour"),
    day: parseCronField(day!, 1, 31, undefined, "day of month"),
    month: parseCronField(month!, 1, 12, MONTH_NAMES, "month"),
    weekday: parseCronField(weekday!, 0, 7, WEEKDAY_NAMES, "day of week", true),
    anyDay: day === "*" || day === "?",
    anyWeekday: weekday === "*" || weekday === "?",
  });
  if (cronCache.size >= 1_000) cronCache.delete(cronCache.keys().next().value!);
  cronCache.set(expression, parsed);
  return parsed;
}

function parseCronField(
  field: string,
  minimum: number,
  maximum: number,
  names: Readonly<Record<string, number>> | undefined,
  label: string,
  sundaySeven = false,
): ReadonlySet<number> {
  const values = new Set<number>();
  const normalized = field === "?" ? "*" : field;
  for (const item of normalized.split(",")) {
    if (!item) throw new TypeError(`Cron ${label} contains an empty list item.`);
    const [rangePart, stepPart, extra] = item.split("/");
    if (extra !== undefined) throw new TypeError(`Cron ${label} contains too many step separators.`);
    const step = stepPart === undefined ? 1 : cronNumber(stepPart, 1, maximum - minimum + 1, names, label);
    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = minimum;
      end = maximum;
    } else {
      const bounds = rangePart!.split("-");
      if (bounds.length > 2) throw new TypeError(`Cron ${label} has an invalid range.`);
      start = cronNumber(bounds[0]!, minimum, maximum, names, label);
      end = bounds.length === 2
        ? cronNumber(bounds[1]!, minimum, maximum, names, label)
        : start;
      if (end < start) throw new TypeError(`Cron ${label} ranges cannot wrap.`);
    }
    for (let value = start; value <= end; value += step) {
      values.add(sundaySeven && value === 7 ? 0 : value);
    }
  }
  if (values.size === 0) throw new TypeError(`Cron ${label} selects no values.`);
  return Object.freeze(values);
}

function cronNumber(
  raw: string,
  minimum: number,
  maximum: number,
  names: Readonly<Record<string, number>> | undefined,
  label: string,
): number {
  const named = names?.[raw.toLowerCase()];
  const value = named ?? Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(`Cron ${label} value ${raw} must be between ${minimum} and ${maximum}.`);
  }
  return value;
}

const JOBS_UTF8_ENCODER = new TextEncoder();
const validTimezones = new Set<string>(["UTC", "Etc/UTC"]);

function validateTimezone(input: string): string {
  if (typeof input !== "string" || input.length === 0 || input.length > 128 || input.includes("\0")) {
    throw new TypeError("Cron timezone must be a valid IANA time zone.");
  }
  if (validTimezones.has(input) || timezoneFormatters.has(input)) return input;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: input }).format(0);
    if (validTimezones.size < 512) validTimezones.add(input);
  } catch {
    throw new TypeError(`Unknown IANA time zone: ${input}`);
  }
  return input;
}

function zonedParts(timestamp: number, timezone: string): {
  minute: number;
  hour: number;
  day: number;
  month: number;
  weekday: number;
} {
  const date = new Date(timestamp);
  if (timezone === "Etc/UTC" || timezone === "UTC") {
    return {
      minute: date.getUTCMinutes(),
      hour: date.getUTCHours(),
      day: date.getUTCDate(),
      month: date.getUTCMonth() + 1,
      weekday: date.getUTCDay(),
    };
  }
  let formatter = timezoneFormatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      minute: "2-digit",
      hour: "2-digit",
      day: "2-digit",
      month: "2-digit",
      weekday: "short",
    });
    timezoneFormatters.set(timezone, formatter);
  }
  const output: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== "literal") output[part.type] = part.value;
  }
  return {
    minute: Number(output.minute),
    hour: Number(output.hour),
    day: Number(output.day),
    month: Number(output.month),
    weekday: WEEKDAY_NAMES[output.weekday!.toLowerCase().slice(0, 3) as keyof typeof WEEKDAY_NAMES],
  };
}

function scheduleHash(jobName: string, schedule: Readonly<CronDefinition<unknown>>, payload: string): string {
  // Persist the exact canonical definition rather than a truncated digest.
  // Schedule count/payload bounds keep this comparison value finite.
  return JSON.stringify([
    jobName,
    schedule.name,
    schedule.cron,
    schedule.timezone,
    payload,
    schedule.concurrency,
    schedule.startingDeadlineMs,
    schedule.maxCatchUp,
    schedule.suspended,
  ]);
}

function toSchema<Args extends JobArgs>(args: Args): Schema<InferJobArgs<Args>> {
  if (args && typeof args === "object" && "parse" in args && typeof args.parse === "function") {
    return args as Schema<InferJobArgs<Args>>;
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new TypeError("Job args must be a schema or schema shape.");
  return s.object(args as SchemaShape) as Schema<InferJobArgs<Args>>;
}

function boundedJson(value: unknown, maximum: number, label: string): string {
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new TypeError(`${label} must be JSON serializable.`);
  }
  if (json === undefined) throw new TypeError(`${label} must be JSON serializable.`);
  if (JOBS_UTF8_ENCODER.encode(json).byteLength > maximum) {
    throw new TypeError(`${label} exceeds ${maximum} bytes.`);
  }
  return json;
}

function identifier(
  value: unknown,
  label: string,
  maximum: number,
  flexible = false,
): string {
  if (typeof value !== "string") throw new TypeError(`${label} must be a string.`);
  const normalized = value.trim();
  const pattern = flexible
    ? /^[\x20-\x7e]+$/u
    : /^[a-z0-9][a-z0-9._-]*$/iu;
  if (!normalized || normalized.length > maximum || normalized.includes("\0") || !pattern.test(normalized)) {
    throw new TypeError(`${label} is invalid.`);
  }
  return normalized;
}

function optionalText(value: unknown, label: string, maximum: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new TypeError(`${label} must be a string.`);
  const normalized = value.trim();
  if (!normalized || normalized.length > maximum || normalized.includes("\0")) {
    throw new TypeError(`${label} is invalid.`);
  }
  return normalized;
}

function integer(value: unknown, label: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) {
    throw new TypeError(`${label} must be an integer from ${minimum} through ${maximum}.`);
  }
  return Number(value);
}

function finite(value: unknown, label: string, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) {
    throw new TypeError(`${label} must be a number from ${minimum} through ${maximum}.`);
  }
  return value;
}

function jobId(): string {
  return `job_${crypto.randomUUID().replaceAll("-", "")}`;
}

function workflowId(): string {
  return `workflow_${crypto.randomUUID().replaceAll("-", "")}`;
}

function processId(): number {
  return Number((globalThis as any).process?.pid ?? 0);
}

function safeError(error: unknown, maximum = 16 * 1024): string {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return message.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, "").slice(0, maximum);
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const fail = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Job aborted."));
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}

function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, milliseconds);
    function done() {
      signal.removeEventListener("abort", abortedDelay);
      resolve();
    }
    function abortedDelay() {
      clearTimeout(timer);
      done();
    }
    signal.addEventListener("abort", abortedDelay, { once: true });
  });
}

function environmentInteger(
  raw: unknown,
  fallback: number | undefined,
  label: string,
  minimum: number,
  maximum: number,
): number | undefined {
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return integer(value, label, minimum, maximum);
}

function workerQueues(input: readonly string[] | undefined): readonly string[] {
  const values = input ?? [];
  if (values.length > 64) throw new TypeError("worker queues cannot contain more than 64 queues.");
  return Object.freeze([...new Set(values.map((queue) => identifier(queue, "worker queue", 128)))]);
}

function environmentList(raw: unknown, label: string): readonly string[] | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string" || raw.length > 4_096 || raw.includes("\0")) {
    throw new TypeError(`${label} is invalid.`);
  }
  const values = raw.split(",").map((value) => identifier(value, `${label} queue`, 128));
  if (values.length > 64) throw new TypeError(`${label} cannot contain more than 64 queues.`);
  return Object.freeze([...new Set(values)]);
}

function serializeJobTrace(tracer: Tracer | undefined): string | null {
  const context = tracer?.current();
  if (!context) return null;
  const parent = formatTraceparent(context);
  if (!parseTraceparent(parent)) return null;
  return JSON.stringify({ parent, ...(context.requestId && /^[A-Za-z0-9._-]{1,128}$/.test(context.requestId) ? { requestId: context.requestId } : {}) });
}
function parseJobTrace(value: string | null): TraceContext | undefined {
  if (!value || value.length > 512) return undefined;
  try {
    const record = JSON.parse(value);
    const context = typeof record.parent === "string" ? parseTraceparent(record.parent) : undefined;
    if (context && typeof record.requestId === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(record.requestId)) context.requestId = record.requestId;
    return context;
  } catch { return undefined; }
}
