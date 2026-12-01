# ADR 0010: Choosing DecisionModel's backend, and recording the browser version

- Status: Accepted
- Date: 2026-12-01
- Scope: `@swissspidy/belay-web` (`classifierApi()`, `classifierJudge()`), `@swissspidy/belay-calibrate`
  (browser harness, calibration file), `@swissspidy/belay-tune` (ledger, `belay verify`)
- Amends: ADR 0008

## Context

ADR 0008 moved `classifierApi()` to Chrome's `DecisionModel`. Since Chrome 158, the API's developer
trial accepts a `devTrialBackend` at `availability()` and `create()` that picks the model behind it:

- `embedding-gemma-v1`, the default: options are scored with EmbeddingGemma;
- `language-model`: options are scored with the Prompt API's model (Gemini Nano).

Belay never sent the field, so every `classifier-api` calibration so far ran on whatever the
browser defaulted to. [web-ai-evals](https://github.com/swissspidy/web-ai-evals) measured both
backends (60 support tickets with three questions, and 300 sentiment examples):

| Chrome 158.0.8127.88, Linux, CPU backend | Category | Urgent (yes/no) | Sentiment | Median latency (sentiment) |
| --- | --- | --- | --- | --- |
| `embedding-gemma-v1` | 0.767 | 0.483 | 0.767 | 88 ms |
| `language-model` (Gemini Nano) | 0.767 | 0.900 | 0.903 | 1.7 s |

- The backends differ in accuracy, speed and calibration. EmbeddingGemma is about 50× faster.
  On the yes/no question it scores below always answering "no". Both are overconfident: expected
  calibration error 0.21 and 0.27.
- In Chrome 158–159 on an Apple M4 Pro, `language-model` reports `unavailable` while the
  on-device model runs on the GPU. It does run on Chrome's CPU backend
  (`OnDeviceModelForceCpuBackend`, Belay's `browser.forceCpu`), at the same quality.
- The same run looked up the full browser version of every cell, because built-in models change
  with browser updates. Belay records `navigator.userAgent`. Chrome reduces it to
  `Chrome/158.0.0.0`, so an update that ships a new model looks the same as the version before it.

For Belay the overconfidence matters less than it seems: the threshold is fitted on labeled data,
not read off the model's confidence. But a threshold fitted on one backend means nothing on the
other. The backend has to be something you choose, calibrate and ship together.

## Decision

1. **`classifierApi({ backend })` and `classifierJudge({ backend })`** send `devTrialBackend` to
   `availability()` and `create()`. Without the option, nothing is sent and the browser decides,
   as before. The backend is part of the session's schema, so it is part of the session cache
   key. In `belay calibrate` it is part of the output-cache key too, because runner options are
   in the backend spec.
2. **The harness names the backend.** With a backend set, `info()` reports
   `model: "DecisionModel (<backend>)"`, which reaches the calibration file's `local.model`
   unless `models.local` overrides it.
3. **A hint for the GPU case.** When a `language-model` runner or judge reports `unavailable`
   and `browser.forceCpu` is off, the harness logs that this backend may need Chrome's CPU
   backend.
4. **The full browser version is recorded**: in the calibration file as `local.browser`, and in
   Belay Tune's baselines and ledger as `environment.browser`. `belay verify` counts a different
   full version as a changed browser when both runs recorded one, so a gate failure after a
   minor update says so.
5. **Edge.** The harness also keeps Edge's `msForceBrowserSignIn` feature off, so
   `browser: { channel: 'msedge-dev' }` is not covered by a sign-in prompt. Nothing else is
   Edge-specific: the harness turns on the same `AIDecisionModelAPI` feature for it.

Not adopted from web-ai-evals:

- **Several questions in one `decide()`.** A Belay task asks one question. Asking several at
  once is a reason to prefer the Prompt API with a JSON schema: in the measurements above it was
  more accurate and faster than either backend.
- **Flag presets** (`gemma4`, `mtp`, `sampling-mode`). `browser.enableFeatures` already passes
  any feature through. Belay only names the ones its own runners need.
- **The latest-release check.** web-ai-evals asks Chrome's version history API whether each
  channel is current. For Belay, the version recorded in the file (§4) is enough to tell when a
  calibration went stale.

## Verification

- Unit tests: the backend reaches `availability()` and `create()` as `devTrialBackend` for
  `classifierApi()` and `classifierJudge()`, and is absent by default.
- Real Chromium (Playwright's build, with a stub `DecisionModel` as in the other harness tests):
  the backend reaches the page's API, `info()` names it, the `forceCpu` hint is logged when
  `language-model` is unavailable, and the calibration file records a four-part browser version.

Not verified: a calibration on Chrome's real `DecisionModel` with either backend. This
repository's development machine has Chrome for Testing 158.0.8127.36, which defines
`DecisionModel` with `AIDecisionModelAPI` but reports every built-in model, including the Prompt
API's, as `unavailable`. Not verified either: `DecisionModel` in Edge Dev. The example
calibrations in `examples/` have not been made again with an explicit backend.

## Consequences

- Existing configs behave as before (no `devTrialBackend` sent). Existing calibration files have
  no `local.browser`. That is fine: the field is optional, and `belay verify` only compares it
  when both sides have it.
- `devTrialBackend` is a developer-trial name and may change or go away. Browser APIs ignore
  dictionary members they don't know, so a browser without it runs its default backend without
  saying so. The version in `local.browser` and `belay verify` are how you notice.
