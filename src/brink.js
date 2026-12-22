#!/usr/bin/env node
// Brink core driver. Usage: node brink.js <claude|codex|hermes> <warn|pause|busy|idle|end|stopfail|turn>
// (hermes, 1.5.0: pause/warn/turn only — turn = pre_llm_call, a detached usage refresh;
//  see adapters/hermes.js and the Hermes branch at the top of main().)
// Reads usage via the adapter, decides via the shared threshold engine, then:
//   warn  -> fires a debounced notification (once per window/band/reset-block)
//   pause -> Brink WRITES HANDOFF.md itself, then emits the adapter's native deny with a
//            short, credible, non-contradictory reason (see Phase 5 / live-test findings).
//   busy/idle/end -> watchdog busy-marker upkeep (opt-in, config watchdog.mode; see
//            core/watchdog.js for the lifecycle). These run BEFORE the usage read —
//            marker upkeep must work even when the sensor has no data yet.
//   stopfail -> StopFailure hook (Fable switch backstop, 1.4.0): a turn that died on
//            "You've hit your Fable limit" records Fable at 100% and lines up the
//            model switch. Never outputs a decision, always exits 0.
// Fable switch (1.4.0, opt-in via config fable.enabled): on the pause path, AFTER the
// shared 5h/7d decision, a session running on Fable is also judged against the Fable
// weekly bucket (fable.json, core/fable.js). At the pause threshold it is denied with a
// handoff like any pause, but instead of waiting for a reset a detached actor
// (src/fable-switch.js) switches the SAME session to Opus once the turn has ended.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { stalenessCfg, stalenessCheck, decideFable } = require('./core/thresholds');
const { readHistory } = require('./core/sensor-record');
// The shared 5h/7d verdict (thresholds merge, stale-window drop, decide + projection) is
// one helper since the 1.4.0 review: the StopFailure backstop and the switch actor must
// apply F9 (shared windows always win) exactly the way this pause path does.
const { dropStaleWindows, sharedDecision, sharedWindowsPause } = require('./core/shared-windows');
const { writeHandoff } = require('./core/handoff');
const { shouldArm, armArgs, chainAllowed, pauseReason, resumeCfg, fableReason } = require('./core/resume');
const { serializeCtx } = require('./core/target');
const paths = require('./core/paths');
const { resolveClaudeExe } = require('./core/claude-exe');
const { watchdogCfg, busyMarkerPath } = require('./core/watchdog');

const DIR = process.env.BRINK_DIR || path.join(os.homedir(), '.claude', 'brink');
const HATCH = path.join(DIR, 'DISABLED');
const FLAG_TTL_MS = 14 * 24 * 3600 * 1000; // GC debounce/armed flags older than 14 days
// fableswitch_<sid>.json / fableswitched_<sid>: one switch per session, ever. A weekly
// bucket's horizon is 7 days, so 8 days outlives any session that could still care.
const FABLE_SWITCH_TTL_MS = 8 * 24 * 3600 * 1000;
const FABLE_ACTOR = path.join(__dirname, 'fable-switch.js');
// BRINK_TEST_PLATFORM: test-only override (same seam install.js / notify.js honour) so
// the Fable-switch path — Windows-only, like every injection path — can be asserted on
// the macOS/Linux CI runners too. Only the Fable code below reads it.
const FABLE_PLATFORM = process.env.BRINK_TEST_PLATFORM || os.platform();

