/**
 * Public types for @swissspidy/belay-core. See docs/adr/0001-public-api-confidence-and-calibration.md.
 */

// ---------------------------------------------------------------------------
// Output schemas
// ---------------------------------------------------------------------------

/** An option of a categorical or ordinal task. Plain strings are shorthand for `{ label }`. */
export interface OptionSpec {
  /** Stable identifier returned as the task value. */
  label: string;
  /** Optional natural-language hint for the model(s). */
  description?: string;
}

export type OptionInput = string | OptionSpec;

export interface BinarySchema {
  type: 'binary';
  /** The yes/no question, e.g. "Does this comment contain a personal attack?" */
  prompt: string;
}

export interface CategoricalSchema<L extends string = string> {
  type: 'categorical';
  options: readonly (L | (OptionSpec & { label: L }))[];
  /** Optional question, e.g. "Which department should handle this ticket?" */
  prompt?: string;
}

export interface OrdinalSchema<L extends string = string> {
  type: 'ordinal';
  /** Ordered from lowest to highest. */
  options: readonly (L | (OptionSpec & { label: L }))[];
  prompt?: string;
}

export type ValidationResult = true | { valid: false; errors: string[] };

export interface StructuredSchema<T = unknown> {
  type: 'structured';
  /** JSON Schema handed to the Prompt API (`responseConstraint`) and to the cloud adapter. */
  jsonSchema: Record<string, unknown>;
  /**
   * Validates a parsed candidate. @swissspidy/belay-core has no runtime dependencies and therefore
   * no JSON Schema validator; plug in your own (Ajv, Zod, a hand-written guard, ...).
   */
  validate: (value: unknown) => value is T;
  prompt?: string;
}

export type TaskSchema =
  | BinarySchema
  | CategoricalSchema
  | OrdinalSchema
  | StructuredSchema<any>;

/** The value type a schema produces. */
export type ValueOf<S extends TaskSchema> = S extends BinarySchema
  ? boolean
  : S extends CategoricalSchema<infer L>
    ? L
    : S extends OrdinalSchema<infer L>
      ? L
      : S extends StructuredSchema<infer T>
        ? T
        : never;

// ---------------------------------------------------------------------------
// Runners
// ---------------------------------------------------------------------------

/** Mirrors the availability states used by Chrome's built-in AI APIs. */
export type Availability = 'available' | 'downloadable' | 'downloading' | 'unavailable';

export interface ProbabilityEntry {
  label: string;
  probability: number;
}

export interface RunnerContext<S extends TaskSchema = TaskSchema> {
  task: string;
  schema: S;
  /** Optional task-level context shared by local and cloud runners. */
  context?: string;
  signal?: AbortSignal;
}

export interface LocalOutput<V = unknown> {
  value: V;
  /**
   * Confidence in [0, 1]. Classifier runners report the calibrated probability of the
   * top option. Generation runners may omit it and let the task's `judge` compute it.
   */
  confidence?: number;
  /** Full distribution when the runner has one (classifier tasks). */
  probabilities?: ProbabilityEntry[];
  /**
   * How much a cloud answer for this input would teach the runner, in [0, 1]: e.g. one minus the
   * margin between its top two labels, or 1 when its models disagree. Used by
   * `explore: { strategy: 'informative' }`. Defaults to `1 - confidence`.
   */
  informativeness?: number;
  /** Runner-specific diagnostics; never sent to telemetry. */
  raw?: unknown;
}

export interface LocalRunner<S extends TaskSchema = TaskSchema> {
  /** Short identifier used in telemetry and calibration files, e.g. "classifier-api". */
  readonly id: string;
  /** Must never trigger a model download. */
  availability(ctx: RunnerContext<S>): Promise<Availability>;
  /**
   * Called only when `availability()` resolved to "available". Must never trigger a model download.
   * May throw {@link LocalUnavailableError} if the model became unavailable meanwhile.
   */
  run(input: string, ctx: RunnerContext<S>): Promise<LocalOutput<ValueOf<S>>>;
  /**
   * Download / warm up the model. Call from a user gesture (click handler).
   * Optional: runners without a download step may omit it.
   */
  prepare?(ctx: RunnerContext<S>, options?: PrepareOptions): Promise<void>;
  /** Release resources. */
  destroy?(): void;
  /**
   * Learns from a labeled input: a cloud answer after an escalation, or a correction passed to
   * `task.feedback()`. Optional: runners that cannot learn omit it. The task calls it after the
   * result is ready and does not wait for it; a rejection is reported as an `error` event with
   * stage `learn`. The input is the original, unredacted text: it must never leave the device.
   */
  learn?(example: LearnExample<ValueOf<S>>, ctx: RunnerContext<S>): void | Promise<void>;
}

