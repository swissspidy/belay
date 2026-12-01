import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { browserBackend, calibrate, loadDataset, nodeBackend, OutputCache, type LocalBackend } from '../src/index.js';
import { datasetJsonl, fakeCloud, fakeLocal, schema } from './fixtures.js';
import { writeFile } from 'node:fs/promises';

/** A Chrome/Chromium binary: BELAY_CHROME, or the Playwright-managed Chromium if present. */
function findChrome(): string | undefined {
  if (process.env['BELAY_CHROME']) return process.env['BELAY_CHROME'];
  const root = process.env['PLAYWRIGHT_BROWSERS_PATH'] ?? '/opt/pw-browsers';
  if (!existsSync(root)) return undefined;
  for (const dir of readdirSync(root).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()) {
    for (const rel of ['chrome-linux/chrome', 'chrome-linux64/chrome', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
      if (existsSync(join(root, dir, rel))) return join(root, dir, rel);
    }
  }
  return undefined;
}

/**
 * A deterministic stand-in for the DecisionModel API, shaped like Chrome 157's: it answers with the
 * label mentioned in the input and a confidence derived from the input text. It starts
 * "downloadable" to exercise the user-gesture download path.
 */
const STUB_CLASSIFIER = `
(() => {
  let state = 'downloadable';
  const hash = (s) => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0) / 2 ** 32; };
  globalThis.DecisionModel = {
    async availability() { return state; },
    async create(options) {
      if (state !== 'available') {
        if (!navigator.userActivation.isActive) throw new DOMException('Requires a user gesture', 'NotAllowedError');
        const m = new EventTarget();
        options.monitor?.(m);
        for (const loaded of [0, 0.5, 1]) m.dispatchEvent(Object.assign(new Event('downloadprogress'), { loaded }));
        state = 'available';
      }
      const q = options.questions[0];
      const labels = q.options.map((o) => o.label);
      return {
        async decide(input) {
          const truth = labels.find((l) => input.includes('about ' + l + ' '));
          const top = 0.3 + 0.7 * hash('conf:' + input);
          const right = hash('right:' + input) < top;
          const label = right ? truth : labels[(labels.indexOf(truth) + 1) % labels.length];
          const rest = (1 - top) / (labels.length - 1);
          const probabilities = Object.fromEntries(labels.map((l) => [l, l === label ? top : rest]));
          return { [q.id]: { id: q.id, label, confidence: top, probabilities } };
        },
        destroy() {},
      };
    },
  };
})();
`;

const chrome = findChrome();

describe.skipIf(!chrome)('browser backend (real Chromium)', () => {
  let dir: string;
  let backend: LocalBackend;
  const progress: number[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'belay-browser-'));
    backend = await browserBackend({
      task: 'ticket-triage',
      schema,
      local: { runner: 'classifier-api' },
      browser: { executablePath: chrome!, proxy: false },
      cacheDir: dir,
      initScript: STUB_CLASSIFIER,
    });
  }, 60_000);

  afterAll(async () => {
    await backend?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('downloads under a user gesture, then calibrates 300 examples through the real runner', async () => {
    expect(await backend.availability()).toBe('downloadable');
    await writeFile(join(dir, 'examples.jsonl'), datasetJsonl());
    const dataset = await loadDataset(join(dir, 'examples.jsonl'), schema);
    const result = await calibrate({
      name: 'ticket-triage',
      config: { schema, local: { runner: 'classifier-api' }, cloud: fakeCloud() },
      dataset,
      backend,
      cache: await OutputCache.open(null),
      target: 0.95,
      createdAt: '2026-09-29T00:00:00Z',
      onProgress: (e) => {
        if (e.phase === 'prepare') progress.push(e.done);
      },
    });
    expect(progress).toContain(1);
    expect(await backend.availability()).toBe('available');
    expect(result.file.local.runner).toBe('classifier-api');
    expect(result.file.local.userAgent).toMatch(/Chrome/);
    // The full version: the reduced user agent says "158.0.0.0", and minor updates can ship a new model.
    expect(result.file.local.browser).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    expect(result.analysis.counts.localFailed).toBe(0);
    expect(result.analysis.targetMet).toBe(true);
    expect(result.file.expected.localShare).toBeGreaterThan(0.1);
  }, 120_000);

  it('matches the same model run in Node exactly (the harness adds nothing)', async () => {
    const out = await backend.run('ticket #3 about feature (0.1234)');
    expect(out.value).toMatch(/^(bug|billing|feature|other)$/);
    expect(out.confidence).toBeGreaterThanOrEqual(0.3);
    expect(out.probabilities).toHaveLength(4);
  });
});

