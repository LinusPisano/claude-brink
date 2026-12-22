#!/usr/bin/env node
// Brink — background usage read for sessions without a statusline (1.6.0):
// core/usage-poll.js, src/usage-poll.js and their wiring in brink.js.
//
// SAFETY: a real claude is NEVER spawned. BRINK_FABLE_CLAUDE points every poller (also
// the detached ones the gate starts) at tests/fixtures/fake-claude-usage.js. brink.js
// runs as a real subprocess against a temp BRINK_DIR, with no scheduler and no toasts.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude-usage.js');
const POLL = path.join(__dirname, '..', 'src', 'usage-poll.js');
const BRINK = path.join(__dirname, '..', 'src', 'brink.js');
const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'brink-upoll-'));
process.env.BRINK_FABLE_CLAUDE = FAKE;
process.env.BRINK_CLAUDE_JSON = path.join(ROOT, 'no-such-claude.json');
process.env.BRINK_SILENT = '1';
for (const k of Object.keys(process.env)) if (/^FAKE_CLAUDE_/.test(k)) delete process.env[k];
for (const k of ['BRINK_USAGE_NO_SPAWN', 'BRINK_PAUSE', 'BRINK_WEEKLY_PAUSE']) delete process.env[k];

const up = require('../src/core/usage-poll');

let fail = 0;
const ok = (m) => console.log('  ok:   ' + m);
const bad = (m) => { console.log('  FAIL: ' + m); fail = 1; };
const eq = (n, a, e) => (JSON.stringify(a) === JSON.stringify(e)
  ? ok(`${n} = ${JSON.stringify(e)}`)
  : bad(`${n} expected ${JSON.stringify(e)} got ${JSON.stringify(a)}`));
