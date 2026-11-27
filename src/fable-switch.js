#!/usr/bin/env node
// Brink — Fable switch actor (v1.4 "Fable switch", agent B).
//
//   node fable-switch.js --dir <brink dir> --sid <session id>
//
// Spawned DETACHED by the gate (brink.js: PreToolUse pause on the Fable weekly limit,
// or the StopFailure "You've hit your Fable limit" backstop) after it wrote
// fableswitch_<sid>.json. It switches the SAME live session, in the SAME terminal
// window, from Fable to Opus by typing into the TUI — the only thing that can change a
// running session's model / effort / ultracode (no hook output and no settings
// hot-reload does):
//   1. once-guard: fableswitched_<sid> (O_EXCL) — a sid is never switched twice
//      automatically, whatever the outcome
//   2. wait until the main turn is over and the TUI accepts input (busy marker gone /
//      transcript settled; core/fable-switch-plan.js idleState), refusing anything
//      that is not a Claude Code CLI process in an injectable terminal; then the slow
//      pre-inject probe, the F9 shared-window check (5h/7d at their pause threshold ->
//      nothing is typed, 'shared-window-paused') and a FINAL fresh idle evaluation
//   3. join the shared snapshot of the saved defaults the commands change
//      (DIR/fable-effort-snapshot.json: effortLevel, model, modelSettings[*].effortLevel)
//   4. type the plan (core/fable-switch-plan.js buildSequence) through
//      inject-continue.ps1: /model -> Enter -> /effort -> Enter -> /effort ultracode on
//      -> Enter -> continue prompt — GATED: each command's own output ("Set model to",
//      "Set effort level to", "Ultracode on") must be in the transcript before the next
//      keystroke, and no turn may have started since the idle verdict; the first miss
//      stops everything (no further command, no continue prompt)
//   5. verify against the session's own transcript (model, effort, ultracode, then the
//      main-thread api model)
//   6. put the saved defaults back with compare-and-set (`/effort xhigh` and `/model`
//      save them permanently; the running session keeps its values in memory)
//   7. delete fableswitch_<sid>.json
// Everything is logged to <session dir>/fable-switch.log (the dir HANDOFF.md lives in).
// Always exits 0: this runs detached, nobody is waiting on its status.
//
// Test seams (never set in production):
//   BRINK_FABLE_INJECT        path to a fake injector (a .js runs under node) used
//                             instead of powershell inject-continue.ps1; same argv
//   BRINK_FABLE_FAST=1        shrink every wait (poll, step delay, idle wait, verify)
//   BRINK_PID_ALIVE_OVERRIDE  "1" alive (same process) / "0" gone / "mismatch" alive
//                             but a different start time (pid reuse)
//   BRINK_DETECT_OVERRIDE     fabricated terminal detection JSON, either
//                             {HasWinConsole,Terminal,Confidence} or {Injectable,...};
//                             an ExecutablePath field pins the process image path
//   BRINK_SETTINGS_PATH       settings.json to snapshot/restore instead of ~/.claude's
//   BRINK_SILENT=1            no toasts (notify.js); every toast is also logged
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const paths = require('./core/paths');
const { busyMarkerPath, watchdogCfg } = require('./core/watchdog');
const plan = require('./core/fable-switch-plan');
const fable = require('./core/fable');
const { sharedWindowsPause } = require('./core/shared-windows');

const INJECTOR = path.join(__dirname, 'inject-continue.ps1');
const FAST = process.env.BRINK_FABLE_FAST === '1';
const TIMING = {
  pollMs: FAST ? 25 : 1000,
  verifyMs: FAST ? 1500 : 60000,
  verifyPollMs: FAST ? 25 : 1000,
  stepConfirmMs: FAST ? 400 : 8000, // per command: its own output must show up within this

  injectTimeoutMs: 30000,
  tailBytes: 256 * 1024,
};
const stepDelay = (ms) => (FAST ? 10 : ms);
const idleWaitMs = (sec) => (FAST ? Math.min(sec * 1000, 1500) : sec * 1000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function sleepSync(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {} }
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nowSec = () => Math.floor(Date.now() / 1000);
function toSec(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v > 1e12 ? v / 1000 : v);
  if (typeof v === 'string' && v.trim()) { const ms = Date.parse(v); if (Number.isFinite(ms)) return Math.floor(ms / 1000); }
  return null;
}

function readJson(p) {
  try {
    const raw = fs.readFileSync(p, 'utf8');
    return JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
  } catch { return null; }
}

function argVal(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

// ---------------------------------------------------------------- settings.json I/O

function settingsPath() {
  return process.env.BRINK_SETTINGS_PATH || path.join(os.homedir(), '.claude', 'settings.json');
}

// raw text -> { obj, bom, eol, indent, trailingNewline } | null (unparseable).
// The format facts are kept so a rewrite changes nothing but the restored values.
function parseSettingsText(raw) {
  if (typeof raw !== 'string') return null;
  const bom = raw.charCodeAt(0) === 0xFEFF;
  const body = bom ? raw.slice(1) : raw;
  let obj;
  try { obj = JSON.parse(body); } catch { return null; }
  if (!isObj(obj)) return null;
  const ind = /^([ \t]+)"/m.exec(body);
  return {
    obj,
    bom,
    eol: /\r\n/.test(body) ? '\r\n' : '\n',
    indent: ind ? ind[1] : '  ',
    trailingNewline: /\r?\n$/.test(body),
  };
}

function formatSettings(info, obj) {
  let text = JSON.stringify(obj, null, info && info.indent ? info.indent : 2);
  const eol = info && info.eol === '\r\n' ? '\r\n' : '\n';
  if (eol === '\r\n') text = text.replace(/\n/g, '\r\n');
  if (!info || info.trailingNewline !== false) text += eol;
  if (info && info.bom) text = '﻿' + text;
  return text;
}

// -> { missing:true } | { info } | null (exists but unreadable / not a JSON object)
function readSettings(p) {
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); } catch (e) { return e && e.code === 'ENOENT' ? { missing: true } : null; }
  const info = parseSettingsText(raw);
  return info ? { info } : null;
}

