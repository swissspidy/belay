import {
  BelayError,
  LocalUnavailableError,
  clamp01,
  normalizeOptions,
  topProbability,
} from '@swissspidy/belay-core';
import type {
  Availability,
  BinarySchema,
  CategoricalSchema,
  LocalOutput,
  LocalRunner,
  OrdinalSchema,
  PrepareOptions,
  ProbabilityEntry,
  RunnerContext,
  TaskSchema,
} from '@swissspidy/belay-core';
import type {
  ClassifierBackend,
  ClassifierDecision,
  ClassifierExpectedInput,
  ClassifierInstance,
  ClassifierSchema,
  ClassifierStatic,
} from './classifier-types.js';

export type ClassifierTaskSchema = BinarySchema | CategoricalSchema | OrdinalSchema;

export interface ClassifierApiOptions {
  /**
   * Which number becomes the task confidence:
   * - `label-probability` (default): the calibrated probability of the returned label
   *   (the top option). For binary questions this is max(P(true), P(false)).
   * - `model`: the decision's own `confidence` field.
   * See ADR 0001 for why the default is the probability.
   */
  confidence?: 'label-probability' | 'model';
  /** Defaults to `[{ type: 'text', languages: ['en'] }]`. */
  expectedInputs?: ClassifierExpectedInput[];
  /** Question id used in the Classifier schema. Defaults to "answer". */
  questionId?: string;
  /**
   * The `DecisionModel` implementation. Defaults to `globalThis.DecisionModel` (Chrome 157+ with
   * the `AIDecisionModelAPI` feature, or the WebAI Studio extension polyfill). Injectable for
   * tests and custom polyfills.
   */
  classifier?: ClassifierStatic;
  /** Max number of cached sessions (one per distinct context). Defaults to 4. */
  maxSessions?: number;
  /**
   * The model behind `DecisionModel` (Chrome's `devTrialBackend`): `'embedding-gemma-v1'` or
   * `'language-model'`. Defaults to the browser's choice. The two answer and calibrate
   * differently, so calibrate with the backend you ship. In Chrome 158–159, `'language-model'`
   * reports "unavailable" while the on-device model runs on some GPUs (Apple M4 Pro) and runs on
   * Chrome's CPU backend. See ADR 0010.
   */
  backend?: ClassifierBackend;
}

type Ctx = RunnerContext<TaskSchema>;

const DEFAULT_PROMPTS = {
  categorical: 'Which option best describes the input?',
  ordinal: 'Which level best describes the input?',
} as const;

/** Maps a Belay schema to a DecisionModel schema with a single question. */
export function toClassifierSchema(
  schema: TaskSchema,
  options: { questionId?: string; context?: string; expectedInputs?: ClassifierExpectedInput[]; backend?: ClassifierBackend } = {},
): ClassifierSchema {
  const id = options.questionId ?? 'answer';
  const base = {
    ...(options.context ? { context: options.context } : {}),
    expectedInputs: options.expectedInputs ?? [{ type: 'text' as const, languages: ['en'] }],
    ...(options.backend ? { devTrialBackend: options.backend } : {}),
  };
  switch (schema.type) {
    case 'binary':
      return { ...base, questions: [{ id, type: 'boolean', prompt: schema.prompt }] };
    case 'categorical':
    case 'ordinal':
      return {
        ...base,
        questions: [
          {
            id,
            type: schema.type === 'ordinal' ? 'score' : 'choice',
            prompt: schema.prompt ?? DEFAULT_PROMPTS[schema.type],
            options: normalizeOptions(schema.options),
          },
        ],
      };
    default:
      throw new BelayError(
        'invalid-task',
        `the Classifier API runner supports binary, categorical and ordinal tasks, not "${schema.type}"`,
      );
  }
}

/** Extracts value, confidence and distribution from a Classifier decision. */
export function readDecision(
  schema: ClassifierTaskSchema,
  decision: ClassifierDecision | undefined,
  mode: 'label-probability' | 'model' = 'label-probability',
): LocalOutput<string | boolean> {
  if (!decision || typeof decision !== 'object') {
    throw new Error('Classifier result is missing the decision');
  }

  // Keyed by label, in the order of the options.
  const entries: ProbabilityEntry[] =
    decision.probabilities && typeof decision.probabilities === 'object'
      ? Object.entries(decision.probabilities).flatMap(([label, probability]) => (typeof probability === 'number' ? [{ label, probability }] : []))
      : [];
  const probabilities = entries.length ? entries : undefined;

  let label = typeof decision.label === 'string' ? decision.label : undefined;
  if (label === undefined && probabilities?.length) {
    label = probabilities.reduce((a, b) => (b.probability > a.probability ? b : a)).label;
  }
  if (label === undefined) throw new Error('Classifier decision has no label');

  let confidence: number | undefined;
  if (mode === 'label-probability' && probabilities?.length) {
    const own = probabilities.find((p) => p.label === label);
    confidence = own ? clamp01(own.probability) : topProbability(probabilities);
  }
  if (confidence === undefined && typeof decision.confidence === 'number') confidence = clamp01(decision.confidence);
  if (confidence === undefined) throw new Error('Classifier decision has neither probabilities nor confidence');

  const value = schema.type === 'binary' ? label.trim().toLowerCase() === 'true' : label;
  return { value, confidence, ...(probabilities ? { probabilities } : {}), raw: decision };
}