function loadRawCfg() {
  try {
    const raw = fs.readFileSync(path.join(DIR, 'config.json'), 'utf8');
    return JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
  } catch { return {}; }
}
// DEFAULT_CFG / mergeThresholds / dropStaleWindows live in core/shared-windows.js.
function loadAdapter(name) {
  if (name === 'claude') return require('./adapters/claude');
  if (name === 'codex') return require('./adapters/codex');
  if (name === 'hermes') return require('./adapters/hermes');
  throw new Error('unknown adapter: ' + name);
}
// stdio of the detached notify.js child. Hermes (1.5.0) gets 'ignore': its hook runner
// waits for the hook's pipes to close (subprocess.communicate), so an inherited stderr
// would hold every pause/warn hook open for as long as the toast takes. Hermes already
// surfaces the pause itself through the block message.
let NOTIFY_STDIO = ['ignore', 'ignore', 'inherit'];
function notify(msg) {
  try {
    // stdio must INHERIT the child's stderr (not 'ignore' -> /dev/null): notify.js's
    // never-invisible fallback writes the message to ITS stderr when the desktop
    // notifier is unsupported/fails, and this is the ONLY visibility a WARN has (a warn
    // is notify()+exit(0), no deny output). Claude Code surfaces hook stderr, so the
    // fallback lands in the terminal. stdin/stdout stay ignored; still detached+unref
    // for fire-and-forget (the child self-times-out).
    const c = spawn('node', [path.join(__dirname, 'notify.js'), msg],
      { detached: true, stdio: NOTIFY_STDIO, windowsHide: true });
    c.on('error', () => {}); // async spawn failure must never crash the hook
    c.unref();
  } catch {}
}
// Pre-launch hardening Task 8: resolve claude's ABSOLUTE path HERE, at arm time, inside
// the interactive hook process whose PATH is intact. The scheduled Task Scheduler job
// that eventually runs resume-once.ps1 only sees the persistent HKCU/HKLM registry PATH
// a non-interactive scheduled task gets - it never sees a version manager (fnm) shim, a
// shell-hook injection, or a manually-edited profile PATH entry, so a bare `claude`
// lookup inside the scheduled job can fail to find a claude that resolves fine right
// now. Threaded through arm-resume.ps1 -> resume-dispatch.ps1 -> resume-once.ps1 as
// -ClaudeExe; an empty return here just means resume-once.ps1 falls back to its
// pre-existing bare `claude` PATH lookup (doctor flags an empty resolution loudly,
// Task 11 - resolveClaudeExe now lives in core/claude-exe.js, shared with cli.js so
// both use the exact same resolution strategy).
function resetText(epoch) {
  if (typeof epoch !== 'number') return '';
  const d = new Date(epoch * 1000);
  if (isNaN(d.getTime())) return '';
  // A weekly reset can be days out — "resets at 02:30" alone would mislead.
  const far = epoch * 1000 - Date.now() > 20 * 3600 * 1000;
  return far
    ? d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
// A subdir only counts as a Brink session dir (core/paths.sessionDir) if it holds
// at least one of the artifacts that module actually writes there. This is the
// entire safety net against ever deleting something we didn't create ourselves —
// any other directory a user or another tool drops under DIR is left untouched.
const SESSION_DIR_MARKERS = new Set(['HANDOFF.md', '.claude-resume.log', 'resume-ctx.json', '.claude-watchdog.log', 'fable-switch.log']);

// Pre-launch hardening Task 5: session dirs (DIR/<project-slug>/<sid>/) are the new
// nested home for HANDOFF.md/.claude-resume.log/resume-ctx.json (core/paths.js) and
// aren't covered by the flat-file sweep above — without this they'd accumulate one
// per paused session forever. Every fs call here is individually try/caught: a GC
// bug must never crash the pause hook (this runs on the hot path before any deny).
function gcSessionDirs(cutoff) {
  let slugEntries;
  try { slugEntries = fs.readdirSync(DIR, { withFileTypes: true }); } catch { return; }
  for (const slugEnt of slugEntries) {
    // config.json/state.json/DISABLED/settings.json.brink-bak and the flat
    // notified_/armed_/chain_/resume-ctx-* flags are all plain FILES at DIR's root —
    // this isDirectory() gate alone already keeps this whole function away from them.
    if (!slugEnt.isDirectory()) continue;
    const slugDir = path.join(DIR, slugEnt.name);
    try {
      const sidEntries = fs.readdirSync(slugDir, { withFileTypes: true });
      for (const sidEnt of sidEntries) {
        if (!sidEnt.isDirectory()) continue;
        const sidDir = path.join(slugDir, sidEnt.name);
        try {
          // A SUCCESSFUL in-place resume deletes HANDOFF.md + resume-ctx.json and never
          // writes .claude-resume.log, leaving the session dir EMPTY. An empty dir has no
          // marker file, so the marker gate below (files.some) would skip it forever and
          // empty dirs would pile up one per in-place resume (review finding). Nothing to
          // lose in an empty dir, so drop it unconditionally, ahead of the marker/mtime logic.
          if (fs.readdirSync(sidDir).length === 0) { try { fs.rmdirSync(sidDir); } catch {} continue; }
          const files = fs.readdirSync(sidDir, { withFileTypes: true }).filter((e) => e.isFile());
          const looksLikeSessionDir = files.some((e) => SESSION_DIR_MARKERS.has(e.name));
          if (!looksLikeSessionDir) continue; // not recognizably ours — never touch it
          let newest = -Infinity;
          for (const f of files) {
            try {
              const m = fs.statSync(path.join(sidDir, f.name)).mtimeMs;
              if (m > newest) newest = m;
            } catch {}
          }
          if (newest < cutoff) fs.rmSync(sidDir, { recursive: true, force: true });
        } catch {}
      }
      // Best-effort: drop the now-possibly-empty project-slug dir. Only fires when
      // every session dir under it is gone (or it was already empty) — a non-empty
      // readdir here just means readdirSync().length !== 0 and we leave it alone.
      try { if (fs.readdirSync(slugDir).length === 0) fs.rmdirSync(slugDir); } catch {}
    } catch {}
  }
}

function gcFlags() {
  try {
    const cutoff = Date.now() - FLAG_TTL_MS;
    for (const f of fs.readdirSync(DIR)) {
      // resume-ctx-<sid>.json (written by the resume-in-place block below) is a
      // per-session artifact just like notified_/armed_/chain_ — without this it
      // leaks one file per pause forever on Windows resume-in-place users (review
      // finding). Hyphen-separated prefix, unlike the underscore-separated others.
      // busy_<sid>.json (watchdog markers) normally die via the idle/end hooks or
      // the daemon itself; the TTL sweep only catches strays (e.g. a reboot with
      // the watchdog off) — 14 days stale means nothing left worth reviving.
      // stale_<adapter>_<frozen stamp>: one file per sensor freeze (staleness guard).
      // Keyed on a timestamp that never repeats, so without a sweep they pile up.
      // released_<sid> (per-session release hatch, report 2026-07-31): sessions are
      // ephemeral, so a released sid stops mattering when the session dies — the TTL
      // sweep is its natural end of life.
      // Fable switch (1.4.0): model_<sid> (last known model per session, rewritten by
      // the sensor only when it changes — 14 days like the rest), fableswitch_<sid>.json
      // (switch context; the actor deletes it, the sweep only catches strays) and
      // fableswitched_<sid> (the once-per-session guard) on the shorter weekly-horizon
      // TTL. notified_fable_* toast flags are already covered by notified_.
      if (!/^(notified|armed|chain|busy|stale|released|model|fableswitch|fableswitched)_/.test(f) && !/^resume-ctx-/.test(f)) continue;
      const p = path.join(DIR, f);
      const ttlCutoff = /^fableswitch(ed)?_/.test(f) ? Date.now() - FABLE_SWITCH_TTL_MS : cutoff;
      try { if (fs.statSync(p).mtimeMs < ttlCutoff) fs.unlinkSync(p); } catch {}
    }
    gcSessionDirs(cutoff);
  } catch {}
}
// Only the pause path needs the hook payload (transcript_path/cwd). Read stdin lazily.
// Memoized (1.4.0): the Fable gate and the pause branch may both ask for the payload in
// one run, and stdin can only be consumed once — a second listener would sit out the
// 800 ms fallback and come back empty. Non-object JSON (`null`, a bare number) is
// coerced to {} so no caller can trip over `hook.session_id` on a malformed payload.
let stdinOnce = null;
function readStdin() {
  if (stdinOnce) return stdinOnce;
  stdinOnce = new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve({});
    let s = ''; let done = false;
    const fin = () => {
      if (done) return; done = true;
      try { const v = JSON.parse(s || '{}'); resolve(v && typeof v === 'object' ? v : {}); } catch { resolve({}); }
    };
    process.stdin.on('data', (d) => { s += d; });
    process.stdin.on('end', fin);
    process.stdin.on('error', () => resolve({}));
    setTimeout(fin, 800); // fallback so a hook never hangs waiting on stdin
  });
  return stdinOnce;
}

// Report 2026-07-31 defect 3 / code review 2026-08-05 finding 8 (full rationale at the
// call site in main()): the read-only slice of the brink CLI may pass a paused gate.
// Shared by the usage pause and the Fable pause so both hold exactly the same line.
const SAFE_BRINK_SUBCOMMANDS = new Set(['doctor', 'version', 'help', '--version', '--help', '-v', '-h']);
// adapterName (1.5.0): Hermes' shell tool is `terminal` (tool_input.command, as for
// Bash/PowerShell). Accepted for the Hermes adapter only, so the Claude gate is unchanged.
function isSafeBrinkCall(hook, adapterName) {
  try {
    const toolCmd = String((hook && hook.tool_input && hook.tool_input.command) || '');
    const shellTool = hook && (hook.tool_name === 'Bash' || hook.tool_name === 'PowerShell'
      || (adapterName === 'hermes' && hook.tool_name === 'terminal'));
    if (shellTool && /^[ \t]*brink(\.cmd)?([ \t]+[\w.:\\/-]+)*[ \t]*$/.test(toolCmd)) {
      const parts = toolCmd.trim().split(/[ \t]+/);
      const sub = (parts[1] || '').toLowerCase(); // '' = bare `brink`, which prints help
      if (sub === '' || SAFE_BRINK_SUBCOMMANDS.has(sub)) return true;
    }
  } catch { /* whitelist is best-effort; fall through to the normal deny */ }
  return false;
}

