---
"@swissspidy/belay-core": minor
"@swissspidy/belay-web": minor
"@swissspidy/belay-calibrate": minor
"@swissspidy/belay-tune": minor
---

`classifierApi()` and `classifierJudge()` take a `backend` option, sent to `DecisionModel` as `devTrialBackend`: `'embedding-gemma-v1'` (Chrome's default) or `'language-model'` (Gemini Nano). The calibration harness names the backend as the local model, and logs a `forceCpu` hint when `language-model` is unavailable. Calibration files record the full browser version as `local.browser`, Belay Tune records it as `environment.browser`, and `belay verify` treats a different full version as a changed browser. The harness keeps Edge's sign-in prompt off. See ADR 0010.
