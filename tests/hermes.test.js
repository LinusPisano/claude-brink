#!/usr/bin/env node
// Brink — Hermes Agent adapter tests (1.5.0): core/hermes.js, src/hermes-poll.js,
// adapters/hermes.js, the hermes branch of brink.js and the hermes CLI commands.
// Node-only, isolated temp dirs.
//
// SAFETY: the real hermes is NEVER spawned. BRINK_HERMES_EXE points every poller (also
// the detached ones the adapter starts from brink.js) at tests/fixtures/fake-hermes-usage.js,
// and it is set before anything else runs. BRINK_SILENT keeps notify.js quiet;
// BRINK_NO_SCHEDULE + BRINK_DETECT_OVERRIDE keep the (Claude-only) resume path from ever
// touching the real Task Scheduler or the process tree, should a regression reach it.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const FAKE = path.join(__dirname, 'fixtures', 'fake-hermes-usage.js');
const BRINK = path.join(__dirname, '..', 'src', 'brink.js');
const POLL = path.join(__dirname, '..', 'src', 'hermes-poll.js');
const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'brink-hermes-'));
process.env.BRINK_HERMES_EXE = FAKE;
process.env.BRINK_SILENT = '1';
delete process.env.HERMES_HOME;
delete process.env.BRINK_HERMES_NO_SPAWN;
for (const k of ['FAKE_HERMES_MODE', 'FAKE_HERMES_FIVE', 'FAKE_HERMES_WEEK', 'FAKE_HERMES_RECORD']) delete process.env[k];

const hc = require('../src/core/hermes');
const { pollOnce, hermesArgs, USAGE_ARGS } = require('../src/hermes-poll');
const adapter = require('../src/adapters/hermes');
const corePaths = require('../src/core/paths');

let fail = 0;
const ok = (m) => console.log('  ok:   ' + m);
const bad = (m) => { console.log('  FAIL: ' + m); fail = 1; };
const eq = (n, a, e) => (JSON.stringify(a) === JSON.stringify(e)
  ? ok(`${n} = ${JSON.stringify(e)}`)
  : bad(`${n} expected ${JSON.stringify(e)} got ${JSON.stringify(a)}`));
const truthy = (n, v) => (v ? ok(n) : bad(n + ' (was falsey)'));
const has = (n, s, sub) => (String(s).includes(sub) ? ok(`${n} contains "${sub}"`) : bad(`${n} missing "${sub}" in: ${String(s).slice(0, 300)}`));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowS = () => Math.floor(Date.now() / 1000);
const readJ = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
let dirN = 0;
const mkdir = () => { const d = path.join(ROOT, 'd' + (++dirN)); fs.mkdirSync(d, { recursive: true }); return d; };
const waitFor = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(100); } return !!fn(); };

// The exact document `hermes usage --json` printed on the author's machine (2026-12-01).
const REAL_DOC = JSON.stringify({
  provider: 'anthropic', source: 'oauth_usage_api', title: 'Account limits', plan: null,
  fetched_at: '2026-12-01T14:03:54.208283+00:00',
  windows: [
    { label: 'Current session', used_percent: 9.0, resets_at: '2026-12-01T17:19:59.826375+00:00', detail: null },
    { label: 'Current week', used_percent: 55.0, resets_at: '2026-12-06T05:59:59.826396+00:00', detail: null },
  ],
  details: [], unavailable_reason: null,
}, null, 2);
const doc = (patch) => { const o = JSON.parse(REAL_DOC); patch(o); return JSON.stringify(o); };

// Seed a valid state file for `dir` with the given numbers.
function seedState(dir, key, five, week, ageSec, extra) {
  const t = nowS() - (ageSec || 0);
  const rec = hc.stateRecord({ five_pct: five, week_pct: week, five_reset: nowS() + 3 * 3600, week_reset: nowS() + 4 * 86400, fetched_at: t }, key, t);
  hc.writeState(dir, key, { ...rec, ...(extra || {}) });
  return rec;
}
// Run brink.js as Hermes would: payload on stdin, capture stdout/exit.
function hook(dir, mode, payload, envExtra) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [BRINK, 'hermes', mode], {
    input: JSON.stringify(payload || {}), encoding: 'utf8', timeout: 20000,
    env: { ...process.env, BRINK_DIR: dir, BRINK_NO_SCHEDULE: '1', BRINK_DETECT_OVERRIDE: JSON.stringify({ SessionPid: 4242, Injectable: true, Terminal: 'WindowsTerminal' }), ...(envExtra || {}) },
  });
  return { stdout: r.stdout || '', stderr: r.stderr || '', code: r.status, ms: Date.now() - t0 };
}
const toolPayload = (sid, extra) => ({ hook_event_name: 'pre_tool_call', tool_name: 'terminal', tool_input: { command: 'git status' }, session_id: sid, cwd: ROOT.replace(/\\/g, '/'), profile: 'default', extra: { task_id: 't1', tool_call_id: 'c1' }, ...(extra || {}) });