/** A labeled input for {@link LocalRunner.learn}. */
export interface LearnExample<V = unknown> {
  input: string;
  /** The label: the cloud's validated answer, or the user's correction. */
  value: V;
  /**
   * - `cloud`: the cloud runner answered an escalated run.
   * - `feedback`: the app passed a correction to `task.feedback()`, e.g. from the user.
   */
  source: 'cloud' | 'feedback';
  /** The cloud's own confidence, when its adapter reports one. */
  cloudConfidence?: number;
  /** The local attempt of the same run (`cloud` only), when there was one. */
  local?: { value: V; confidence: number };
  /** Why the run escalated (`cloud` only). */
  reason?: EscalationReason;
  /**
   * `exploration` only: `rate / p`, where `p` was this run's probability of being explored. 1
   * under uniform exploration; weigh the example by it to estimate what uniform exploration
   * would have seen (importance weighting).
   */
  explorationWeight?: number;
}

export interface PrepareOptions {
  /** Download progress in [0, 1]. */
  onProgress?: (loaded: number) => void;
  signal?: AbortSignal;
}

export interface CloudRequest<S extends TaskSchema = TaskSchema> {
  task: string;
  schema: S;
  /** JSON Schema of the expected output, for providers with structured output. */
  jsonSchema: Record<string, unknown>;
  /** A ready-to-use instruction describing the task and the output format. */
  instruction: string;
  /** Input after redaction. */
  input: string;
  context?: string;
  /** The local attempt, when there was one. Lets a cloud prompt say "a small model guessed X". */
  local?: { value: unknown; confidence: number | null };
}

/**
 * Token usage of one cloud call, as the provider reported it. A call that several models served
 * (e.g. a refusal fallback) reports one part per model.
 */
export interface CloudUsage {
  /** The model id that served this part, as the provider reports it (keys a `PriceTable`). */
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
}