// ---- Fable switch (1.4.0) --------------------------------------------------------
// core/fable.js owns the Fable data (fable.json, the tokenless poll, the per-session
// model record); src/fable-switch.js owns the typing. This file only decides and lines
// the switch up. Everything here FAILS OPEN: a missing/broken fable module, a corrupt
// file, any throw — the tool call is allowed, never blocked on a Fable-code bug.
function loadFable() {
  try { return require('./core/fable'); } catch { return null; }
}
function fableFiles(sid) {
  const s = paths.sanitizeSid(sid);
  return { ctx: path.join(DIR, `fableswitch_${s}.json`), done: path.join(DIR, `fableswitched_${s}`) };
}
// Toast debounce for the Fable path: true exactly once per flag name (O_EXCL create, so
// a subagent fan-out hitting the gate in parallel still toasts once).
function firstTime(name) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(path.join(DIR, String(name).replace(/[^\w.-]/g, '_')), '', { flag: 'wx' });
    return true;
  } catch { return false; }
}
// The persistent claude process this hook belongs to: the busy marker already holds it
// (written at UserPromptSubmit when the watchdog is on); otherwise resolve the ancestry
// the same way markTurn()/the resume-ctx path do. BRINK_DETECT_OVERRIDE is the same
// test-only seam the resume-ctx path honours.
function resolveSessionTarget(sid) {
  try {
    const raw = fs.readFileSync(busyMarkerPath(DIR, sid), 'utf8');
    const m = JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
    if (m && m.pid) return { pid: m.pid, start_time: m.start_time || null };
  } catch {}
  let tgt = null;
  if (process.env.BRINK_DETECT_OVERRIDE) {
    try { tgt = JSON.parse(process.env.BRINK_DETECT_OVERRIDE); } catch {}
  } else if (os.platform() === 'win32') {
    const det = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(__dirname, 'detect-terminal.ps1'), '-HookPid', String(process.pid)],
      { encoding: 'utf8', timeout: 15000, windowsHide: true });
    try { tgt = JSON.parse((det.stdout || '').trim()); } catch {}
  }
  if (!tgt || !tgt.SessionPid) return null;
  return {
    pid: tgt.SessionPid,
    start_time: tgt.SessionStartTime || null,
    terminal: tgt.Terminal || null,
    injectable: typeof tgt.Injectable === 'boolean' ? tgt.Injectable : null,
  };
}
// Detached NODE child, the notify() pattern — the one proven way to outlive the hook
// (a detached PowerShell dies at startup). The actor logs to its own file, so no stdio.
function spawnFableActor(sid) {
  if (process.env.BRINK_FABLE_NO_ACTOR === '1') return; // test seam: never type into anything
  try {
    const c = spawn(process.execPath, [FABLE_ACTOR, '--dir', DIR, '--sid', String(sid)],
      { detached: true, stdio: 'ignore', windowsHide: true });
    c.on('error', () => {});
    c.unref();
  } catch {}
}
// fableswitched_<sid> + fableswitch_<sid>.json both present = the actor claimed the
// switch and has not finished. Normally the actor consumes the context in its finally;
// if it was killed mid-wait (reboot, Task Manager) both files stay, and without this
// check every later deny would keep promising a switch nobody is running until the
// 8-day sweep. The once-flag carries {actor_pid, started}: a dead actor pid, or a run
// older than the longest legitimate one (idle wait + verify + slack), is not pending.
// Unreadable/empty flag = trust it while young (mtime), same age bound.
function actorStillPending(doneFile, fc) {
  try {
    const sw = (fc && fc.switch) || {};
    const maxSec = (Number.isFinite(sw.idle_wait_sec) ? sw.idle_wait_sec : 600) + 600;
    let flag = null;
    try { flag = JSON.parse(fs.readFileSync(doneFile, 'utf8')); } catch {}
    if (flag && typeof flag === 'object' && flag.finished) return false;
    const started = flag && Number.isFinite(flag.started) ? flag.started * 1000 : fs.statSync(doneFile).mtimeMs;
    if (Date.now() - started > maxSec * 1000) return false;
    if (flag && Number.isInteger(flag.actor_pid) && flag.actor_pid > 0) {
      try { process.kill(flag.actor_pid, 0); } catch (e) { if (!e || e.code !== 'EPERM') return false; }
    }
    return true;
  } catch { return true; }
}
// Line up the switch for one session. Returns true when a switch is REALLY pending
// (context written / actor started) — the deny reason promises it only then.
// Never twice per session: fableswitched_<sid> is the actor's own once-flag (it creates
// it O_EXCL the moment it starts), and the context file is created O_EXCL here, so N
// parallel gate runs in a fan-out produce one context and one actor.
function startFableSwitch({ fc, sid, hook, cwd, handoff, trigger, pct }) {
  try {
    const { ctx, done } = fableFiles(sid);
    const ctxExists = fs.existsSync(ctx);
    // The actor ran (or is running): still pending only while its context lives —
    // context gone + still on Fable means the switch did not take.
    if (fs.existsSync(done)) return ctxExists && actorStillPending(done, fc);
    if (ctxExists) {
      // Written, but no actor has claimed it (spawn failed, or it died before its
      // once-guard). Re-kick at most once a minute; the actor's guard keeps it to one run.
      try {
        if (Date.now() - fs.statSync(ctx).mtimeMs > 60000) {
          const t = new Date(); fs.utimesSync(ctx, t, t);
          spawnFableActor(sid);
        }
      } catch {}
      return true;
    }
    const sw = (fc && fc.switch) || {};
    if (sw.enabled === false || FABLE_PLATFORM !== 'win32') return false; // injection is win32-only
    if (process.env.BRINK_FABLE_NO_ACTOR !== '1' && !fs.existsSync(FABLE_ACTOR)) return false;
    const tgt = resolveSessionTarget(sid);
    if (!tgt || !tgt.pid) return false;  // no pid = nothing to type into
    if (tgt.injectable === false) return false; // proven non-injectable terminal: manual it is
    const rec = {
      sid, pid: tgt.pid, start_time: tgt.start_time || null,
      transcript_path: (hook && hook.transcript_path) || '', cwd, handoff: handoff || '',
      created: Math.floor(Date.now() / 1000), trigger,
      // The Fable level that triggered the pause. The actor's toast reports this, not a
      // later fable.json read: at >= 95% the poller refreshes every 60 s and may already
      // have overwritten the reading by the time the switch finishes (live test 2026-11-27).
      ...(typeof pct === 'number' ? { pct } : {}),
      ...(tgt.terminal ? { terminal: tgt.terminal } : {}),
    };
    fs.mkdirSync(DIR, { recursive: true });
    // Plain UTF-8 JSON, no BOM: the only reader is the Node actor.
    try { fs.writeFileSync(ctx, JSON.stringify(rec), { flag: 'wx' }); }
    catch { return fs.existsSync(ctx); } // lost the race to a parallel gate run: it owns the switch
    spawnFableActor(sid);
    return true;
  } catch { return false; }
}
function writeFableHandoff(hook, cwd, sid, fd) {
  try {
    const outPath = path.join(paths.sessionDir(DIR, cwd, sid), 'HANDOFF.md');
    return writeHandoff({ transcriptPath: hook && hook.transcript_path, outPath, pct: fd.pct, window: 'Fable weekly',
      resetText: resetText(fd.resets_at), isGit: fs.existsSync(path.join(cwd, '.git')) }) || '';
  } catch { return ''; }
}

