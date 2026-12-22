#!/usr/bin/env node
// Brink — 5h / 7d usage poller (1.6.0). Detached child of the hooks
// (core/usage-poll.js maybeSpawnPoll); never run on a hook's hot path.
//
//   node usage-poll.js --dir <brinkDir> [--lock-token <t>]
//
// Runs `claude -p /usage` exactly the way the Fable poller does (same args, timeout and
// tree kill: src/fable-poll.js) and hands the two shared windows to recordUsage(), the
// statusline's own entry point. A failed read keeps the previous reading and only counts
// the failure, which makes the next attempt back off. Always exits 0.
//
// Test seam: env BRINK_FABLE_CLAUDE = a fake executable used instead of the real claude.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const up = require('./core/usage-poll');
const { recordUsage } = require('./core/sensor-record');
const { resolveClaude, runUsage, killCurrent } = require('./fable-poll');

function argVal(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

function loadCfg(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, 'config.json'), 'utf8');
    return JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw) || {};
  } catch { return {}; }
}

// "Your budget is back" pings, as the statusline sends them after the same call.
function ping(events) {
  if (process.env.BRINK_NO_RESET_PING) return;
  for (const ev of events) {
    try {
      const c = spawn(process.execPath, [path.join(__dirname, 'notify.js'), ev.message],
        { detached: true, stdio: 'ignore', windowsHide: true });
      c.on('error', () => {});
      c.unref();
    } catch {}
  }
}

async function main() {
  const dir = argVal('--dir') || process.env.BRINK_DIR || path.join(os.homedir(), '.claude', 'brink');
  const rawCfg = loadCfg(dir);
  const cfg = up.usagePollCfg(rawCfg);
  const given = argVal('--lock-token');
  const start = Math.floor(Date.now() / 1000);
  let token = given && up.lockToken(dir) === given ? given : null; // the spawner took it for us
  // The spawner checked both, but config and kill switch can change in between.
  if (!cfg.enabled || fs.existsSync(path.join(dir, 'DISABLED'))) {
    if (token) up.releaseLock(dir, token);
    return;
  }
  if (!token) {
    const t = crypto.randomBytes(8).toString('hex');
    if (!up.tryLock(dir, cfg, start, t)) return; // another read is running
    token = t;
  }

  // Never outlive the lock (lock_sec >= timeout_sec + 20), never leave a claude behind.
  const hard = setTimeout(() => {
    killCurrent();
    up.releaseLock(dir, token);
    process.exit(0);
  }, (cfg.poll.timeout_sec + 15) * 1000);

  const prev = up.readPollState(dir) || { last_ok: null, fail_count: 0, last_error: null };
  let error = null;
  try {
    // Stamp the attempt first: a crash mid-read still counts toward the cadence.
    up.writePollState(dir, { ...prev, last_attempt: start });
    const target = resolveClaude();
    const r = target ? await runUsage(target, cfg.poll.timeout_sec * 1000) : { ok: false, error: 'claude executable not found' };
    const parsed = r.ok ? up.parseSharedWindows(r.stdout) : { result: null, error: r.error };
    if (parsed.result) {
      // No session, cwd or model: this reading belongs to the account, not to a session.
      const { events } = recordUsage(dir, { ...parsed.result, session_id: '', cwd: '', model: '', source: 'poll' }, { reset_ping: rawCfg.reset_ping });
      ping(events);
    } else error = parsed.error || 'no data';
  } catch (e) {
    error = 'poller error: ' + (e && e.message ? e.message : e);
  }
  up.writePollState(dir, error
    ? { last_attempt: start, last_ok: prev.last_ok, fail_count: prev.fail_count + 1, last_error: error }
    : { last_attempt: start, last_ok: Math.floor(Date.now() / 1000), fail_count: 0, last_error: null });
  up.releaseLock(dir, token);
  clearTimeout(hard);
}

main().catch(() => {}).then(() => process.exit(0));
