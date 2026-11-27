#!/usr/bin/env node
// Brink — Fable weekly-limit sensor tests (v1.4, agent A): core/fable.js, fable-poll.js
// and the sensor-record.js hook. Node-only, isolated temp dirs.
//
// SAFETY: a real claude is NEVER spawned. BRINK_FABLE_CLAUDE points every poller (also
// the detached ones the sensor starts) at tests/fixtures/fake-claude-usage.js, and
// BRINK_CLAUDE_JSON points the cache reader at a path that does not exist, so the real
// ~/.claude.json is never read either. Both are set before anything else runs.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { spawnSync } = require('child_process');

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude-usage.js');
const SAMPLE = path.join(__dirname, 'fixtures', 'usage-stream.jsonl');
const POLL = path.join(__dirname, '..', 'src', 'fable-poll.js');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'brink-fable-'));
process.env.BRINK_FABLE_CLAUDE = FAKE;
process.env.BRINK_CLAUDE_JSON = path.join(ROOT, 'no-such-claude.json');
delete process.env.BRINK_FABLE_NO_SPAWN;
delete process.env.FAKE_CLAUDE_MODE;
delete process.env.FAKE_CLAUDE_PCT;
delete process.env.FAKE_CLAUDE_RECORD;

const fable = require('../src/core/fable');
const { recordUsage } = require('../src/core/sensor-record');
const { USAGE_ARGS } = require('../src/fable-poll');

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
const writeCfg = (dir, f) => fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ fable: f }));
const fableRow = (pct, iso, name = 'Fable') => ({ kind: 'weekly_scoped', group: 'weekly', percent: pct, resets_at: iso, scope: { model: { display_name: name } } });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const realp = (p) => { try { return fs.realpathSync.native(p).toLowerCase(); } catch { return String(p).toLowerCase(); } };

