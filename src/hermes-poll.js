#!/usr/bin/env node
// Brink — Hermes Agent usage poller (1.5.0). Detached child of the Hermes adapter
// (core/hermes.js maybeSpawnPoll); never run on a hook's hot path.
//
//   node hermes-poll.js --dir <brinkDir> --profile <name> [--lock-token <t>] [--force]
//
// Tokenless by design: Hermes does its own auth when we spawn
//   hermes usage --json
// with an ARGS ARRAY (no shell), cwd = os.tmpdir(), hidden, env inherited UNCHANGED.
// Hermes runs hook subprocesses with the firing profile's HERMES_HOME, and that env
// flows through the adapter to here, so the poll reads that profile's credential. Only
// when HERMES_HOME is NOT set (a manual `brink hermes-poll --profile x` from a shell)
// and the profile is not "default" is `-p <profile>` prepended, so a manual refresh
// reads the same profile the hook would.
//
// Steps: take the lock (inherit it by --lock-token from the spawner, or O_EXCL create;
// steal if older than hermes.lock_sec) -> spawn hermes with hermes.timeout_sec (kill the
// whole tree on timeout: taskkill /T /F on Windows) -> parse (core/hermes.parseUsageDoc)
// -> success: state-<profile>.json + a history sample + poll ok; a definitive non-reading
// (exit 0 but another provider / unavailable / missing windows): state marked invalid +
// failure count; a failed run (exit != 0, timeout, spawn error): previous reading kept,
// failure count (the cadence backs off) -> ALWAYS release the lock -> exit 0.
//
// Without --force the poller does nothing when the DISABLED hatch exists.
//
// Test seam / override: env BRINK_HERMES_EXE = the hermes executable to run instead of
// the one found on PATH (a .js path is run with process.execPath). Tests never spawn the
// real hermes.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const hermes = require('./core/hermes');
const { appendHistory } = require('./core/sensor-record');

const USAGE_ARGS = ['usage', '--json'];
const MAX_OUT_BYTES = 1024 * 1024;

function argVal(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

function readJson(p) {
  try {
    const raw = fs.readFileSync(p, 'utf8');
    return JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
  } catch { return null; }
}

// -> { cmd, pre } | null. Spawn-free PATH scan (this process is detached: a console
// helper like where.exe would flash a window). Never returns a .cmd/.bat (those need a
// shell). Falls back to the Hermes installer's default location.
function resolveHermes() {
  const seam = process.env.BRINK_HERMES_EXE;
  if (seam) return /\.c?js$/i.test(seam) ? { cmd: process.execPath, pre: [seam] } : { cmd: seam, pre: [] };
  const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  const win = os.platform() === 'win32';
  const dirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  for (const d of dirs) {
    const p = path.join(d, win ? 'hermes.exe' : 'hermes');
    if (isFile(p)) return { cmd: p, pre: [] };
  }
  const fallbacks = win
    ? [path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'hermes', 'bin', 'hermes.exe')]
    : [path.join(os.homedir(), '.local', 'bin', 'hermes'), path.join(os.homedir(), '.hermes', 'bin', 'hermes')];
  for (const p of fallbacks) if (isFile(p)) return { cmd: p, pre: [] };
  return null;
}

function hermesArgs(profile, env) {
  const e = env || process.env;
  const key = hermes.profileKey(profile);
  return (!e.HERMES_HOME && key !== 'default' ? ['-p', key] : []).concat(USAGE_ARGS);
}

function killTree(child) {
  if (!child || !child.pid) return;
  try {
    if (os.platform() === 'win32') {
      spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true, timeout: 10000 });
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {} // own process group (detached below)
    }
  } catch {}
  try { child.kill('SIGKILL'); } catch {}
}

let current = null; // the running hermes child, for the hard-stop timer in main()

// Run hermes once. -> Promise<{ ok, code, stdout, error }>
function runUsage(target, args, timeoutMs) {
  return new Promise((resolve) => {
    let out = ''; let errTail = ''; let done = false; let timedOut = false; let child;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); current = null; resolve(r); };
    try {
      child = spawn(target.cmd, target.pre.concat(args), {
        cwd: os.tmpdir(),
        windowsHide: true,
        // Nothing inherited: with windowsHide that makes libuv pass CREATE_NO_WINDOW,
        // so the console app never flashes a window.
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: os.platform() !== 'win32',
      });
    } catch (e) {
      resolve({ ok: false, code: null, stdout: '', error: 'spawn failed: ' + (e && e.message ? e.message : e) });
      return;
    }
    current = child;
    const timer = setTimeout(() => { timedOut = true; killTree(child); finish({ ok: false, code: null, stdout: out, error: `timeout after ${Math.round(timeoutMs / 1000)}s` }); }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { if (out.length < MAX_OUT_BYTES) out += d; });
    child.stderr.on('data', (d) => { errTail = (errTail + d).slice(-300); });
    child.on('error', (e) => finish({ ok: false, code: null, stdout: out, error: 'spawn error: ' + (e && e.message ? e.message : e) }));
    child.on('close', (code, signal) => {
      if (timedOut) return;
      if (code === 0) finish({ ok: true, code, stdout: out, error: null });
      else finish({ ok: false, code, stdout: out, error: `hermes exited ${code === null ? 'by signal ' + signal : code}${errTail.trim() ? ': ' + errTail.trim().replace(/\s+/g, ' ').slice(0, 200) : ''}` });
    });
  });
}

