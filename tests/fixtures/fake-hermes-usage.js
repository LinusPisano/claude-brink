#!/usr/bin/env node
// Test double for `hermes usage --json` (tests/hermes.test.js). Used via env
// BRINK_HERMES_EXE so neither the poller nor the CLI ever spawns the real hermes.
//   FAKE_HERMES_MODE    ok (default) | unavailable | exit1 | wrongprovider | nolabels |
//                       opusonly | garbage | noisy | timeout
//   FAKE_HERMES_FIVE / FAKE_HERMES_WEEK   used_percent to report (default 9 / 55)
//   FAKE_HERMES_RECORD  path: write {argv, cwd, hermes_home, pid} here on start
// Every resets_at is in the future (now + 3 h / now + 4 d) whatever date the suite runs on.
const fs = require('fs');

const mode = process.env.FAKE_HERMES_MODE || 'ok';
const rec = process.env.FAKE_HERMES_RECORD;
if (rec) {
  try {
    fs.writeFileSync(rec, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), hermes_home: process.env.HERMES_HOME || null, pid: process.pid }));
  } catch {}
}
const iso = (ms) => new Date(ms).toISOString().replace('Z', '+00:00');
const now = Date.now();
const five = process.env.FAKE_HERMES_FIVE ? Number(process.env.FAKE_HERMES_FIVE) : 9.0;
const week = process.env.FAKE_HERMES_WEEK ? Number(process.env.FAKE_HERMES_WEEK) : 55.0;
const doc = {
  provider: 'anthropic',
  source: 'oauth_usage_api',
  title: 'Account limits',
  plan: null,
  fetched_at: iso(now),
  windows: [
    { label: 'Current session', used_percent: five, resets_at: iso(now + 3 * 3600 * 1000), detail: null },
    { label: 'Current week', used_percent: week, resets_at: iso(now + 4 * 86400 * 1000), detail: null },
    { label: 'Opus week', used_percent: 99.0, resets_at: iso(now + 4 * 86400 * 1000), detail: null },
  ],
  details: [],
  unavailable_reason: null,
};

if (mode === 'exit1') {
  process.stderr.write("No account usage available for provider 'anthropic': no credential is configured for it, the provider has no usage endpoint, or the fetch failed.\n");
  process.exit(1);
}
if (mode === 'timeout') { setTimeout(() => {}, 120000); return; }
if (mode === 'garbage') { process.stdout.write('Traceback (most recent call last):\n  oops\n'); process.exit(0); }
if (mode === 'unavailable') { doc.windows = []; doc.unavailable_reason = 'Anthropic account limits are only available for OAuth-backed Claude accounts.'; }
if (mode === 'wrongprovider') { doc.provider = 'openai-codex'; }
if (mode === 'nolabels') { doc.windows = doc.windows.filter((w) => w.label !== 'Current week'); }
if (mode === 'opusonly') { doc.windows = doc.windows.filter((w) => w.label === 'Opus week'); }
const text = JSON.stringify(doc, null, 2);
process.stdout.write(mode === 'noisy' ? 'warning: something odd\n' + text + '\n' : text + '\n');
process.exit(0);
