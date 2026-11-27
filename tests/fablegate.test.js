#!/usr/bin/env node
// Brink — Fable switch GATE tests (1.4.0, agent C): the PreToolUse Fable pause, the
// StopFailure backstop, install/uninstall of the StopFailure hook, gc of the new flag
// files, `brink fable` and the doctor additions.
//
// Hermetic. brink.js runs as a real subprocess against a temp BRINK_DIR with:
//   BRINK_FABLE_NO_SPAWN=1   never start the background `claude -p /usage` poller
//   BRINK_FABLE_NO_ACTOR=1   never start the switch actor (nothing is ever typed anywhere)
//   BRINK_NO_SCHEDULE=1      never touch the real Task Scheduler
//   BRINK_CLAUDE_JSON=<temp> never read the real ~/.claude.json usage cache
//   BRINK_TEST_PLATFORM=win32 the switch path is Windows-only; this lets the ctx-write
//                            path be asserted on the macOS/Linux CI runners too
//   CLAUDE_PROJECT_DIR=<temp> pins the per-session dir even when run inside Claude Code
// The session pid comes from a busy_<sid>.json fixture, so no ancestry walk runs.
const { spawnSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const paths = require('../src/core/paths');
const { decideFable } = require('../src/core/thresholds');
const { fableReason } = require('../src/core/resume');

let fail = 0;
const ok = (m) => console.log('  ok:   ' + m);
const bad = (m) => { console.log('  FAIL: ' + m); fail = 1; };
const eq = (n, a, e) => (JSON.stringify(a) === JSON.stringify(e) ? ok(`${n} = ${JSON.stringify(e)}`) : bad(`${n} expected ${JSON.stringify(e)} got ${JSON.stringify(a)}`));
const truthy = (n, v) => (v ? ok(n) : bad(n + ' (was falsey)'));

const ROOT = path.join(__dirname, '..');
const BRINK = path.join(ROOT, 'src', 'brink.js');
const CLI = path.join(ROOT, 'src', 'cli.js');
const INSTALL = path.join(ROOT, 'src', 'install.js');
const SID = 'fable-sid-1';
const NOW = () => Math.floor(Date.now() / 1000);
const RESETS = NOW() + 3 * 86400;
const temps = [];

// ---------------------------------------------------------------- fixtures
function sandbox(o = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brink-fgate-'));
  temps.push(root);
  // brink dir and project dir are SIBLINGS: an empty project dir inside the brink dir
  // would look like an empty slug dir to gcSessionDirs and be removed.
  const dir = path.join(root, 'brink');
  const proj = path.join(root, 'proj');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(proj, { recursive: true });
  const projCwd = proj.replace(/\\/g, '/');
  const cfg = o.cfg !== undefined ? o.cfg : { fable: { enabled: true } };
  if (cfg !== null) fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg, null, 2));
  if (o.state !== null) {
    const st = Object.assign({ five_pct: 10, week_pct: 10, five_reset: NOW() + 3600, week_reset: NOW() + 500000, updated_at: NOW(), session_id: SID, cwd: projCwd }, o.state || {});
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(st));
  }
  if (o.model !== null) {
    fs.writeFileSync(path.join(dir, 'model_' + paths.sanitizeSid(o.sid || SID)), JSON.stringify({ model: o.model || 'claude-fable-5-2', t: NOW() }));
  }
  if (o.fable !== null) {
    const f = Object.assign({ pct: 99, resets_at: RESETS, fetched_at: NOW(), source: 'poll' }, o.fable || {});
    fs.writeFileSync(path.join(dir, 'fable.json'), typeof o.fableRaw === 'string' ? o.fableRaw : JSON.stringify(f));
  }
  if (o.busy !== false) {
    // UTF-8 WITH BOM, exactly like markTurn() writes it.
    fs.writeFileSync(path.join(dir, `busy_${paths.sanitizeSid(o.sid || SID)}.json`),
      '\uFEFF' + JSON.stringify({ sid: o.sid || SID, pid: 4321, start_time: '2026-11-27T08:00:00.0000000+01:00', proj: projCwd, created: NOW(), updated: NOW() }));
  }
  const transcript = path.join(root, 't.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', message: { role: 'user', content: 'refactor the parser' } }) + '\n');
  return { dir, projCwd, transcript: transcript.replace(/\\/g, '/') };
}
function envFor(sb, extra = {}) {
  const e = { ...process.env };
  for (const k of ['BRINK_DETECT_OVERRIDE', 'BRINK_BUSY_OVERRIDE', 'BRINK_PAUSE', 'BRINK_WEEKLY_PAUSE']) delete e[k];
  return Object.assign(e, {
    BRINK_DIR: sb.dir, BRINK_SILENT: '1', BRINK_NO_SCHEDULE: '1',
    BRINK_FABLE_NO_SPAWN: '1', BRINK_FABLE_NO_ACTOR: '1',
    BRINK_CLAUDE_JSON: path.join(sb.dir, 'no-claude.json'),
    BRINK_TEST_PLATFORM: 'win32', CLAUDE_PROJECT_DIR: sb.projCwd,
    // Without a busy marker the gate would walk the REAL process ancestry (read-only,
    // but it would resolve the Claude session running this suite). An empty override
    // resolves to "no pid" instead; cases that need a pid pass their own override.
    BRINK_DETECT_OVERRIDE: '{}',
  }, extra);
}
function hookInput(sb, over = {}) {
  return Object.assign({ session_id: SID, transcript_path: sb.transcript, cwd: sb.projCwd, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: 'x.js' } }, over);
}
function run(sb, mode, input, extraEnv, script = BRINK) {
  const r = spawnSync(process.execPath, [script, 'claude', mode], {
    encoding: 'utf8', env: envFor(sb, extraEnv), timeout: 30000,
    input: typeof input === 'string' ? input : JSON.stringify(input),
  });
  let reason = '';
  try { reason = JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason; } catch {}
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', reason, denied: /"permissionDecision":"deny"/.test(r.stdout || '') };
}
const ctxFile = (sb, sid = SID) => path.join(sb.dir, `fableswitch_${paths.sanitizeSid(sid)}.json`);
const readCtx = (sb, sid) => { try { return JSON.parse(fs.readFileSync(ctxFile(sb, sid), 'utf8')); } catch { return null; } };
const files = (sb, re) => fs.readdirSync(sb.dir).filter((f) => re.test(f));
const handoffOf = (sb, sid = SID) => paths.handoffPath(sb.dir, sb.projCwd, sid);