async function main() {
  const D = fable.fableCfg({});

  console.log('fableCfg:');
  eq('defaults: enabled', D.enabled, false);
  eq('defaults: warn', D.warn, [90, 95]);
  eq('defaults: pause', D.pause, 99);
  eq('defaults: max_age_sec', D.max_age_sec, 900);
  eq('defaults: poll', D.poll, { enabled: true, slow_sec: 600, mid_sec: 120, fast_sec: 60, mid_from: 80, fast_from: 95, backoff_sec: 300, timeout_sec: 45, lock_sec: 90 });
  eq('defaults: switch.model/effort/ultracode', [D.switch.model, D.switch.effort, D.switch.ultracode], ['opus', 'xhigh', true]);
  eq('defaults: switch.idle_wait_sec/step_delay_ms', [D.switch.idle_wait_sec, D.switch.step_delay_ms], [600, 2500]);
  truthy('defaults: continue_prompt passes the guard', fable.continuePromptOk(D.switch.continue_prompt));
  truthy('FABLE_DEFAULTS is frozen', Object.isFrozen(fable.FABLE_DEFAULTS) && Object.isFrozen(fable.FABLE_DEFAULTS.switch));
  eq('fableCfg(null) = defaults', fable.fableCfg(null), D);
  const part = fable.fableCfg({ fable: { enabled: true, poll: { fast_sec: 90 }, switch: { effort: 'max' } } });
  eq('partial: enabled', part.enabled, true);
  eq('partial: poll.fast_sec overridden', part.poll.fast_sec, 90);
  eq('partial: poll.slow_sec kept', part.poll.slow_sec, 600);
  eq('partial: switch.effort overridden', part.switch.effort, 'max');
  eq('partial: switch.model kept', part.switch.model, 'opus');
  eq('enabled must be literal true', fable.fableCfg({ fable: { enabled: 'yes' } }).enabled, false);
  eq('invalid model -> default', fable.fableCfg({ fable: { switch: { model: 'gpt-5' } } }).switch.model, 'opus');
  eq('model normalized (case/space)', fable.fableCfg({ fable: { switch: { model: ' Claude-Opus-5-5 ' } } }).switch.model, 'claude-opus-5-5');
  eq('invalid effort -> default', fable.fableCfg({ fable: { switch: { effort: 'ultra' } } }).switch.effort, 'xhigh');
  eq('slash prompt -> default', fable.fableCfg({ fable: { switch: { continue_prompt: '/model sonnet' } } }).switch.continue_prompt, D.switch.continue_prompt);
  eq('bang prompt -> default', fable.fableCfg({ fable: { switch: { continue_prompt: '!rm -rf' } } }).switch.continue_prompt, D.switch.continue_prompt);
  eq('multi-line prompt -> default', fable.fableCfg({ fable: { switch: { continue_prompt: 'a\nb' } } }).switch.continue_prompt, D.switch.continue_prompt);
  eq('prompt trimmed', fable.fableCfg({ fable: { switch: { continue_prompt: '  keep going  ' } } }).switch.continue_prompt, 'keep going');
  eq('non-bool switch.ultracode -> default', fable.fableCfg({ fable: { switch: { ultracode: 'no' } } }).switch.ultracode, true);
  eq('switch.ultracode false kept', fable.fableCfg({ fable: { switch: { ultracode: false } } }).switch.ultracode, false);
  eq('fast_sec under 60 -> default', fable.fableCfg({ fable: { poll: { fast_sec: 5 } } }).poll.fast_sec, 60);
  eq('backoff_sec under 300 -> default', fable.fableCfg({ fable: { poll: { backoff_sec: 30 } } }).poll.backoff_sec, 300);
  eq('lock_sec raised to timeout+20', fable.fableCfg({ fable: { poll: { timeout_sec: 100, lock_sec: 90 } } }).poll.lock_sec, 120);
  eq('bad warn -> default', fable.fableCfg({ fable: { warn: ['x'] } }).warn, [90, 95]);
  eq('warn sorted', fable.fableCfg({ fable: { warn: [97, 85] } }).warn, [85, 97]);
  eq('pause out of range -> default', fable.fableCfg({ fable: { pause: 150 } }).pause, 99);
  const merged = fable.fableCfg({ fable: { enabled: true, pause: 98, poll: { mid_from: 70 } } });
  eq('idempotent (merged cfg re-fed)', fable.fableCfg({ fable: merged }), merged);

  console.log('isFableModel:');
  eq('id claude-fable-5-2', fable.isFableModel('claude-fable-5-2'), true);
  eq('display "Fable 5.2"', fable.isFableModel('Fable 5.2'), true);
  eq('opus id', fable.isFableModel('claude-opus-5-5'), false);
  eq('null', fable.isFableModel(null), false);
  eq('empty', fable.isFableModel(''), false);
  eq('model object {id, display_name}', fable.isFableModel({ id: 'x', display_name: 'Fable' }), true);

  console.log('parseUsageOutput:');
  const sample = fs.readFileSync(SAMPLE, 'utf8');
  const expReset = Math.floor(Date.parse('2026-12-02T08:00:00.000Z') / 1000);
  eq('realistic stream-json sample', fable.parseUsageOutput(sample), { pct: 97, resets_at: expReset });
  eq('CRLF line endings', fable.parseUsageOutput(sample.replace(/\n/g, '\r\n')), { pct: 97, resets_at: expReset });
  eq('noise lines around it', fable.parseUsageOutput('warning: something\n' + sample + '\n{broken json'), { pct: 97, resets_at: expReset });
  eq('garbage', fable.parseUsageOutput('hello\nworld\n<html>'), null);
  eq('empty string', fable.parseUsageOutput(''), null);
  eq('null', fable.parseUsageOutput(null), null);
  eq('result line only', fable.parseUsageOutput('{"type":"result","subtype":"success","num_turns":0}'), null);
  const noFable = sample.split('\n').filter(Boolean).map((l) => {
    const o = JSON.parse(l);
    if (o.usage_report) o.usage_report.rate_limits.limits = o.usage_report.rate_limits.limits.filter((e) => e.kind !== 'weekly_scoped');
    return JSON.stringify(o);
  }).join('\n');
  eq('no Fable row', fable.parseUsageOutput(noFable), null);
  eq('detailed: no Fable row error', /no Fable/i.test(fable.parseUsageDetailed(noFable).error), true);
  eq('detailed: garbage error', /no JSON/i.test(fable.parseUsageDetailed('nope').error), true);
  const decoy = JSON.stringify({ usage_report: { rate_limits: { limits: [
    fableRow(12, '2026-12-02T08:00:00Z', 'Sonnet'), fableRow(33, null, 'Fablesque'), fableRow(55, null), { kind: 'weekly_all', percent: 99 },
  ] } } });
  eq('picks the Fable scoped row among decoys', fable.parseUsageOutput(decoy), { pct: 55, resets_at: null });
  eq('tolerant: limits nested elsewhere', fable.parseUsageOutput(JSON.stringify({ a: { b: [{ limits: [fableRow(80.4, '2026-12-02T08:00:00Z')] }] } })), { pct: 80, resets_at: expReset });
  eq('seeded report refused', fable.parseUsageOutput(JSON.stringify({ usage_report: { status: 'seeded', rate_limits: { limits: [fableRow(90, null)] } } })), null);
  eq('percent clamped', fable.parseUsageOutput(JSON.stringify({ limits: [fableRow(140, null)] })).pct, 100);

  console.log('parseCachedUsage:');
  const now0 = nowS();
  const iso3d = new Date((now0 + 3 * 86400) * 1000).toISOString();
  const cacheObj = (ageSec, rows) => ({ fetchedAtMs: (now0 - ageSec) * 1000, accountUuid: 'acct-1', utilization: { five_hour: { utilization: 10 }, limits: rows } });
  eq('fresh cache', fable.parseCachedUsage(cacheObj(120, [fableRow(88, iso3d)]), now0), { pct: 88, resets_at: now0 + 3 * 86400, fetched_at: now0 - 120 });
  eq('older than 3600 s -> null', fable.parseCachedUsage(cacheObj(4000, [fableRow(88, iso3d)]), now0), null);
  eq('exactly 3600 s still ok', fable.parseCachedUsage(cacheObj(3600, [fableRow(88, iso3d)]), now0) !== null, true);
  eq('missing fetchedAtMs -> null', fable.parseCachedUsage({ utilization: { limits: [fableRow(88, iso3d)] } }, now0), null);
  eq('no Fable row -> null', fable.parseCachedUsage(cacheObj(10, [{ kind: 'weekly_all', percent: 50 }]), now0), null);
  eq('garbage -> null', fable.parseCachedUsage('x', now0), null);

  console.log('readFable / writeFable / readFreshFable:');
  const fd = mkdir();
  eq('empty dir -> null', fable.readFreshFable(fd, D, now0, { noCache: true }), null);
  eq('readFable empty -> null', fable.readFable(fd), null);
  truthy('writeFable ok', fable.writeFable(fd, { pct: 93.4, resets_at: now0 + 86400, fetched_at: now0 - 60, source: 'poll' }));
  eq('readFable normalized', fable.readFable(fd), { pct: 93, resets_at: now0 + 86400, fetched_at: now0 - 60, source: 'poll' });
  eq('fresh fable.json', fable.readFreshFable(fd, D, now0, { noCache: true }), { pct: 93, resets_at: now0 + 86400, fetched_at: now0 - 60, source: 'poll' });
  eq('older than max_age_sec -> null', fable.readFreshFable(fd, D, now0 + 901, { noCache: true }), null);
  eq('custom max_age_sec honored', fable.readFreshFable(fd, fable.fableCfg({ fable: { max_age_sec: 3600 } }), now0 + 1000, { noCache: true }).pct, 93);
  eq('whole config accepted as cfg too', fable.readFreshFable(fd, { fable: { max_age_sec: 3600 } }, now0 + 1000, { noCache: true }).pct, 93);
  eq('writeFable rejects no pct', fable.writeFable(fd, { resets_at: 1 }), false);
  const rolled = mkdir();
  fable.writeFable(rolled, { pct: 99, resets_at: now0 - 3600, fetched_at: now0 - 30, source: 'poll' });
  eq('rolled window -> null', fable.readFreshFable(rolled, D, now0, { noCache: true }), null);
  // A ~/.claude.json stand-in: other keys (incl. a string full of braces and the key's
  // own name) must not confuse the extraction, and only that key is used.
  const cj = path.join(ROOT, 'claude.json');
  const writeCj = (ageSec, pct) => fs.writeFileSync(cj, JSON.stringify({
    numStartups: 12,
    note: 'tricky } { ] [ "cachedUsageUtilization": {"fetchedAtMs": 1} string',
    oauthAccount: { accountUuid: 'acct-1', emailAddress: 'someone@example.com' },
    projects: { 'C:/x': { allowedTools: [], history: [{ display: '{{' }] } },
    cachedUsageUtilization: cacheObj(ageSec, [{ kind: 'session', percent: 3 }, fableRow(pct, iso3d)]),
    tail: [1, 2, 3],
  }, null, 2));
  writeCj(30, 96);
  eq('extractCachedUsage pulls the right object', fable.extractCachedUsage(fs.readFileSync(cj, 'utf8')).fetchedAtMs, (now0 - 30) * 1000);
  eq('cache newer than fable.json wins', fable.readFreshFable(fd, D, now0, { claudeJsonPath: cj }), { pct: 96, resets_at: now0 + 3 * 86400, fetched_at: now0 - 30, source: 'cache' });
  eq('noCache ignores the cache', fable.readFreshFable(fd, D, now0, { claudeJsonPath: cj, noCache: true }).source, 'poll');
  writeCj(600, 96);
  eq('fable.json newer than cache wins', fable.readFreshFable(fd, D, now0, { claudeJsonPath: cj }).source, 'poll');
  eq('cache alone (empty brink dir)', fable.readFreshFable(mkdir(), D, now0, { claudeJsonPath: cj }).pct, 96);
  writeCj(5000, 96);
  eq('cache older than an hour ignored', fable.readFreshFable(mkdir(), D, now0, { claudeJsonPath: cj }), null);
  writeCj(30, 91);
  const savedCj = process.env.BRINK_CLAUDE_JSON;
  process.env.BRINK_CLAUDE_JSON = cj;
  eq('env seam BRINK_CLAUDE_JSON', fable.readFreshFable(mkdir(), D, now0).pct, 91);
  process.env.BRINK_CLAUDE_JSON = savedCj;
  eq('missing claude json -> null', fable.readFreshFable(mkdir(), D, now0), null);
  fs.writeFileSync(cj, '{ not json');
  eq('corrupt claude json -> null', fable.readFreshFable(mkdir(), D, now0, { claudeJsonPath: cj }), null);

  console.log('pollInterval:');
  eq('null pct -> slow', fable.pollInterval(null, D), 600);
  eq('50 -> slow', fable.pollInterval(50, D), 600);
  eq('79 -> slow', fable.pollInterval(79, D), 600);
  eq('80 -> mid', fable.pollInterval(80, D), 120);
  eq('94 -> mid', fable.pollInterval(94, D), 120);
  eq('95 -> fast', fable.pollInterval(95, D), 60);
  eq('99 -> fast', fable.pollInterval(99, D), 60);
  eq('custom mid_from 50', fable.pollInterval(60, fable.fableCfg({ fable: { poll: { mid_from: 50 } } })), 120);
  eq('undefined cfg -> defaults', fable.pollInterval(96), 60);

  console.log('pollDue:');
  const now = nowS();
  const pd = mkdir();
  const seed = (pct, st) => {
    if (pct === null) { try { fs.unlinkSync(path.join(pd, 'fable.json')); } catch {} } else fable.writeFable(pd, { pct, resets_at: now + 86400, fetched_at: now - 10 });
    fable.writePollState(pd, { last_ok: null, fail_count: 0, last_error: null, ...st });
  };
  eq('never polled -> due', fable.pollDue(mkdir(), D, now), true);
  seed(50, { last_attempt: now - 30 }); eq('slow band, 30 s ago -> not due', fable.pollDue(pd, D, now), false);
  seed(50, { last_attempt: now - 600 }); eq('slow band, 600 s ago -> due', fable.pollDue(pd, D, now), true);
  seed(85, { last_attempt: now - 100 }); eq('mid band, 100 s ago -> not due', fable.pollDue(pd, D, now), false);
  seed(85, { last_attempt: now - 121 }); eq('mid band, 121 s ago -> due', fable.pollDue(pd, D, now), true);
  seed(96, { last_attempt: now - 30 }); eq('fast band, 30 s ago -> not due', fable.pollDue(pd, D, now), false);
  seed(96, { last_attempt: now - 61 }); eq('fast band, 61 s ago -> due', fable.pollDue(pd, D, now), true);
  seed(96, { last_attempt: now - 200, fail_count: 1 }); eq('1 failure: backoff 300 s holds at 200 s', fable.pollDue(pd, D, now), false);
  seed(96, { last_attempt: now - 301, fail_count: 1 }); eq('1 failure: due after 300 s', fable.pollDue(pd, D, now), true);
  seed(96, { last_attempt: now - 500, fail_count: 2 }); eq('2 failures: backoff 600 s holds at 500 s', fable.pollDue(pd, D, now), false);
  seed(96, { last_attempt: now - 601, fail_count: 2 }); eq('2 failures: due after 600 s', fable.pollDue(pd, D, now), true);
  seed(96, { last_attempt: now - 3000, fail_count: 20 }); eq('many failures: still backing off at 3000 s', fable.pollDue(pd, D, now), false);
  seed(96, { last_attempt: now - 3601, fail_count: 20 }); eq('many failures: capped at 1 h', fable.pollDue(pd, D, now), true);
  seed(null, { last_attempt: now - 100 }); eq('no fable.json -> slow cadence', fable.pollDue(pd, D, now), false);
  fable.writeFable(pd, { pct: 99, resets_at: now - 3600, fetched_at: now - 4000 });
  eq('rolled fable.json -> slow cadence (not fast)', fable.pollDue(pd, D, now), false);
  seed(50, { last_attempt: now + 10000 }); eq('last_attempt far in the future -> due', fable.pollDue(pd, D, now), true);
  seed(50, { last_attempt: now - 700 });
  truthy('tryLock takes the lock', fable.tryLock(pd, D, now, 'tok-a'));
  eq('fresh lock -> not due', fable.pollDue(pd, D, now), false);
  eq('tryLock while held -> false', fable.tryLock(pd, D, now, 'tok-b'), false);
  const lockP = path.join(pd, fable.LOCK_FILE);
  fs.utimesSync(lockP, now - 200, now - 200);
  eq('stale lock (200 s > lock_sec 90) -> due', fable.pollDue(pd, D, now), true);
  truthy('stale lock is stolen by tryLock', fable.tryLock(pd, D, now, 'tok-c'));
  eq('lock token is the thief', fable.lockToken(pd), 'tok-c');
  eq('releaseLock with a foreign token -> false', fable.releaseLock(pd, 'tok-a'), false);
  truthy('lock still there after foreign release', fs.existsSync(lockP));
  eq('releaseLock with own token -> true', fable.releaseLock(pd, 'tok-c'), true);
  eq('lock gone', fs.existsSync(lockP), false);

  console.log('recordSessionModel / readSessionModel:');
  const md = mkdir();
  eq('missing -> null', fable.readSessionModel(md, 'sid-1'), null);
  eq('first write -> true', fable.recordSessionModel(md, 'sid-1', 'claude-fable-5-2'), true);
  eq('read back', fable.readSessionModel(md, 'sid-1'), 'claude-fable-5-2');
  const mp = path.join(md, 'model_sid-1');
  const mfile = readJ(mp);
  truthy('file is {model, t}', mfile && mfile.model === 'claude-fable-5-2' && typeof mfile.t === 'number');
  fs.utimesSync(mp, now - 5000, now - 5000);
  eq('same model -> false (no write)', fable.recordSessionModel(md, 'sid-1', 'claude-fable-5-2'), false);
  eq('mtime untouched by the no-op', Math.floor(fs.statSync(mp).mtimeMs / 1000), now - 5000);
  eq('model change -> true', fable.recordSessionModel(md, 'sid-1', 'claude-opus-5-5'), true);
  eq('read back the change', fable.readSessionModel(md, 'sid-1'), 'claude-opus-5-5');
  eq('sid sanitized into the file name', fable.recordSessionModel(md, 'a/b:c', 'x') && fs.existsSync(path.join(md, 'model_a_b_c')), true);
  eq('empty sid -> false', fable.recordSessionModel(md, '', 'x'), false);
  eq('empty model -> false', fable.recordSessionModel(md, 'sid-2', ''), false);

  console.log('maybeSpawnPoll:');
  const on = fable.fableCfg({ fable: { enabled: true } });
  const calls = [];
  const spy = (cmd, args, opts) => { calls.push({ cmd, args, opts }); const c = new EventEmitter(); c.unref = () => { c.unrefed = true; }; calls[calls.length - 1].child = c; return c; };
  const sd = mkdir();
  eq('disabled -> false', fable.maybeSpawnPoll(sd, D, { spawn: spy }), false);
  eq('poll disabled -> false', fable.maybeSpawnPoll(sd, fable.fableCfg({ fable: { enabled: true, poll: { enabled: false } } }), { spawn: spy }), false);
  eq('no spawn for either', calls.length, 0);
  eq('enabled + due -> true', fable.maybeSpawnPoll(sd, on, { spawn: spy }), true);
  eq('spawned once', calls.length, 1);
  const call = calls[0];
  eq('spawns node (process.execPath)', call.cmd, process.execPath);
  eq('args: script --dir <dir> --lock-token <t>', [path.resolve(call.args[0]), call.args[1], call.args[2], call.args[3]], [path.resolve(POLL), '--dir', sd, '--lock-token']);
  eq('spawn opts detached/hidden/ignore', [call.opts.detached, call.opts.windowsHide, call.opts.stdio], [true, true, 'ignore']);
  truthy('child unref()ed', call.child.unrefed === true);
  eq('lock carries the handed-over token', fable.lockToken(sd), call.args[4]);
  eq('second call while locked -> false', fable.maybeSpawnPoll(sd, on, { spawn: spy }), false);
  eq('still one spawn', calls.length, 1);
  call.child.emit('error', new Error('ENOENT'));
  eq('async spawn error releases the lock', fs.existsSync(path.join(sd, fable.LOCK_FILE)), false);
  const sd2 = mkdir();
  eq('throwing spawn -> false', fable.maybeSpawnPoll(sd2, on, { spawn: () => { throw new Error('boom'); } }), false);
  eq('throwing spawn leaves no lock', fs.existsSync(path.join(sd2, fable.LOCK_FILE)), false);
  process.env.BRINK_FABLE_NO_SPAWN = '1';
  eq('BRINK_FABLE_NO_SPAWN=1 -> false', fable.maybeSpawnPoll(sd2, on), false);
  eq('NO_SPAWN leaves no lock', fs.existsSync(path.join(sd2, fable.LOCK_FILE)), false);
  delete process.env.BRINK_FABLE_NO_SPAWN;
  fs.writeFileSync(path.join(sd2, 'DISABLED'), '');
  eq('DISABLED hatch -> false', fable.maybeSpawnPoll(sd2, on, { spawn: spy }), false);
  const sd3 = mkdir();
  fable.writePollState(sd3, { last_attempt: nowS() - 10, last_ok: nowS() - 10, fail_count: 0 });
  eq('not due -> false', fable.maybeSpawnPoll(sd3, on, { spawn: spy }), false);
  eq('spawn count unchanged', calls.length, 1);

  console.log('fable-poll.js end-to-end (fake claude):');
  const runPoll = (dir, env, extra) => {
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [POLL, '--dir', dir, ...(extra || [])], {
      env: { ...process.env, ...env }, encoding: 'utf8', timeout: 90000, windowsHide: true,
    });
    return { status: r.status, secs: (Date.now() - t0) / 1000 };
  };
  const pollState = (dir) => readJ(path.join(dir, fable.POLL_FILE));
  const fableJ = (dir) => readJ(path.join(dir, fable.FABLE_FILE));
  const lockGone = (dir) => !fs.existsSync(path.join(dir, fable.LOCK_FILE));

  // success
  const e1 = mkdir(); writeCfg(e1, { enabled: true });
  const rec1 = path.join(e1, 'rec.json');
  const r1 = runPoll(e1, { FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_RECORD: rec1 });
  eq('success: exit 0', r1.status, 0);
  const f1 = fableJ(e1);
  eq('success: fable.json pct', f1 && f1.pct, 97);
  eq('success: source poll', f1 && f1.source, 'poll');
  truthy('success: resets_at ~ now + 3 d', f1 && Math.abs(f1.resets_at - (nowS() + 3 * 86400)) < 120);
  truthy('success: fetched_at ~ now', f1 && Math.abs(f1.fetched_at - nowS()) < 60);
  const s1 = pollState(e1);
  truthy('success: poll state ok', s1 && s1.fail_count === 0 && typeof s1.last_ok === 'number' && s1.last_error === null && typeof s1.last_attempt === 'number');
  truthy('success: lock released', lockGone(e1));
  const recd = readJ(rec1);
  eq('fake got the exact F2 args array (no shell)', recd && recd.argv, USAGE_ARGS);
  eq('USAGE_ARGS is the F2 list', USAGE_ARGS, ['-p', '/usage', '--output-format', 'stream-json', '--verbose', '--settings', '{"disableAllHooks":true}', '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']);
  eq('fake ran in os.tmpdir()', recd && realp(recd.cwd), realp(os.tmpdir()));
  eq('readFreshFable sees the poll', (fable.readFreshFable(e1, fable.fableCfg({ fable: { enabled: true } }), nowS(), { noCache: true }) || {}).pct, 97);

  // a later failing poll keeps the last good reading and counts the failure
  const r1b = runPoll(e1, { FAKE_CLAUDE_MODE: 'nofable' });
  eq('failure after success: exit 0', r1b.status, 0);
  eq('failure keeps last fable.json', (fableJ(e1) || {}).pct, 97);
  const s1b = pollState(e1);
  truthy('failure keeps last_ok', s1b && s1b.last_ok === s1.last_ok && s1b.fail_count === 1);

  // no Fable row
  const e2 = mkdir(); writeCfg(e2, { enabled: true });
  const r2 = runPoll(e2, { FAKE_CLAUDE_MODE: 'nofable' });
  eq('no-Fable-row: exit 0', r2.status, 0);
  eq('no-Fable-row: no fable.json', fableJ(e2), null);
  const s2 = pollState(e2);
  truthy('no-Fable-row: fail_count 1 + reason', s2 && s2.fail_count === 1 && /no Fable/i.test(s2.last_error || '') && s2.last_ok === null);
  truthy('no-Fable-row: lock released', lockGone(e2));
  eq('no-Fable-row: pollDue now backs off', fable.pollDue(e2, fable.fableCfg({ fable: { enabled: true } }), nowS()), false);
  runPoll(e2, { FAKE_CLAUDE_MODE: 'nofable' });
  eq('repeat failure: fail_count 2', (pollState(e2) || {}).fail_count, 2);

  // non-zero exit, garbage
  const e3 = mkdir(); writeCfg(e3, { enabled: true });
  eq('exit1: exit 0', runPoll(e3, { FAKE_CLAUDE_MODE: 'exit1' }).status, 0);
  truthy('exit1: failure recorded', /exited 1/.test((pollState(e3) || {}).last_error || '') && lockGone(e3));
  const e4 = mkdir(); writeCfg(e4, { enabled: true });
  runPoll(e4, { FAKE_CLAUDE_MODE: 'garbage' });
  truthy('garbage: failure recorded', /no JSON/i.test((pollState(e4) || {}).last_error || '') && fableJ(e4) === null);

  // timeout: the fake hangs; the poller must kill it (whole tree) and move on
  const e5 = mkdir(); writeCfg(e5, { enabled: true, poll: { timeout_sec: 2 } });
  const rec5 = path.join(e5, 'rec.json');
  const r5 = runPoll(e5, { FAKE_CLAUDE_MODE: 'timeout', FAKE_CLAUDE_RECORD: rec5 });
  eq('timeout: exit 0', r5.status, 0);
  truthy(`timeout: poller returned promptly (${r5.secs.toFixed(1)} s < 20 s)`, r5.secs < 20);
  const s5 = pollState(e5);
  truthy('timeout: failure recorded', s5 && s5.fail_count === 1 && /timeout/i.test(s5.last_error || ''));
  truthy('timeout: lock released', lockGone(e5));
  eq('timeout: no fable.json', fableJ(e5), null);
  const pid5 = (readJ(rec5) || {}).pid;
  truthy('timeout: fake recorded its pid', typeof pid5 === 'number');
  let dead = false;
  for (let i = 0; i < 20 && !dead; i++) { dead = !alive(pid5); if (!dead) await sleep(250); }
  truthy('timeout: hung child was killed', dead);

  // lock contention
  const e6 = mkdir(); writeCfg(e6, { enabled: true });
  const rec6 = path.join(e6, 'rec.json');
  fable.tryLock(e6, D, nowS(), 'someone-else');
  runPoll(e6, { FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_RECORD: rec6 });
  eq('fresh foreign lock: claude not run', fs.existsSync(rec6), false);
  eq('fresh foreign lock: lock untouched', fable.lockToken(e6), 'someone-else');
  eq('fresh foreign lock: no poll state written', pollState(e6), null);
  fs.utimesSync(path.join(e6, fable.LOCK_FILE), nowS() - 500, nowS() - 500);
  runPoll(e6, { FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_RECORD: rec6 });
  truthy('stale foreign lock: stolen and polled', fs.existsSync(rec6) && (fableJ(e6) || {}).pct === 97 && lockGone(e6));
  const e7 = mkdir(); writeCfg(e7, { enabled: true });
  fable.tryLock(e7, D, nowS(), 'handed-over');
  runPoll(e7, { FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_PCT: '42' }, ['--lock-token', 'handed-over']);
  truthy('--lock-token: inherits the spawner lock, polls, releases', (fableJ(e7) || {}).pct === 42 && lockGone(e7));

  // config gates
  const e8 = mkdir();
  const rec8 = path.join(e8, 'rec.json');
  runPoll(e8, { FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_RECORD: rec8 });
  eq('fable disabled: nothing run', fs.existsSync(rec8), false);
  runPoll(e8, { FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_RECORD: rec8 }, ['--force']);
  truthy('--force: polls even when disabled', fs.existsSync(rec8) && (fableJ(e8) || {}).pct === 97);
  const e9 = mkdir(); writeCfg(e9, { enabled: true }); fs.writeFileSync(path.join(e9, 'DISABLED'), '');
  const rec9 = path.join(e9, 'rec.json');
  runPoll(e9, { FAKE_CLAUDE_MODE: 'ok', FAKE_CLAUDE_RECORD: rec9 });
  eq('DISABLED hatch: nothing run', fs.existsSync(rec9), false);

  console.log('sensor hook (sensor-record.recordUsage):');
  const reading = (sid, model) => ({ five_pct: 10, week_pct: 20, five_reset: now + 3600, week_reset: now + 86400, session_id: sid, cwd: '/p', model });
  // Fable session + feature on -> model recorded and a detached poller (fake claude) runs.
  const h1 = mkdir(); writeCfg(h1, { enabled: true });
  process.env.FAKE_CLAUDE_MODE = 'ok';
  process.env.FAKE_CLAUDE_PCT = '91';
  recordUsage(h1, reading('sens-1', 'claude-fable-5-2'), {});
  eq('sensor: model_<sid> written', fable.readSessionModel(h1, 'sens-1'), 'claude-fable-5-2');
  let polled = null;
  for (let i = 0; i < 80 && !(polled && lockGone(h1)); i++) { await sleep(250); polled = fableJ(h1); }
  eq('sensor: detached poller wrote fable.json', polled && polled.pct, 91);
  truthy('sensor: detached poller released the lock', lockGone(h1));
  const mp1 = path.join(h1, 'model_sens-1');
  fs.utimesSync(mp1, now - 5000, now - 5000);
  recordUsage(h1, reading('sens-1', 'claude-fable-5-2'), {});
  eq('sensor: unchanged model -> no rewrite', Math.floor(fs.statSync(mp1).mtimeMs / 1000), now - 5000);
  eq('sensor: not due right after a poll -> no new lock', lockGone(h1), true);
  delete process.env.FAKE_CLAUDE_PCT;
  // Non-Fable session: model recorded, never a poll.
  const h2 = mkdir(); writeCfg(h2, { enabled: true });
  recordUsage(h2, reading('sens-2', 'claude-opus-5-5'), {});
  eq('sensor: opus model recorded', fable.readSessionModel(h2, 'sens-2'), 'claude-opus-5-5');
  await sleep(1500);
  eq('sensor: opus session never polls', [lockGone(h2), fableJ(h2), pollState(h2)], [true, null, null]);
  // Fable session, feature off (no config): model recorded, no poll.
  const h3 = mkdir();
  recordUsage(h3, reading('sens-3', 'claude-fable-5-2'), {});
  await sleep(1000);
  eq('sensor: feature off -> model only, no poll', [fable.readSessionModel(h3, 'sens-3'), lockGone(h3), pollState(h3)], ['claude-fable-5-2', true, null]);
  // Robustness: odd inputs never throw and still write state.json.
  const h4 = mkdir(); writeCfg(h4, { enabled: true });
  fs.writeFileSync(path.join(h4, 'config.json'), '{ corrupt');
  let threw = false;
  try {
    recordUsage(h4, reading('sens-4', { id: 'claude-fable-5-2' }), {});
    recordUsage(h4, reading('', 'claude-fable-5-2'), {});
    recordUsage(h4, reading('sens-4', 'claude-fable-5-2'), {});
  } catch { threw = true; }
  eq('sensor: odd inputs never throw', threw, false);
  truthy('sensor: state.json still written', fs.existsSync(path.join(h4, 'state.json')));
  eq('sensor: corrupt config -> feature off, no poll', lockGone(h4), true);
  delete process.env.FAKE_CLAUDE_MODE;

  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
  console.log('');
  if (fail) { console.log('SOME FAILED'); process.exit(1); } else { console.log('ALL PASS'); }
}

main().catch((e) => { console.log('  FAIL: uncaught ' + (e && e.stack ? e.stack : e)); process.exit(1); });
