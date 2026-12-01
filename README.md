# Belay

Belay answers AI tasks with a small model on the user's device, and calls a cloud model only for
the inputs the small model is unsure about. You keep the cloud model's accuracy (sometimes you
beat it) for a fraction of its cost, and most inputs never leave the device.

**[Read the findings →](https://swissspidy.github.io/belay/)** what it saved and when it was more
accurate, on four real tasks against Claude, Gemini and Jev.

**Who it's for:** web apps that run the same AI task on text many times a day: routing support
tickets, moderating comments, detecting intents, extracting fields. Each cloud call costs money and
adds latency. Each on-device answer is free, private and fast, but on its own it isn't accurate
enough to trust.

**How it works:**

1. **Run locally first.** The task runs on an in-browser model: Chrome's built-in Classifier or
   Prompt API (with Gemini Nano), or a polyfill such as the WebAI Studio extension, which runs the
   open Laya model. The model returns an answer and a confidence.
2. **Escalate when unsure.** If the confidence is below a threshold, the task sends the input to
   your cloud model through your backend, subject to your privacy rules (redaction, consent,
   never). Otherwise the local answer is used.
3. **Calibrate the threshold on your data.** `belay calibrate` runs your labeled examples through
   both models in a real browser. It picks the threshold that is at least as accurate as the cloud
   alone (or the most accurate one), measures what the cloud calls cost, and writes a calibration
   file and an HTML report with a cross-validated check and the mistakes to fix.
4. **Track savings in production.** Every run emits telemetry, and `savingsMeter()` adds up spend
   and savings from it.

It is built for classification (labels, yes/no, ratings), where the local model's own probability
is the confidence. It also runs [generation tasks](#generation-tasks-prompt-api) with structured
(JSON) output: an on-device LLM writes the answer, and a judge model scores it.

**What it isn't:** a model, a hosted service, or a general LLM router. Belay is a small library
(`@swissspidy/belay-core`, `@swissspidy/belay-web`) plus a calibration CLI (`@swissspidy/belay-calibrate`). You bring the local and
cloud models; Belay decides which one answers, and proves the decision on your data.

## Results

The [examples](examples) calibrate four tasks on public datasets (300 labeled examples each, 240 for
extraction). Accuracy is held out (five-fold cross-validation); costs are per million runs, priced
from measured token usage at list prices. The local model is Gemini Nano in Google Chrome
158.0.8127.88 (Linux, CPU backend): Chrome's DecisionModel with the `language-model` backend for
the classification tasks, and the Prompt API with a DecisionModel judge for extraction.

| Task | Cloud model | Cloud alone | With Belay | On device |
| --- | --- | --- | --- | --- |
| [Ticket triage](https://swissspidy.github.io/belay/reports/ticket-triage/belay-report.html) | Claude Opus 5.5 | 94.7%, $1,997 | 93.0%, **$187** | 91% |
| [Content moderation](https://swissspidy.github.io/belay/reports/content-moderation/belay-report.html) | Jev 1.13 | 84.3%, $14.55 | 82.7%, **$7.18** | 51% |
| [Intent detection](https://swissspidy.github.io/belay/reports/intent-detection/belay-report.html) | Jev → Claude | 99.7%, $70.42 | 99.3%, **$21.46** | 94% |
| [Event extraction](https://swissspidy.github.io/belay/reports/event-extraction/belay-report.html) | Claude Opus 5.5 | 69.2%, $4,034 | 67.1%, $3,697 | 8% |

The [findings](https://swissspidy.github.io/belay/) compare every task against Claude Opus 5.5,
Gemini 4 Neon and Jev 1.13, and explain the results. In short: Gemini Nano answers most
classification runs on the device, so the cascade cuts the cloud bill by 50–97% within two points of
the cloud's accuracy. It beat the cloud on moderation against Claude (81.0% vs 76.0%) and Neon
(82.0% vs 78.3%). For extraction, no judge could tell Gemini Nano's right answers from its wrong
ones well enough. An earlier round with Laya, an open model, gained accuracy on more tasks and
saved less; the findings compare the two.

[![Calibration report for ticket triage](docs/images/ticket-triage-report.png)](https://swissspidy.github.io/belay/reports/ticket-triage/belay-report.html)

## Quick look

```sh
npm install @swissspidy/belay-core @swissspidy/belay-web
```

```ts
import { task, fetchAdapter } from '@swissspidy/belay-core';
import { classifierApi } from '@swissspidy/belay-web';

const triage = task({
  name: 'ticket-triage',
  schema: { type: 'categorical', options: ['bug', 'billing', 'feature', 'other'] as const },
  local: classifierApi(),
  cloud: fetchAdapter({ url: '/api/belay' }), // your backend calls the LLM
  threshold: 0.8, // or: calibration: '/belay.calibration.json'
});

const result = await triage.run(ticketText, { signal });
// {
//   value: 'billing',            // typed as 'bug' | 'billing' | 'feature' | 'other'
//   confidence: 0.93,
//   source: 'local',             // or 'cloud'
//   latencyMs: 31,
//   escalationReason: null,      // or 'low-confidence' | 'local-unavailable' | 'local-error' | 'local-timeout' | 'invalid-output' | 'exploration'
//   escalationBlocked: null,     // or 'policy' | 'consent-denied' | 'cloud-error'
//   threshold: 0.8,
//   local: { value: 'billing', confidence: 0.93, latencyMs: 31, probabilities: [...] },
// }
```

**The rule:** the local answer is accepted if and only if `confidence >= threshold`. Otherwise the
task escalates, subject to your privacy policy.

## Packages

| Package              | What                                                                                   |
| -------------------- | -------------------------------------------------------------------------------------- |
| `@swissspidy/belay-core`        | Tasks, cascade, confidence combination, calibration file, cloud adapters. Zero runtime dependencies. |
| `@swissspidy/belay-web`         | Local runners for built-in AI: `classifierApi()`, `promptApi()`, and `classifierJudge()`. |
| `@swissspidy/belay-learn`       | `learnedClassifier()`: a local runner that learns from the cloud's answers (on-device embeddings and a small trained head). |
| `@swissspidy/belay-trace`       | `tracedTask()`: opt-in traces of runs, sent to your own sink, and the labeled datasets built from them (`belay datasets`). |
| `@swissspidy/belay-calibrate`   | `belay calibrate` CLI: runs your labeled data in a real Chrome, writes the calibration file and an HTML report. |
| `@swissspidy/belay-tune`        | `belay tune`: an overnight loop that makes a task need the cloud less. It proposes few-shot examples and rules, measures them on your traces in a real Chrome, and gates the best one on a holdout. `belay verify` checks in CI that a tuned config still holds. |

## Schemas

```ts
{ type: 'binary', prompt: 'Is this comment abusive?' }                  // value: boolean
{ type: 'categorical', options: ['bug', { label: 'billing', description: 'Invoices, refunds' }] }
{ type: 'ordinal', options: ['1', '2', '3', '4', '5'], prompt: 'How urgent is it?' }
{ type: 'structured', jsonSchema, validate }                            // generation tasks
```

Both runners' outputs are validated against the schema, so `result.value` is always one of your
options.

## Confidence

- **Classifier tasks**: the calibrated probability of the returned (top) label, as reported by the
  Classifier API. For binary tasks this is `max(P(true), P(false))`.
- **Learned classifier** (`@swissspidy/belay-learn`): the head's score, mapped to P(correct) by
  Platt scaling on its own recent record.
- **Generation tasks**: schema validation is a hard gate (an invalid output has confidence 0).
  After that, a judge (a Classifier API question such as "is this output correct?") supplies
  P(correct). When there are several signals, the lowest one wins.

The reasoning is in the [ADR](docs/adr/0001-public-api-confidence-and-calibration.md#decision-2-the-confidence-signal).

## Generation tasks (Prompt API)

```ts
import { promptApi, classifierJudge } from '@swissspidy/belay-web';

const summarize = task({
  name: 'ticket-summary',
  schema: { type: 'structured', jsonSchema, validate: isSummary }, // validate: Ajv, Zod, a type guard…
  local: promptApi(),         // LanguageModel with responseConstraint = jsonSchema
  judge: classifierJudge(),   // Classifier API: "is this answer correct and complete?" → P(true)
  cloud: fetchAdapter({ url: '/api/summarize' }),
  threshold: 0.8,
});
```

Each run prompts a fresh clone of a base session, so runs don't share history. An output that
fails `validate` escalates with `invalid-output` and the judge never sees it. Otherwise the judge's
calibrated P(true) is the confidence.

## Learning from escalations

Every escalation pays for a cloud answer. `@swissspidy/belay-learn` keeps it: its local runner
embeds each input with a small model in the page and classifies it with a head trained on the
cloud's earlier answers and your users' corrections. It starts by escalating everything and needs
the cloud less the longer it runs.

```ts
import { learnedClassifier, transformersEmbedder, indexedDbStore } from '@swissspidy/belay-learn';

const triage = task({
  name: 'ticket-triage',
  schema,
  local: learnedClassifier({ embedder: transformersEmbedder(), store: indexedDbStore() }),
  cloud: fetchAdapter({ url: '/api/belay' }),
  threshold: 0.9,
  explore: 0.05, // keep checking: 5% of confident runs go to the cloud too, and it learns from them
});

await triage.feedback(text, 'billing'); // a user's correction
```

Its confidence is calibrated on its own record on inputs it had not seen yet, so `threshold: 0.9`
still means "at least 90% likely right" as it learns. On a stream of 1,500 support messages,
starting from nothing, it answered 86% of them on the device at 99.7% accuracy. On content
moderation, where embeddings can't tell toxic comments apart well, it kept most comments in the
cloud.
[Try it in your browser](https://swissspidy.github.io/belay/learn/), run the
[quickstart](examples/learned-quickstart/) (one page and a small server; no API key needed, you
can be the cloud), and read the [guide](docs/learned-classifier.md): getting started, how it
works, evaluating it on your data (`belay simulate`), keeping what it learns (IndexedDB,
persistent storage, export and import), choosing the threshold from costs, and how it relates to
research on learning from LLM answers.

Two core features work with any local runner:

- **`explore`** sends a share of confident runs to the cloud anyway (escalation reason
  `exploration`). On those runs the event's `label` and `localLabel` show whether the local
  answer agreed, so you can watch for drift. `savingsMeter()` counts them as `explored`. With
  `strategy: 'informative'`, the runs the local runner is least sure of are checked more often,
  and each carries an `explorationWeight` (rate / probability) that weighs them back to what
  uniform spot checks would have seen.
- **`costAwareThreshold({ errorCost, cloudCost, cloudAccuracy })`** turns what a mistake and a
  cloud call cost into a threshold, for runners whose confidence is calibrated.
- **`task.feedback(input, value)`** passes a correction to the local runner's `learn()`. It
  resolves to `false` for runners that can't learn, such as the built-in APIs.

## Model downloads

`run()` never downloads a model. While the Classifier model is `downloadable` or `downloading`,
runs escalate with `escalationReason: 'local-unavailable'`. To download it, call `prepare()` from a
user gesture:

```ts
button.onclick = () => triage.prepare({ onProgress: (p) => (progress.value = p) });
```

`classifierApi()` runs on Chrome's built-in classifier, the DecisionModel API
(`globalThis.DecisionModel`), in **Chrome 157 or later**. It is behind the `AIDecisionModelAPI`
feature (`--enable-features=AIDecisionModelAPI`; `belay calibrate` and `belay tune` turn it on for
you). The [WebAI Studio extension](https://web-ai.studio/playgrounds/classifier) polyfills the
same API with a local model. Earlier Chrome versions, which called it the Classifier API, are not
supported. You can also pass your own implementation: `classifierApi({ classifier })`.

`DecisionModel` can run on two models. `classifierApi({ backend: 'embedding-gemma-v1' })` (Chrome's
default) answers in tens of milliseconds. `backend: 'language-model'` uses Gemini Nano: it is slower
(seconds), and more accurate on most tasks. Their confidences differ too, so calibrate with the
backend you ship. In Chrome 158–159, `language-model` only runs on Chrome's CPU backend on some GPUs
(`browser: { forceCpu: true }` in calibration). The calibration file records the full browser
version (`local.browser`), because a browser update can change the model. See
[ADR 0010](docs/adr/0010-decision-model-backends.md).

## Cloud adapters

```ts
// Any async function: return the bare value, { value }, or a JSON string of either.
cloudAdapter(async ({ instruction, input, jsonSchema, local }, { signal, reportUsage }) => {
  const res = await callMyBackend(...);
  reportUsage({ model: res.model, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens });
  return res.output;
});

// POST the request as JSON to your endpoint.
fetchAdapter({
  url: '/api/belay',
  headers: { 'x-csrf': token },
  select: (json) => json.output,
  usage: (json) => ({ model: json.model, inputTokens: json.usage.input_tokens, outputTokens: json.usage.output_tokens }),
});
```

The request includes a ready-made `instruction`, a `jsonSchema` for structured output, the
(redacted) `input`, and the local attempt. Keep provider API keys on your server. Reporting token
usage is optional; it lets calibration and `savingsMeter()` measure what the cloud costs.
[`examples/shared/cloud.mjs`](examples/shared/cloud.mjs) has runners for Claude (including
refusal fallbacks, priced per model), Gemini and Jev.

## Privacy

```ts
task({
  ...,
  privacy: {
    escalation: 'consent',             // 'auto' (default) | 'never' | 'consent'
    consent: ({ reason, input }) => confirm(`Send to the cloud for a better answer?\n\n${input}`),
    redact: (text) => text.replace(/\S+@\S+/g, '[email]'),
  },
});

await triage.run(text, { escalation: 'never' }); // per call: can only make the policy stricter
```

- `redact` runs before `consent` and before every cloud call. If it throws, nothing is sent.
- If escalation is blocked, you get the local answer with `escalationBlocked` set. If there is no
  local answer either, `run()` throws `BelayError('no-result')`.

## Calibration

Calibrate a task on labeled examples, in a real Chrome:

```sh
npm install --save-dev @swissspidy/belay-calibrate playwright-core
npx belay calibrate --task ticket-triage --data examples.jsonl --extension ./webai-extension
```

```js
// belay.config.mjs
import { defineConfig } from '@swissspidy/belay-calibrate';
import { cloudAdapter } from '@swissspidy/belay-core';
import { triageSchema } from './src/tasks.js'; // the same schema object your app uses

export default defineConfig({
  tasks: {
    'ticket-triage': {
      schema: triageSchema,
      local: { runner: 'classifier-api' },           // runs in Chrome, through @swissspidy/belay-web
      cloud: cloudAdapter(async (req) => callYourModel(req)), // runs in Node
      target: 'cloud',                               // default: never less accurate than cloud only
      cost: {                                        // optional: cost and savings
        currency: 'USD',
        prices: { 'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } }, // per 1M tokens
        runsPerMonth: 1_000_000,                     // for the report's projection
      },
    },
  },
  browser: { extension: './webai-extension' },       // or args to enable the native API
});
```

- **Where it runs:** the local runner runs inside Chrome through the same `@swissspidy/belay-web` code your
  app ships, via Playwright with a persistent profile. The first run downloads the model with a
  real click, and later runs reuse it. The cloud runner runs in Node.
- **Output:** `belay.calibration.json` and a self-contained `belay-report.html`. The report has the
  accuracy / local-share / cost curves, the savings against sending everything to the cloud (with
  a monthly projection you can edit), a held-out accuracy estimate, the confidence distribution, a
  confusion matrix, per-option stats, and the confident local mistakes.
- **Cost:** with `prices`, every cloud call is priced from the token usage its runner reported,
  per model (so a refusal fallback is priced at the fallback model's rates). A model without a
  price fails the run instead of guessing. Without usage, `cloudPerRun` is a flat estimate, and
  the report says so.
- **Reproducibility:** every model output is cached in `.belay-cache/`, so a re-run replays it and
  writes the same file. Use `--refresh local|cloud|all` to re-query, and `--created-at` or
  `SOURCE_DATE_EPOCH` to pin the timestamp.
- **Threshold choice:** the recommended threshold is the lowest one whose cascade accuracy meets
  the target, which maximizes the local share. The target (`--target`) is one of:
  - `'cloud'` (default): the cloud-only accuracy, so the cascade saves money without losing any
    accuracy;
  - `'max'`: the most accurate threshold. When the local model is right where the cloud is wrong,
    this beats the cloud alone, at a smaller saving;
  - a number, e.g. `0.95`, which may be below the cloud's accuracy.

  `--per-label` also fits per-label thresholds. Because the threshold is fitted on the same examples
  it is scored on, the report and file also give a five-fold cross-validated (held-out) accuracy.

The task then loads the file instead of a hand-picked threshold:

```ts
task({ ..., calibration: '/belay.calibration.json', threshold: 0.8 /* fallback */ });
```

The file stores the recommended threshold (and optional per-label thresholds), the whole
accuracy / local-share / cost curve, and a confidence histogram for drift detection. It also stores
a fingerprint of the task schema, so a calibration made for different options or prompts is
rejected. See the [format](docs/adr/0001-public-api-confidence-and-calibration.md#decision-4-calibration-file-format-belaycalibrationjson-v1).


## Telemetry

```ts
task({ ..., onEvent: (e) => { if (e.type === 'run') metrics.record(e); } });
```

Each run emits one event with `source`, `label`, `confidence`, `localConfidence`, the local
attempt's label (`localLabel`), `threshold`, `escalationReason`, `escalationBlocked`, the total,
local and cloud latencies, and the cloud call's token usage (`cloudUsage`) when its runner reports
it. Events never contain the input text. Track
local share over time and compare it with the calibration's `expected.localShare` to detect drift.

`savingsMeter()` counts what the cascade saves in production:

```ts
import { savingsMeter } from '@swissspidy/belay-core';

const meter = savingsMeter({ prices, cloudPerRun: calibration.cost?.cloudPerRun, currency: 'USD' });
const triage = task({ ..., onEvent: meter.onEvent });

meter.summary();
// { runs: 1000, local: 470, cloud: 528, blocked: 2, cloudSpend: 1.06, costPerCloudRun: 0.002,
//   saved: 0.94, savedShare: 0.47, measuredCalls: 528, currency: 'USD' }
```

Only runs kept local because the local answer was confident count as saved, each valued at the
mean measured cost of a cloud call. Runs answered locally because escalation was blocked
(privacy policy, consent, cloud error) are counted separately as `blocked`.

## Status

Early. The API may change before 1.0. Design decisions are recorded in ADRs
[0001](docs/adr/0001-public-api-confidence-and-calibration.md) (API, confidence, calibration file),
[0002](docs/adr/0002-calibration-in-a-real-browser.md) (calibration in a real browser) and
[0003](docs/adr/0003-targets-relative-to-the-cloud-and-measured-cost.md) (targets, measured cost,
held-out accuracy) and [0004](docs/adr/0004-learning-from-escalations.md) (learning from
escalations, exploration).

Not in scope for now: routing between cloud models in the library (a cloud runner can do it, like
the examples' `cloudCascade()`), fine-tuning the on-device model itself (`@swissspidy/belay-learn`
trains a small head on its embeddings), server-side use.

## Development

```sh
npm install
npm run check   # typecheck, build, test
node site/build.mjs   # the findings site, into _site/
```

GitHub Actions workflows are audited with [zizmor](https://docs.zizmor.sh) on every push and pull
request (`uvx zizmor .github/` runs it locally). Actions are pinned to commit SHAs, and Dependabot
keeps them and the npm dependencies up to date.

Pull requests that change a published package add a changeset (`npx changeset`). Releases are
versioned and published to npm with [Changesets](https://github.com/changesets/changesets); see
[RELEASING.md](RELEASING.md).

## License

Apache-2.0