// Pause-path Fable gate. Runs only when the shared-window decision did NOT pause (F9:
// 5h/7d always win — switching to Opus would only hit the same shared wall). Returns
// normally to allow; on a Fable pause it writes the deny and exits.
async function fableGate(adapterName, adapter, rawCfg) {
  if (adapterName !== 'claude') return; // Fable is a Claude Code model
  try {
    const fable = loadFable();
    if (!fable) return;
    const fc = fable.fableCfg(rawCfg || {});
    if (!fc || fc.enabled !== true) return; // opt-in: the default path costs nothing extra
    const hook = await readStdin();
    const sid = hook.session_id;
    if (!sid) return; // never guess the session (multi-window rule, same as the pause)
    // PreToolUse stdin carries no model: the sensor records it per session from the
    // statusline payload. Unknown model = not provably Fable = allow.
    if (!fable.isFableModel(fable.readSessionModel(DIR, sid))) return;
    // The gate also runs on subagent tool calls, so this keeps the poll alive through a
    // fan-out even while the main session (and its statusline) sits idle.
    try { fable.maybeSpawnPoll(DIR, fc); } catch {}
    const now = Math.floor(Date.now() / 1000);
    const fd = decideFable(fable.readFreshFable(DIR, fc, now), fc, now);
    if (fd.action === 'allow') return;
    gcFlags();
    const rkey = fd.resets_at || 'na';
    const pct = Math.round(fd.pct);
    if (fd.action === 'warn') {
      if (firstTime(`notified_fable_warn_${fd.threshold}_${rkey}`)) notify(`Brink: Fable weekly usage at ${pct}%`);
      return;
    }
    // pause
    if (fs.existsSync(path.join(DIR, 'released_' + paths.sanitizeSid(sid)))) return; // per-session hatch
    if (isSafeBrinkCall(hook)) return;
    const cwd = process.env.CLAUDE_PROJECT_DIR || hook.cwd || process.cwd();
    const handoff = writeFableHandoff(hook, cwd, sid, fd);
    const switching = startFableSwitch({ fc, sid, hook, cwd, handoff, trigger: 'pause', pct: fd.pct });
    // No BrinkResume arming here, on purpose: a Fable pause does not wait for a reset.
    if (firstTime(`notified_fable_pause_${rkey}`)) notify(switching
      ? `Brink: Fable weekly at ${pct}% - paused; switching the session to ${(fc.switch && fc.switch.model) || 'opus'} when the turn ends`
      : `Brink: Fable weekly at ${pct}% - paused; run /model opus in the session (or brink release)`);
    const reason = fableReason({ pct: fd.pct, threshold: fd.threshold, file: handoff, switching, sid, target: fc.switch });
    const out = adapter.denyOutput(reason);
    if (out.stdout) process.stdout.write(out.stdout);
    if (out.stderr) process.stderr.write(out.stderr);
    process.exit(out.exitCode || 0);
  } catch { /* fail OPEN: a Fable-code bug must never block a tool call */ }
}

