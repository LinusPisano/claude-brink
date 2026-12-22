// Brink core — background 5h / 7d reading for sessions without a statusline (1.6.0).
//
// state.json, the reading every pause is judged on, was only ever written by the
// statusline. The Claude desktop app and headless runs have none, so a day spent in the
// app left the gate reading hours-old numbers — and once that 5h window rolled
// (dropStaleWindows) it had no number at all and allowed everything. The hooks DO run in
// those sessions, so they start the read themselves: `claude -p /usage`, the same
// tokenless call the Fable sensor makes (src/fable-poll.js: zero model calls, Claude Code
// does its own auth), in a detached poller (src/usage-poll.js).
//
// The poller writes through recordUsage(), the statusline's own entry point, so
// thresholds, projection, resume and reset pings need no second code path. While a
// terminal session keeps state.json fresh no read is ever due.
//
// Files in the brink dir: usage-poll.json {last_attempt, last_ok, fail_count, last_error}
// and usage-poll.lock (exists while a read runs; stale after lock_sec).
// Best-effort like the rest of the hook path: nothing in here throws.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const fable = require('./fable');
const { readUsage } = require('../adapters/claude');

const POLL_FILE = 'usage-poll.json';
const LOCK_FILE = 'usage-poll.lock';
const BACKOFF_CAP_SEC = 3600;

// The cadence follows the 5h meter, the one that moves fast (4.3 points/min is the worst
// burn on record): a few minutes far from the threshold, every minute close to it. The
// weekly meter moves several times slower, so near ITS threshold the middle step is enough.
const DEFAULTS = Object.freeze({
  slow_sec: 300, mid_sec: 120, fast_sec: 60, mid_from: 50, fast_from: 80, week_from: 90,
  backoff_sec: 300, timeout_sec: 45, lock_sec: 90,
});
// Reading closer than 60 s apart only echoes Claude Code's own snapshot (see core/fable.js).
const RANGE = {
  slow_sec: [60, 86400], mid_sec: [60, 86400], fast_sec: [60, 86400],
  mid_from: [0, 100], fast_from: [0, 100], week_from: [0, 100],
  backoff_sec: [60, 86400], timeout_sec: [1, 600], lock_sec: [10, 3600],
};

const nowSec = () => Math.floor(Date.now() / 1000);

// cfg = the whole brink config. Invalid values fall back to their default.
function usagePollCfg(cfg) {
  const u = (cfg && typeof cfg.usage_poll === 'object' && cfg.usage_poll) || {};
  const poll = {};
  for (const [k, d] of Object.entries(DEFAULTS)) {
    const v = u[k];
    poll[k] = typeof v === 'number' && v >= RANGE[k][0] && v <= RANGE[k][1] ? v : d;
  }
  // A lock must outlive the longest legitimate read, or a second poller steals it mid-run.
  poll.lock_sec = Math.max(poll.lock_sec, poll.timeout_sec + 20);
  return { enabled: u.enabled === true, poll };
}

// The endpoint's resets_at carries fractions ("03:09:59.7"); the statusline reports the
// same reset as a whole minute. Flags and scheduled resumes are keyed on the exact epoch,
// so the two sources must agree on it.
const wholeMinute = (t) => (typeof t === 'number' ? Math.round(t / 60) * 60 : null);
const ofKind = (kind) => (e) => !!e && e.kind === kind;

// `claude -p /usage` stream-json -> { result: {five_pct, week_pct, five_reset, week_reset}
// | null, error }. The 5h row is required: a reading without it would blank the number the
// gate still has. A missing weekly row is not (not every plan has one).
function parseSharedWindows(text) {
  const five = fable.parseLimitRow(text, ofKind('session'), '5h');
  if (!five.result) return five;
  const week = fable.parseLimitRow(text, ofKind('weekly_all'), 'weekly').result;
  return {
    result: {
      five_pct: five.result.pct,
      week_pct: week ? week.pct : null,
      five_reset: wholeMinute(five.result.resets_at),
      week_reset: week ? wholeMinute(week.resets_at) : null,
    },
    error: null,
  };
}

const readPollState = (dir) => fable.readPollState(dir, POLL_FILE);
const writePollState = (dir, st) => fable.writePollState(dir, st, POLL_FILE);
const tryLock = (dir, cfg, now, token) => fable.tryLock(dir, cfg, now, token, LOCK_FILE);
const lockToken = (dir) => fable.lockToken(dir, LOCK_FILE);
const releaseLock = (dir, token) => fable.releaseLock(dir, token, LOCK_FILE);
const pollRunning = (dir, cfg, now) => fable.lockHeld(dir, cfg, typeof now === 'number' ? now : nowSec(), LOCK_FILE);

// How old may this reading get? A rolled or empty 5h window says nothing about now, so it
// is replaced at the fastest cadence.
function maxAge(usage, p, now) {
  const rolled = typeof usage.five_reset === 'number' && usage.five_reset < now - 60;
  if (typeof usage.five_pct !== 'number' || rolled || usage.five_pct >= p.fast_from) return p.fast_sec;
  if (usage.five_pct >= p.mid_from || (typeof usage.week_pct === 'number' && usage.week_pct >= p.week_from)) return p.mid_sec;
  return p.slow_sec;
}

function pollDue(dir, cfg, now) {
  try {
    const t = typeof now === 'number' ? now : nowSec();
    if (pollRunning(dir, cfg, t)) return false;
    const p = cfg.poll;
    const st = readPollState(dir);
    if (st && st.last_attempt !== null && st.last_attempt <= t + 300) { // else: clock went backwards
      const wait = st.fail_count > 0
        ? Math.min(p.backoff_sec * Math.pow(2, Math.min(st.fail_count - 1, 10)), Math.max(BACKOFF_CAP_SEC, p.backoff_sec))
        : p.fast_sec;
      if (t - st.last_attempt < wait) return false;
    }
    const usage = readUsage(dir);
    if (!usage || typeof usage.updated_at !== 'number') return true;
    const age = t - usage.updated_at;
    return age < -300 || age >= maxAge(usage, p, t);
  } catch { return false; }
}

// Start the detached poller when the feature is on and a read is due. The lock is taken
// here and handed over by token, so a burst of parallel tool calls starts one poller.
// Seam: env BRINK_USAGE_NO_SPAWN=1 (never start one). -> true when a poller was started.
function maybeSpawnPoll(dir, cfg) {
  let token = null;
  try {
    if (!cfg.enabled || process.env.BRINK_USAGE_NO_SPAWN === '1') return false;
    if (fs.existsSync(path.join(dir, 'DISABLED'))) return false; // `brink off` = no background work
    const t = nowSec();
    if (!pollDue(dir, cfg, t)) return false;
    token = crypto.randomBytes(8).toString('hex');
    if (!tryLock(dir, cfg, t, token)) return false;
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'usage-poll.js'), '--dir', dir, '--lock-token', token],
      { detached: true, stdio: 'ignore', windowsHide: true, cwd: os.tmpdir() });
    child.on('error', () => { releaseLock(dir, token); });
    child.unref();
    return true;
  } catch {
    if (token) releaseLock(dir, token);
    return false;
  }
}

module.exports = {
  usagePollCfg, parseSharedWindows, pollDue, pollRunning, maybeSpawnPoll,
  readPollState, writePollState, tryLock, lockToken, releaseLock,
};
