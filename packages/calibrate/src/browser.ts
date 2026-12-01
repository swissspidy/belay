import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Availability, LocalOutput, TaskSchema } from '@swissspidy/belay-core';
import type { BrowserConfig, BrowserJudgeSpec, BrowserRunnerSpec } from './config.js';
import type { LocalBackend } from './evaluate.js';

export interface BrowserBackendOptions {
  task: string;
  schema: TaskSchema;
  context?: string;
  local: BrowserRunnerSpec;
  judge?: BrowserJudgeSpec;
  browser?: BrowserConfig;
  cacheDir: string;
  log?: (message: string) => void;
  /** Injected in tests: a script evaluated in the page before any other script (e.g. a stub `DecisionModel`). */
  initScript?: string;
}

type HarnessResult<T> = { ok: true; value: T } | { ok: false; error: { name: string; message: string } };

const MIME: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.map': 'application/json',
  '.json': 'application/json',
  '.html': 'text/html; charset=utf-8',
};

/**
 * Playwright's default switches that break built-in AI (see ADR 0002):
 * - `--disable-component-update`: the component updater never downloads Gemini Nano;
 * - `--disable-background-networking`: the model manifest is never fetched;
 * - `--disable-field-trial-config`: removed so Chrome behaves like a user's install;
 * - `--disable-extensions`: blocks extension polyfills such as WebAI Studio's DecisionModel;
 * - `--disable-component-extensions-with-background-pages`, `--disable-default-apps`.
 * Playwright's `--disable-features` list (which turns off `OptimizationHints`, the on-device model
 * service) is overridden by a later `--disable-features` with only the harmless entries.
 */
const BUILT_IN_AI_BLOCKING_DEFAULTS = [
  '--disable-component-update',
  '--disable-background-networking',
  '--disable-field-trial-config',
  '--disable-extensions',
  '--disable-component-extensions-with-background-pages',
  '--disable-default-apps',
];

const KEEP_DISABLED_FEATURES = [
  'AvoidUnnecessaryBeforeUnloadCheckSync',
  'DestroyProfileOnBrowserClose',
  'DialMediaRouteProvider',
  'GlobalMediaControls',
  'MediaRouter',
  'LensOverlay',
  // Edge (`channel: 'msedge-dev'` and friends): otherwise a sign-in prompt can cover the page.
  'msForceBrowserSignIn',
];

/** The DecisionModel backend a runner or judge spec asks for (`options.backend`), if any. */
function decisionBackends(local: BrowserRunnerSpec, judge?: BrowserJudgeSpec): string[] {
  const of = (spec: { options?: Record<string, unknown> } | undefined) =>
    typeof spec?.options?.['backend'] === 'string' ? [spec.options['backend'] as string] : [];
  return [...(local.runner === 'classifier-api' ? of(local) : []), ...(judge?.judge === 'classifier-judge' ? of(judge) : [])];
}

/** Loads the unpacked extension through the DevTools protocol and waits for its service worker. */
async function loadExtension(context: import('playwright-core').BrowserContext, path: string, log: (message: string) => void): Promise<void> {
  const browser = context.browser();
  if (!browser) throw new Error('cannot load the extension: no browser-level DevTools session');
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { id } = (await cdp.send('Extensions.loadUnpacked' as never, { path } as never)) as { id: string };
    log(`Loaded extension ${id}`);
  } finally {
    await cdp.detach().catch(() => {});
  }
  const hasWorker = () => context.serviceWorkers().some((w) => w.url().startsWith('chrome-extension://'));
  if (!hasWorker()) await context.waitForEvent('serviceworker', { timeout: 10_000 }).catch(() => {});
}

function packageDir(specifier: string): string {
  return dirname(fileURLToPath(import.meta.resolve(specifier)));
}

/** Directory holding the compiled harness (`dist/harness`), from both `src/` (tests) and `dist/`. */
function harnessDir(): string {
  return fileURLToPath(new URL('../dist/harness/', import.meta.url));
}