// StopFailure backstop. Between two polls a heavy fan-out can cross 100%, and then
// Claude Code ends the turn itself with an API error row ("You've hit your Fable
// limit"). That IS the hard evidence: record Fable at 100% (account-wide, so other
// Fable sessions pause on their next tool call) and line up the switch for this one.
// Output and exit code are ignored by Claude Code; this never prints a decision.
// The API error row's own wording — "You've hit your Fable limit - resets ..." — at the
// START of a line of last_assistant_message / error_details (or of a string inside an
// error_details object). Review finding: a bare /Fable limit/ substring anywhere also
// matched model-written prose ("I added a check for the Fable limit"), and one such
// match records Fable at 100% for the whole account.
const FABLE_LIMIT_ROW = /^[\s"'`*>:-]*(?:api error:\s*)?(?:you(?:'|’)?ve|you have) hit your fable limit/im;
function payloadStrings(v, depth = 0) {
  if (typeof v === 'string') return [v];
  if (!v || typeof v !== 'object' || depth > 3) return [];
  const out = [];
  for (const x of Object.values(v)) out.push(...payloadStrings(x, depth + 1));
  return out;
}
function isFableLimitRow(hook) {
  return payloadStrings(hook.last_assistant_message).concat(payloadStrings(hook.error_details))
    .some((t) => FABLE_LIMIT_ROW.test(t));
}
async function stopFailure(adapterName) {
  if (adapterName !== 'claude') return;
  const fable = loadFable();
  if (!fable) return;
  const rawCfg = loadRawCfg();
  const fc = fable.fableCfg(rawCfg);
  if (!fc || fc.enabled !== true) return;
  const hook = await readStdin();
  if (hook.error !== 'rate_limit') return;
  if (!isFableLimitRow(hook)) return;
  const sid = hook.session_id;
  if (!sid) return; // never guess the session
  // Only a session PROVABLY on Fable can have hit the Fable limit (review finding: the
  // gate already required this; without it a non-Fable session's 5h rate_limit plus a
  // matching text would record Fable at 100% account-wide and type the switch into an
  // Opus session). Unknown model = not provably Fable = hands off.
  if (!fable.isFableModel(fable.readSessionModel(DIR, sid))) return;
  const now = Math.floor(Date.now() / 1000);
  let resets = null;
  try {
    const prev = fable.readFable(DIR);
    if (prev && Number.isFinite(prev.resets_at) && prev.resets_at > now) resets = prev.resets_at; // keep a known reset
  } catch {}
  try { fable.writeFable(DIR, { pct: 100, resets_at: resets, fetched_at: now, source: 'stopfailure' }); } catch {}
  const sw = fc.switch || {};
  if (sw.enabled === false) return;
  // F9: the shared 5h/7d windows always win — the same verdict the PreToolUse gate
  // reaches (core/shared-windows.js). A fan-out can push Fable AND 5h past their limits
  // in one turn; switching to Opus then would start a full-context xhigh turn into the
  // wall the 5h pause exists to hold. Fable 100% is still recorded above (account-wide
  // evidence); recovery is left to the normal pause/resume, and the user is told.
  const shared = sharedWindowsPause(DIR, rawCfg, now);
  if (shared) {
    if (firstTime(`notified_fable_sharedwin_${paths.sanitizeSid(sid)}_${shared.reset || 'na'}`)) {
      notify(`Brink: Fable limit hit, but the shared ${shared.window} window is at ${Math.round(shared.pct)}% - not switching to Opus; continue after the ${shared.window} reset`);
    }
    return;
  }
  if (fs.existsSync(path.join(DIR, 'released_' + paths.sanitizeSid(sid)))) return; // released = hands off
  const { ctx, done } = fableFiles(sid);
  if (fs.existsSync(done) || fs.existsSync(ctx)) return; // switched / switching already: never twice
  const cwd = process.env.CLAUDE_PROJECT_DIR || hook.cwd || process.cwd();
  const handoff = writeFableHandoff(hook, cwd, sid, { pct: 100, resets_at: resets });
  if (startFableSwitch({ fc, sid, hook, cwd, handoff, trigger: 'stopfailure', pct: 100 })) {
    // StopFailure fires INSTEAD of Stop, so the busy marker written at UserPromptSubmit
    // would never be cleared — and "marker absent" is the actor's turn-ended signal. The
    // turn did end, so clear it here (after the pid was read from it above).
    try { fs.unlinkSync(busyMarkerPath(DIR, sid)); } catch {}
  }
}

// Watchdog busy-marker upkeep (see core/watchdog.js for the lifecycle contract).
// busy  (UserPromptSubmit): write/refresh busy_<sid>.json — "a turn is in flight".
// idle  (Stop):             delete it — the turn finished cleanly.
// end   (SessionEnd):       delete it, EXCEPT reason 'other': the named reasons
//        (clear/logout/prompt_input_exit/...) are deliberate teardowns, so even a
//        mid-turn quit through them means "the user wanted this dead — stay dead".
//        'other' is the unclassified bucket abnormal teardown lands in when the
//        hook gets to run at all; keeping the marker there is what lets the daemon
//        revive a window-close that happened to deliver a SessionEnd.
// Everything is best-effort: marker upkeep must NEVER break a session or block a
// prompt longer than its one detection spawn (below).
async function markTurn(mode) {
  const rawCfg = loadRawCfg();
  if (watchdogCfg(rawCfg).mode === 'off') return; // gated: zero disk/spawn cost until opted in
  const hook = await readStdin();
  const sid = hook.session_id;
  if (!sid) return; // never guess the session (multi-window finding — same rule as pause)
  const marker = busyMarkerPath(DIR, sid);

  if (mode === 'idle' || mode === 'end') {
    if (mode === 'end' && hook.reason === 'other') return;
    try { fs.unlinkSync(marker); } catch {}
    return;
  }

  // mode === 'busy'
  const cwd = process.env.CLAUDE_PROJECT_DIR || hook.cwd || process.cwd();
  const now = Math.floor(Date.now() / 1000);
  // Cheap refresh path: pid/start-time were detected on this session's FIRST prompt —
  // every later prompt just bumps the timestamp (no CIM snapshot, no PS spawn).
  try {
    const raw = fs.readFileSync(marker, 'utf8');
    const m = JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
    if (m && m.pid) {
      m.updated = now;
      m.proj = cwd;
      fs.writeFileSync(marker, '﻿' + JSON.stringify(m));
      return;
    }
  } catch {} // missing/corrupt -> full record below

  // First prompt of the session: resolve the persistent claude process SYNCHRONOUSLY.
  // Async-detached would cost nothing at the prompt, but the ancestry walk starts at
  // THIS hook process's pid — by the time a detached child snapshots CIM, this hook is
  // gone and the chain resolves to nothing (the same reason the pause path detects
  // synchronously). ~1-2s, once per session, at UserPromptSubmit.
  let tgt = null;
  if (process.env.BRINK_BUSY_OVERRIDE) {
    // Test-only seam, mirroring BRINK_DETECT_OVERRIDE: a fabricated
    // {SessionPid,SessionStartTime} consumed instead of a live ancestry walk so
    // tests/watchdog.test.js can assert the marker write deterministically.
    try { tgt = JSON.parse(process.env.BRINK_BUSY_OVERRIDE); } catch {}
  } else if (os.platform() === 'win32') { // watchdog is win32-only in v1, like resume
    const det = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(__dirname, 'detect-terminal.ps1'), '-HookPid', String(process.pid)],
      { encoding: 'utf8', timeout: 15000 });
    try { tgt = JSON.parse((det.stdout || '').trim()); } catch {}
  }
  if (!tgt || !tgt.SessionPid) return; // never write a marker the daemon can't liveness-check
  fs.mkdirSync(DIR, { recursive: true });
  const m = {
    sid,
    pid: tgt.SessionPid,
    start_time: tgt.SessionStartTime || null, // PID-reuse guard input (resume-dispatch pattern)
    proj: cwd,
    session_dir: paths.sessionDir(DIR, cwd, sid), // where the daemon's revive log goes
    // Resolved HERE (interactive PATH intact) for the same reason arm-time resolves it
    // (Task 8): the daemon runs under Task Scheduler's registry-only PATH and a bare
    // `claude` lookup there can fail for version-manager/profile-PATH installs.
    claude_exe: resolveClaudeExe(),
    created: now,
    updated: now,
  };
  // UTF-8 WITH BOM: the daemon reads this via PS 5.1 Get-Content -Raw (BOM-sniffing,
  // ANSI fallback without one) — same encoding contract as resume-ctx.json (Task 7).
  fs.writeFileSync(marker, '﻿' + JSON.stringify(m));
}

