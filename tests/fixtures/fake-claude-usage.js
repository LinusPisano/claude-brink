#!/usr/bin/env node
// Test double for `claude -p /usage --output-format stream-json ...` (tests/fable.test.js).
// Used via env BRINK_FABLE_CLAUDE so the poller never spawns a real claude.
//   FAKE_CLAUDE_MODE   ok (default) | nofable | noshared | seeded | timeout | exit1 | garbage
//   FAKE_CLAUDE_RECORD path: write {argv, cwd, pid} here on start (lets the test assert
//                      the exact args array, the cwd, and that a timed-out child died)
//   FAKE_CLAUDE_PCT    Fable percent to report (default: the fixture's 97)
//   FAKE_CLAUDE_FIVE / FAKE_CLAUDE_WEEK  shared 5h / weekly percent (default: 41 / 63)
// Every resets_at is rewritten to now + 3 days so readings never look rolled, whatever
// date the suite runs on.
const fs = require('fs');
const path = require('path');

const mode = process.env.FAKE_CLAUDE_MODE || 'ok';
const rec = process.env.FAKE_CLAUDE_RECORD;
if (rec) {
  try { fs.writeFileSync(rec, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), pid: process.pid })); } catch {}
}

const lines = fs.readFileSync(path.join(__dirname, 'usage-stream.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean);
const future = new Date(Date.now() + 3 * 86400 * 1000).toISOString();
const envNum = (k) => (process.env[k] ? Number(process.env[k]) : null);
const pct = envNum('FAKE_CLAUDE_PCT');
const five = envNum('FAKE_CLAUDE_FIVE');
const week = envNum('FAKE_CLAUDE_WEEK');

function rewrite(line) {
  const o = JSON.parse(line);
  const rl = o.usage_report && o.usage_report.rate_limits;
  if (rl && Array.isArray(rl.limits)) {
    if (mode === 'nofable') rl.limits = rl.limits.filter((e) => e.kind !== 'weekly_scoped');
    if (mode === 'noshared') rl.limits = rl.limits.filter((e) => e.kind === 'weekly_scoped');
    if (mode === 'seeded') rl.status = 'seeded';
    for (const e of rl.limits) {
      e.resets_at = future;
      if (pct !== null && e.kind === 'weekly_scoped') e.percent = pct;
      if (five !== null && e.kind === 'session') e.percent = five;
      if (week !== null && e.kind === 'weekly_all') e.percent = week;
    }
  }
  return JSON.stringify(o);
}

if (mode === 'exit1') {
  process.stderr.write('Error: something went wrong\n');
  process.exit(1);
}
if (mode === 'garbage') {
  process.stdout.write('this is not json\n<html>nope</html>\n');
  process.exit(0);
}
if (mode === 'timeout') {
  process.stdout.write(rewrite(lines[0]) + '\n'); // the init line, then hang
  setTimeout(() => {}, 120000);
  return;
}
for (const l of lines) process.stdout.write(rewrite(l) + '\n');
process.exit(0);
