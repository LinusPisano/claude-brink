#!/usr/bin/env node
// Brink — Fable weekly-limit poller (v1.4, agent A). Detached child of the sensor /
// gate (core/fable.js maybeSpawnPoll); never run on a hook's hot path.
//
//   node fable-poll.js --dir <brinkDir> [--lock-token <t>] [--force]
//
// Tokenless by design: Claude Code does its own auth when we spawn
//   claude -p /usage --output-format stream-json --verbose
//          --settings {"disableAllHooks":true} --no-session-persistence
//          --strict-mcp-config --mcp-config {"mcpServers":{}}
// with an ARGS ARRAY (no shell), cwd = os.tmpdir(), hidden. That answers from the
// usage endpoint with zero model calls; the stream-json carries a usage_report whose
// rate_limits.limits[] has the Fable weekly_scoped row (parsed by core/fable.js).
//
// Steps: take the lock (inherit it by --lock-token from the spawner, or O_EXCL create;
// steal if older than poll.lock_sec) -> spawn claude with poll.timeout_sec (kill the
// whole tree on timeout: taskkill /T /F on Windows) -> parse -> success: fable.json
// (source "poll") + fable-poll.json ok; failure: fail_count+1 + last_error (pollDue
// backs off) -> ALWAYS release the lock -> exit 0.
//
// Without --force the poller does nothing when fable.enabled / fable.poll.enabled is
// off or the DISABLED hatch exists (the spawner checked, but config can change between
// spawn and run). --force is for a manual refresh (e.g. a CLI command).
//
// Test seam: env BRINK_FABLE_CLAUDE = path of a fake executable used instead of the
// real claude (a .js path is run with process.execPath). Tests never spawn claude.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const fable = require('./core/fable');

const USAGE_ARGS = [
  '-p', '/usage',
  '--output-format', 'stream-json',
  '--verbose',
  '--settings', '{"disableAllHooks":true}',
  '--no-session-persistence',
  '--strict-mcp-config',
  '--mcp-config', '{"mcpServers":{}}',
];
const MAX_OUT_BYTES = 8 * 1024 * 1024;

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