async function main() {
  const [adapterName, mode = 'pause'] = process.argv.slice(2);
  const adapter = loadAdapter(adapterName);

  if (fs.existsSync(HATCH)) process.exit(0);           // kill switch

  // Hermes Agent (1.5.0): pause (pre_tool_call), warn (post_tool_call) and turn
  // (pre_llm_call) only. Everything Claude Code-specific — watchdog markers, the
  // StopFailure backstop, scheduled / in-place resume, the Fable gate and switch — has
  // no Hermes counterpart and never runs for this adapter.
  const isHermes = adapterName === 'hermes';
  let hermesHook = null;
  if (isHermes) {
    NOTIFY_STDIO = 'ignore';
    if (mode !== 'pause' && mode !== 'warn' && mode !== 'turn') process.exit(0);
    // turn: remember the user's message for the handoff and start a detached usage
    // refresh when one is due. Prints nothing; the turn is never delayed or blocked.
    if (mode === 'turn') {
      try { adapter.onTurn(await readStdin()); } catch { /* never break a turn */ }
      process.exit(0);
    }
    // The adapter needs the payload's profile before it can read anything.
    hermesHook = await readStdin();
  }

  // Background 5h/7d read (1.6.0, opt-in via usage_poll.enabled). The statusline is the
  // only other thing that writes state.json, and sessions without one (the Claude desktop
  // app, headless runs) left this gate judging hours-old numbers. Runs on every prompt and
  // tool call but costs a couple of stats unless a read is due; detached, so nothing here
  // waits for it. A throw must never break the gate.
  let usagePoll = null; // {inFlight} once the feature is on, for the stale warning below
  if (adapterName === 'claude' && (mode === 'pause' || mode === 'warn' || mode === 'busy')) {
    try {
      const up = require('./core/usage-poll');
      const uc = up.usagePollCfg(loadRawCfg());
      if (uc.enabled) {
        up.maybeSpawnPoll(DIR, uc);
        usagePoll = { inFlight: up.pollRunning(DIR, uc) };
      }
    } catch { /* fall back to whatever the statusline last wrote */ }
  }

  // Watchdog marker modes run before the usage read: they must work when the
  // sensor has no data yet (first prompt of a session) and must never be blocked
  // by a usage-file problem. Guarded exit-0 like every other hook path.
  if (mode === 'busy' || mode === 'idle' || mode === 'end') {
    try { await markTurn(mode); } catch { /* marker upkeep must never break a session */ }
    process.exit(0);
  }
  // StopFailure (Fable switch backstop): before the usage read for the same reason —
  // it acts on the hook payload, not on state.json. Output is ignored; always exit 0.
  if (mode === 'stopfail') {
    try { await stopFailure(adapterName); } catch { /* never break a session */ }
    process.exit(0);
  }
  const usage = isHermes ? adapter.readUsage(hermesHook) : adapter.readUsage();
  if (!usage) {
    // No shared-window data => never act blind on 5h/7d. The Fable gate has its own
    // source (fable.json), so it still gets its say on the pause path.
    if (mode === 'pause') await fableGate(adapterName, adapter, loadRawCfg());
    process.exit(0);
  }
  dropStaleWindows(usage);

  const rawCfg = loadRawCfg();
  // decide(), then — on the pause path only — the burn-rate projection (burn-in F1):
  // below the pause threshold (allow OR warn band — the projection headroom always
  // overlaps the warn bands) but climbing fast toward it -> pause pre-emptively, before
  // a long tool call can blow through it mid-flight (where no check runs and no pause
  // is possible). core/shared-windows.js; projection errors never break the verdict.
  // Hermes readings have their own per-profile history (written by the poller), so the
  // projection works there too without mixing them into Claude's usage-history.jsonl.
  const history = mode !== 'pause' ? null
    : isHermes ? () => adapter.readHistory(hermesHook, 80) : () => readHistory(DIR, 80);
  const d = sharedDecision(usage, rawCfg, history, Math.floor(Date.now() / 1000));
  // Staleness guard — MUST run before the allow-exit below. A frozen state.json almost
  // always reads LOW, so `d.action` is `allow` in exactly the case this guard exists
  // for; putting it after the exit would make it dead code (the same shape as the
  // projection's `=== 'allow'` wiring bug). Advisory only: it never changes `d`.
  try {
    const st = stalenessCheck(usage, stalenessCfg(rawCfg), Math.floor(Date.now() / 1000));
    // A refresh already in flight is about to replace the reading — no toast.
    if (st && !(isHermes && adapter.pollRunning(hermesHook)) && !(usagePoll && usagePoll.inFlight)) {
      fs.mkdirSync(DIR, { recursive: true });
      // Keyed on the frozen stamp itself: while the sensor stays stuck the key never
      // changes, so this notifies once per freeze instead of once per tool call.
      const sflag = path.join(DIR, `stale_${adapterName}_${usage.updated_at}`.replace(/[^\w.-]/g, '_'));
      if (!fs.existsSync(sflag)) {
        fs.writeFileSync(sflag, '');
        notify(isHermes
          ? `Brink (Hermes): usage data is ${Math.round(st.age_sec / 60)} min stale - the last reading (${Math.round(usage.five_pct)}% 5h) may be far behind. The background \`hermes usage --json\` refresh is failing or not running - check: brink hermes-poll`
          : `Brink: usage data is ${Math.round(st.age_sec / 60)} min stale - the last reading (${Math.round(usage.five_pct)}% 5h) may be far behind. ${usagePoll ? 'The background usage read is failing - check: brink doctor' : 'Background work (a Workflow or subagent fan-out) can burn the window without refreshing it.'}`);
      }
    }
  } catch { /* advisory only — never let the guard break the gate */ }

  // Fable weekly gate (1.4.0, opt-in) — strictly AFTER the shared-window decision and
  // the projection: when 5h/7d already pause, that ordinary wait-for-reset pause below
  // wins and no Fable switch is lined up (F9 — Opus draws on the same shared windows).
  // Returns normally unless it denied; fails open on any error.
  if (mode === 'pause' && d.action !== 'pause') await fableGate(adapterName, adapter, rawCfg);

  if (d.action === 'allow') process.exit(0);

  fs.mkdirSync(DIR, { recursive: true });
  gcFlags();
  const flag = path.join(DIR, `notified_${adapterName}_${d.windowKey}_${d.band}_${d.reset}`.replace(/[^\w.-]/g, '_'));
  const once = (msg) => { if (!fs.existsSync(flag)) { fs.writeFileSync(flag, ''); notify(msg); } };

  if (mode === 'warn' && d.action === 'warn') {
    once(`Brink${isHermes ? ' (Hermes)' : ''}: ${d.window} usage at ${Math.round(d.pct)}%`);
    process.exit(0);
  }

  if (mode === 'pause' && d.action === 'pause') {
    const hook = await readStdin();

    // Report 2026-07-31 defect 3: while paused, EVERY tool call was denied — including
    // `brink --help`, the very command the agent needed to find a narrower escape than
    // the global kill switch. Let the brink CLI itself through the gate: only a bare
    // `brink` invocation with word-shaped args (no shell metacharacters, no chaining),
    // so the escape hatch cannot double as an arbitrary-command tunnel.
    //
    // Code review 2026-08-05, finding 8: the shape check alone was too permissive — it
    // admitted EVERY subcommand, so the paused agent could run `brink off` or
    // `brink uninstall --purge` and disarm Brink machine-wide, with no user in the loop,
    // in the one window Brink exists to hold. The point of the hatch is to let the agent
    // EXPLAIN the pause and hand the user a narrower way out, not to let it walk out.
    // So: allowlist the read-only/self-scoped subcommands, deny the destructive ones.
    //   released here: help, --help, -h, version, --version, -v, doctor, and bare `brink`
    //   still denied:  release, handoff, off, on, uninstall, init, watchdog, revive, cancel
    //
    // `release` is deliberately NOT on this list (post-fix review 2026-08-06). It is the
    // per-session opt-out — which means an allowlisted `brink release <own sid>` is the
    // agent lifting its own pause, defeating the gate completely. That was already true,
    // and this review made it strictly worse: release now also cancels the armed resume
    // and stops the watchdog, so a self-release would discard the recovery path too.
    // The deny message prints the exact `brink release <sid>` command for the USER to run;
    // deciding to disable the safety net is theirs, not the agent's.
    //
    // `handoff` is off the list for the same reason it looked harmless: `brink handoff`
    // prints the newest handoff on the MACHINE, not this session's, so from a paused
    // session it can surface another project's in-flight work. The pause message already
    // gives this session's handoff path.
    // What remains is exactly what the original defect needed: the agent can discover its
    // options (`brink --help`) and diagnose (`brink doctor`) without being able to act.
    // (The check itself lives in isSafeBrinkCall() above — the Fable pause shares it.)
    if (isSafeBrinkCall(hook, adapterName)) process.exit(0);

    // Prefer the hook's own session_id — the shared state.json may hold another
    // concurrent session's id (multi-window finding). Computed BEFORE the handoff
    // write (moved up in pre-launch hardening Task 3) because every Brink file for
    // this pause — HANDOFF.md, resume-ctx.json, the arm-resume session dir — now
    // nests under this sid, out of the user's repo entirely:
    // ~/.claude/brink/<project-slug>/<sid>/.
    const ctx_sid = hook.session_id || usage.session_id;

    // Per-session release hatch (report 2026-07-31 defect 2): `brink release <sid>`
    // lifts enforcement for ONE session while the safety net stays up for every other
    // session on the machine — a weekly pause has a multi-day horizon, and the only
    // escape used to be the global `brink off`. Checked here (not at the top) because
    // only the pause path knows which session it is about to block.
    try {
      if (ctx_sid && fs.existsSync(path.join(DIR, 'released_' + paths.sanitizeSid(ctx_sid)))) process.exit(0);
    } catch { /* hatch is best-effort; fall through to the normal deny */ }

    // Hermes (1.5.0): notify once, write HANDOFF.md, block — and nothing else. No
    // resume-ctx, no scheduler job, no watchdog: those target a Claude Code process.
    // The project anchor is the payload's cwd (CLAUDE_PROJECT_DIR could leak in from a
    // Claude Code session that launched Hermes and would name the wrong project).
    if (isHermes) {
      const hcwd = hook.cwd || process.cwd();
      const hrt = resetText(d.reset);
      const hout = path.join(paths.sessionDir(DIR, hcwd, ctx_sid), 'HANDOFF.md');
      let hfile = '';
      try {
        hfile = writeHandoff({ outPath: hout, pct: d.pct, window: d.window, resetText: hrt,
          isGit: fs.existsSync(path.join(hcwd, '.git')), events: adapter.handoffEvents(hook) }) || '';
      } catch {}
      once(`Brink (Hermes): paused${d.projected ? ' pre-emptively' : ''} - ${d.window} at ${Math.round(d.pct)}% - disable: brink off`);
      const out = adapter.denyOutput(adapter.pauseReason({ pct: d.pct, window: d.window, resetText: hrt, file: hfile, projected: d.projected, sid: ctx_sid }));
      if (out.stdout) process.stdout.write(out.stdout);
      if (out.stderr) process.stderr.write(out.stderr);
      process.exit(out.exitCode || 0);
    }

    // Project ROOT, not shell cwd: hook.cwd drifts with mid-session `cd`s, and
    // `claude --resume` is project-scoped — a resume launched from the drifted dir
    // finds no conversation (burn-in finding 2026-07-06). CLAUDE_PROJECT_DIR is the
    // hook env's stable anchor; verified it stays on the session root while cwd drifts.
    const cwd = process.env.CLAUDE_PROJECT_DIR || hook.cwd || usage.cwd || process.cwd();
    const rt = resetText(d.reset);

    // Every Brink file for this pause nests under ONE per-session dir (core/paths),
    // out of the user's repo entirely: ~/.claude/brink/<project-slug>/<sid>/. Computed
    // once here and reused for the handoff, the resume-ctx, and the -SessionDir arg
    // handed to arm-resume.ps1 below (the basenames mirror core/paths.handoffPath/ctxPath).
    const sdir = paths.sessionDir(DIR, cwd, ctx_sid);

    // Brink writes the handoff itself — robust even if the model won't cooperate.
    const isGit = fs.existsSync(path.join(cwd, '.git'));
    const outPath = path.join(sdir, 'HANDOFF.md');
    const handoffPath = writeHandoff({ transcriptPath: hook.transcript_path, outPath, pct: d.pct, window: d.window, resetText: rt, isGit });
    once(`Brink: paused${d.projected ? ' pre-emptively' : ''} - ${d.window} at ${Math.round(d.pct)}% - disable: brink off`);

    // Resume-in-place (Phase 8, opt-in): record the live session's PID/terminal so the
    // reset-time dispatcher (resume-dispatch.ps1, Task 7) can inject "continue" into the
    // SAME window instead of forking a headless resume. Best-effort and synchronous like
    // the arming call below (Windows-only) — any failure here must never block the
    // deny/handoff path; the headless fallback still arms independently.
    let resumeCtxPath = '';
    try {
      const rc = resumeCfg(rawCfg);
      // in_place defaults TRUE but enabled defaults FALSE — gating on in_place alone
      // meant resume-OFF users spawned detect-terminal.ps1 (a full CIM enumeration) on
      // every Windows pause and leaked ctx files nothing consumed (review finding).
      // in_place is a sub-option of resume; it only matters once resume itself is on.
      if (rc.enabled && rc.in_place && os.platform() === 'win32') {
        // BRINK_DETECT_OVERRIDE (test-only): a fabricated Resolve-BrinkTarget JSON result.
        // Lets the resume-ctx test assert the write deterministically without depending on
        // the ambient process ancestry (which under `npm test` dead-ends at an exited shell
        // and resolves Injectable=false). Never set in production; the real path spawns
        // detect-terminal.ps1 as before.
        let tgt = null;
        if (process.env.BRINK_DETECT_OVERRIDE) {
          try { tgt = JSON.parse(process.env.BRINK_DETECT_OVERRIDE); } catch {}
        } else {
          const det = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
            path.join(__dirname, 'detect-terminal.ps1'), '-HookPid', String(process.pid)],
            { encoding: 'utf8', timeout: 15000 });
          try { tgt = JSON.parse((det.stdout || '').trim()); } catch {}
        }
        if (tgt && tgt.Injectable) {
          // transcript_path (report 2026-07-27): the ONLY artifact reliably bound to THIS
          // session id. The dispatcher watches it after injecting — if the file doesn't
          // grow, the keystrokes landed somewhere else (wrong terminal / concurrent
          // session) and the dispatcher must fall back to headless instead of declaring
          // success and deleting the recovery artifacts.
          const resumeCtx = { ...tgt, sid: ctx_sid, proj: cwd, continue_prompt: rc.continue_prompt, transcript_path: hook.transcript_path || '' };
          // Nested under the same per-session dir as HANDOFF.md, not a flat DIR-root
          // file — out of the user's repo (pre-launch Task 3).
          resumeCtxPath = path.join(sdir, 'resume-ctx.json');
          fs.mkdirSync(sdir, { recursive: true });
          // UTF-8 WITH BOM (pre-launch hardening Task 7): resume-dispatch.ps1 reads this
          // file via PowerShell 5.1's `Get-Content -Raw`, which sniffs encoding from a
          // BOM and falls back to ANSI without one — silently mangling any non-ASCII
          // continue_prompt (e.g. an em-dash) before it's injected into the resumed
          // session. Prepending U+FEFF makes Node's utf8 writer emit the 3-byte UTF-8
          // BOM (EF BB BF); empirically confirmed PS 5.1's Get-Content -Raw sniffs it and
          // strips it before ConvertFrom-Json, so no PS-side stripping is needed.
          fs.writeFileSync(resumeCtxPath, '﻿' + serializeCtx(resumeCtx));
        }
      }
    } catch { /* best-effort; headless fallback still arms */ }

    // Resume (Phase 7, opt-in): register a one-shot scheduler job for the reset time.
    // SYNCHRONOUS on purpose — live-fire testing proved PowerShell 5.1 dies when
    // spawned detached (DETACHED_PROCESS = no console) and dies with the parent's
    // console when attached, so fire-and-forget silently never registers the task.
    // A pause is a terminal event; blocking ~1-2s here is correct. The armed flag is
    // written only AFTER the scheduler confirms, so a failure can retry next call.
    // ctx_sid (same session-id var the resume-ctx write above uses) keeps both records
    // pinned to the SAME session.
    const ctx = { session_id: ctx_sid, reset: d.reset, proj: cwd };
    let armed = false; // the deny reason below must reflect what ACTUALLY got scheduled
    // Chain cap: resume-once.ps1 increments chain_<sid> on every auto-resume it fires.
    // At/above resume.max_chain we stop re-arming and say so — an unattended loop must
    // not burn every window for days (safety revisit 2026-07-06). 0 = unlimited.
    if (shouldArm(rawCfg, ctx, os.platform())) {
      let chainCount = 0;
      try { chainCount = parseInt(fs.readFileSync(path.join(DIR, `chain_${ctx.session_id}`.replace(/[^\w.-]/g, '_')), 'utf8'), 10) || 0; } catch {}
      if (!chainAllowed(rawCfg, chainCount)) {
        notify(`Brink: resume chain cap reached (${chainCount}) - not re-arming; resume manually`);
      } else {
        const armFlag = path.join(DIR, `armed_${ctx.session_id}_${ctx.reset}`.replace(/[^\w.-]/g, '_'));
        if (fs.existsSync(armFlag)) {
          armed = true; // an earlier pause in this same block already registered the job
        } else {
          try {
            const ps = path.join(__dirname, 'arm-resume.ps1');
            // Resolved here (not hoisted earlier): only spend the extra powershell/
            // where.exe round-trip when we're actually about to register the task, not
            // on every pause (e.g. resume disabled, or already armed above).
            const claudeExe = resolveClaudeExe();
            // -SessionDir (the hoisted sdir): forward reference (Task 4 wires
            // arm-resume.ps1/resume-once.ps1 to actually read it; today's arm-resume.ps1
            // silently ignores an unknown named param under `-File`, confirmed harmless).
            // Already the NEW core/paths session dir so Task 4 has nothing left to compute.
            const psArgs = armArgs(rawCfg, { ...ctx, claude_exe: claudeExe })
              .concat(['-SessionDir', sdir])
              .concat(resumeCtxPath ? ['-CtxPath', resumeCtxPath] : []);
            const r = spawnSync('powershell',
              ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps, ...psArgs],
              { stdio: 'ignore', windowsHide: true, timeout: 20000 });
            if (r.status === 0) { fs.writeFileSync(armFlag, ''); armed = true; }
            else notify('Brink: resume arming FAILED - will not auto-resume');
          } catch { /* arming is best-effort; never block the pause */ }
        }
      }
    }

    // The deny reason is the paused session's ONLY clue to where its handoff went, so
    // it must carry the ABSOLUTE path — the handoff no longer lives in the repo, and a
    // bare "HANDOFF.md" basename would point the model at a file that isn't there.
    // (A friendlier "run: brink handoff" phrasing can replace this once Task 6 lands.)
    const file = handoffPath || '';
    const reason = pauseReason({ pct: d.pct, window: d.window, resetText: rt, file, armed, projected: d.projected, sid: ctx_sid });
    const out = adapter.denyOutput(reason);
    if (out.stdout) process.stdout.write(out.stdout);
    if (out.stderr) process.stderr.write(out.stderr);
    process.exit(out.exitCode || 0);
  }

  process.exit(0);
}
main();