async function main() {
  console.log('parseUsageDoc:');
  const g = hc.parseUsageDoc(REAL_DOC);
  eq('real doc -> five/week pct', [g.result.five_pct, g.result.week_pct], [9, 55]);
  eq('real doc -> five_reset', g.result.five_reset, Math.floor(Date.parse('2026-12-01T17:19:59.826375+00:00') / 1000));
  eq('real doc -> week_reset', g.result.week_reset, Math.floor(Date.parse('2026-12-06T05:59:59.826396+00:00') / 1000));
  eq('real doc -> fetched_at', g.result.fetched_at, Math.floor(Date.parse('2026-12-01T14:03:54.208283+00:00') / 1000));
  eq('real doc -> no error', g.error, null);
  const op = hc.parseUsageDoc(doc((o) => o.windows.push({ label: 'Opus week', used_percent: 99, resets_at: null, detail: null })));
  eq('Opus week row is ignored', [op.result.five_pct, op.result.week_pct], [9, 55]);
  const sn = hc.parseUsageDoc(doc((o) => o.windows.unshift({ label: 'Sonnet week', used_percent: 98, resets_at: null, detail: null })));
  eq('Sonnet week row is ignored', [sn.result.five_pct, sn.result.week_pct], [9, 55]);
  eq('unavailable_reason -> null', hc.parseUsageDoc(doc((o) => { o.windows = []; o.unavailable_reason = 'API key'; })).result, null);
  truthy('unavailable_reason -> error says why', /unavailable: API key/.test(hc.parseUsageDoc(doc((o) => { o.unavailable_reason = 'API key'; })).error));
  eq('unavailable_reason wins even with windows', hc.parseUsageDoc(doc((o) => { o.unavailable_reason = 'x'; })).result, null);
  eq('wrong provider -> null', hc.parseUsageDoc(doc((o) => { o.provider = 'openai-codex'; })).result, null);
  truthy('wrong provider -> error names it', /openai-codex/.test(hc.parseUsageDoc(doc((o) => { o.provider = 'openai-codex'; })).error));
  eq('missing provider -> null', hc.parseUsageDoc(doc((o) => { delete o.provider; })).result, null);
  eq('missing "Current week" -> null', hc.parseUsageDoc(doc((o) => { o.windows = o.windows.slice(0, 1); })).result, null);
  eq('missing "Current session" -> null', hc.parseUsageDoc(doc((o) => { o.windows = o.windows.slice(1); })).result, null);
  eq('Opus week alone -> null', hc.parseUsageDoc(doc((o) => { o.windows = [{ label: 'Opus week', used_percent: 50, resets_at: null }]; })).result, null);
  eq('non-numeric used_percent -> null', hc.parseUsageDoc(doc((o) => { o.windows[0].used_percent = '9'; })).result, null);
  eq('null used_percent -> null', hc.parseUsageDoc(doc((o) => { o.windows[1].used_percent = null; })).result, null);
  eq('label match is case/space tolerant', hc.parseUsageDoc(doc((o) => { o.windows[0].label = ' current SESSION '; })).result.five_pct, 9);
  eq('null resets_at kept as null', hc.parseUsageDoc(doc((o) => { o.windows[0].resets_at = null; })).result.five_reset, null);
  eq('warning line before the JSON tolerated', hc.parseUsageDoc('warning: x\n' + REAL_DOC).result.week_pct, 55);
  eq('garbage -> null', hc.parseUsageDoc('Traceback (most recent call last):\n oops').result, null);
  eq('empty -> null', hc.parseUsageDoc('').result, null);
  eq('JSON array -> null', hc.parseUsageDoc('[1,2]').result, null);
  eq('null input -> null', hc.parseUsageDoc(null).result, null);

  console.log('hermesCfg / profileKey:');
  eq('defaults', hc.hermesCfg({}), { refresh_sec: 60, timeout_sec: 30, lock_sec: 60 });
  eq('refresh_sec configurable', hc.hermesCfg({ hermes: { refresh_sec: 120 } }).refresh_sec, 120);
  eq('refresh_sec below 15 -> default', hc.hermesCfg({ hermes: { refresh_sec: 1 } }).refresh_sec, 60);
  eq('lock_sec raised to timeout+20', hc.hermesCfg({ hermes: { timeout_sec: 100, lock_sec: 30 } }).lock_sec, 120);
  eq('idempotent (merged cfg re-fed)', hc.hermesCfg({ hermes: hc.hermesCfg({ hermes: { refresh_sec: 90 } }) }), hc.hermesCfg({ hermes: { refresh_sec: 90 } }));
  eq('profileKey default for null', hc.profileKey(null), 'default');
  eq('profileKey default for empty', hc.profileKey('  '), 'default');
  eq('profileKey keeps a normal name', hc.profileKey('seqrus-cad'), 'seqrus-cad');
  eq('profileKey strips separators', hc.profileKey('a/b\\c'), 'a_b_c');
  eq('profileKey refuses dots-only', hc.profileKey('..'), 'default');
  truthy('state path stays inside the hermes dir', path.dirname(hc.statePath('/x', '../../evil')) === path.join('/x', 'hermes'));

  console.log('state file write/read:');
  const sd = mkdir();
  eq('missing state -> null', hc.readState(sd, 'default'), null);
  const rec = seedState(sd, 'default', 9, 55, 0);
  eq('record shape', Object.keys(rec), ['valid', 'provider', 'five_pct', 'week_pct', 'five_reset', 'week_reset', 'updated_at', 'fetched_at', 'profile', 'source']);
  const rs = hc.readState(sd, 'default');
  eq('roundtrip pct', [rs.five_pct, rs.week_pct], [9, 55]);
  eq('roundtrip updated_at', rs.updated_at, rec.updated_at);
  eq('profiles are separate files', hc.readState(sd, 'other'), null);
  hc.writeInvalidState(sd, 'default', 'provider x', nowS());
  eq('invalid marker -> null', hc.readState(sd, 'default'), null);
  fs.writeFileSync(hc.statePath(sd, 'default'), '{ not json');
  eq('corrupt -> null', hc.readState(sd, 'default'), null);
  const future = hc.stateRecord({ five_pct: 1, week_pct: 2, fetched_at: nowS() + 10000 }, 'default', nowS());
  eq('fetched_at far in the future -> updated_at = now', future.updated_at, nowS());
  truthy('no leftover tmp files', !fs.readdirSync(path.join(sd, 'hermes')).some((f) => /\.tmp\./.test(f)));

  console.log('pollDue:');
  const pd = mkdir();
  const C = hc.hermesCfg({});
  const t = nowS();
  eq('never polled -> due', hc.pollDue(pd, 'default', C, t), true);
  seedState(pd, 'default', 10, 10, 30);
  eq('reading 30 s old -> not due', hc.pollDue(pd, 'default', C, t), false);
  seedState(pd, 'default', 10, 10, 61);
  eq('reading 61 s old, never attempted -> due', hc.pollDue(pd, 'default', C, t), true);
  hc.writePollState(pd, 'default', { last_attempt: t - 20, last_ok: null, fail_count: 0 });
  eq('stale reading but attempt 20 s ago -> not due', hc.pollDue(pd, 'default', C, t), false);
  hc.writePollState(pd, 'default', { last_attempt: t - 100, last_ok: null, fail_count: 2 });
  eq('2 failures: backoff 120 s holds at 100 s', hc.pollDue(pd, 'default', C, t), false);
  hc.writePollState(pd, 'default', { last_attempt: t - 130, last_ok: null, fail_count: 2 });
  eq('2 failures: due after 130 s', hc.pollDue(pd, 'default', C, t), true);
  hc.writePollState(pd, 'default', { last_attempt: t - 1000, last_ok: null, fail_count: 30 });
  eq('backoff capped at 900 s', hc.pollDue(pd, 'default', C, t), true);
  hc.writePollState(pd, 'default', { last_attempt: t - 500, last_ok: null, fail_count: 0 });
  truthy('lock taken', hc.tryLock(pd, 'default', C, t, 'tok'));
  eq('lock held -> not due', hc.pollDue(pd, 'default', C, t), false);
  eq('second lock refused', hc.tryLock(pd, 'default', C, t, 'tok2'), false);
  eq('release with the wrong token refused', hc.releaseLock(pd, 'default', 'nope'), false);
  truthy('release with own token', hc.releaseLock(pd, 'default', 'tok'));
  fs.writeFileSync(hc.lockPath(pd, 'default'), '{}');
  const old = new Date(Date.now() - 600 * 1000); fs.utimesSync(hc.lockPath(pd, 'default'), old, old);
  truthy('stale lock is stolen', hc.tryLock(pd, 'default', C, nowS(), 'tok3'));
  hc.releaseLock(pd, 'default', 'tok3');

  console.log('maybeSpawnPoll (spawn seam):');
  const ms = mkdir();
  const calls = [];
  const fakeSpawn = (cmd, args, o) => { calls.push({ cmd, args, o }); return { on() {}, unref() {} }; };
  eq('due -> spawned', hc.maybeSpawnPoll(ms, 'prof1', C, { spawn: fakeSpawn }), true);
  eq('spawned node', calls[0].cmd, process.execPath);
  truthy('script is hermes-poll.js', /hermes-poll\.js$/.test(calls[0].args[0]));
  eq('args carry dir/profile/token', [calls[0].args[1], calls[0].args[2], calls[0].args[3], calls[0].args[4], calls[0].args[5], calls[0].args[6].length], ['--dir', ms, '--profile', 'prof1', '--lock-token', 16]);
  eq('detached + stdio ignore + hidden', [calls[0].o.detached, calls[0].o.stdio, calls[0].o.windowsHide], [true, 'ignore', true]);
  eq('spawner holds the lock for the child', hc.lockToken(ms, 'prof1'), calls[0].args[6]);
  eq('burst: second call does not spawn', hc.maybeSpawnPoll(ms, 'prof1', C, { spawn: fakeSpawn }), false);
  eq('another profile is independent', hc.maybeSpawnPoll(ms, 'prof2', C, { spawn: fakeSpawn }), true);
  const ms2 = mkdir();
  process.env.BRINK_HERMES_NO_SPAWN = '1';
  eq('BRINK_HERMES_NO_SPAWN=1 -> never spawns', hc.maybeSpawnPoll(ms2, 'default', C), false);
  delete process.env.BRINK_HERMES_NO_SPAWN;
  fs.writeFileSync(path.join(ms2, 'DISABLED'), '');
  eq('DISABLED hatch -> never spawns', hc.maybeSpawnPoll(ms2, 'default', C, { spawn: fakeSpawn }), false);

  console.log('hermes-poll (fake hermes):');
  eq('args: default profile', hermesArgs('default', {}), USAGE_ARGS);
  eq('args: named profile, no HERMES_HOME -> -p', hermesArgs('seqrus-cad', {}), ['-p', 'seqrus-cad', 'usage', '--json']);
  eq('args: HERMES_HOME set -> passed through, no -p', hermesArgs('seqrus-cad', { HERMES_HOME: 'C:/h' }), USAGE_ARGS);
  const pdir = mkdir();
  const recf = path.join(ROOT, 'rec.json');
  process.env.FAKE_HERMES_RECORD = recf;
  process.env.HERMES_HOME = path.join(ROOT, 'fake-hermes-home');
  let r = await pollOnce({ dir: pdir, profile: 'default', force: true });
  eq('ok poll', r.ok, true);
  const st1 = hc.readStateRaw(pdir, 'default');
  eq('state written: valid/provider', [st1.valid, st1.provider], [true, 'anthropic']);
  eq('state written: 9 / 55', [st1.five_pct, st1.week_pct], [9, 55]);
  truthy('state written: future resets', st1.five_reset > nowS() && st1.week_reset > st1.five_reset);
  truthy('state written: fetched_at ISO', typeof st1.fetched_at === 'string' && /T/.test(st1.fetched_at));
  const rc = readJ(recf);
  eq('hermes argv = usage --json', rc.argv, ['usage', '--json']);
  eq('HERMES_HOME passed through unchanged', rc.hermes_home, process.env.HERMES_HOME);
  truthy('ran in os.tmpdir()', fs.realpathSync(rc.cwd).toLowerCase() === fs.realpathSync(os.tmpdir()).toLowerCase());
  eq('poll state ok', [hc.readPollState(pdir, 'default').fail_count, typeof hc.readPollState(pdir, 'default').last_ok], [0, 'number']);
  eq('lock released', fs.existsSync(hc.lockPath(pdir, 'default')), false);
  const hist = adapter.readHistory('default', 80, { dir: pdir });
  eq('history sample written', [hist.length, hist[0].five_pct, hist[0].week_pct], [1, 9, 55]);
  eq('history t = updated_at', hist[0].t, st1.updated_at);
  eq("Claude's usage-history.jsonl untouched", fs.existsSync(path.join(pdir, 'usage-history.jsonl')), false);
  eq("Claude's state.json untouched", fs.existsSync(path.join(pdir, 'state.json')), false);
  delete process.env.HERMES_HOME;
  await pollOnce({ dir: pdir, profile: 'seqrus-cad', force: true });
  eq('named profile without HERMES_HOME -> -p <profile>', readJ(recf).argv, ['-p', 'seqrus-cad', 'usage', '--json']);
  truthy('named profile -> its own state file', hc.readState(pdir, 'seqrus-cad') !== null);
  delete process.env.FAKE_HERMES_RECORD;

  process.env.FAKE_HERMES_MODE = 'exit1';
  r = await pollOnce({ dir: pdir, profile: 'default', force: true });
  eq('exit 1 -> not ok', r.ok, false);
  truthy('exit 1 -> error says exited 1', /exited 1/.test(r.error));
  eq('exit 1 -> previous reading kept', hc.readState(pdir, 'default').week_pct, 55);
  eq('exit 1 -> fail_count 1', hc.readPollState(pdir, 'default').fail_count, 1);
  eq('exit 1 -> lock released', fs.existsSync(hc.lockPath(pdir, 'default')), false);
  for (const m of ['unavailable', 'wrongprovider', 'nolabels', 'opusonly', 'garbage']) {
    const dd = mkdir();
    seedState(dd, 'default', 50, 50, 600);
    process.env.FAKE_HERMES_MODE = m;
    const rr = await pollOnce({ dir: dd, profile: 'default', force: true });
    eq(`${m} -> not ok`, rr.ok, false);
    eq(`${m} -> state invalidated (no acting on the older number)`, hc.readState(dd, 'default'), null);
    eq(`${m} -> counted as a failure (backs off)`, hc.readPollState(dd, 'default').fail_count, 1);
  }
  process.env.FAKE_HERMES_MODE = 'noisy';
  r = await pollOnce({ dir: mkdir(), profile: 'default', force: true });
  eq('noisy stdout still parses', r.ok, true);
  const dd2 = mkdir();
  fs.writeFileSync(path.join(dd2, 'DISABLED'), '');
  process.env.FAKE_HERMES_MODE = 'ok';
  eq('DISABLED without --force -> no poll', (await pollOnce({ dir: dd2, profile: 'default' })).polled, false);
  eq('DISABLED with --force -> polls', (await pollOnce({ dir: dd2, profile: 'default', force: true })).ok, true);
  const ld = mkdir();
  hc.tryLock(ld, 'default', C, nowS(), 'held');
  eq('lock held by someone else -> no poll', (await pollOnce({ dir: ld, profile: 'default', force: true })).polled, false);
  eq('inherited lock token is used', (await pollOnce({ dir: ld, profile: 'default', force: true, lockToken: 'held' })).ok, true);
  eq('inherited lock released after the run', fs.existsSync(hc.lockPath(ld, 'default')), false);

  // Timeout: the child is killed (tree) and the run fails cleanly. timeout_sec floor is 5.
  const td = mkdir();
  fs.writeFileSync(path.join(td, 'config.json'), JSON.stringify({ hermes: { timeout_sec: 5 } }));
  process.env.FAKE_HERMES_MODE = 'timeout';
  process.env.FAKE_HERMES_RECORD = path.join(ROOT, 'rec-timeout.json');
  const t0 = Date.now();
  r = await pollOnce({ dir: td, profile: 'default', force: true });
  truthy('timeout -> error says timeout', /timeout after 5s/.test(r.error || ''));
  truthy('timeout honoured (< 12 s)', Date.now() - t0 < 12000);
  const tpid = (readJ(process.env.FAKE_HERMES_RECORD) || {}).pid;
  await sleep(300);
  truthy('timed-out hermes child was killed', tpid && !alive(tpid));
  delete process.env.FAKE_HERMES_RECORD;
  process.env.FAKE_HERMES_MODE = 'ok';

  console.log('hermes-poll.js as a detached process:');
  const dp = mkdir();
  const sp = spawnSync(process.execPath, [POLL, '--dir', dp, '--profile', 'p9', '--force'], { encoding: 'utf8', timeout: 20000, env: { ...process.env, FAKE_HERMES_FIVE: '42' } });
  eq('exit 0', sp.status, 0);
  eq('empty stdout', sp.stdout, '');
  eq('wrote state-p9.json', hc.readState(dp, 'p9').five_pct, 42);

  console.log('adapter.readUsage:');
  const ad = mkdir();
  const aCalls = [];
  const aSpawn = (cmd, args, o) => { aCalls.push(args); return { on() {}, unref() {} }; };
  eq('no state -> null (never act blind)', adapter.readUsage({ profile: 'default' }, { dir: ad, spawn: aSpawn }), null);
  eq('no state -> refresh started', aCalls.length, 1);
  hc.releaseLock(ad, 'default'); hc.writePollState(ad, 'default', { last_attempt: nowS() - 600, fail_count: 0 });
  seedState(ad, 'default', 70, 40, 90);
  const u = adapter.readUsage({ profile: 'default', session_id: 's-1', cwd: '/c/x' }, { dir: ad, spawn: aSpawn });
  eq('stale state -> cached value returned now', [u.provider, u.five_pct, u.week_pct], ['hermes', 70, 40]);
  eq('stale state -> refresh started (detached)', aCalls.length, 2);
  eq('session_id/cwd from the payload', [u.session_id, u.cwd], ['s-1', '/c/x']);
  hc.releaseLock(ad, 'default');
  seedState(ad, 'default', 71, 41, 5);
  eq('fresh state -> value', adapter.readUsage('default', { dir: ad, spawn: aSpawn }).five_pct, 71);
  eq('fresh state -> no refresh', aCalls.length, 2);
  eq('profile from the payload selects the file', adapter.readUsage({ profile: 'nope' }, { dir: ad, spawn: () => ({ on() {}, unref() {} }) }), null);
  const dn = adapter.denyOutput('stop now');
  eq('deny: exit code 0', dn.exitCode, 0);
  eq('deny: Hermes-canonical block JSON', JSON.parse(dn.stdout), { action: 'block', message: 'stop now' });
  eq('deny: nothing on stderr', dn.stderr, undefined);

  console.log('pauseReason:');
  const pr = adapter.pauseReason({ pct: 95.4, window: '5h', resetText: '17:20', file: 'C:/b/HANDOFF.md', sid: 'sess-9' });
  has('reason', pr, '95% of its 5-hour window');
  has('reason', pr, 'resets at 17:20');
  has('reason', pr, 'did NOT run');
  has('reason', pr, 'Stop starting new work');
  has('reason', pr, 'summarise for the user where the task stands');
  has('reason', pr, '`brink release sess-9`');
  has('reason', pr, '`brink off`');
  has('reason', pr, 'C:/b/HANDOFF.md');
  truthy('reason never promises an auto-resume', !/scheduled an auto-resume/.test(pr) && /does not resume Hermes sessions automatically/.test(pr));
  has('weekly reason', adapter.pauseReason({ pct: 96, window: 'weekly', resetText: 'Dec 6, 06:59', file: '', sid: 's' }), '7-day window');
  has('no-handoff reason', adapter.pauseReason({ pct: 96, window: 'weekly', file: '', sid: 's' }), 'could NOT be written');
  has('projected reason', adapter.pauseReason({ pct: 85, window: '5h', file: 'f', sid: 's', projected: { rate_per_min: 3, threshold: 93, lookahead_min: 10 } }), 'pre-emptive');

  console.log('brink.js hermes (end to end):');
  const e = mkdir();
  const cfgPause = (dir, pause) => fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    thresholds: { five_hour: { pause }, seven_day: { pause: 95 } },
    resume: { enabled: true, in_place: true }, watchdog: { mode: 'auto' },
  }));
  cfgPause(e, 93);
  seedState(e, 'default', 9, 55, 5);
  let h = hook(e, 'pause', toolPayload('sess-a'));
  eq('below threshold: allow (empty stdout)', h.stdout, '');
  eq('below threshold: exit 0', h.code, 0);
  cfgPause(e, 5);
  // A turn first, so the handoff has the user's message.
  h = hook(e, 'turn', { hook_event_name: 'pre_llm_call', tool_name: null, tool_input: null, session_id: 'sess-a', cwd: ROOT, profile: 'default', extra: { user_message: 'Refactor the parser please', conversation_history: [] } });
  eq('turn: exit 0', h.code, 0);
  eq('turn: empty stdout', h.stdout, '');
  eq('turn: user message remembered', hc.readTurn(e, 'sess-a'), 'Refactor the parser please');
  h = hook(e, 'pause', toolPayload('sess-a'));
  eq('forced pause: exit 0', h.code, 0);
  let blk = null; try { blk = JSON.parse(h.stdout); } catch {}
  eq('forced pause: block JSON keys', blk && Object.keys(blk), ['action', 'message']);
  eq('forced pause: action block', blk && blk.action, 'block');
  has('forced pause message', blk && blk.message, '9% of its 5-hour window');
  has('forced pause message', blk && blk.message, '`brink release sess-a`');
  const hp = corePaths.handoffPath(e, ROOT.replace(/\\/g, '/'), 'sess-a');
  truthy('HANDOFF.md written in the session dir', fs.existsSync(hp));
  const ho = fs.existsSync(hp) ? fs.readFileSync(hp, 'utf8') : '';
  has('handoff', ho, 'Refactor the parser please');
  has('handoff', ho, 'terminal (blocked by Brink) -> git status');
  has('forced pause message', blk && blk.message, hp);
  const sdirE = path.dirname(hp);
  eq('no resume-ctx.json (in-place resume skipped)', fs.existsSync(path.join(sdirE, 'resume-ctx.json')), false);
  eq('no armed_/busy_/fableswitch files', fs.readdirSync(e).filter((f) => /^(armed|busy|fableswitch|chain)_/.test(f)), []);
  eq('notified once (hermes flag)', fs.readdirSync(e).filter((f) => /^notified_hermes_five_hour_pause_/.test(f)).length, 1);
  truthy('hot path fast with a warm cache (< 3 s even under test load)', h.ms < 3000);

  // Safe brink CLI slice through the paused gate, via Hermes' `terminal` tool.
  h = hook(e, 'pause', toolPayload('sess-a', { tool_input: { command: 'brink doctor' } }));
  eq('paused: terminal `brink doctor` allowed', h.stdout, '');
  h = hook(e, 'pause', toolPayload('sess-a', { tool_input: { command: 'brink --help' } }));
  eq('paused: terminal `brink --help` allowed', h.stdout, '');
  h = hook(e, 'pause', toolPayload('sess-a', { tool_input: { command: 'brink release sess-a' } }));
  has('paused: terminal `brink release` still blocked', h.stdout, '"action":"block"');
  h = hook(e, 'pause', toolPayload('sess-a', { tool_input: { command: 'brink doctor; rm -rf /' } }));
  has('paused: chained command blocked', h.stdout, '"action":"block"');
  h = hook(e, 'pause', toolPayload('sess-a', { tool_name: 'execute_code', tool_input: { code: 'brink doctor' } }));
  has('paused: execute_code is not a shell tool', h.stdout, '"action":"block"');
  h = hook(e, 'pause', toolPayload('sess-a', { tool_name: 'write_file', tool_input: { path: 'x.txt' } }));
  has('paused: write_file blocked', h.stdout, '"action":"block"');

  // Per-session release hatch with a Hermes session id.
  fs.writeFileSync(path.join(e, 'released_' + corePaths.sanitizeSid('sess-a')), '');
  h = hook(e, 'pause', toolPayload('sess-a'));
  eq('released session: allowed', h.stdout, '');
  h = hook(e, 'pause', toolPayload('sess-b'));
  has('other session: still blocked', h.stdout, '"action":"block"');
  const cli = spawnSync(process.execPath, [CLI, 'release', '20261201_150524_4f6f6c'], { encoding: 'utf8', env: { ...process.env, BRINK_DIR: e } });
  eq('`brink release <hermes sid>` exit 0', cli.status, 0);
  h = hook(e, 'pause', toolPayload('20261201_150524_4f6f6c'));
  eq('released via CLI: allowed', h.stdout, '');

  // Kill switch.
  fs.writeFileSync(path.join(e, 'DISABLED'), '');
  h = hook(e, 'pause', toolPayload('sess-b'));
  eq('DISABLED: allowed', h.stdout, '');
  fs.unlinkSync(path.join(e, 'DISABLED'));

  // Claude-only modes are no-ops for hermes (watchdog on in this config).
  for (const m of ['busy', 'idle', 'end', 'stopfail']) {
    h = hook(e, m, toolPayload('sess-z'));
    eq(`${m}: exit 0 + empty stdout`, [h.code, h.stdout], [0, '']);
  }
  eq('no busy marker written', fs.readdirSync(e).filter((f) => /^busy_/.test(f)), []);

  // Warn mode.
  const w = mkdir();
  seedState(w, 'default', 80, 20, 5);
  h = hook(w, 'warn', { ...toolPayload('sess-w'), hook_event_name: 'post_tool_call' });
  eq('warn: exit 0 + empty stdout', [h.code, h.stdout], [0, '']);
  eq('warn: debounce flag', fs.readdirSync(w).filter((f) => /^notified_hermes_five_hour_warn_75_/.test(f)).length, 1);

  // Invalid / missing readings never block.
  const iv = mkdir();
  cfgPause(iv, 5);
  hc.writeInvalidState(iv, 'default', 'provider openai-codex', nowS());
  hc.writePollState(iv, 'default', { last_attempt: nowS(), fail_count: 1 });
  h = hook(iv, 'pause', toolPayload('sess-i'));
  eq('invalid reading: allowed', h.stdout, '');
  h = hook(mkdir(), 'pause', toolPayload('sess-i'), { BRINK_HERMES_NO_SPAWN: '1' });
  eq('no reading at all: allowed', h.stdout, '');
  h = hook(iv, 'pause', 'not json');
  eq('malformed payload: allowed, exit 0', [h.stdout, h.code], ['', 0]);

  // Rolled window (reset in the past) is dropped, like Claude's.
  const rw = mkdir();
  cfgPause(rw, 93);
  const rr0 = seedState(rw, 'default', 99, 20, 5);
  hc.writeState(rw, 'default', { ...rr0, five_reset: nowS() - 600 });
  h = hook(rw, 'pause', toolPayload('sess-r'));
  eq('rolled 5h window: allowed', h.stdout, '');

  // Burn-rate projection from the hermes-specific history.
  const pj = mkdir();
  cfgPause(pj, 93);
  const pr0 = seedState(pj, 'default', 85, 20, 0);
  const histP = path.join(pj, 'hermes', hc.historyFile('default'));
  const row = (dt, pct) => JSON.stringify({ t: pr0.updated_at - dt, five_pct: pct, week_pct: 20, five_reset: pr0.five_reset, week_reset: pr0.week_reset, sid: '', model: '' });
  fs.writeFileSync(histP, [row(300, 70), row(150, 78), row(0, 85)].join('\n') + '\n');
  h = hook(pj, 'pause', toolPayload('sess-p'));
  has('projection: pre-emptive block', h.stdout, 'pre-emptive');
  eq("projection: Claude's history not created", fs.existsSync(path.join(pj, 'usage-history.jsonl')), false);

  // Refresh-when-stale, for real: no state yet -> the hook returns at once (allow) and a
  // detached poller (the fake hermes) writes the reading shortly after.
  const rf = mkdir();
  h = hook(rf, 'pause', toolPayload('sess-f'), { FAKE_HERMES_FIVE: '33' });
  eq('cold cache: allowed immediately', h.stdout, '');
  truthy('cold cache: detached poller wrote the state', await waitFor(() => hc.readState(rf, 'default') !== null, 10000));
  eq('cold cache: reading from the fake hermes', (hc.readState(rf, 'default') || {}).five_pct, 33);
  truthy('cold cache: lock released by the poller', await waitFor(() => !fs.existsSync(hc.lockPath(rf, 'default')), 5000));
  const tf = mkdir();
  h = hook(tf, 'turn', { hook_event_name: 'pre_llm_call', session_id: 's', profile: 'p2', extra: {} }, { FAKE_HERMES_FIVE: '44' });
  eq('turn: exit 0 + empty stdout', [h.code, h.stdout], [0, '']);
  truthy('turn: kicked a refresh for its profile', await waitFor(() => hc.readState(tf, 'p2') !== null, 10000));
  const tdz = mkdir();
  fs.writeFileSync(path.join(tdz, 'DISABLED'), '');
  h = hook(tdz, 'turn', { session_id: 's', profile: 'default', extra: { user_message: 'x' } });
  await sleep(1500);
  eq('turn while DISABLED: nothing written', fs.existsSync(path.join(tdz, 'hermes')), false);

  console.log('Claude adapter unaffected:');
  const cd = mkdir();
  fs.writeFileSync(path.join(cd, 'state.json'), JSON.stringify({ five_pct: 99, week_pct: 10, five_reset: nowS() + 3600, week_reset: nowS() + 400000, session_id: 'c1', cwd: '/p' }));
  seedState(cd, 'default', 1, 1, 0); // a Hermes reading next to it must not matter
  const cr = spawnSync(process.execPath, [BRINK, 'claude', 'pause'], { input: JSON.stringify({ session_id: 'c1', tool_name: 'terminal', tool_input: { command: 'brink doctor' } }), encoding: 'utf8', env: { ...process.env, BRINK_DIR: cd, BRINK_NO_SCHEDULE: '1' } });
  has('claude: still denies (permissionDecision)', cr.stdout, '"permissionDecision":"deny"');
  truthy('claude: `terminal` is not a Claude shell tool', /permissionDecision/.test(cr.stdout));
  const cr2 = spawnSync(process.execPath, [BRINK, 'claude', 'pause'], { input: JSON.stringify({ session_id: 'c1', tool_name: 'Bash', tool_input: { command: 'brink doctor' } }), encoding: 'utf8', env: { ...process.env, BRINK_DIR: cd, BRINK_NO_SCHEDULE: '1' } });
  eq('claude: Bash `brink doctor` still allowed', cr2.stdout, '');
  const claudeA = require('../src/adapters/claude');
  eq('claude readUsage reads state.json only', claudeA.readUsage(cd).five_pct, 99);
  const cr3 = spawnSync(process.execPath, [BRINK, 'claude', 'turn'], { input: '{}', encoding: 'utf8', env: { ...process.env, BRINK_DIR: mkdir() } });
  eq('claude: unknown mode still a silent exit 0', [cr3.status, cr3.stdout], [0, '']);

  console.log('CLI:');
  const hk = spawnSync(process.execPath, [CLI, 'hermes-hooks'], { encoding: 'utf8' });
  eq('hermes-hooks exit 0', hk.status, 0);
  const absBrink = BRINK.replace(/\\/g, '/');
  has('hermes-hooks', hk.stdout, `pre_tool_call:\n    - command: 'node ${absBrink} hermes pause'\n      timeout: 10`);
  has('hermes-hooks', hk.stdout, `post_tool_call:\n    - command: 'node ${absBrink} hermes warn'`);
  has('hermes-hooks', hk.stdout, `pre_llm_call:\n    - command: 'node ${absBrink} hermes turn'`);
  has('hermes-hooks', hk.stdout, 'accept-hooks');
  truthy('hermes-hooks: no matcher line', !/matcher/.test(hk.stdout.split('hooks:\n')[1] || ''));
  const hy = spawnSync(process.execPath, [CLI, 'hermes-hooks', '--yaml'], { encoding: 'utf8' });
  truthy('hermes-hooks --yaml starts with hooks:', /^hooks:\n/.test(hy.stdout));
  const hpd = mkdir();
  const hpr = spawnSync(process.execPath, [CLI, 'hermes-poll'], { encoding: 'utf8', timeout: 20000, env: { ...process.env, BRINK_DIR: hpd, FAKE_HERMES_WEEK: '61' } });
  eq('hermes-poll exit 0', hpr.status, 0);
  has('hermes-poll', hpr.stdout, '"week_pct": 61');
  has('hermes-poll', hpr.stdout, '[profile default] - ok');
  const hpf = spawnSync(process.execPath, [CLI, 'hermes-poll', '--profile', 'x'], { encoding: 'utf8', timeout: 20000, env: { ...process.env, BRINK_DIR: hpd, FAKE_HERMES_MODE: 'exit1' } });
  eq('hermes-poll failure exit 1', hpf.status, 1);
  has('hermes-poll failure', hpf.stdout, 'FAILED');
  const hl = spawnSync(process.execPath, [CLI, 'help'], { encoding: 'utf8' });
  has('help', hl.stdout, 'brink hermes-hooks');

  fs.rmSync(ROOT, { recursive: true, force: true });
  console.log('');
  if (fail) { console.log('SOME FAILED'); process.exit(1); } else { console.log('ALL PASS'); }
}

main().catch((e) => { console.log('  FAIL: test crashed: ' + (e && e.stack ? e.stack : e)); process.exit(1); });