// -> { cmd, pre } | null : the program to spawn and the args that go before USAGE_ARGS.
// Spawn-free on purpose: this process is DETACHED (no console), so any console helper
// spawned without CREATE_NO_WINDOW (core/claude-exe.js runs PowerShell / where.exe
// without windowsHide) would flash a visible window on Linus's screen. A plain
// in-process PATH scan answers the same question. Never returns a .cmd/.bat as the
// program: those cannot be spawned without a shell, and our JSON args would not
// survive cmd.exe quoting.
function resolveClaude() {
  const seam = process.env.BRINK_FABLE_CLAUDE;
  if (seam) return /\.c?js$/i.test(seam) ? { cmd: process.execPath, pre: [seam] } : { cmd: seam, pre: [] };
  const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  const win = os.platform() === 'win32';
  const dirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  if (!win) {
    for (const d of dirs) {
      const p = path.join(d, 'claude');
      try { fs.accessSync(p, fs.constants.X_OK); if (isFile(p)) return { cmd: p, pre: [] }; } catch {}
    }
    return { cmd: 'claude', pre: [] }; // POSIX: a PATH lookup without a shell is fine
  }
  for (const d of dirs) {
    const exe = path.join(d, 'claude.exe');
    if (isFile(exe)) return { cmd: exe, pre: [] };
    if (isFile(path.join(d, 'claude.cmd'))) {
      // npm global shim: <prefix>\claude.cmd -> <prefix>\node_modules\@anthropic-ai\claude-code\
      const pkg = path.join(d, 'node_modules', '@anthropic-ai', 'claude-code');
      if (isFile(path.join(pkg, 'bin', 'claude.exe'))) return { cmd: path.join(pkg, 'bin', 'claude.exe'), pre: [] };
      if (isFile(path.join(pkg, 'cli.js'))) return { cmd: process.execPath, pre: [path.join(pkg, 'cli.js')] };
    }
  }
  // Native installer default (F10: CLI sessions live under .local\bin).
  const native = path.join(os.homedir(), '.local', 'bin', 'claude.exe');
  return isFile(native) ? { cmd: native, pre: [] } : null;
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

let current = null; // the running claude child, for the hard-stop timer in main()
function killCurrent() { try { if (current) killTree(current); } catch {} }

// Run claude once. -> Promise<{ ok, stdout, error }>
function runUsage(target, timeoutMs) {
  return new Promise((resolve) => {
    let out = ''; let errTail = ''; let done = false; let timedOut = false; let child;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); current = null; resolve(r); };
    try {
      child = spawn(target.cmd, target.pre.concat(USAGE_ARGS), {
        cwd: os.tmpdir(),
        windowsHide: true,
        // All three piped/ignored (none inherited): with windowsHide that makes libuv
        // pass CREATE_NO_WINDOW, so the console app never flashes a window.
        stdio: ['ignore', 'pipe', 'pipe'],
        // POSIX: own process group so a timeout can kill the whole tree. Windows: never
        // detached (that would allocate a console) — taskkill /T handles the tree.
        detached: os.platform() !== 'win32',
      });
    } catch (e) {
      resolve({ ok: false, stdout: '', error: 'spawn failed: ' + (e && e.message ? e.message : e) });
      return;
    }
    current = child;
    const timer = setTimeout(() => { timedOut = true; killTree(child); finish({ ok: false, stdout: out, error: `timeout after ${Math.round(timeoutMs / 1000)}s` }); }, timeoutMs);
    // Decode as a stream: a multi-byte UTF-8 char split across chunks must not garble.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { if (out.length < MAX_OUT_BYTES) out += d; });
    child.stderr.on('data', (d) => { errTail = (errTail + d).slice(-300); });
    child.on('error', (e) => finish({ ok: false, stdout: out, error: 'spawn error: ' + (e && e.message ? e.message : e) }));
    child.on('close', (code, signal) => {
      if (timedOut) return;
      if (code === 0) finish({ ok: true, stdout: out, error: null });
      else finish({ ok: false, stdout: out, error: `claude exited ${code === null ? 'by signal ' + signal : code}${errTail.trim() ? ': ' + errTail.trim().replace(/\s+/g, ' ').slice(0, 200) : ''}` });
    });
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const dir = argVal(argv, '--dir') || process.env.BRINK_DIR || path.join(os.homedir(), '.claude', 'brink');
  const force = argv.includes('--force');
  const cfg = fable.fableCfg(readJson(path.join(dir, 'config.json')) || {});
  if (!force) {
    if (!cfg.enabled || !cfg.poll.enabled) return;
    if (fs.existsSync(path.join(dir, 'DISABLED'))) return;
  }

  const start = Math.floor(Date.now() / 1000);
  const given = argVal(argv, '--lock-token');
  let token = null;
  if (given && fable.lockToken(dir) === given) token = given; // spawner took it for us
  else {
    const t = crypto.randomBytes(8).toString('hex');
    if (fable.tryLock(dir, cfg, start, t)) token = t;
  }
  if (!token) return; // another poll is running

  // Hard stop: whatever happens below, never outlive the lock (fableCfg keeps lock_sec
  // >= timeout_sec + 20) and never leave a claude child behind.
  const hard = setTimeout(() => {
    killCurrent();
    fable.releaseLock(dir, token);
    process.exit(0);
  }, (cfg.poll.timeout_sec + 15) * 1000);

  try {
    const prev = fable.readPollState(dir) || { last_attempt: null, last_ok: null, fail_count: 0, last_error: null };
    // Stamp the attempt first: a crash mid-poll still counts toward the cadence.
    fable.writePollState(dir, { ...prev, last_attempt: start });

    let error = null; let result = null;
    const target = resolveClaude();
    if (!target) error = 'claude executable not found';
    else {
      const r = await runUsage(target, cfg.poll.timeout_sec * 1000);
      if (!r.ok) error = r.error;
      else {
        const d = fable.parseUsageDetailed(r.stdout);
        if (d.result) result = d.result; else error = d.error || 'no data';
      }
    }

    const done = Math.floor(Date.now() / 1000);
    if (result && fable.writeFable(dir, { pct: result.pct, resets_at: result.resets_at, fetched_at: done, source: 'poll' })) {
      fable.writePollState(dir, { last_attempt: start, last_ok: done, fail_count: 0, last_error: null });
    } else {
      fable.writePollState(dir, {
        last_attempt: start,
        last_ok: prev.last_ok,
        fail_count: (prev.fail_count | 0) + 1,
        last_error: error || 'could not write fable.json',
      });
    }
  } catch (e) {
    try {
      const prev = fable.readPollState(dir) || {};
      fable.writePollState(dir, { last_attempt: start, last_ok: prev.last_ok, fail_count: (prev.fail_count | 0) + 1, last_error: 'poller error: ' + (e && e.message ? e.message : e) });
    } catch {}
  } finally {
    fable.releaseLock(dir, token);
    clearTimeout(hard);
  }
}

if (require.main === module) {
  main().catch(() => {}).then(() => process.exit(0));
}

// runUsage / killCurrent: shared with the 5h/7d poller (src/usage-poll.js, 1.6.0).
module.exports = { USAGE_ARGS, resolveClaude, runUsage, killCurrent };