const HARNESS_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Belay calibration harness</title>
<script type="importmap">{"imports":{"@swissspidy/belay-core":"/belay/core/index.js","@swissspidy/belay-web":"/belay/web/index.js"}}</script>
</head><body>
<p>Belay calibration harness. This page is driven by <code>belay calibrate</code>.</p>
<button id="prepare" type="button">Download model</button>
<script type="module" src="/harness/harness.js"></script>
</body></html>`;

/** Serves the harness page and the built @swissspidy/belay-core and @swissspidy/belay-web modules on 127.0.0.1 (a secure context). */
async function startServer(): Promise<{ server: Server; origin: string }> {
  const roots: Record<string, string> = {
    '/belay/core/': packageDir('@swissspidy/belay-core'),
    '/belay/web/': packageDir('@swissspidy/belay-web'),
    '/harness/': harnessDir(),
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204).end();
      return;
    }
    if (url.pathname === '/' || url.pathname === '/harness.html') {
      res.writeHead(200, { 'content-type': MIME['.html']! }).end(HARNESS_HTML);
      return;
    }
    for (const [prefix, root] of Object.entries(roots)) {
      if (!url.pathname.startsWith(prefix)) continue;
      const file = normalize(join(root, decodeURIComponent(url.pathname.slice(prefix.length))));
      if (!file.startsWith(resolve(root) + sep)) break;
      try {
        const body = await readFile(file);
        res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' }).end(body);
      } catch {
        res.writeHead(404).end('not found');
      }
      return;
    }
    res.writeHead(404).end('not found');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('could not start the harness server');
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function unwrap<T>(result: HarnessResult<T>): T {
  if (result.ok) return result.value;
  const err = new Error(result.error.message);
  err.name = result.error.name;
  throw err;
}

/**
 * Runs a browser runner inside a real Chrome through a Playwright persistent context, optionally
 * with an unpacked extension (the WebAI Studio extension polyfills the DecisionModel API). The
 * profile persists in the cache directory, so a downloaded model is reused across runs.
 */
export async function browserBackend(options: BrowserBackendOptions): Promise<LocalBackend> {
  const { browser = {}, log = () => {} } = options;
  let playwright: typeof import('playwright-core');
  try {
    playwright = await import('playwright-core');
  } catch {
    throw new Error('Browser runners need playwright-core: npm install --save-dev playwright-core');
  }

  const { server, origin } = await startServer();
  const extension = browser.extension ? resolve(browser.extension) : undefined;
  // Chrome's built-in classifier is behind a feature; an extension brings its own.
  const needsDecisionModel = !extension && (options.local.runner === 'classifier-api' || options.judge?.judge === 'classifier-judge');
  const enable = [
    ...(needsDecisionModel ? ['AIDecisionModelAPI'] : []),
    ...(browser.enableFeatures ?? []),
    ...(browser.forceCpu ? ['OnDeviceModelForceCpuBackend'] : []),
  ];
  // Chrome uses the last occurrence of a switch, so these override Playwright's own feature lists.
  const args = [`--disable-features=${KEEP_DISABLED_FEATURES.join(',')}`, ...(enable.length ? [`--enable-features=${enable.join(',')}`] : [])];
  // Google Chrome 137+ ignores --load-extension, so the extension is loaded through the DevTools
  // protocol (Extensions.loadUnpacked), which needs this switch. Chromium supports it too.
  if (extension) args.push('--enable-unsafe-extension-debugging');
  args.push(...(browser.args ?? []));
  const userDataDir = resolve(browser.userDataDir ?? join(options.cacheDir, 'chrome-profile'));
  const executablePath = browser.executablePath ?? process.env['BELAY_CHROME'];

  const proxy =
    browser.proxy === false ? undefined : (browser.proxy ?? process.env['HTTPS_PROXY'] ?? process.env['https_proxy'] ?? process.env['HTTP_PROXY']);

  let context: import('playwright-core').BrowserContext;
  try {
    context = await playwright.chromium.launchPersistentContext(userDataDir, {
      headless: browser.headless ?? true,
      ...(executablePath ? { executablePath } : { channel: browser.channel ?? 'chrome' }),
      args,
      ...(proxy ? { proxy: { server: proxy, bypass: '127.0.0.1,localhost' } } : {}),
      ignoreDefaultArgs: BUILT_IN_AI_BLOCKING_DEFAULTS,
    });
  } catch (err) {
    server.close();
    throw err;
  }

  const close = async () => {
    await context.close().catch(() => {});
    await new Promise((r) => server.close(r));
  };

  try {
    if (extension) await loadExtension(context, extension, log);
    if (options.initScript) await context.addInitScript(options.initScript);
    await browser.setup?.(context);
    // Tabs opened before the extension was loaded never get its content scripts: use a new one.
    const page = extension ? await context.newPage() : (context.pages()[0] ?? (await context.newPage()));
    let progress: ((loaded: number) => void) | undefined;
    await page.exposeFunction('__belayProgress', (loaded: number) => progress?.(loaded));
    page.on('console', (msg) => {
      if (msg.type() === 'error' || msg.type() === 'warning') log(`[browser] ${msg.text()}`);
    });
    await page.goto(`${origin}/harness.html`);
    await page.waitForFunction(() => (globalThis as { belayHarness?: { ready: boolean } }).belayHarness?.ready === true, null, { timeout: 30_000 });

    // Extensions inject their polyfill at document_start, but give a slow extension a moment.
    if (options.local.runner === 'classifier-api' || options.judge?.judge === 'classifier-judge') {
      await page
        .waitForFunction(() => typeof (globalThis as { DecisionModel?: unknown }).DecisionModel !== 'undefined', null, { timeout: extension ? 10_000 : 1_000 })
        .catch(() => log('window.DecisionModel is not defined in the calibration browser (Chrome 157 or later, Edge Dev, or an extension that polyfills it)'));
    }

    type Spec = { task: string; schema: TaskSchema; context?: string; local: BrowserRunnerSpec; judge?: BrowserJudgeSpec };
    const specFor = (task: { schema: TaskSchema; context?: string }): Spec => ({
      task: options.task,
      // Functions (structured `validate`) cannot cross into the page; the runners don't need them.
      schema: JSON.parse(JSON.stringify(task.schema)) as TaskSchema,
      ...(task.context ? { context: task.context } : {}),
      local: options.local,
      ...(options.judge ? { judge: options.judge } : {}),
    });
    type H = {
      availability(s: Spec): Promise<HarnessResult<Availability>>;
      run(s: Spec, input: string): Promise<HarnessResult<LocalOutput>>;
      judge(s: Spec, input: string, value: unknown): Promise<HarnessResult<number>>;
      arm(s: Spec): void;
      prepareResult(): Promise<HarnessResult<void>> | null;
    };
    const timeoutMs = browser.timeoutMs ?? 60_000;

    const make = (spec: Spec, owner: boolean): LocalBackend => ({
      spec: { browser: options.local, judge: options.judge ?? null, extension: extension ? 'extension' : null },
      async info() {
        const userAgent = await page.evaluate(() => navigator.userAgent);
        // The reduced user agent says "158.0.0.0"; the built-in models change with the full version.
        const version = context.browser()?.version();
        const backend = options.local.runner === 'classifier-api' ? decisionBackends(options.local)[0] : undefined;
        return {
          runner: options.local.runner,
          ...(backend ? { model: `DecisionModel (${backend})` } : {}),
          userAgent,
          ...(version ? { browser: version } : {}),
        };
      },
      async availability() {
        const state = unwrap(await page.evaluate(([s]) => (globalThis as unknown as { belayHarness: H }).belayHarness.availability(s), [spec] as const));
        if (state === 'unavailable' && !browser.forceCpu && decisionBackends(options.local, options.judge).includes('language-model')) {
          // Chrome 158–159 on an Apple M4 Pro: unavailable while the on-device model runs on the GPU,
          // available on the CPU backend (measured with web-ai-evals; see ADR 0010).
          log("DecisionModel's language-model backend is unavailable; on some GPUs it only runs on Chrome's CPU backend: try browser.forceCpu");
        }
        return state;
      },
      async prepare(onProgress) {
        progress = onProgress;
        await page.evaluate(([s]) => (globalThis as unknown as { belayHarness: H }).belayHarness.arm(s), [spec] as const);
        await page.click('#prepare'); // a real user gesture, as Chrome requires for model downloads
        const result = await withTimeout(
          page.evaluate(async () => {
            const harness = (globalThis as unknown as { belayHarness: H }).belayHarness;
            while (!harness.prepareResult()) await new Promise((r) => setTimeout(r, 50));
            return harness.prepareResult()!;
          }),
          browser.prepareTimeoutMs ?? 30 * 60_000,
          'model download',
        );
        unwrap(result);
      },
      async run(input) {
        return unwrap(
          await withTimeout(
            page.evaluate(([s, i]) => (globalThis as unknown as { belayHarness: H }).belayHarness.run(s, i), [spec, input] as const),
            timeoutMs,
            'local run',
          ),
        );
      },
      ...(options.judge
        ? {
            judge: async (input: string, value: unknown) =>
              unwrap(
                await withTimeout(
                  page.evaluate(([s, i, v]) => (globalThis as unknown as { belayHarness: H }).belayHarness.judge(s, i, v), [spec, input, value] as const),
                  timeoutMs,
                  'judge',
                ),
              ),
          }
        : {}),
      derive: (task) => make(specFor(task), false),
      close: owner ? close : async () => {},
    });
    return make(specFor({ schema: options.schema, ...(options.context ? { context: options.context } : {}) }), true);
  } catch (err) {
    await close();
    throw err;
  }
}