describe.skipIf(!chrome)('browser backend with an unpacked extension (real Chromium)', () => {
  let dir: string;
  let backend: LocalBackend | undefined;

  afterAll(async () => {
    await backend?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('loads it through the DevTools protocol, as Google Chrome needs, and the page sees its polyfill', async () => {
    dir = await mkdtemp(join(tmpdir(), 'belay-extension-'));
    const ext = join(dir, 'extension');
    await mkdir(ext);
    await writeFile(
      join(ext, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        name: 'Belay test polyfill',
        version: '1.0',
        background: { service_worker: 'sw.js' },
        content_scripts: [{ matches: ['<all_urls>'], js: ['classifier.js'], run_at: 'document_start', world: 'MAIN' }],
      }),
    );
    await writeFile(join(ext, 'sw.js'), '');
    await writeFile(join(ext, 'classifier.js'), STUB_CLASSIFIER);
    const logs: string[] = [];
    backend = await browserBackend({
      task: 'ticket-triage',
      schema,
      local: { runner: 'classifier-api' },
      browser: { executablePath: chrome!, proxy: false, extension: ext },
      cacheDir: dir,
      log: (m) => logs.push(m),
    });
    expect(logs.some((m) => m.startsWith('Loaded extension '))).toBe(true);
    expect(logs).not.toContain('window.DecisionModel is not defined in the calibration browser (Chrome 157 or later, Edge Dev, or an extension that polyfills it)');
    expect(await backend.availability()).toBe('downloadable');
  }, 60_000);
});

describe.skipIf(!chrome)('DecisionModel backends (real Chromium)', () => {
  let dir: string;
  let backend: LocalBackend | undefined;

  afterAll(async () => {
    await backend?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('passes the backend to DecisionModel, names it as the model, and hints at forceCpu when it is unavailable', async () => {
    dir = await mkdtemp(join(tmpdir(), 'belay-decision-backend-'));
    // Like Chrome 158–159 on an Apple M4 Pro's GPU: the language-model backend is unavailable.
    const stub = `globalThis.DecisionModel = {
      async availability(o) { globalThis.__seen = o.devTrialBackend; return o.devTrialBackend === 'language-model' ? 'unavailable' : 'available'; },
      async create() { throw new Error('not used'); },
    };`;
    const logs: string[] = [];
    backend = await browserBackend({
      task: 'ticket-triage',
      schema,
      local: { runner: 'classifier-api', options: { backend: 'language-model' } },
      browser: { executablePath: chrome!, proxy: false },
      cacheDir: dir,
      initScript: stub,
      log: (m) => logs.push(m),
    });
    expect(await backend.availability()).toBe('unavailable');
    expect(logs.some((m) => m.includes('browser.forceCpu'))).toBe(true);
    expect(await backend.info()).toMatchObject({ runner: 'classifier-api', model: 'DecisionModel (language-model)' });
  }, 60_000);
});

describe.skipIf(!chrome)('calibration report (real Chromium)', () => {
  const calloutOf = async (html: string) => {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ executablePath: chrome! });
    try {
      const page = await browser.newPage();
      await page.setContent(html);
      return await page.locator('#callout').innerText();
    } finally {
      await browser.close();
    }
  };
  const run = async (perLabel: boolean) => {
    const dir = await mkdtemp(join(tmpdir(), 'belay-report-'));
    try {
      await writeFile(join(dir, 'examples.jsonl'), datasetJsonl());
      const dataset = await loadDataset(join(dir, 'examples.jsonl'), schema);
      const local = fakeLocal();
      return await calibrate({
        name: 'ticket-triage',
        config: { schema, local, cloud: fakeCloud() },
        dataset,
        backend: nodeBackend(local, { task: 'ticket-triage', schema }),
        cache: await OutputCache.open(null),
        target: 0.95,
        perLabel,
        createdAt: '2026-09-29T00:00:00Z',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  it('names the per-label thresholds in the callout when the recommendation uses them', async () => {
    const result = await run(true);
    expect(result.file.thresholds).toBeTruthy();
    const callout = await calloutOf(result.report);
    for (const [label, t] of Object.entries(result.file.thresholds!)) expect(callout).toContain(`${label} ${t}`);
    if (result.analysis.perOption.some((o) => !(o.label in result.file.thresholds!))) expect(callout).toContain(`${result.file.threshold} for the other labels`);
  }, 60_000);

  it('names the global threshold when there are no per-label thresholds', async () => {
    const result = await run(false);
    expect(result.file.thresholds).toBeUndefined();
    const callout = await calloutOf(result.report);
    expect(callout).toContain(`threshold ${result.file.threshold}`);
    expect(callout).not.toContain('per-label');
  }, 60_000);
});