(async () => {
  // ---------------------------------------------------------------- pure units
  console.log('decideFable (pure):');
  const FC = { warn: [90, 95], pause: 99, max_age_sec: 900 };
  const now = NOW();
  const rd = (pct, extra = {}) => Object.assign({ pct, resets_at: now + 86400, fetched_at: now, source: 'poll' }, extra);
  eq('null reading -> allow', decideFable(null, FC, now).action, 'allow');
  eq('89% -> allow', decideFable(rd(89), FC, now).action, 'allow');
  eq('90% -> warn 90', [decideFable(rd(90), FC, now).action, decideFable(rd(90), FC, now).threshold], ['warn', 90]);
  eq('96% -> warn 95 (highest band crossed)', [decideFable(rd(96), FC, now).action, decideFable(rd(96), FC, now).threshold], ['warn', 95]);
  eq('99% -> pause 99', [decideFable(rd(99), FC, now).action, decideFable(rd(99), FC, now).threshold], ['pause', 99]);
  eq('100% -> pause', decideFable(rd(100), FC, now).action, 'pause');
  eq('pause carries resets_at', decideFable(rd(99), FC, now).resets_at, now + 86400);
  eq('rolled window (resets_at in the past) -> allow', decideFable(rd(100, { resets_at: now - 3600 }), FC, now).action, 'allow');
  eq('reading older than max_age_sec -> allow', decideFable(rd(100, { fetched_at: now - 901 }), FC, now).action, 'allow');
  eq('reading just inside max_age_sec -> pause', decideFable(rd(100, { fetched_at: now - 899 }), FC, now).action, 'pause');
  eq('null resets_at still judged', decideFable(rd(99, { resets_at: null }), FC, now).action, 'pause');
  eq('non-numeric pct -> allow', decideFable(rd('high'), FC, now).action, 'allow');
  eq('null pct -> allow', decideFable(rd(null), FC, now).action, 'allow');
  eq('missing cfg -> allow', decideFable(rd(100), null, now).action, 'allow');
  eq('unsorted warn bands still pick the highest crossed', decideFable(rd(96), { warn: [95, 90], pause: 99 }, now).threshold, 95);

  console.log('fableReason (pure):');
  const rs = fableReason({ pct: 99.4, threshold: 99, file: 'C:/b/HANDOFF.md', switching: true, sid: 'abc', target: { model: 'opus', effort: 'xhigh', ultracode: true } });
  truthy('switching: names the Fable weekly limit + pct', /Fable weekly usage limit is at 99%/.test(rs));
  truthy('switching: says the in-flight call did NOT run', /did NOT run/.test(rs));
  truthy('switching: tells the model to stop tool calls and end the turn', /make NO further tool calls/.test(rs) && /end this turn with a one-line note/.test(rs));
  truthy('switching: promises Opus 5.5 xhigh + ultracode', /switch this session to Opus 5\.5 at effort xhigh with ultracode on/.test(rs));
  truthy('switching: carries the handoff path', rs.includes('C:/b/HANDOFF.md'));
  truthy('switching: tells the model not to /model itself', /do not run \/model yourself/.test(rs));
  const rn = fableReason({ pct: 99, threshold: 99, file: '', switching: false, sid: 'abc' });
  truthy('not switching: no automatic-switch promise', !/Brink will switch/.test(rn));
  truthy('not switching: gives the manual commands', /\/model opus/.test(rn) && /\/effort xhigh/.test(rn) && /\/effort ultracode on/.test(rn));
  truthy('not switching: offers brink release <sid>', /brink release abc/.test(rn));
  truthy('no handoff: says it could NOT be written', /could NOT be written/.test(rn));
  const rnu = fableReason({ pct: 99, threshold: 99, file: 'f', switching: false, target: { model: 'sonnet', effort: 'high', ultracode: false } });
  truthy('target without ultracode: no ultracode step', !/ultracode/.test(rnu) && /\/model sonnet/.test(rnu) && /\/effort high/.test(rnu));
  truthy('reason is single-line ASCII', /^[\x20-\x7E]*$/.test(rs) && /^[\x20-\x7E]*$/.test(rn));

  // ---------------------------------------------------------------- the gate
  console.log('Fable 99% + Fable session -> Fable deny, ctx written, no BrinkResume arming:');
  {
    // resume.enabled:true on purpose: the ordinary pause would arm a BrinkResume task
    // here, so "no armed_ flag / no resume-ctx" proves the Fable path never arms.
    const sb = sandbox({ cfg: { fable: { enabled: true }, resume: { enabled: true, in_place: true } } });
    const r = run(sb, 'pause', hookInput(sb));
    truthy('exit 0', r.status === 0);
    truthy('denied', r.denied);
    truthy('deny reason is the Fable text', /runs on Fable/.test(r.reason) && /Fable weekly usage limit is at 99%/.test(r.reason));
    truthy('deny reason promises the switch (a ctx exists)', /switch this session to Opus 5\.5 at effort xhigh with ultracode on/.test(r.reason));
    truthy('deny reason is NOT the 5h/7d pause text', !/usage limit, which resets/.test(r.reason) && !/auto-resume/.test(r.reason));
    const ctx = readCtx(sb);
    truthy('fableswitch_<sid>.json written', !!ctx);
    if (ctx) {
      eq('ctx.sid', ctx.sid, SID);
      eq('ctx.pid from busy_<sid>.json', ctx.pid, 4321);
      eq('ctx.start_time from busy_<sid>.json', ctx.start_time, '2026-11-27T08:00:00.0000000+01:00');
      eq('ctx.transcript_path from stdin', ctx.transcript_path, sb.transcript);
      eq('ctx.cwd = project dir', ctx.cwd, sb.projCwd);
      eq('ctx.handoff = the session HANDOFF.md', ctx.handoff, handoffOf(sb));
      eq('ctx.trigger', ctx.trigger, 'pause');
      truthy('ctx.created is an epoch second', Number.isInteger(ctx.created) && Math.abs(ctx.created - NOW()) < 120);
    }
    const raw = fs.readFileSync(ctxFile(sb));
    truthy('ctx is plain UTF-8 JSON (no BOM; the reader is Node)', raw[0] === 0x7B);
    truthy('HANDOFF.md written in the session dir', fs.existsSync(handoffOf(sb)));
    truthy('HANDOFF.md names the Fable weekly limit', /Fable weekly/.test(fs.readFileSync(handoffOf(sb), 'utf8')));
    truthy('deny reason carries the absolute handoff path', r.reason.includes(handoffOf(sb)));
    eq('no armed_ flag (no BrinkResume arming)', files(sb, /^armed_/).length, 0);
    truthy('no resume-ctx.json (no in-place resume context)', !fs.existsSync(paths.ctxPath(sb.dir, sb.projCwd, SID)));
    eq('pause toast flag written once', files(sb, /^notified_fable_pause_/).length, 1);
    truthy('no fableswitched_ flag (that is the actor\'s once-guard, not the gate\'s)', !fs.existsSync(path.join(sb.dir, `fableswitched_${SID}`)));

    console.log('second call while still Fable -> deny again, same text, still one ctx:');
    const created = ctx && ctx.created;
    const r2 = run(sb, 'pause', hookInput(sb, { tool_name: 'Bash', tool_input: { command: 'ls' } }));
    truthy('second call denied', r2.denied);
    eq('second call: identical deny text', r2.reason, r.reason);
    eq('still exactly one fableswitch_ ctx', files(sb, /^fableswitch_/).length, 1);
    eq('ctx untouched (same created stamp)', (readCtx(sb) || {}).created, created);
    eq('pause toast still once', files(sb, /^notified_fable_pause_/).length, 1);

    console.log('actor running (fableswitched_ + ctx) -> still "switching"; actor done but still Fable -> manual text:');
    fs.writeFileSync(path.join(sb.dir, `fableswitched_${SID}`), '');
    const r3 = run(sb, 'pause', hookInput(sb));
    truthy('actor running: denied with the switching text', r3.denied && /Brink will switch/.test(r3.reason));
    // Actor killed mid-wait (both files left behind): a dead actor pid, or a run older
    // than idle_wait_sec + slack, must not keep promising a switch nobody is running.
    const deadPid = spawnSync(process.execPath, ['-e', '0']).pid;
    fs.writeFileSync(path.join(sb.dir, `fableswitched_${SID}`), JSON.stringify({ sid: SID, actor_pid: deadPid, started: NOW() }));
    const r3d = run(sb, 'pause', hookInput(sb));
    truthy('dead actor pid: denied with manual text, no promise', r3d.denied && /could NOT line up/.test(r3d.reason) && !/Brink will switch/.test(r3d.reason));
    fs.writeFileSync(path.join(sb.dir, `fableswitched_${SID}`), JSON.stringify({ sid: SID, actor_pid: process.pid, started: NOW() - 3600 }));
    const r3o = run(sb, 'pause', hookInput(sb));
    truthy('actor run older than idle_wait_sec + slack: manual text', r3o.denied && /could NOT line up/.test(r3o.reason));
    fs.writeFileSync(path.join(sb.dir, `fableswitched_${SID}`), JSON.stringify({ sid: SID, actor_pid: process.pid, started: NOW() }));
    const r3l = run(sb, 'pause', hookInput(sb));
    truthy('live actor pid, young run: still the switching text', r3l.denied && /Brink will switch/.test(r3l.reason));
    eq('stale-actor checks never write a second ctx', files(sb, /^fableswitch_/).length, 1);
    fs.unlinkSync(ctxFile(sb));
    const r4 = run(sb, 'pause', hookInput(sb));
    truthy('actor finished, still on Fable: denied', r4.denied);
    truthy('actor finished: manual instructions, no promise', /could NOT line up/.test(r4.reason) && /\/model opus/.test(r4.reason) && !/Brink will switch/.test(r4.reason));
    truthy('actor finished: offers brink release <sid>', r4.reason.includes(`brink release ${SID}`));
    eq('no new ctx after the actor ran (never twice per session)', files(sb, /^fableswitch_/).length, 0);

    console.log('after a verified switch (model_<sid> now Opus) -> allow:');
    fs.writeFileSync(path.join(sb.dir, `model_${SID}`), JSON.stringify({ model: 'claude-opus-5-5', t: NOW() }));
    const r5 = run(sb, 'pause', hookInput(sb));
    truthy('switched session passes the gate', r5.status === 0 && r5.stdout.trim() === '');
  }

  console.log('5h at 95% (pause 93) + Fable 99% -> the normal pause wins (F9):');
  {
    const sb = sandbox({ state: { five_pct: 95 } });
    const r = run(sb, 'pause', hookInput(sb));
    truthy('denied', r.denied);
    truthy('deny reason is the ordinary 5h pause', /of your 5h usage limit/.test(r.reason));
    truthy('deny reason does NOT mention Fable', !/Fable/.test(r.reason));
    eq('no Fable switch ctx', files(sb, /^fableswitch_/).length, 0);
    eq('no Fable toast flag', files(sb, /^notified_fable_/).length, 0);
  }

  console.log('7d at 96% (pause 95) + Fable 99% -> the normal weekly pause wins:');
  {
    const sb = sandbox({ state: { week_pct: 96 } });
    const r = run(sb, 'pause', hookInput(sb));
    truthy('denied with the shared weekly text', r.denied && /of your weekly usage limit/.test(r.reason) && !/Fable/.test(r.reason));
    eq('no Fable switch ctx', files(sb, /^fableswitch_/).length, 0);
  }

  console.log('shared window in its WARN band + Fable 99% -> Fable pause still applies:');
  {
    const sb = sandbox({ state: { five_pct: 80 } });
    const r = run(sb, 'pause', hookInput(sb));
    truthy('Fable deny', r.denied && /runs on Fable/.test(r.reason));
  }

  console.log('allow cases:');
  {
    const sbO = sandbox({ model: 'claude-opus-5-5' });
    const r = run(sbO, 'pause', hookInput(sbO));
    truthy('non-Fable session at Fable 99% -> allow', r.status === 0 && r.stdout.trim() === '');
    eq('non-Fable: no ctx', files(sbO, /^fableswitch_/).length, 0);

    const sbN = sandbox({ model: null });
    const rN = run(sbN, 'pause', hookInput(sbN));
    truthy('unknown model (no model_<sid>) -> allow', rN.status === 0 && rN.stdout.trim() === '');

    const sbS = sandbox({ fable: { fetched_at: NOW() - 2000 } });
    const rS = run(sbS, 'pause', hookInput(sbS));
    truthy('stale fable.json (older than max_age_sec) -> allow', rS.status === 0 && rS.stdout.trim() === '');

    const sbR = sandbox({ fable: { resets_at: NOW() - 3600 } });
    const rR = run(sbR, 'pause', hookInput(sbR));
    truthy('rolled Fable window (resets_at in the past) -> allow', rR.status === 0 && rR.stdout.trim() === '');

    const sbNo = sandbox({ fable: null });
    const rNo = run(sbNo, 'pause', hookInput(sbNo));
    truthy('no Fable reading at all -> allow', rNo.status === 0 && rNo.stdout.trim() === '');

    const sbRel = sandbox();
    fs.writeFileSync(path.join(sbRel.dir, 'released_' + SID), '');
    const rRel = run(sbRel, 'pause', hookInput(sbRel));
    truthy('released_<sid> -> allow', rRel.status === 0 && rRel.stdout.trim() === '');
    eq('released: no ctx', files(sbRel, /^fableswitch_/).length, 0);

    const sbOff = sandbox({ cfg: {} });
    const rOff = run(sbOff, 'pause', hookInput(sbOff));
    truthy('fable not enabled (default config) -> allow', rOff.status === 0 && rOff.stdout.trim() === '');
    const sbNoCfg = sandbox({ cfg: null });
    const rNoCfg = run(sbNoCfg, 'pause', hookInput(sbNoCfg));
    truthy('no config.json at all -> allow (opt-in)', rNoCfg.status === 0 && rNoCfg.stdout.trim() === '');

    const sbNoSid = sandbox();
    const rNoSid = run(sbNoSid, 'pause', hookInput(sbNoSid, { session_id: undefined }));
    truthy('no session_id in the hook payload -> allow (never guess the session)', rNoSid.status === 0 && rNoSid.stdout.trim() === '');

    const sbCli = sandbox();
    const rCli = run(sbCli, 'pause', hookInput(sbCli, { tool_name: 'Bash', tool_input: { command: 'brink doctor' } }));
    truthy('read-only `brink doctor` passes a Fable pause (shared CLI allowlist)', rCli.status === 0 && rCli.stdout.trim() === '');
    const rCli2 = run(sbCli, 'pause', hookInput(sbCli, { tool_name: 'Bash', tool_input: { command: `brink release ${SID}` } }));
    truthy('`brink release` is still denied to the agent', rCli2.denied);

    const sbHatch = sandbox();
    fs.writeFileSync(path.join(sbHatch.dir, 'DISABLED'), '');
    const rHatch = run(sbHatch, 'pause', hookInput(sbHatch));
    truthy('kill switch -> allow', rHatch.status === 0 && rHatch.stdout.trim() === '');

    const sbPost = sandbox();
    const rPost = run(sbPost, 'warn', hookInput(sbPost, { hook_event_name: 'PostToolUse' }));
    truthy('PostToolUse (warn mode) never denies on Fable', rPost.status === 0 && rPost.stdout.trim() === '');
  }

  console.log('no state.json at all (sensor has no 5h/7d data) + Fable 99% -> Fable gate still applies:');
  {
    const sb = sandbox({ state: null });
    const r = run(sb, 'pause', hookInput(sb));
    truthy('Fable deny without state.json', r.denied && /runs on Fable/.test(r.reason));
  }

  console.log('no automatic switch possible -> deny with manual text, no ctx:');
  {
    const sbL = sandbox();
    const rL = run(sbL, 'pause', hookInput(sbL), { BRINK_TEST_PLATFORM: 'linux' });
    truthy('non-Windows: denied', rL.denied);
    truthy('non-Windows: manual text', /could NOT line up/.test(rL.reason) && !/Brink will switch/.test(rL.reason));
    eq('non-Windows: no ctx', files(sbL, /^fableswitch_/).length, 0);

    const sbD = sandbox({ cfg: { fable: { enabled: true, switch: { enabled: false } } } });
    const rD = run(sbD, 'pause', hookInput(sbD));
    truthy('switch.enabled=false: denied with manual text', rD.denied && /could NOT line up/.test(rD.reason));
    eq('switch.enabled=false: no ctx', files(sbD, /^fableswitch_/).length, 0);

    const sbNI = sandbox({ busy: false });
    const rNI = run(sbNI, 'pause', hookInput(sbNI), { BRINK_DETECT_OVERRIDE: JSON.stringify({ SessionPid: 777, SessionStartTime: 'x', Terminal: 'Unknown', Injectable: false }) });
    truthy('proven non-injectable terminal: denied with manual text', rNI.denied && /could NOT line up/.test(rNI.reason));
    eq('non-injectable: no ctx', files(sbNI, /^fableswitch_/).length, 0);

    const sbDet = sandbox({ busy: false });
    const rDet = run(sbDet, 'pause', hookInput(sbDet), { BRINK_DETECT_OVERRIDE: JSON.stringify({ SessionPid: 888, SessionStartTime: '2026-11-27T09:00:00.0000000+01:00', Terminal: 'WindowsTerminal', Injectable: true }) });
    truthy('no busy marker: pid resolved via the detection seam -> switching', rDet.denied && /Brink will switch/.test(rDet.reason));
    const cDet = readCtx(sbDet) || {};
    eq('detected ctx.pid', cDet.pid, 888);
    eq('detected ctx.terminal recorded', cDet.terminal, 'WindowsTerminal');
  }

  console.log('custom switch target is what the deny promises:');
  {
    const sb = sandbox({ cfg: { fable: { enabled: true, switch: { model: 'sonnet', effort: 'high', ultracode: false } } } });
    const r = run(sb, 'pause', hookInput(sb));
    truthy('promises Sonnet at effort high, no ultracode', /switch this session to Sonnet at effort high and resume/.test(r.reason) && !/ultracode/.test(r.reason));
  }

  console.log('warn at 90 / 95: toast once per threshold per resets_at, then allow:');
  {
    const sb = sandbox({ fable: { pct: 91 } });
    const r1 = run(sb, 'pause', hookInput(sb));
    truthy('91%: allowed', r1.status === 0 && r1.stdout.trim() === '');
    eq('91%: one warn flag (90)', files(sb, /^notified_fable_warn_/), [`notified_fable_warn_90_${RESETS}`]);
    run(sb, 'pause', hookInput(sb));
    eq('91% again: still one warn flag (debounced)', files(sb, /^notified_fable_warn_/).length, 1);
    fs.writeFileSync(path.join(sb.dir, 'fable.json'), JSON.stringify({ pct: 96, resets_at: RESETS, fetched_at: NOW(), source: 'poll' }));
    const r3 = run(sb, 'pause', hookInput(sb));
    truthy('96%: allowed', r3.status === 0 && r3.stdout.trim() === '');
    eq('96%: second flag for the 95 band', files(sb, /^notified_fable_warn_/).sort(), [`notified_fable_warn_90_${RESETS}`, `notified_fable_warn_95_${RESETS}`].sort());
    run(sb, 'pause', hookInput(sb));
    eq('96% again: still two flags', files(sb, /^notified_fable_warn_/).length, 2);
    eq('warn never writes a switch ctx', files(sb, /^fableswitch_/).length, 0);
    truthy('warn never writes a handoff', !fs.existsSync(handoffOf(sb)));
  }

  console.log('parallel fan-out: 6 concurrent gate runs -> one ctx, all denied:');
  {
    const sb = sandbox();
    const runAsync = () => new Promise((resolve) => {
      const c = spawn(process.execPath, [BRINK, 'claude', 'pause'], { env: envFor(sb), stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      c.stdout.on('data', (d) => { out += d; });
      c.on('close', (code) => resolve({ code, out }));
      c.stdin.end(JSON.stringify(hookInput(sb)));
    });
    const rs6 = await Promise.all([1, 2, 3, 4, 5, 6].map(runAsync));
    truthy('all 6 exit 0', rs6.every((x) => x.code === 0));
    truthy('all 6 denied', rs6.every((x) => /"permissionDecision":"deny"/.test(x.out)));
    eq('exactly one fableswitch_ ctx', files(sb, /^fableswitch_/).length, 1);
    eq('exactly one pause toast flag', files(sb, /^notified_fable_pause_/).length, 1);
  }

  // ---------------------------------------------------------------- StopFailure
  const sfInput = (sb, over = {}) => Object.assign({
    hook_event_name: 'StopFailure', session_id: SID, transcript_path: sb.transcript, cwd: sb.projCwd,
    error: 'rate_limit', error_details: '', last_assistant_message: "You've hit your Fable limit - resets 3pm",
  }, over);
  console.log('stopfail: Fable-limit StopFailure -> fable 100, ctx (trigger stopfailure), never a decision:');
  {
    const sb = sandbox({ fable: { pct: 97 } });
    const r = run(sb, 'stopfail', sfInput(sb));
    eq('exit 0', r.status, 0);
    eq('no stdout (never a decision)', r.stdout.trim(), '');
    const f = JSON.parse(fs.readFileSync(path.join(sb.dir, 'fable.json'), 'utf8'));
    eq('fable.json pct 100', f.pct, 100);
    eq('fable.json source stopfailure', f.source, 'stopfailure');
    eq('fable.json keeps the known future resets_at', f.resets_at, RESETS);
    truthy('fable.json fetched_at = now', Math.abs(f.fetched_at - NOW()) < 120);
    const ctx = readCtx(sb);
    truthy('ctx written', !!ctx);
    eq('ctx.trigger', ctx && ctx.trigger, 'stopfailure');
    eq('ctx.pid from the busy marker', ctx && ctx.pid, 4321);
    eq('ctx.transcript_path', ctx && ctx.transcript_path, sb.transcript);
    truthy('busy marker cleared (StopFailure replaces Stop; the actor needs the turn-ended signal)', !fs.existsSync(path.join(sb.dir, `busy_${SID}.json`)));
    truthy('handoff written for the stopfailure trigger too', fs.existsSync(handoffOf(sb)));
    const created = ctx && ctx.created;
    const r2 = run(sb, 'stopfail', sfInput(sb));
    truthy('second StopFailure: exit 0, silent', r2.status === 0 && r2.stdout.trim() === '');
    eq('second StopFailure: still one ctx, unchanged', [files(sb, /^fableswitch_/).length, (readCtx(sb) || {}).created], [1, created]);
    // The 100% reading now pauses every Fable session on its next tool call.
    const sid2 = 'fable-sid-2';
    fs.writeFileSync(path.join(sb.dir, 'model_' + sid2), JSON.stringify({ model: 'claude-fable-5-2', t: NOW() }));
    const r3 = run(sb, 'pause', hookInput(sb, { session_id: sid2 }));
    truthy('another Fable session is paused by the recorded 100%', r3.denied && /at 100%/.test(r3.reason));
  }
  {
    const sbA = sandbox({ fable: null });
    fs.writeFileSync(path.join(sbA.dir, `fableswitched_${SID}`), '');
    const rA = run(sbA, 'stopfail', sfInput(sbA));
    truthy('already switched once: exit 0, silent', rA.status === 0 && rA.stdout.trim() === '');
    eq('already switched once: no new ctx', files(sbA, /^fableswitch_/).length, 0);
    eq('already switched once: fable 100 still recorded (it is account-wide evidence)', JSON.parse(fs.readFileSync(path.join(sbA.dir, 'fable.json'), 'utf8')).pct, 100);
    truthy('already switched once: fable resets_at unknown -> null', JSON.parse(fs.readFileSync(path.join(sbA.dir, 'fable.json'), 'utf8')).resets_at === null);

    const sbO = sandbox({ fable: null });
    const rO = run(sbO, 'stopfail', sfInput(sbO, { error: 'overloaded', last_assistant_message: 'API Error: overloaded' }));
    truthy('other API error: exit 0, silent', rO.status === 0 && rO.stdout.trim() === '');
    truthy('other API error: nothing written', !fs.existsSync(path.join(sbO.dir, 'fable.json')) && files(sbO, /^fableswitch_/).length === 0);

    const sbF = sandbox({ fable: null });
    const rF = run(sbF, 'stopfail', sfInput(sbF, { last_assistant_message: "You've hit your usage limit" }));
    truthy('rate_limit but not the Fable limit: nothing written', rF.status === 0 && !fs.existsSync(path.join(sbF.dir, 'fable.json')) && files(sbF, /^fableswitch_/).length === 0);

    const sbE = sandbox({ fable: null });
    const rE = run(sbE, 'stopfail', sfInput(sbE, { last_assistant_message: '', error_details: 'You have hit your Fable limit' }));
    truthy('Fable limit named only in error_details: still recognised', rE.status === 0 && files(sbE, /^fableswitch_/).length === 1);

    const sbOff = sandbox({ cfg: {}, fable: null });
    const rOff = run(sbOff, 'stopfail', sfInput(sbOff));
    truthy('fable disabled: exit 0, nothing written', rOff.status === 0 && rOff.stdout.trim() === '' && !fs.existsSync(path.join(sbOff.dir, 'fable.json')) && files(sbOff, /^fableswitch_/).length === 0);

    const sbSw = sandbox({ cfg: { fable: { enabled: true, switch: { enabled: false } } }, fable: null });
    const rSw = run(sbSw, 'stopfail', sfInput(sbSw));
    truthy('switch disabled: fable 100 recorded, no ctx', rSw.status === 0 && fs.existsSync(path.join(sbSw.dir, 'fable.json')) && files(sbSw, /^fableswitch_/).length === 0);
    truthy('switch disabled: busy marker left alone', fs.existsSync(path.join(sbSw.dir, `busy_${SID}.json`)));

    const sbRel = sandbox({ fable: null });
    fs.writeFileSync(path.join(sbRel.dir, 'released_' + SID), '');
    run(sbRel, 'stopfail', sfInput(sbRel));
    eq('released session: no ctx (hands off)', files(sbRel, /^fableswitch_/).length, 0);

    const sbBad = sandbox({ fable: null });
    const rBad = run(sbBad, 'stopfail', '{ this is not json');
    truthy('stopfail with malformed stdin: exit 0, silent, nothing written', rBad.status === 0 && rBad.stdout.trim() === '' && !fs.existsSync(path.join(sbBad.dir, 'fable.json')));
  }
  console.log('stopfail: review fixes (F9 shared windows, Fable-session guard, API-error wording):');
  {
    // F9: a fan-out pushed Fable AND 5h past their limits — never line up an Opus switch.
    const sb5 = sandbox({ fable: null, state: { five_pct: 97 } });
    const r5 = run(sb5, 'stopfail', sfInput(sb5));
    truthy('5h at 97% (pause 93): exit 0, silent', r5.status === 0 && r5.stdout.trim() === '');
    eq('5h at 97%: Fable 100% still recorded (account-wide evidence)', JSON.parse(fs.readFileSync(path.join(sb5.dir, 'fable.json'), 'utf8')).pct, 100);
    eq('5h at 97%: no switch context (no actor)', files(sb5, /^fableswitch_/).length, 0);
    truthy('5h at 97%: busy marker left for the normal pause/resume path', fs.existsSync(path.join(sb5.dir, `busy_${SID}.json`)));
    const sbW = sandbox({ fable: null, state: { week_pct: 96 } });
    run(sbW, 'stopfail', sfInput(sbW));
    eq('7d at 96% (pause 95): no switch context', files(sbW, /^fableswitch_/).length, 0);
    const sbP = sandbox({ fable: null, state: { five_pct: 80, five_reset: NOW() + 3600 } });
    // Burn-rate projection: 50% -> 80% in 5 min projects past 93 within 10 min.
    const fr = NOW() + 3600;
    fs.writeFileSync(path.join(sbP.dir, 'usage-history.jsonl'), [
      { t: NOW() - 300, five_pct: 50, week_pct: 10, five_reset: fr, week_reset: NOW() + 500000 },
      { t: NOW() - 150, five_pct: 65, week_pct: 10, five_reset: fr, week_reset: NOW() + 500000 },
    ].map((o) => JSON.stringify(o)).join('\n') + '\n');
    fs.writeFileSync(path.join(sbP.dir, 'state.json'), JSON.stringify({ five_pct: 80, week_pct: 10, five_reset: fr, week_reset: NOW() + 500000, updated_at: NOW(), session_id: SID, cwd: sbP.projCwd }));
    run(sbP, 'stopfail', sfInput(sbP));
    eq('5h projected past its pause threshold: no switch context', files(sbP, /^fableswitch_/).length, 0);
    const sbL = sandbox({ fable: null, state: { five_pct: 60 } });
    run(sbL, 'stopfail', sfInput(sbL));
    eq('5h at 60%: the switch is lined up as before', files(sbL, /^fableswitch_/).length, 1);

    // Only a session provably on Fable can have hit the Fable limit.
    const sbO = sandbox({ fable: null, model: 'claude-opus-5-5' });
    run(sbO, 'stopfail', sfInput(sbO));
    truthy('Opus session + Fable-limit text: nothing written (no fable.json, no ctx)', !fs.existsSync(path.join(sbO.dir, 'fable.json')) && files(sbO, /^fableswitch_/).length === 0);
    const sbN = sandbox({ fable: null, model: null });
    run(sbN, 'stopfail', sfInput(sbN));
    truthy('unknown session model: nothing written', !fs.existsSync(path.join(sbN.dir, 'fable.json')) && files(sbN, /^fableswitch_/).length === 0);
    // The wording must be the API error row's, not a substring of model prose.
    const sbT = sandbox({ fable: null });
    run(sbT, 'stopfail', sfInput(sbT, { last_assistant_message: 'I added a check for the Fable limit in brink.js', error_details: '' }));
    truthy('"Fable limit" inside model prose: nothing written', !fs.existsSync(path.join(sbT.dir, 'fable.json')) && files(sbT, /^fableswitch_/).length === 0);
    const sbJ = sandbox({ fable: null });
    run(sbJ, 'stopfail', sfInput(sbJ, { last_assistant_message: '', error_details: { type: 'rate_limit', message: "You've hit your Fable limit - resets 5pm" } }));
    eq('error_details object carrying the API error row: recognised', files(sbJ, /^fableswitch_/).length, 1);
    const sbC = sandbox({ fable: null });
    run(sbC, 'stopfail', sfInput(sbC, { last_assistant_message: 'You’ve hit your Fable limit · resets 5pm' }));
    eq('curly apostrophe variant: recognised', files(sbC, /^fableswitch_/).length, 1);
  }
  console.log('headless runs never inherit an interactive model_<sid> (review finding):');
  {
    for (const f of ['resume-once.ps1', 'watchdog.ps1']) {
      const src = fs.readFileSync(path.join(ROOT, 'src', f), 'utf8');
      const launch = src.indexOf("@('--resume'");
      const drop = src.search(/Remove-Item -LiteralPath \(Join-Path \$brinkDir \('model_' \+ \(\$[Ss]id -replace '\[\^\\w\.-\]', '_'\)\)\)/);
      truthy(`${f}: drops model_<sid> before building the headless --resume -p launch`, drop > 0 && launch > 0 && drop < launch);
    }
  }

  // ---------------------------------------------------------------- fail open
  console.log('fail open: malformed stdin, corrupt files, a throwing fable module:');
  {
    const sb = sandbox();
    for (const [label, input] of [['garbage', '{ not json'], ['empty', ''], ['JSON null', 'null'], ['JSON number', '42'], ['array', '[1,2]']]) {
      const r = run(sb, 'pause', input);
      truthy(`malformed stdin (${label}) -> allow, exit 0`, r.status === 0 && r.stdout.trim() === '');
    }
    const sbC = sandbox({ fableRaw: '{{{ corrupt' });
    const rC = run(sbC, 'pause', hookInput(sbC));
    truthy('corrupt fable.json -> allow', rC.status === 0 && rC.stdout.trim() === '');
    const sbM = sandbox();
    fs.writeFileSync(path.join(sbM.dir, `model_${SID}`), 'not json at all');
    const rM = run(sbM, 'pause', hookInput(sbM));
    truthy('corrupt model_<sid> -> allow', rM.status === 0 && rM.stdout.trim() === '');
    const sbCfg = sandbox({ cfg: null });
    fs.writeFileSync(path.join(sbCfg.dir, 'config.json'), '{ "fable": { "enabled": true, ');
    const rCfg = run(sbCfg, 'pause', hookInput(sbCfg));
    truthy('unparseable config.json -> allow', rCfg.status === 0 && rCfg.stdout.trim() === '');
    const sbG = sandbox({ cfg: { fable: 'yes please' } });
    const rG = run(sbG, 'pause', hookInput(sbG));
    truthy('garbage fable config block -> allow (stays off)', rG.status === 0 && rG.stdout.trim() === '');

    // A copy of src/ with core/fable.js replaced: proves the gate's own try/catch, not
    // just core/fable.js's never-throw discipline.
    const mk = (stub) => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'brink-fstub-'));
      temps.push(d);
      fs.cpSync(path.join(ROOT, 'src'), path.join(d, 'src'), { recursive: true });
      fs.writeFileSync(path.join(d, 'src', 'core', 'fable.js'), stub);
      return path.join(d, 'src', 'brink.js');
    };
    const throwsAfterChecks = mk(`const boom = () => { throw new Error('boom'); };
module.exports = { fableCfg: () => ({ enabled: true, warn: [90, 95], pause: 99, max_age_sec: 900, poll: { enabled: true }, switch: { enabled: true } }),
  isFableModel: () => true, readSessionModel: () => 'claude-fable-5-2', maybeSpawnPoll: boom, readFreshFable: boom, readFable: boom, writeFable: boom };`);
    const sbT = sandbox();
    const rT = run(sbT, 'pause', hookInput(sbT), {}, throwsAfterChecks);
    truthy('fable module throwing mid-gate -> allow, exit 0', rT.status === 0 && rT.stdout.trim() === '');
    const rTs = run(sbT, 'stopfail', sfInput(sbT), {}, throwsAfterChecks);
    truthy('fable module throwing in stopfail -> exit 0, silent', rTs.status === 0 && rTs.stdout.trim() === '');
    const throwsOnRequire = mk(`throw new Error('cannot load');`);
    const rR = run(sbT, 'pause', hookInput(sbT), {}, throwsOnRequire);
    truthy('fable module failing to load -> allow, exit 0', rR.status === 0 && rR.stdout.trim() === '');
    const rRs = run(sbT, 'stopfail', sfInput(sbT), {}, throwsOnRequire);
    truthy('fable module failing to load in stopfail -> exit 0', rRs.status === 0 && rRs.stdout.trim() === '');
    const sb5 = sandbox({ state: { five_pct: 95 } });
    const r5 = run(sb5, 'pause', hookInput(sb5), {}, throwsOnRequire);
    truthy('broken fable module never weakens the normal 5h pause', r5.denied && /5h usage limit/.test(r5.reason));
    const proxyThrows = mk(`module.exports = new Proxy({}, { get() { throw new Error('boom'); } });`);
    const rP = run(sbT, 'pause', hookInput(sbT), {}, proxyThrows);
    truthy('fable module whose every property throws -> allow', rP.status === 0 && rP.stdout.trim() === '');
  }

  // ---------------------------------------------------------------- gc
  console.log('gcFlags: fable flag files get their TTLs:');
  {
    const sb = sandbox({ fable: { pct: 91 } }); // a warn run triggers gcFlags()
    const touch = (name, days) => {
      const p = path.join(sb.dir, name); fs.writeFileSync(p, '');
      const t = new Date(Date.now() - days * 86400000); fs.utimesSync(p, t, t);
    };
    touch('fableswitched_old', 9); touch('fableswitched_recent', 7);
    touch('fableswitch_old.json', 9);
    touch('model_old', 15); touch('model_recent', 9);
    touch('notified_fable_warn_90_1', 15);
    run(sb, 'pause', hookInput(sb));
    const have = (n) => fs.existsSync(path.join(sb.dir, n));
    truthy('fableswitched_ older than 8 days swept', !have('fableswitched_old'));
    truthy('fableswitched_ younger than 8 days kept', have('fableswitched_recent'));
    truthy('stray fableswitch_ ctx older than 8 days swept', !have('fableswitch_old.json'));
    truthy('model_ older than 14 days swept', !have('model_old'));
    truthy('model_ younger than 14 days kept', have('model_recent'));
    truthy('old notified_fable_ flag swept', !have('notified_fable_warn_90_1'));
    truthy('the live session\'s own model_ kept', have(`model_${SID}`));
    truthy('fable.json is never swept', have('fable.json'));
  }

  // ---------------------------------------------------------------- install / uninstall
  console.log('install / uninstall: StopFailure hook, idempotent:');
  {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'brink-fgate-i-'));
    temps.push(d);
    const sp = path.join(d, 'settings.json');
    fs.writeFileSync(sp, JSON.stringify({ model: 'opus', hooks: { StopFailure: [{ hooks: [{ type: 'command', command: 'echo foreign-stopfail' }] }] } }, null, 2));
    const ienv = { ...process.env, BRINK_DIR: path.join(d, 'brink'), BRINK_SILENT: '1', BRINK_NO_SCHEDULE: '1' };
    const i1 = spawnSync(process.execPath, [INSTALL, '--settings', sp], { encoding: 'utf8', env: ienv });
    truthy('install exits 0', i1.status === 0);
    truthy('install reports StopFailure(stopfail)', /StopFailure\(stopfail\)/.test(i1.stdout));
    let s = JSON.parse(fs.readFileSync(sp, 'utf8'));
    const brinkStopFail = (st) => ((st.hooks && st.hooks.StopFailure) || []).filter((g) => (g.hooks || []).some((h) => /brink\.js/.test(h.command || '')));
    eq('one brink StopFailure hook', brinkStopFail(s).length, 1);
    truthy('command is `node "<src>/brink.js" claude stopfail`', /^node ".*\/brink\.js" claude stopfail$/.test(brinkStopFail(s)[0].hooks[0].command));
    truthy('foreign StopFailure hook preserved', /foreign-stopfail/.test(JSON.stringify(s.hooks.StopFailure)));
    for (const ev of ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop', 'SessionEnd']) {
      truthy(`${ev} still wired`, /brink\.js/.test(JSON.stringify(s.hooks[ev] || [])));
    }
    const i2 = spawnSync(process.execPath, [INSTALL, '--settings', sp], { encoding: 'utf8', env: ienv });
    truthy('second install: alreadyInstalled', /"alreadyInstalled":true/.test(i2.stdout));
    s = JSON.parse(fs.readFileSync(sp, 'utf8'));
    eq('second install: still one brink StopFailure hook', brinkStopFail(s).length, 1);

    const u1 = spawnSync(process.execPath, [CLI, 'uninstall', '--settings', sp], { encoding: 'utf8', env: ienv });
    truthy('uninstall exits 0', u1.status === 0);
    truthy('uninstall reports StopFailure', /StopFailure/.test(u1.stdout));
    s = JSON.parse(fs.readFileSync(sp, 'utf8'));
    eq('no brink StopFailure hook left', brinkStopFail(s).length, 0);
    truthy('no brink hook left anywhere', !/brink\.js/.test(JSON.stringify(s.hooks || {})));
    truthy('foreign StopFailure hook survived uninstall', /foreign-stopfail/.test(JSON.stringify(s.hooks.StopFailure)));
    const u2 = spawnSync(process.execPath, [CLI, 'uninstall', '--settings', sp], { encoding: 'utf8', env: ienv });
    truthy('second uninstall is a no-op', /Nothing to remove/.test(u2.stdout));

    const sp2 = path.join(d, 'settings2.json');
    fs.writeFileSync(sp2, '{}');
    spawnSync(process.execPath, [INSTALL, '--settings', sp2], { encoding: 'utf8', env: ienv });
    spawnSync(process.execPath, [CLI, 'uninstall', '--settings', sp2], { encoding: 'utf8', env: ienv });
    const s2 = JSON.parse(fs.readFileSync(sp2, 'utf8'));
    truthy('StopFailure key removed entirely when only brink was there', !(s2.hooks && 'StopFailure' in s2.hooks));
  }

  // ---------------------------------------------------------------- brink fable
  console.log('brink fable (read-only status):');
  {
    const sb = sandbox({ cfg: { fable: { enabled: true } } });
    run(sb, 'pause', hookInput(sb)); // leaves a pending switch ctx
    fs.writeFileSync(path.join(sb.dir, 'fable-poll.json'), JSON.stringify({ last_attempt: NOW() - 30, last_ok: NOW() - 30, fail_count: 0, last_error: null }));
    fs.writeFileSync(path.join(sb.dir, 'model_other-opus'), JSON.stringify({ model: 'claude-opus-5-5', t: NOW() }));
    fs.writeFileSync(path.join(sb.dir, 'fableswitched_done-sid'), '');
    const before = fs.readdirSync(sb.dir).sort();
    const r = spawnSync(process.execPath, [CLI, 'fable'], { encoding: 'utf8', env: envFor(sb), timeout: 20000 });
    eq('exit 0', r.status, 0);
    truthy('says ENABLED', /brink fable - ENABLED/.test(r.stdout));
    truthy('prints the merged config', /"pause": 99/.test(r.stdout) && /"continue_prompt"/.test(r.stdout));
    truthy('prints the fable.json reading', /fable\.json: 99% \(source poll\)/.test(r.stdout));
    truthy('prints what the gate would decide', /gate input: 99% .*-> pause/.test(r.stdout));
    truthy('prints the poll state', /last ok \d+s ago/.test(r.stdout));
    truthy('lists the Fable session', new RegExp(`${SID}\\s+claude-fable-5-2`).test(r.stdout));
    truthy('does not list the Opus session', !/other-opus/.test(r.stdout));
    truthy('lists the pending switch', new RegExp(`PENDING\\s+${SID}\\s+trigger pause, pid 4321`).test(r.stdout));
    truthy('lists the finished switch', /DONE\s+done-sid/.test(r.stdout));
    eq('read-only: the brink dir is unchanged', fs.readdirSync(sb.dir).sort(), before);
    const sbOff = sandbox({ cfg: {} });
    const rOff = spawnSync(process.execPath, [CLI, 'fable'], { encoding: 'utf8', env: envFor(sbOff), timeout: 20000 });
    truthy('disabled: says how to opt in', rOff.status === 0 && /disabled \(opt-in/.test(rOff.stdout));
    truthy('help lists brink fable', /brink fable/.test(spawnSync(process.execPath, [CLI, 'help'], { encoding: 'utf8' }).stdout));
  }

  // ---------------------------------------------------------------- doctor
  console.log('brink doctor: Fable checks (warn-only):');
  {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'brink-fgate-doc-'));
    temps.push(d);
    const bd = path.join(d, 'brink');
    fs.mkdirSync(bd, { recursive: true });
    const sp = path.join(d, 'settings.json');
    fs.writeFileSync(sp, JSON.stringify({ statusLine: { type: 'command', command: 'node statusline-brink.js' } }, null, 2));
    spawnSync(process.execPath, [INSTALL, '--settings', sp], { encoding: 'utf8', env: { ...process.env, BRINK_DIR: bd } });
    fs.writeFileSync(path.join(bd, 'state.json'), JSON.stringify({ five_pct: 10, week_pct: 5 }));
    fs.writeFileSync(path.join(bd, 'config.json'), JSON.stringify({ fable: { enabled: true } }));
    const denv = { ...process.env, BRINK_DIR: bd, BRINK_SILENT: '1', BRINK_NO_SCHEDULE: '1', BRINK_CLAUDE_JSON: path.join(d, 'none.json'), CLAUDE_PID: String(process.pid) };
    const r = spawnSync(process.execPath, [CLI, 'doctor', '--no-toast', '--settings', sp], { encoding: 'utf8', env: denv, timeout: 90000 });
    truthy('doctor: fable switch enabled line', /ok +fable switch enabled \(pause at 99%, switch on\)/.test(r.stdout));
    truthy('doctor: StopFailure hook check passes after init', /ok +fable: StopFailure hook installed/.test(r.stdout));
    truthy('doctor: no poll yet is a WARN, not a FAIL', /warn +fable: last usage poll ok and recent - no poll has run yet/.test(r.stdout));
    truthy('doctor: Fable checks add no FAIL', !/FAIL +fable/.test(r.stdout));
    truthy('doctor: still exits 0 on an otherwise healthy sandbox', r.status === 0);
    if (os.platform() === 'win32') {
      truthy('doctor: classifies the terminal from CLAUDE_PID when set', new RegExp(`\\(CLAUDE_PID ${process.pid}\\)`).test(r.stdout));
    }
    // Settings without the StopFailure hook (an install from before 1.4.0).
    const s = JSON.parse(fs.readFileSync(sp, 'utf8'));
    delete s.hooks.StopFailure;
    fs.writeFileSync(sp, JSON.stringify(s, null, 2));
    const r2 = spawnSync(process.execPath, [CLI, 'doctor', '--no-toast', '--settings', sp], { encoding: 'utf8', env: denv, timeout: 90000 });
    truthy('doctor: missing StopFailure hook is a warn with the fix', /warn +fable: StopFailure hook installed - run: brink init/.test(r2.stdout));
    truthy('doctor: missing StopFailure hook does not fail doctor', r2.status === 0);
    fs.writeFileSync(path.join(bd, 'config.json'), JSON.stringify({}));
    const r3 = spawnSync(process.execPath, [CLI, 'doctor', '--no-toast', '--settings', sp], { encoding: 'utf8', env: denv, timeout: 90000 });
    truthy('doctor: disabled feature is an info line, not a warn', /info +fable switch disabled/.test(r3.stdout) && !/warn +fable/.test(r3.stdout));
  }

  for (const t of temps) { try { fs.rmSync(t, { recursive: true, force: true }); } catch {} }
  console.log('');
  if (fail) { console.log('SOME FAILED'); process.exit(1); } else { console.log('ALL PASS'); }
})().catch((e) => { console.log('  FAIL: test harness crashed: ' + (e && e.stack || e)); process.exit(1); });