/** Prices per million tokens. Cache prices default to the input price. */
export interface TokenPrices {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** Token prices keyed by the model id the provider reports. */
export type PriceTable = Record<string, TokenPrices>;

export interface CloudOutput<V = unknown> {
  value: V;
  /** Optional confidence if the provider exposes one (e.g. from logprobs). */
  confidence?: number;
  /** Token usage, when the provider reports it. Used to measure what calls cost. */
  usage?: CloudUsage | CloudUsage[];
  raw?: unknown;
}

export interface CloudRunner<S extends TaskSchema = TaskSchema> {
  readonly id: string;
  /** The returned `value` is validated against the schema by the task (see `parseValue()`). */
  run(request: CloudRequest<S>, options: { signal?: AbortSignal }): Promise<CloudOutput>;
}

/** Judges a generated output: resolves to P(output is correct and complete) in [0, 1]. */
export type Judge<V = unknown> = ((
  args: { input: string; value: V; task: string; signal?: AbortSignal },
) => Promise<number>) & {
  /** Judges backed by an on-device model can report its state and download it (from a user gesture). */
  availability?(): Promise<Availability>;
  prepare?(options?: PrepareOptions): Promise<void>;
  destroy?(): void;
};

// ---------------------------------------------------------------------------
// Privacy
// ---------------------------------------------------------------------------

/**
 * - `auto`: escalate whenever the cascade decides to (default).
 * - `never`: never send anything to the cloud runner.
 * - `consent`: ask the `consent` callback before every escalation.
 */
export type EscalationPolicy = 'auto' | 'never' | 'consent';

export interface ConsentRequest {
  task: string;
  reason: EscalationReason;
  /** The redacted input that would be sent. */
  input: string;
  local: { value: unknown; confidence: number | null } | null;
}

export interface PrivacyOptions {
  escalation?: EscalationPolicy;
  /** Required when `escalation` is `consent`. */
  consent?: (request: ConsentRequest) => boolean | Promise<boolean>;
  /** Applied to the input before any cloud call (and before `consent`). */
  redact?: (input: string) => string | Promise<string>;
}

// ---------------------------------------------------------------------------
// Tasks and results
// ---------------------------------------------------------------------------

export type EscalationReason =
  /** Local confidence was below the threshold. */
  | 'low-confidence'
  /** The local runner reported the model is not ready (unavailable / not downloaded). */
  | 'local-unavailable'
  /** The local runner threw. */
  | 'local-error'
  /** The local runner exceeded `localTimeoutMs`. */
  | 'local-timeout'
  /** The local output failed schema validation. */
  | 'invalid-output'
  /**
   * The local answer was confident, but the run was picked at random (`explore`) to go to the
   * cloud anyway. Measures the local runner where it would otherwise never be checked.
   */
  | 'exploration';

/**
 * Why a wanted escalation did not produce the result:
 * - `policy`: escalation is disabled (`never`, no cloud runner, or the redact hook failed);
 * - `consent-denied`: the consent callback returned false (or threw);
 * - `cloud-error`: the cloud runner failed; the local result is returned instead.
 */
export type EscalationBlock = 'policy' | 'consent-denied' | 'cloud-error';

export interface BelayResult<V = unknown> {
  value: V;
  /**
   * Confidence of the returned value: the local confidence when `source` is "local";
   * the cloud's own confidence (if its adapter reports one) or `null` when `source` is "cloud".
   */
  confidence: number | null;
  source: 'local' | 'cloud';
  /** Total wall-clock time of `run()`. */
  latencyMs: number;
  /** Why the cascade wanted to escalate; `null` if the local result was accepted. */
  escalationReason: EscalationReason | null;
  /** Set when the cascade wanted to escalate but returned the local result instead. */
  escalationBlocked: EscalationBlock | null;
  /** Threshold in effect for this run. */
  threshold: number;
  /** The local attempt, if the local runner produced an output. */
  local: { value: V; confidence: number; latencyMs: number; probabilities?: ProbabilityEntry[] } | null;
}

export interface RunOptions {
  signal?: AbortSignal;
  /** Per-run override of the task's escalation policy (can only be stricter: see ADR). */
  escalation?: EscalationPolicy;
  /** Per-run context appended to the task context. */
  context?: string;
}

export interface TaskOptions<S extends TaskSchema> {
  name: string;
  schema: S;
  local: LocalRunner<NoInfer<S>>;
  /** Optional: without a cloud runner the task behaves as `escalation: 'never'`. */
  cloud?: CloudRunner<NoInfer<S>>;
  /** Fixed threshold. Also used as the fallback when a calibration fails to load. */
  threshold?: number;
  /** A calibration file object, a URL to fetch it from, or a loader. */
  calibration?: CalibrationFile | string | URL | (() => Promise<CalibrationFile>);
  /** Context shared by local and cloud runners, e.g. "Support tickets for a SaaS billing product". */
  context?: string;
  /** For generation tasks: estimates P(correct). Combined with schema validation. */
  judge?: Judge<ValueOf<NoInfer<S>>>;
  privacy?: PrivacyOptions;
  /** Escalate if the local runner takes longer than this. */
  localTimeoutMs?: number;
  /**
   * Sends a random share of confident runs to the cloud anyway (escalation reason
   * `exploration`), so the local answer is compared with the cloud's where it would otherwise
   * never be checked. A runner with `learn()` learns from those runs too. Only applies under the
   * `auto` escalation policy. A number is the share in [0, 1]; defaults to 0.
   */
  explore?: number | ExploreOptions;
  onEvent?: (event: BelayEvent) => void;
}

export interface ExploreOptions {
  /** Share of confident runs to send to the cloud, in [0, 1]. */
  rate: number;
  /**
   * - `uniform` (default): every confident run is explored with probability `rate`.
   * - `informative`: runs the local runner finds informative (`LocalOutput.informativeness`)
   *   are explored more often, the rest less, at about `rate` on average: probability
   *   `rate × informativeness / its running mean`, at least `rate × floor`. The cloud answers
   *   of explored runs carry an inverse-probability `explorationWeight`, so a learner can weigh
   *   them back to what uniform exploration would have seen.
   */
  strategy?: 'uniform' | 'informative';
  /**
   * `informative` only: the lowest probability, as a share of `rate`, in (0, 1]. Defaults to 0.2.
   * Above 0 so that every confident run can be explored, which the weights rely on.
   */
  floor?: number;
  /** Source of randomness in [0, 1). Defaults to `Math.random`. */
  random?: () => number;
}

export interface FeedbackOptions {
  signal?: AbortSignal;
  /** Context appended to the task context, as in `run()`. */
  context?: string;
}

export interface Task<S extends TaskSchema> {
  readonly name: string;
  readonly schema: S;
  run(input: string, options?: RunOptions): Promise<BelayResult<ValueOf<S>>>;
  availability(): Promise<Availability>;
  /** Downloads the local model. Call from a user gesture. */
  prepare(options?: PrepareOptions): Promise<void>;
  /** Resolves the threshold (loading the calibration if needed). */
  threshold(): Promise<number>;
  /**
   * Teaches the local runner the correct value for an input, e.g. a user's correction. Resolves
   * to `false` when the local runner cannot learn. Throws `BelayError('invalid-feedback')` if the
   * value does not match the schema.
   */
  feedback(input: string, value: ValueOf<S>, options?: FeedbackOptions): Promise<boolean>;
  destroy(): void;
}

// ---------------------------------------------------------------------------
// Telemetry
// ---------------------------------------------------------------------------

/** Emitted once per run. Never contains the input or the output text of structured tasks. */
export interface RunEvent {
  type: 'run';
  task: string;
  timestamp: number;
  source: 'local' | 'cloud';
  /** Categorical/ordinal/binary label of the returned value (omitted for structured tasks). */
  label?: string;
  /**
   * Label of the local attempt, when there was one (omitted for structured tasks). On an
   * `exploration` run, `label === localLabel` says whether the local answer agreed with the cloud.
   */
  localLabel?: string;
  /**
   * `exploration` runs only: the inverse-probability weight (`rate / p`, see
   * `ExploreOptions.strategy`). Weigh agreement rates by it under `informative` exploration.
   */
  explorationWeight?: number;
  confidence: number | null;
  localConfidence: number | null;
  threshold: number;
  thresholdSource: 'calibration' | 'manual';
  /** `createdAt` of the calibration file in use, to correlate metrics with calibrations. */
  calibratedAt: string | null;
  escalationReason: EscalationReason | null;
  escalationBlocked: EscalationBlock | null;
  latencyMs: number;
  localLatencyMs: number | null;
  cloudLatencyMs: number | null;
  localRunner: string;
  cloudRunner: string | null;
  /** Token usage of the cloud call, when its runner reported it (see `savingsMeter()`). */
  cloudUsage?: CloudUsage[];
}

export interface ErrorEvent {
  type: 'error';
  task: string;
  timestamp: number;
  stage: 'local' | 'cloud' | 'calibration' | 'consent' | 'redact' | 'learn';
  message: string;
}

export type BelayEvent = RunEvent | ErrorEvent;

// ---------------------------------------------------------------------------
// Calibration file (v1). See the ADR for semantics.
// ---------------------------------------------------------------------------

export interface CalibrationCurvePoint {
  threshold: number;
  /** Accuracy of the whole cascade at this threshold. */
  accuracy: number;
  /** Fraction of examples answered locally. */
  localShare: number;
  /** Accuracy on the examples answered locally. */
  localAccuracy: number | null;
  /** Cloud cost per 1,000 runs (in `cost.currency`), when cost data was supplied. */
  costPer1k?: number;
}

/**
 * - `fixed`: `value` was given as a number.
 * - `cloud`: the cascade must be at least as accurate as sending everything to the cloud;
 *   `value` is the cloud-only accuracy measured on the dataset.
 * - `max`: the most accurate threshold (ties go to the most local share); `value` is that accuracy.
 */
export type TargetMode = 'fixed' | 'cloud' | 'max';

export interface CalibrationFile {
  version: 1;
  task: string;
  /** Fingerprint of the task schema (see `schemaFingerprint()`); used to detect stale files. */
  schemaFingerprint: string;
  createdAt: string;
  /**
   * `browser` is the full browser version (e.g. "158.0.8127.88"). Built-in models change with
   * browser updates, so a calibration holds for the version it was made on.
   */
  local: { runner: string; model?: string; userAgent?: string; browser?: string };
  cloud: { runner: string; model?: string } | null;
  dataset: { size: number; fingerprint: string };
  target: { metric: 'accuracy'; value: number; mode?: TargetMode };
  /** Recommended global threshold. */
  threshold: number;
  /** Optional per-label overrides, keyed by the local top label. */
  thresholds?: Record<string, number>;
  expected: {
    accuracy: number;
    localShare: number;
    localAccuracy: number | null;
    cloudAccuracy: number | null;
    /** Cloud cost per 1,000 runs at the recommended threshold(s). */
    costPer1k?: number;
    /** Cloud cost per 1,000 runs when every run goes to the cloud. */
    cloudOnlyCostPer1k?: number;
    /** `cloudOnlyCostPer1k - costPer1k`. */
    savingsPer1k?: number;
    /**
     * K-fold cross-validated estimate: thresholds fitted on K-1 folds, scored on the held-out
     * fold. The numbers above are fitted and scored on the same data; these are not.
     */
    heldOut?: { folds: number; accuracy: number; localShare: number; cloudAccuracy: number; costPer1k?: number };
  };
  cost?: {
    currency: string;
    /** Mean cost of one cloud call: measured from token usage, or the configured estimate. */
    cloudPerRun: number;
    /** `measured`: priced from the token usage of every cloud call. `estimate`: a configured flat price. */
    basis?: 'measured' | 'estimate';
    /** The prices used for `measured` costs, per million tokens. */
    prices?: PriceTable;
    /** Mean tokens per cloud call (`measured` only). */
    tokensPerRun?: { input: number; output: number; cacheRead: number; cacheWrite: number };
    /** Volume for the savings projection in the report. */
    runsPerMonth?: number;
  };
  curve: CalibrationCurvePoint[];
  /** Histogram of local confidences over the dataset, for drift detection. */
  confidenceHistogram: { edges: number[]; counts: number[] };
  confusion?: {
    labels: string[];
    /** `matrix[i][j]`: examples with true label i that the local runner predicted as j. */
    local: number[][];
  };
}