// One poll. Exported for the CLI (`brink hermes-poll`), which runs it in-process.
// -> { ok, polled, state, error }
async function pollOnce({ dir, profile, force, lockToken: given }) {
  const key = hermes.profileKey(profile);
  const cfg = hermes.hermesCfg(readJson(path.join(dir, 'config.json')) || {});
  if (!force && fs.existsSync(path.join(dir, 'DISABLED'))) return { ok: false, polled: false, error: 'disabled (brink off)' };

  const start = Math.floor(Date.now() / 1000);
  let token = null;
  if (given && hermes.lockToken(dir, key) === given) token = given; // spawner took it for us
  else {
    const t = crypto.randomBytes(8).toString('hex');
    if (hermes.tryLock(dir, key, cfg, start, t)) token = t;
  }
  if (!token) return { ok: false, polled: false, error: 'another poll is running' };

  let outcome = { ok: false, polled: true, error: null, state: null };
  try {
    const prev = hermes.readPollState(dir, key) || { last_attempt: null, last_ok: null, fail_count: 0, last_error: null };
    // Stamp the attempt first: a crash mid-poll still counts toward the cadence.
    hermes.writePollState(dir, key, { ...prev, last_attempt: start });
    const fail = (error) => {
      hermes.writePollState(dir, key, { last_attempt: start, last_ok: prev.last_ok, fail_count: (prev.fail_count | 0) + 1, last_error: error });
      outcome = { ok: false, polled: true, error, state: null };
    };

    const target = resolveHermes();
    if (!target) fail('hermes executable not found (set BRINK_HERMES_EXE or put hermes on PATH)');
    else {
      const r = await runUsage(target, hermesArgs(key), cfg.timeout_sec * 1000);
      if (!r.ok) fail(r.error); // exit 1 / timeout: keep the previous reading, back off
      else {
        const done = Math.floor(Date.now() / 1000);
        const p = hermes.parseUsageDoc(r.stdout);
        if (!p.result) {
          // Exit 0 but not a reading: this profile is definitively not readable
          // (another provider, API key, no windows) — stop acting on an older number.
          hermes.writeInvalidState(dir, key, p.error, done);
          fail(p.error);
        } else {
          const rec = hermes.stateRecord(p.result, key, done);
          if (hermes.writeState(dir, key, rec)) {
            try { appendHistory(hermes.hermesDir(dir), rec, rec.updated_at, hermes.historyFile(key)); } catch {}
            hermes.writePollState(dir, key, { last_attempt: start, last_ok: done, fail_count: 0, last_error: null });
            outcome = { ok: true, polled: true, error: null, state: rec };
          } else fail('could not write the state file');
        }
      }
    }
    hermes.gcTurns(dir);
  } catch (e) {
    try {
      const prev = hermes.readPollState(dir, key) || {};
      hermes.writePollState(dir, key, { last_attempt: start, last_ok: prev.last_ok, fail_count: (prev.fail_count | 0) + 1, last_error: 'poller error: ' + (e && e.message ? e.message : e) });
    } catch {}
    outcome = { ok: false, polled: true, error: 'poller error: ' + (e && e.message ? e.message : e), state: null };
  } finally {
    hermes.releaseLock(dir, key, token);
  }
  return outcome;
}

async function main() {
  const argv = process.argv.slice(2);
  const dir = argVal(argv, '--dir') || process.env.BRINK_DIR || path.join(os.homedir(), '.claude', 'brink');
  const profile = argVal(argv, '--profile') || 'default';
  const cfg = hermes.hermesCfg(readJson(path.join(dir, 'config.json')) || {});
  // Hard stop: whatever happens, never outlive the lock (lock_sec >= timeout_sec + 20)
  // and never leave a hermes child behind.
  const hard = setTimeout(() => {
    try { if (current) killTree(current); } catch {}
    hermes.releaseLock(dir, profile, argVal(argv, '--lock-token'));
    process.exit(0);
  }, (cfg.timeout_sec + 15) * 1000);
  try {
    await pollOnce({ dir, profile, force: argv.includes('--force'), lockToken: argVal(argv, '--lock-token') });
  } finally { clearTimeout(hard); }
}

if (require.main === module) {
  main().catch(() => {}).then(() => process.exit(0));
}

module.exports = { USAGE_ARGS, resolveHermes, hermesArgs, pollOnce };
