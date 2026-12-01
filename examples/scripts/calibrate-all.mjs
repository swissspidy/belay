/**
 * Calibrates every example against its own cloud and the alternatives. The example's preferred
 * cloud (see its belay.config.mjs) writes belay.calibration.json and belay-report.html, which the
 * app loads; every other cloud writes belay.calibration.<cloud>.json and belay-report.<cloud>.html
 * for comparison. Local outputs come from each example's cache.
 *
 *   node scripts/calibrate-all.mjs [--cloud <cloud>] [--headed] [task ...]
 *
 * `--headed` is passed to `belay calibrate`: Gemini Nano runs there (under xvfb-run on a server).
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bin = fileURLToPath(new URL('./bin.js', import.meta.resolve('@swissspidy/belay-calibrate')));
/** The first cloud is the one the example uses. */
const TASKS = {
  'ticket-triage': ['claude', 'jev', 'gemini'],
  'content-moderation': ['jev', 'claude', 'gemini'],
  'intent-detection': ['jev-claude', 'claude', 'jev', 'gemini'],
  // Structured output: Jev answers choice and yes/no questions only.
  'event-extraction': ['claude', 'gemini'],
};
// `--cloud gemini` runs only that cloud's calibrations.
const args = process.argv.slice(2);
const cloudFlag = args.indexOf('--cloud');
const onlyCloud = cloudFlag >= 0 ? args.splice(cloudFlag, 2)[1] : null;
// `--headed` is for `belay calibrate`; anything else must be a task name.
const headed = args.includes('--headed');
const only = args.filter((arg) => arg !== '--headed');
const unknown = only.filter((arg) => !(arg in TASKS));
if (unknown.length) {
  console.error(`Unknown task or option: ${unknown.join(', ')} (tasks: ${Object.keys(TASKS).join(', ')})`);
  process.exit(1);
}
const known = new Set(Object.values(TASKS).flat());
if (cloudFlag >= 0 && !known.has(onlyCloud)) {
  console.error(`--cloud must be one of ${[...known].join(', ')}; got ${onlyCloud === undefined ? 'nothing' : `"${onlyCloud}"`}`);
  process.exit(1);
}

let failed = false;
for (const [name, clouds] of Object.entries(TASKS)) {
  if (only.length && !only.includes(name)) continue;
  for (const [i, cloud] of clouds.entries()) {
    if (onlyCloud && cloud !== onlyCloud) continue;
    const suffix = i === 0 ? '' : `.${cloud}`;
    console.log(`\n== ${name} × ${cloud}${i === 0 ? ' (used by the app)' : ''}`);
    const run = spawnSync(
      process.execPath,
      [bin, 'calibrate', '--task', name, '--data', 'examples.jsonl', '--out', `belay.calibration${suffix}.json`, '--report', `belay-report${suffix}.html`, ...(headed ? ['--headed'] : [])],
      { cwd: join(root, name), env: { ...process.env, BELAY_CLOUD: cloud }, stdio: 'inherit' },
    );
    // Exit code 2 means "target not met": the files are still written.
    if (run.status !== 0 && run.status !== 2) failed = true;
  }
}
process.exit(failed ? 1 : 0);