// Temp file in the same directory + rename (atomic replace on NTFS). Writes through a
// symlinked settings.json to its target rather than replacing the link. A rename that
// keeps failing (the file held open without delete-sharing) falls back to an in-place
// write — the content is complete either way.
function writeSettingsAtomic(p, text) {
  let real = p;
  try { real = fs.realpathSync(p); } catch {}
  const tmp = `${real}.brink-tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    for (let i = 0; i < 5; i++) {
      try { fs.renameSync(tmp, real); return; } catch { sleepSync(100); }
    }
    fs.writeFileSync(real, text, 'utf8');
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

// ---------------------------------------------------------------- shared saved-defaults snapshot
// Review finding: the Fable weekly bucket is account-wide, so every Fable session pauses
// at once and each gets its own actor. With a per-actor in-memory snapshot, an actor that
// snapshots AFTER another actor's `/effort xhigh` saved xhigh records xhigh as "the
// original" and, restoring last, makes it permanent. So the FIRST actor to type takes the
// snapshot into DIR/fable-effort-snapshot.json (minimal key projection, never the whole
// settings file) and lists itself; later actors join and reuse it instead of reading
// settings.json. Every actor restores on leave with the compare-and-set rule
// (plan.restoreSavedDefaults: a key moves only while it still holds what the switch
// wrote), so restores are idempotent and another session's `/effort high` is left alone;
// the last actor out deletes the file. A tiny O_EXCL lock serialises join/leave.
const SNAP_FILE = 'fable-effort-snapshot.json';
const SNAP_LOCK = 'fable-effort.lock';
const SNAP_LOCK_STALE_MS = 30000;

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}

function writeJsonAtomic(p, obj) {
  const tmp = `${p}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
  try { fs.renameSync(tmp, p); } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
}

// -> { locked:true, value } | { locked:false, error }
function withSnapLock(dir, fn) {
  const lp = path.join(dir, SNAP_LOCK);
  const deadline = Date.now() + (FAST ? 3000 : 10000);
  for (;;) {
    let fd;
    try { fd = fs.openSync(lp, 'wx'); } catch (e) {
      if (!e || e.code !== 'EEXIST') return { locked: false, error: e ? e.message : 'lock failed' };
      try { if (Date.now() - fs.statSync(lp).mtimeMs > SNAP_LOCK_STALE_MS) { fs.unlinkSync(lp); continue; } } catch {}
      if (Date.now() >= deadline) return { locked: false, error: 'lock busy' };
      sleepSync(25);
      continue;
    }
    try { fs.writeSync(fd, String(process.pid)); } catch {}
    try { fs.closeSync(fd); } catch {}
    try { return { locked: true, value: fn() }; } finally { try { fs.unlinkSync(lp); } catch {} }
  }
}

function freshPre(sp) {
  const s = readSettings(sp);
  if (!s) return null; // exists but unreadable: no snapshot, no restore
  return { pre: s.missing ? {} : plan.savedDefaultsSnapshot(s.info.obj), missing: !!s.missing };
}

// opts: { pid (default process.pid), sid, maxAgeSec, alive (pid -> bool) } — pid/alive
// are test seams for simulating several actors in one process.
// -> { mode: 'created'|'joined'|'private', pre, missing } | null (settings unreadable)
function joinSavedDefaults(dir, sp, opts) {
  const o = opts || {};
  const me = o.pid || process.pid;
  const alive = o.alive || pidAlive;
  const file = path.join(dir, SNAP_FILE);
  const r = withSnapLock(dir, () => {
    const now = nowSec();
    let snap = readJson(file);
    if (!(isObj(snap) && isObj(snap.pre) && Array.isArray(snap.actors))) snap = null;
    if (snap) {
      snap.actors = snap.actors.filter((a) => isObj(a) && a.pid !== me && alive(a.pid));
      const young = Number.isFinite(snap.created) && now - snap.created <= (o.maxAgeSec || 1800);
      if (snap.settings_path !== sp) {
        // Another settings file's switch is in flight (only happens under test seams):
        // never touch its snapshot — keep a private one.
        if (snap.actors.length) { const f = freshPre(sp); return f ? { mode: 'private', ...f } : null; }
        snap = null;
      } else if (!snap.actors.length && !young) {
        snap = null; // leftover of a crashed run, too old to trust over today's file
      }
    }
    let mode = 'joined';
    if (!snap) {
      const f = freshPre(sp);
      if (!f) return null;
      snap = { v: 1, created: now, settings_path: sp, missing: f.missing, pre: f.pre, actors: [] };
      mode = 'created';
    }
    snap.actors.push({ pid: me, sid: o.sid || null, joined: now });
    writeJsonAtomic(file, snap);
    return { mode, pre: snap.pre, missing: !!snap.missing };
  });
  if (r.locked) return r.value;
  const f = freshPre(sp); // lock unavailable: a private snapshot is still better than none
  return f ? { mode: 'private', ...f } : null;
}