/**
 * Local runner backed by Chrome's built-in classifier, the DecisionModel API (Chrome 157 and
 * later; see `classifier-types.ts`). It never triggers a model download from `run()`:
 * while the model is "downloadable" or "downloading" the task escalates with reason
 * `local-unavailable`. Call `task.prepare()` from a user gesture to download the model.
 */
export function classifierApi(options: ClassifierApiOptions = {}): LocalRunner<any> {
  const mode = options.confidence ?? 'label-probability';
  const maxSessions = Math.max(1, options.maxSessions ?? 4);
  const sessions = new Map<string, Promise<ClassifierInstance>>();

  const api = (): ClassifierStatic | undefined =>
    options.classifier ?? (globalThis as { DecisionModel?: ClassifierStatic }).DecisionModel;

  const schemaFor = (ctx: Ctx): ClassifierSchema =>
    toClassifierSchema(ctx.schema, {
      ...(options.questionId ? { questionId: options.questionId } : {}),
      ...(ctx.context ? { context: ctx.context } : {}),
      ...(options.expectedInputs ? { expectedInputs: options.expectedInputs } : {}),
      ...(options.backend ? { backend: options.backend } : {}),
    });

  const keyFor = (schema: ClassifierSchema): string => JSON.stringify(schema);

  function session(ctx: Ctx, prepare?: PrepareOptions): Promise<ClassifierInstance> {
    const Classifier = api();
    if (!Classifier) return Promise.reject(new LocalUnavailableError('The DecisionModel API is not available'));
    const schema = schemaFor(ctx);
    const key = keyFor(schema);
    const cached = sessions.get(key);
    if (cached) {
      sessions.delete(key); // refresh LRU position
      sessions.set(key, cached);
      return cached;
    }
    // Only prepare()'s signal: the session is cached and shared, so a per-run abort must not destroy it.
    const signal = prepare?.signal;
    const created = Classifier.create({
      ...schema,
      ...(signal ? { signal } : {}),
      ...(prepare?.onProgress
        ? {
            monitor: (m: EventTarget) =>
              m.addEventListener('downloadprogress', (e) => prepare.onProgress!((e as Event & { loaded: number }).loaded)),
          }
        : {}),
    });
    sessions.set(key, created);
    created.catch(() => {
      if (sessions.get(key) === created) sessions.delete(key);
    });
    while (sessions.size > maxSessions) {
      const [oldestKey, oldest] = sessions.entries().next().value as [string, Promise<ClassifierInstance>];
      sessions.delete(oldestKey);
      oldest.then((s) => s.destroy(), () => {});
    }
    return created;
  }

  async function availability(ctx: Ctx): Promise<Availability> {
    const Classifier = api();
    if (!Classifier) return 'unavailable';
    const schema = schemaFor(ctx); // throws for unsupported schemas
    if (sessions.has(keyFor(schema))) return 'available';
    try {
      return await Classifier.availability(schema);
    } catch {
      return 'unavailable';
    }
  }

  return {
    id: 'classifier-api',
    availability,

    async run(input: string, ctx: Ctx) {
      const schema = schemaFor(ctx);
      if (!sessions.has(keyFor(schema))) {
        // Creating a session while the model is not downloaded would start a download.
        const state = await availability(ctx);
        if (state !== 'available') throw new LocalUnavailableError(`Classifier model is ${state}`);
      }
      const classifier = await session(ctx);
      const result = await classifier.decide(input, ctx.signal ? { signal: ctx.signal } : {});
      const questionId = schema.questions[0]!.id;
      return readDecision(ctx.schema as ClassifierTaskSchema, result?.[questionId], mode);
    },

    async prepare(ctx: Ctx, prepareOptions?: PrepareOptions) {
      const state = await availability(ctx);
      if (state === 'unavailable') throw new LocalUnavailableError('Classifier model is unavailable on this device');
      await session(ctx, prepareOptions);
    },

    destroy() {
      for (const s of sessions.values()) s.then((c) => c.destroy(), () => {});
      sessions.clear();
    },
  };
}