const truthy = (n, v) => (v ? ok(n) : bad(n + ' (was falsey)'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let dirN = 0;
const mkdir = () => { const d = path.join(ROOT, 'd' + (++dirN)); fs.mkdirSync(d, { recursive: true }); return d; };
const nowS = () => Math.floor(Date.now() / 1000);
const readJ = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const state = (d) => readJ(path.join(d, 'state.json'));
const pollJ = (d) => readJ(path.join(d, 'usage-poll.json'));
const lockFile = (d) => path.join(d, 'usage-poll.lock');
const history = (d) => { try { return fs.readFileSync(path.join(d, 'usage-history.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } };
const ON = { usage_poll: { enabled: true } };
const writeCfg = (d, c) => fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify(c === undefined ? ON : c));
const writeState = (d, o = {}) => fs.writeFileSync(path.join(d, 'state.json'), JSON.stringify(Object.assign({
  five_pct: 10, week_pct: 10, five_reset: nowS() + 3600, week_reset: nowS() + 500000, updated_at: nowS(), session_id: 'other', cwd: ROOT,
}, o)));
async function until(fn, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(100); }
  return false;
}
const reportLine = (limits, extra = {}) => JSON.stringify({ type: 'assistant', usage_report: { rate_limits: { limits, ...extra } } });
const row = (kind, percent, resets_at) => ({ kind, percent, resets_at, scope: null });

function runPoller(d, env = {}, args = []) {
  return spawnSync(process.execPath, [POLL, '--dir', d, ...args],
    { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 60000, windowsHide: true });
}
const SID = 'app-sid-1';
function hook(d, mode, env = {}, input = {}) {
  const r = spawnSync(process.execPath, [BRINK, 'claude', mode], {
    encoding: 'utf8', timeout: 30000, windowsHide: true,
    input: JSON.stringify({ session_id: SID, cwd: ROOT, tool_name: 'Edit', tool_input: { file_path: 'x.js' }, ...input }),
    env: { ...process.env, BRINK_DIR: d, BRINK_NO_SCHEDULE: '1', CLAUDE_PROJECT_DIR: ROOT, BRINK_DETECT_OVERRIDE: '{}', BRINK_BUSY_OVERRIDE: '{}', ...env },
  });
  return { status: r.status, denied: /"permissionDecision":"deny"/.test(r.stdout || ''), stdout: r.stdout || '' };
}
const staleFlags = (d) => fs.readdirSync(d).filter((f) => /^stale_claude_/.test(f));

(async () => {
  console.log('config:');
  const D = up.usagePollCfg({});
  eq('off unless opted in', D.enabled, false);
  eq('defaults', D.poll, { slow_sec: 300, mid_sec: 120, fast_sec: 60, mid_from: 50, fast_from: 80, week_from: 90, backoff_sec: 300, timeout_sec: 45, lock_sec: 90 });
  eq('enabled needs a literal true', up.usagePollCfg({ usage_poll: { enabled: 'yes' } }).enabled, false);
  eq('an interval under 60 s falls back to the default', up.usagePollCfg({ usage_poll: { fast_sec: 5 } }).poll.fast_sec, 60);
  eq('the lock always outlives the longest poll', up.usagePollCfg({ usage_poll: { timeout_sec: 200, lock_sec: 30 } }).poll.lock_sec, 220);

  console.log('parseSharedWindows:');
  const real = up.parseSharedWindows(fs.readFileSync(path.join(__dirname, 'fixtures', 'usage-stream.jsonl'), 'utf8'));
  eq('reads the 5h and weekly rows of a real report', real.result, {
    five_pct: 41, week_pct: 63,
    five_reset: Date.parse('2026-11-27T17:00:00Z') / 1000, week_reset: Date.parse('2026-12-02T08:00:00Z') / 1000,
  });
  // The statusline reports whole minutes; pause/armed flags are keyed on the exact epoch,
  // so a poll reading one second off would pause, toast and arm a second time.
  eq('resets_at snaps to the whole minute',
    up.parseSharedWindows(reportLine([row('session', 5, '2026-12-23T03:09:59.731+00:00'), row('weekly_all', 6, '2026-12-27T06:00:00.412Z')])).result,
    { five_pct: 5, week_pct: 6, five_reset: Date.parse('2026-12-23T03:10:00Z') / 1000, week_reset: Date.parse('2026-12-27T06:00:00Z') / 1000 });
  eq('no active 5h window: 0% without a reset time',
    up.parseSharedWindows(reportLine([row('session', 0, null), row('weekly_all', 6, null)])).result,
    { five_pct: 0, week_pct: 6, five_reset: null, week_reset: null });
  eq('a plan without a weekly row still gives the 5h reading',
    up.parseSharedWindows(reportLine([row('session', 5, null)])).result,
    { five_pct: 5, week_pct: null, five_reset: null, week_reset: null });
  eq('no 5h row is no reading', up.parseSharedWindows(reportLine([row('weekly_all', 6, null)])).result, null);
  eq('a seeded report is old data: no reading', up.parseSharedWindows(reportLine([row('session', 5, null)], { status: 'seeded' })).result, null);
  eq('garbage is no reading', up.parseSharedWindows('nope\n<html>').result, null);

  console.log('pollDue (when is a reading too old?):');
  const T = nowS();
  const due = (st, age, ps) => {
    const d = mkdir();
    if (st) writeState(d, { updated_at: T - age, ...st });
    if (ps) up.writePollState(d, ps);
    return up.pollDue(d, up.usagePollCfg(ON), T);
  };
  eq('no reading at all', due(null), true);
  eq('10%, 299 s old', due({ five_pct: 10 }, 299), false);
  eq('10%, 300 s old', due({ five_pct: 10 }, 300), true);
  eq('50%, 119 s old', due({ five_pct: 50 }, 119), false);
  eq('50%, 120 s old', due({ five_pct: 50 }, 120), true);
  eq('80%, 59 s old', due({ five_pct: 80 }, 59), false);
  eq('80%, 60 s old', due({ five_pct: 80 }, 60), true);
  eq('weekly 90% tightens to the middle cadence', due({ five_pct: 10, week_pct: 90 }, 120), true);
  eq('a rolled 5h window makes the reading worthless', due({ five_pct: 10, five_reset: T - 120 }, 60), true);
  eq('a null-only reading is no reading', due({ five_pct: null, week_pct: null }, 60), true);
  eq('never twice within the fastest interval', due({ five_pct: 80 }, 600, { last_attempt: T - 30, last_ok: T - 30, fail_count: 0 }), false);
  eq('after a failure: waits out the back-off', due({ five_pct: 80 }, 900, { last_attempt: T - 299, last_ok: null, fail_count: 1 }), false);
  eq('after a failure: tries again', due({ five_pct: 80 }, 900, { last_attempt: T - 300, last_ok: null, fail_count: 1 }), true);
  eq('second failure doubles the wait', due({ five_pct: 80 }, 900, { last_attempt: T - 599, last_ok: null, fail_count: 2 }), false);

  console.log('poller (fake claude):');
  {
    const d = mkdir(); writeCfg(d);
    const r = runPoller(d, { FAKE_CLAUDE_FIVE: '88', FAKE_CLAUDE_WEEK: '21' });
    eq('exit 0', r.status, 0);
    const s = state(d) || {};
    eq('writes the reading the gate reads', [s.five_pct, s.week_pct], [88, 21]);
    truthy('stamped now', Math.abs((s.updated_at || 0) - nowS()) < 30);
    eq('marked as a poll reading', s.source, 'poll');
    eq('adds a history sample', history(d).map((h) => h.five_pct), [88]);
    eq('poll state ok', [(pollJ(d) || {}).fail_count, (pollJ(d) || {}).last_error], [0, null]);
    eq('lock released', fs.existsSync(lockFile(d)), false);
  }
  for (const [mode, re] of [['exit1', /exited 1/], ['garbage', /no JSON/], ['noshared', /5h/], ['seeded', /seeded/]]) {
    const d = mkdir(); writeCfg(d); writeState(d, { five_pct: 70, updated_at: nowS() - 900 });
    runPoller(d, { FAKE_CLAUDE_MODE: mode });
    eq(`${mode}: the previous reading is kept`, [(state(d) || {}).five_pct, history(d).length], [70, 0]);
    truthy(`${mode}: the failure is recorded`, (pollJ(d) || {}).fail_count === 1 && re.test((pollJ(d) || {}).last_error || ''));
    eq(`${mode}: lock released`, fs.existsSync(lockFile(d)), false);
  }
  {
    const d = mkdir(); writeCfg(d, { usage_poll: { enabled: true, timeout_sec: 1 } });
    const rec = path.join(d, 'rec.json');
    runPoller(d, { FAKE_CLAUDE_MODE: 'timeout', FAKE_CLAUDE_RECORD: rec });
    truthy('timeout: recorded', /timeout/.test((pollJ(d) || {}).last_error || ''));
    const pid = (readJ(rec) || {}).pid;
    const gone = await until(() => { try { process.kill(pid, 0); return false; } catch (e) { return e.code !== 'EPERM'; } }, 8000);
    truthy('timeout: the claude child is killed', pid && gone);
  }
  {
    const d = mkdir(); writeCfg(d, {});
    runPoller(d);
    eq('not opted in: does nothing', [state(d), pollJ(d)], [null, null]);
    const d2 = mkdir(); writeCfg(d2); fs.writeFileSync(path.join(d2, 'DISABLED'), '');
    runPoller(d2);
    eq('brink off: does nothing', [state(d2), pollJ(d2)], [null, null]);
  }

  console.log('gate wiring (brink.js):');
  {
    // The case this exists for: an app session, last reading hours old, budget nearly gone.
    const d = mkdir(); writeCfg(d); writeState(d, { five_pct: 12, five_reset: nowS() - 7200, updated_at: nowS() - 20000 });
    const env = { FAKE_CLAUDE_FIVE: '95', FAKE_CLAUDE_WEEK: '30' };
    eq('first call after a long silence is allowed', hook(d, 'pause', env).denied, false);
    truthy('and starts a background read', await until(() => (state(d) || {}).five_pct === 95));
    eq('the next call is paused', hook(d, 'pause', env).denied, true);
  }
  {
    const d = mkdir(); writeCfg(d);
    hook(d, 'pause');
    truthy('no state.json yet: the gate still starts a read', await until(() => (state(d) || {}).five_pct === 41));
  }
  {
    const d = mkdir(); writeCfg(d);
    hook(d, 'busy');
    truthy('a new prompt starts a read before the first tool call', await until(() => (state(d) || {}).five_pct === 41));
  }
  {
    // A subagent fan-out: many gate runs at once, one read.
    const d = mkdir(); writeCfg(d); writeState(d, { updated_at: nowS() - 20000 });
    const env = { ...process.env, BRINK_DIR: d, BRINK_NO_SCHEDULE: '1', CLAUDE_PROJECT_DIR: ROOT };
    await Promise.all(Array.from({ length: 6 }, () => new Promise((res) => {
      const c = spawn(process.execPath, [BRINK, 'claude', 'pause'], { env, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
      c.on('close', res); c.stdin.end(JSON.stringify({ session_id: SID, cwd: ROOT }));
    })));
    await until(() => history(d).length > 0);
    await sleep(1500);
    eq('six calls at once start one read', history(d).length, 1);
  }
  {
    const d = mkdir(); writeCfg(d); writeState(d, { updated_at: nowS() - 5 });
    hook(d, 'pause'); hook(d, 'warn'); hook(d, 'busy');
    await sleep(1500);
    eq('fresh statusline reading: no read is started', [pollJ(d), (state(d) || {}).five_pct], [null, 10]);
  }
  {
    const d = mkdir(); writeCfg(d, {}); writeState(d, { updated_at: nowS() - 20000 });
    hook(d, 'pause'); hook(d, 'busy');
    await sleep(1500);
    eq('not opted in: no read is started', pollJ(d), null);
    eq('not opted in: the stale warning is unchanged', staleFlags(d).length, 1);
  }
  {
    const d = mkdir(); writeCfg(d, { usage_poll: { enabled: true, timeout_sec: 4 } }); writeState(d, { updated_at: nowS() - 20000 });
    hook(d, 'pause', { FAKE_CLAUDE_MODE: 'timeout' });
    eq('a read in flight: no stale warning', staleFlags(d).length, 0);
    await until(() => (pollJ(d) || {}).fail_count === 1); // let the hung read end before the clean-up
  }
  {
    const d = mkdir(); writeCfg(d); writeState(d, { updated_at: nowS() - 20000 });
    up.writePollState(d, { last_attempt: nowS() - 20, last_ok: null, fail_count: 1, last_error: 'exited 1' });
    hook(d, 'pause');
    eq('reads are failing: the stale warning fires', staleFlags(d).length, 1);
  }

  console.log('doctor:');
  {
    const doctor = (d) => spawnSync(process.execPath, [CLI, 'doctor', '--no-toast'],
      { encoding: 'utf8', timeout: 90000, windowsHide: true, env: { ...process.env, BRINK_DIR: d } }).stdout || '';
    const old = nowS() - 20000;
    const d = mkdir(); writeCfg(d); writeState(d, { updated_at: old }); fs.utimesSync(path.join(d, 'state.json'), old, old);
    up.writePollState(d, { last_attempt: old, last_ok: old, fail_count: 0 });
    const a = doctor(d);
    truthy('an old reading is not a blind sensor when background reads work', !/Brink will NOT pause you/.test(a) && /ok +usage read/.test(a));
    up.writePollState(d, { last_attempt: old, last_ok: old, fail_count: 3, last_error: 'claude exited 1' });
    const b = doctor(d);
    truthy('failing background reads are reported as blind', /Brink will NOT pause you/.test(b) && /claude exited 1/.test(b));
  }

  await sleep(500);
  try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  console.log(fail ? '\nUSAGE-POLL TESTS FAILED' : '\nALL USAGE-POLL TESTS PASS');
  process.exit(fail);
})();