// restore(pre) does the actual compare-and-set write; it runs under the lock so two
// actors never interleave their settings.json rewrites. -> restore()'s return value.
function leaveSavedDefaults(dir, sp, joined, restore, opts) {
  if (!joined) return null;
  const o = opts || {};
  const me = o.pid || process.pid;
  const alive = o.alive || pidAlive;
  const file = path.join(dir, SNAP_FILE);
  if (joined.mode === 'private') return restore(joined.pre);
  const r = withSnapLock(dir, () => {
    const snap = readJson(file);
    const mine = isObj(snap) && snap.settings_path === sp && isObj(snap.pre);
    const out = restore(mine ? snap.pre : joined.pre);
    if (mine) {
      const rest = (Array.isArray(snap.actors) ? snap.actors : []).filter((a) => isObj(a) && a.pid !== me && alive(a.pid));
      if (rest.length) { snap.actors = rest; writeJsonAtomic(file, snap); } else { try { fs.unlinkSync(file); } catch {} }
    }
    return out;
  });
  return r.locked ? r.value : restore(joined.pre); // compare-and-set keeps an unlocked restore safe
}

// ---------------------------------------------------------------- target process

function sameStart(recorded, live) {
  if (!recorded || !live) return null; // unknown
  if (recorded === live) return true;
  const a = Date.parse(recorded); const b = Date.parse(live);
  return Number.isFinite(a) && Number.isFinite(b) ? a === b : false;
}

// One hidden PowerShell: the pid's CIM row (+ terminal detection via the same
// detect-terminal.ps1 resume-dispatch.ps1 uses). -EncodedCommand: no quoting at all.
function psProbe(pid, withDetect) {
  const det = path.join(__dirname, 'detect-terminal.ps1').replace(/'/g, "''");
  const lines = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"`,
    '$o = [ordered]@{ alive = [bool]$p }',
    'if ($p) {',
    "  $o.start_time = ([datetime]$p.CreationDate).ToString('o')",
    '  $o.exe = $p.ExecutablePath',
    '  $o.name = $p.Name',
  ];
  if (withDetect) {
    lines.push(`  . '${det}'`,
      `  $d = Detect-ClaudeTerminal -TargetPid ${pid}`,
      '  if ($d) { $o.terminal = $d.Terminal; $o.has_win_console = [bool]$d.HasWinConsole; $o.confidence = $d.Confidence }');
  }
  lines.push('}', '$o | ConvertTo-Json -Compress');
  try {
    const enc = Buffer.from(lines.join('\n'), 'utf16le').toString('base64');
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc],
      { encoding: 'utf8', timeout: 30000, windowsHide: true });
    const last = (r.stdout || '').trim().split(/\r?\n/).pop();
    const o = JSON.parse(last);
    return isObj(o) ? o : null;
  } catch { return null; }
}

// -> { alive, startMatches (true|false|null=unknown), exe (string|null; undefined =
//      test override without ExecutablePath: not checked), terminal, injectable } | null
function probe(pid, recordedStart) {
  const ovA = process.env.BRINK_PID_ALIVE_OVERRIDE;
  const useA = ovA === '1' || ovA === '0' || ovA === 'mismatch';
  let det = null;
  if (process.env.BRINK_DETECT_OVERRIDE) {
    try { det = JSON.parse(process.env.BRINK_DETECT_OVERRIDE); } catch {}
    if (!isObj(det)) det = {};
  }
  let ps = null;
  if (!useA || !det) {
    if (os.platform() !== 'win32') return null;
    ps = psProbe(pid, !det);
    if (!ps) return null;
  }
  const out = {};
  if (useA) {
    out.alive = ovA !== '0';
    out.startMatches = ovA === 'mismatch' ? false : (out.alive ? true : null);
  } else {
    out.alive = !!ps.alive;
    out.startMatches = ps.alive ? sameStart(recordedStart, ps.start_time) : null;
  }
  if (det && typeof det.ExecutablePath === 'string') out.exe = det.ExecutablePath;
  else if (ps) out.exe = typeof ps.exe === 'string' && ps.exe ? ps.exe : null;
  else out.exe = undefined;
  const d = det || { HasWinConsole: ps.has_win_console, Terminal: ps.terminal, Confidence: ps.confidence };
  out.terminal = typeof d.Terminal === 'string' ? d.Terminal : 'Unknown';
  out.injectable = typeof d.Injectable === 'boolean' ? d.Injectable
    : !!(d.HasWinConsole && (d.Terminal === 'WindowsTerminal' || d.Terminal === 'Conhost') && d.Confidence !== 'Low');
  return out;
}

// Cheap per-second liveness (no PowerShell). The full probe (start time) runs before
// the wait and again right before typing, which is what catches pid reuse.
function aliveCheap(pid) {
  const ov = process.env.BRINK_PID_ALIVE_OVERRIDE;
  if (ov === '1' || ov === 'mismatch') return true;
  if (ov === '0') return false;
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}

function isCliTarget(exe) {
  if (exe === undefined) return true; // test override that does not pin a path
  if (plan.isCliExecutable(exe, null)) return true;
  if (!exe || plan.isDesktopAppPath(exe)) return false;
  // Spawn-free PATH scan (fable-poll.js resolveClaude), NOT core/claude-exe.js: that one
  // runs PowerShell / where.exe without windowsHide, and this actor is a DETACHED process
  // with no console, so every such spawn would flash a visible console window.
  let resolved = '';
  try {
    const t = require('./fable-poll').resolveClaude();
    if (t && t.cmd && t.cmd !== process.execPath) resolved = t.cmd;
  } catch {}
  return plan.isCliExecutable(exe, resolved);
}

// ---------------------------------------------------------------- transcript

function readSlice(p, from, max) {
  let fd;
  try {
    fd = fs.openSync(p, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, Math.min(from, size));
    const len = Math.min(size - start, max);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    return buf.toString('utf8');
  } catch { return ''; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

function fileSize(p) { try { return fs.statSync(p).size; } catch { return -1; } }

// Transcript watcher for the idle wait: stable time + the last turn's state, re-parsed
// only when the file changed.
function transcriptWatcher(tp) {
  let key = null; let turn = null;
  return () => {
    if (!tp) return { stableMs: Infinity, turn: null };
    let st;
    try { st = fs.statSync(tp); } catch { return { stableMs: Infinity, turn: null }; }
    const k = st.size + ':' + st.mtimeMs;
    if (k !== key) {
      key = k;
      turn = plan.lastTurnState(readSlice(tp, Math.max(0, st.size - TIMING.tailBytes), TIMING.tailBytes));
    }
    return { stableMs: Math.max(0, Date.now() - st.mtimeMs), turn };
  };
}

// Evidence written since the pre-injection size, and never older than the injection
// start (a rewritten / shorter file is re-read whole, filtered by time instead).
function evidenceSince(tp, offset, sinceIso) {
  if (!tp) return plan.transcriptEvidence([], 0);
  const size = fileSize(tp);
  const from = size >= offset ? offset : 0;
  return plan.transcriptEvidence(readSlice(tp, from, 64 * 1024 * 1024), sinceIso);
}

// Did a model turn start since byte offset `from` (the idle verdict)? A transcript that
// vanished or shrank (rewritten) cannot prove quiet, so it counts as activity.
function activitySince(tp, from) {
  const size = fileSize(tp);
  if (size < 0 || size < from) return true;
  if (size === from) return false;
  return plan.turnActivity(readSlice(tp, from, 64 * 1024 * 1024));
}

// Has THIS command's own local-command output arrived since `from` (its pre-typing
// size)? Per-step gate (review finding): the next command is only typed once the
// previous one demonstrably took — otherwise a `/effort xhigh` meant for Opus could land
// on Fable (and save claude-fable-*'s effort default) or in an open dialog.
function stepConfirmed(cmd, tp, from, sinceIso, swModel) {
  const ev = evidenceSince(tp, from, sinceIso);
  if (/^\/model /.test(cmd)) return ev.modelSet && matchesTarget(swModel, ev.modelSetTo);
  if (cmd === '/effort ultracode on') return ev.ultracodeOn;
  const m = /^\/effort (\w+)$/.exec(cmd);
  if (!m) return false;
  if (ev.effortSet === m[1]) return true;
  // Tolerate an "already at <level>" style reply when the level was set before.
  const tail = readSlice(tp, fileSize(tp) >= from ? from : 0, 4 * 1024 * 1024);
  const re = new RegExp(`<local-command-stdout>[^<]*\\beffort\\b[^<]*\\balready\\b[^<]*\\b${m[1]}\\b`, 'i');
  return re.test(tail);
}

// ---------------------------------------------------------------- injection

function inject(pid, step, logFile) {
  if (step.kind === 'command' && !plan.isAllowedCommand(step.text)) return { ok: false, status: null, why: 'not on the allowlist' };
  if (step.kind === 'prompt' && !plan.promptAllowed(step.text)) return { ok: false, status: null, why: 'prompt fails the guard' };
  const args = ['-TargetPid', String(pid)];
  if (step.kind === 'confirm') args.push('-EnterOnly');
  else args.push('-Text', step.text);
  if (logFile) args.push('-LogFile', logFile);
  const fake = process.env.BRINK_FABLE_INJECT;
  let cmd; let argv;
  if (fake) {
    if (/\.js$/i.test(fake)) { cmd = process.execPath; argv = [fake, ...args]; } else { cmd = fake; argv = args; }
  } else {
    cmd = 'powershell';
    argv = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', INJECTOR, ...args];
  }
  try {
    const r = spawnSync(cmd, argv, { encoding: 'utf8', timeout: TIMING.injectTimeoutMs, windowsHide: true });
    return { ok: r.status === 0, status: r.status, out: (r.stdout || '').trim().slice(0, 300), why: r.error ? r.error.message : null };
  } catch (e) { return { ok: false, status: null, why: e.message }; }
}

// ---------------------------------------------------------------- labels

function modelLabel(model) {
  if (model === 'opus' || model === 'claude-opus-5-5') return 'Opus';
  if (model === 'sonnet') return 'Sonnet';
  return 'the default model';
}

function matchesTarget(model, text) {
  if (typeof text !== 'string' || !text) return false;
  if (fable.isFableModel(text)) return false;
  if (model === 'opus' || model === 'claude-opus-5-5') return /opus/i.test(text);
  if (model === 'sonnet') return /sonnet/i.test(text);
  return true; // default: anything that is not Fable
}

// ---------------------------------------------------------------- main

async function run(argv) {
  const dir = argVal(argv, '--dir') || process.env.BRINK_DIR || path.join(os.homedir(), '.claude', 'brink');
  const sid = argVal(argv, '--sid');
  if (!sid) return 'no-sid';
  // notify.js reads its notify.* config from BRINK_DIR; point it at the same dir.
  if (!process.env.BRINK_DIR) process.env.BRINK_DIR = dir;
  const { notify } = require('./notify');

  const safe = paths.sanitizeSid(sid);
  const ctxFile = path.join(dir, `fableswitch_${safe}.json`);
  const onceFile = path.join(dir, `fableswitched_${safe}`);

  // 1. context + once-guard
  const ctx = readJson(ctxFile);
  if (!isObj(ctx)) return 'no-ctx';
  if (fs.existsSync(onceFile)) return 'already-ran';
  const started = nowSec();
  const flag = { sid, actor_pid: process.pid, started, trigger: ctx.trigger || null };
  try {
    const fd = fs.openSync(onceFile, 'wx');
    try { fs.writeSync(fd, JSON.stringify(flag)); } finally { fs.closeSync(fd); }
  } catch { return 'already-ran'; } // EEXIST: another actor won the race

  // Session dir: the one HANDOFF.md was written to (kept inside the brink dir).
  let sdir = null;
  if (typeof ctx.handoff === 'string' && ctx.handoff) {
    const d = path.dirname(ctx.handoff);
    if (path.resolve(d).toLowerCase().startsWith(path.resolve(dir).toLowerCase() + path.sep)) sdir = d;
  }
  if (!sdir) sdir = paths.sessionDir(dir, ctx.cwd, sid);
  const logFile = path.join(sdir, 'fable-switch.log');
  const log = (m) => {
    try {
      fs.mkdirSync(sdir, { recursive: true });
      fs.appendFileSync(logFile, `${new Date().toISOString()} [fable-switch] ${m}\n`, 'utf8');
    } catch {}
  };
  const toast = async (m) => { log('toast: ' + m); try { await notify(m); } catch {} };

  let result = 'error';
  let snap = null; // { path, joined (joinSavedDefaults result) } once the snapshot is held
  let ev = null;
  const rawCfg = readJson(path.join(dir, 'config.json')) || {};
  const fcfg = fable.fableCfg(rawCfg);
  const sw = fcfg.switch;
  // The model the session was on when the switch was lined up (normally claude-fable-*):
  // the restore also guards that id's saved effort.
  const fableModelAtStart = fable.readSessionModel(dir, sid);
  try {
    log(`actor start sid=${sid} trigger=${ctx.trigger || '?'} pid=${ctx.pid || '?'} actor=${process.pid}`);
    let seq;
    try { seq = plan.buildSequence(sw, sw.continue_prompt); } catch (e) {
      log('plan rejected: ' + e.message);
      result = 'refused';
      await toast('Fable switch failed (invalid fable.switch config) - switch the model yourself with /model opus');
      return result;
    }
    const cmds = seq.filter((s) => s.kind === 'command').map((s) => s.text);
    const manual = `run ${cmds.join(', ')} yourself`;
    log('plan: ' + seq.map((s) => (s.kind === 'confirm' ? '<Enter>' : s.kind === 'prompt' ? '<continue prompt>' : s.text)).join(' | '));

    const pid = parseInt(ctx.pid, 10);
    if (!Number.isFinite(pid) || pid <= 0) {
      log('no session pid in the switch context - cannot type into the session');
      result = 'refused';
      await toast(`Fable limit reached: Brink could not find this session's process - ${manual}`);
      return result;
    }
    if (os.platform() !== 'win32' && !process.env.BRINK_FABLE_INJECT) {
      log(`platform ${os.platform()} has no console injector`);
      result = 'refused';
      await toast(`Fable limit reached: automatic switch is Windows-only - ${manual}`);
      return result;
    }

    const recordedStart = typeof ctx.start_time === 'string' && ctx.start_time ? ctx.start_time : null;
    const checkTarget = async (when) => {
      const pr = probe(pid, recordedStart);
      if (!pr) { log(`${when}: could not inspect pid ${pid}`); result = 'refused'; await toast(`Fable switch skipped: could not inspect the session process - ${manual}`); return false; }
      if (!pr.alive || pr.startMatches === false) {
        log(`${when}: session gone (alive=${pr.alive} sameStart=${pr.startMatches})`);
        result = 'gone';
        await toast('Fable switch skipped: session gone');
        return false;
      }
      if (pr.startMatches === null) log(`${when}: no recorded start time - pid-reuse guard unavailable`);
      if (!isCliTarget(pr.exe)) {
        log(`${when}: pid ${pid} is not a Claude Code CLI process (exe=${pr.exe}) - toast only`);
        result = 'refused';
        await toast(`Fable limit reached: this session is not a CLI terminal Brink can type into - ${manual}`);
        return false;
      }
      if (!pr.injectable) {
        log(`${when}: terminal not injectable (Terminal=${pr.terminal}) - toast only`);
        result = 'refused';
        await toast(`Fable limit reached: this terminal (${pr.terminal}) cannot be typed into - ${manual}`);
        return false;
      }
      return pr;
    };
    const hatch = () => {
      if (fs.existsSync(path.join(dir, 'DISABLED'))) return 'brink off';
      if (fs.existsSync(path.join(dir, 'released_' + safe))) return 'brink release';
      return null;
    };

    // Without the session's own transcript nothing below can be gated or verified, and
    // typing commands blind is exactly what the per-step gate exists to prevent.
    const tp = typeof ctx.transcript_path === 'string' && ctx.transcript_path ? ctx.transcript_path : null;
    if (!tp) {
      log('no transcript path in the switch context - cannot confirm a single step, not typing');
      result = 'refused';
      await toast(`Fable limit reached: Brink cannot follow this session's transcript - ${manual}`);
      return result;
    }

    // 2. initial check, then wait for the turn to end
    const first = await checkTarget('pre-wait');
    if (!first) return result;

    const wd = watchdogCfg(rawCfg).mode !== 'off';
    const marker = busyMarkerPath(dir, sid);
    const watch = transcriptWatcher(tp);
    const waitMs = idleWaitMs(sw.idle_wait_sec);
    const deadline = Date.now() + waitMs;
    const created = toSec(ctx.created) || started;
    const sample = (startMatches) => {
      const t = watch();
      return { busyMarkerExists: fs.existsSync(marker), pidAlive: aliveCheap(pid), startTimeMatches: startMatches,
        transcriptStableMs: t.stableMs, lastAssistantStopReason: t.turn, watchdogOn: wd };
    };
    const describe = (s) => (s ? `marker=${s.busyMarkerExists} turn=${s.lastAssistantStopReason} stableMs=${Math.round(s.transcriptStableMs)} watchdog=${wd}` : '');
    let pr = null;
    let idleOffset = 0;
    for (;;) {
      let state = 'busy'; let last = null;
      for (;;) {
        const h = hatch();
        if (h) { state = 'hatch:' + h; break; }
        last = sample(first.startMatches);
        state = plan.idleState(last);
        if (state !== 'busy' || Date.now() >= deadline) break;
        await sleep(TIMING.pollMs);
      }
      if (state.startsWith('hatch:')) {
        log(`skipped: ${state.slice(6)} is active`);
        result = 'skipped';
        await toast(`Fable switch skipped (${state.slice(6)} is active) - ${manual}`);
        return result;
      }
      if (state === 'gone') { log('session gone while waiting (' + describe(last) + ')'); result = 'gone'; await toast('Fable switch skipped: session gone'); return result; }
      if (state !== 'idle') {
        log(`still busy after ${Math.round(waitMs / 1000)} s (${describe(last)}) - not typing into a busy session`);
        result = 'busy-timeout';
        await toast(`Fable switch skipped: the session stayed busy - ${manual}`);
        return result;
      }
      idleOffset = Math.max(0, fileSize(tp));
      log('idle (' + describe(last) + ')');

      // Already off Fable (switched by hand while we waited)?
      const mrec = readJson(path.join(dir, (fable.MODEL_PREFIX || 'model_') + safe));
      if (isObj(mrec) && typeof mrec.model === 'string' && !fable.isFableModel(mrec.model) && (toSec(mrec.t) || 0) >= created) {
        log(`session already on ${mrec.model} - nothing to switch`);
        result = 'skipped';
        return result;
      }
      // The slow pre-inject probe (a CIM snapshot, ~1.5 s) runs BEFORE the final idle
      // evaluation, not after it (review finding): the last look before the first
      // keystroke must be the cheap, fresh one below.
      pr = await checkTarget('pre-inject');
      if (!pr) return result;
      // F9: the shared 5h/7d windows always win (core/shared-windows.js — the verdict the
      // PreToolUse gate reaches). They can cross their pause threshold while this actor
      // waits; an Opus xhigh + ultracode turn would then run into that wall.
      const shared = sharedWindowsPause(dir, rawCfg);
      if (shared) {
        log(`shared ${shared.window} window at ${Math.round(shared.pct)}% (pause decision${shared.projected ? ', projected' : ''}) - not switching`);
        result = 'shared-window-paused';
        await toast(`Fable switch held: the shared ${shared.window} window is at ${Math.round(shared.pct)}% - switching to Opus now would hit the same limit. Continue after the ${shared.window} reset; Brink switches then`);
        return result;
      }
      // Final idle evaluation: still idle NOW, and no turn started since the verdict.
      const again = sample(pr.startMatches);
      const st2 = plan.idleState(again);
      if (st2 === 'idle' && !activitySince(tp, idleOffset)) break;
      if (st2 === 'gone') { log('session gone during the pre-inject checks'); result = 'gone'; await toast('Fable switch skipped: session gone'); return result; }
      if (Date.now() >= deadline) {
        log(`busy again during the pre-inject checks and the idle wait is over (${describe(again)}) - not typing`);
        result = 'busy-timeout';
        await toast(`Fable switch skipped: the session stayed busy - ${manual}`);
        return result;
      }
      log(`the session got busy again during the pre-inject checks (${describe(again)}) - waiting again`);
      await sleep(TIMING.pollMs);
    }

    // 3. join (or take) the shared snapshot of the saved defaults the commands change
    if (sw.restore_effort_default) {
      const sp = settingsPath();
      const maxAgeSec = (Number.isFinite(sw.idle_wait_sec) ? sw.idle_wait_sec : 600) + 900;
      const joined = joinSavedDefaults(dir, sp, { sid, maxAgeSec });
      if (!joined) log(`settings ${sp} unreadable - saved defaults will NOT be restored`);
      else {
        snap = { path: sp, joined };
        const p0 = joined.pre || {};
        const id = plan.targetModelId(sw.model);
        log(`saved-defaults snapshot (${joined.mode}): effortLevel=${JSON.stringify(p0.effortLevel)} model=${JSON.stringify(p0.model)} ` +
          `${id || '?'}.effortLevel=${JSON.stringify(id && isObj(p0.modelSettings) && isObj(p0.modelSettings[id]) ? p0.modelSettings[id].effortLevel : undefined)}`);
      }
    }

    // 4. type the plan — a gated state machine: every command must show its own output
    // in the transcript (after its confirm Enter) before the next keystroke goes in, and
    // the session must not have started a turn since the idle verdict.
    const offset = Math.max(0, fileSize(tp));
    const sinceIso = new Date(Date.now() - 2000).toISOString();
    const injLog = path.join(sdir, 'fable-inject.log');
    let failedAt = null;    // injector failure
    let unconfirmed = null; // a command whose output never showed up
    let busyAgain = null;   // the session started working mid-sequence
    let earlyModel = null;  // the model_<sid> value before the pre-prompt record, if one was made
    let stepFrom = offset; let stepIso = sinceIso; let pendingCmd = null;
    const confirmed = new Set();
    for (let i = 0; i < seq.length; i++) {
      const step = seq[i];
      if (i > 0) await sleep(stepDelay(sw.step_delay_ms));
      if (!aliveCheap(pid)) { failedAt = `step ${i + 1}: session process gone`; break; }
      if (step.kind !== 'confirm') {
        const h = hatch();
        if (h) { busyAgain = `${h} became active`; break; }
        if (activitySince(tp, idleOffset)) { busyAgain = `a turn started before step ${i + 1} (${step.kind === 'prompt' ? 'continue prompt' : step.text})`; break; }
      }
      if (step.kind === 'command') {
        stepFrom = Math.max(0, fileSize(tp));
        stepIso = new Date(Date.now() - 1000).toISOString();
        pendingCmd = step.text;
      }
      if (step.kind === 'prompt') {
        // The continue prompt starts a new turn at once, and its first tool call goes
        // through the gate, which judges this session by model_<sid>. Record the switch
        // as soon as the TUI confirmed it ("Set model to ..."), BEFORE the prompt — else
        // that first call could race the post-prompt verification (or a lagging
        // statusline refresh), still read Fable and be denied again.
        const e0 = evidenceSince(tp, offset, sinceIso);
        if (e0.modelSet && matchesTarget(sw.model, e0.modelSetTo)) {
          earlyModel = fable.readSessionModel(dir, sid) || '';
          fable.recordSessionModel(dir, sid, plan.targetModelId(sw.model) || sw.model);
          log(`model switch confirmed before the prompt (${JSON.stringify(e0.modelSetTo)}) - model_<sid> updated`);
        }
      }
      const r = inject(pid, step, injLog);
      const label = step.kind === 'confirm' ? '<Enter>' : step.kind === 'prompt' ? '<continue prompt>' : step.text;
      log(`step ${i + 1}/${seq.length} ${label} -> ${r.ok ? 'ok' : 'FAILED'} (exit=${r.status}${r.why ? ' ' + r.why : ''})`);
      try {
        const il = fs.readFileSync(injLog, 'utf8').split(/\r?\n/).filter(Boolean);
        for (const l of il) log('  inj| ' + l);
        fs.unlinkSync(injLog);
      } catch {}
      if (!r.ok) { failedAt = `step ${i + 1} (${label})`; break; }
      if (step.kind === 'confirm' && pendingCmd) {
        // The confirm Enter accepted a "Switch model?" / "Change effort level?" dialog if
        // one opened; now this command's own output must be in the transcript.
        const until = Date.now() + TIMING.stepConfirmMs;
        let okStep = false;
        for (;;) {
          okStep = stepConfirmed(pendingCmd, tp, stepFrom, stepIso, sw.model);
          if (okStep || Date.now() >= until) break;
          await sleep(TIMING.verifyPollMs);
        }
        log(`after ${pendingCmd}: ${okStep ? 'confirmed by the session' : 'NOT confirmed'}`);
        if (!okStep) { unconfirmed = pendingCmd; break; }
        confirmed.add(pendingCmd);
        pendingCmd = null;
      }
    }

    // 5. verify
    if (failedAt || unconfirmed || busyAgain) {
      if (failedAt) log('injection stopped at ' + failedAt);
      if (unconfirmed) log(`stopped: ${unconfirmed} was not confirmed within ${Math.round(TIMING.stepConfirmMs / 1000)} s - nothing more typed, no continue prompt`);
      if (busyAgain) log(`stopped: ${busyAgain} - nothing more typed, no continue prompt`);
      result = busyAgain ? 'aborted-busy' : 'failed';
      await sleep(stepDelay(sw.step_delay_ms)); // let a half-typed /effort settle before the restore
      if (failedAt) await toast(`Fable switch failed - ${manual}`);
      else if (unconfirmed) await toast(`Fable switch stopped: the session did not confirm ${unconfirmed} - ${manual}`);
      else await toast(`Fable switch stopped: the session started working again - ${manual}`);
      return result;
    }
    const vDeadline = Date.now() + TIMING.verifyMs;
    for (;;) {
      ev = evidenceSince(tp, offset, sinceIso);
      const local = ev.modelSet && matchesTarget(sw.model, ev.modelSetTo) && (!sw.ultracode || ev.ultracodeOn);
      if ((local && ev.apiModel) || Date.now() >= vDeadline) break;
      await sleep(TIMING.verifyPollMs);
    }
    log(`evidence: ${JSON.stringify(ev)}`);
    const apiFable = !!(ev.apiModel && fable.isFableModel(ev.apiModel));
    const modelOk = (ev.modelSet && matchesTarget(sw.model, ev.modelSetTo)) || matchesTarget(sw.model, ev.apiModel);
    // Effort is part of the claim the success toast makes (review finding).
    const effortOk = confirmed.has('/effort ' + sw.effort) || ev.effortSet === sw.effort || ev.effortSeen === sw.effort;
    const ok = !apiFable && modelOk && effortOk && (!sw.ultracode || ev.ultracodeOn);
    if (ok) {
      const resolved = ev.apiModel && matchesTarget(sw.model, ev.apiModel) ? ev.apiModel : (plan.targetModelId(sw.model) || sw.model);
      fable.recordSessionModel(dir, sid, resolved);
      if (ev.effortSeen && ev.effortSeen !== sw.effort) log(`note: the api request reports effort ${ev.effortSeen}, expected ${sw.effort}`);
      result = 'switched';
      // Prefer the level recorded at pause time (ctx.pct): fable.json may already hold a
      // newer poll by now. Older contexts without pct keep the previous fallback.
      const pct = (() => {
        if (typeof ctx.pct === 'number') return ctx.pct;
        const f = fable.readFable(dir); return f ? f.pct : (ctx.trigger === 'stopfailure' ? 100 : fcfg.pause);
      })();
      await toast(`Fable limit ${pct}%: switched to ${modelLabel(sw.model)} ${sw.effort}${sw.ultracode ? ' + ultracode' : ''}`);
    } else {
      log(`NOT verified (modelOk=${modelOk} effortOk=${effortOk} ultracode=${ev.ultracodeOn} apiModel=${ev.apiModel})`);
      // Undo the pre-prompt record when the API is provably still on Fable (or the model
      // evidence no longer holds): the gate must keep judging this session as Fable.
      if (earlyModel !== null && (apiFable || !modelOk)) {
        const back = apiFable ? ev.apiModel : earlyModel;
        if (back) fable.recordSessionModel(dir, sid, back);
        log(`model_<sid> put back to ${JSON.stringify(back)}`);
      }
      result = 'failed';
      await toast(`Fable switch failed - ${manual}`);
    }
    return result;
  } catch (e) {
    log('actor error: ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e));
    result = 'error';
    return result;
  } finally {
    // 6. put the saved defaults back (shared snapshot, compare-and-set, fresh re-read
    // right before the write, only on a real change)
    if (snap) {
      try {
        const restore = (pre) => {
          const cur = readSettings(snap.path);
          if (!cur || cur.missing) { log('saved-defaults restore: settings now ' + (cur ? 'missing' : 'unreadable') + ' - left alone'); return; }
          const ids = [];
          const add = (id) => { if (id && !ids.includes(id)) ids.push(id); };
          const tid = plan.targetModelId(sw.model);
          add(tid);
          if (ev && ev.apiModel && !fable.isFableModel(ev.apiModel)) add(ev.apiModel);
          // Backstop: an `/effort` that landed while the session was still on Fable saves
          // under the Fable model id — put that one back too (compare-and-set).
          if (fable.isFableModel(fableModelAtStart)) add(fableModelAtStart);
          const { next, changed } = plan.restoreSavedDefaults(cur.info.obj, pre, {
            ids, scan: !tid, efforts: [sw.effort], modelTarget: sw.model,
          });
          if (!changed.length) { log('saved-defaults restore: nothing the switch wrote is left - no write'); return; }
          writeSettingsAtomic(snap.path, formatSettings(cur.info, next));
          log(`saved-defaults restore: put back ${changed.join(', ')}`);
        };
        leaveSavedDefaults(dir, snap.path, snap.joined, restore);
      } catch (e) { log('saved-defaults restore failed: ' + e.message); }
    }
    // 7. consume the context; record the outcome on the once-flag. A switch held back by
    // the shared windows typed NOTHING, so it is not "the" switch of this session: drop
    // the once-flag, so the next Fable pause (after the shared reset) can line one up.
    try { fs.unlinkSync(ctxFile); } catch {}
    if (result === 'shared-window-paused') { try { fs.unlinkSync(onceFile); } catch {} }
    else { try { fs.writeFileSync(onceFile, JSON.stringify({ ...flag, finished: nowSec(), result })); } catch {} }
    log('actor end: ' + result);
  }
}

if (require.main === module) {
  run(process.argv.slice(2)).catch(() => {}).finally(() => process.exit(0));
}

module.exports = { run, parseSettingsText, formatSettings, writeSettingsAtomic, probe, psProbe, isCliTarget, matchesTarget,
  joinSavedDefaults, leaveSavedDefaults, SNAP_FILE };
