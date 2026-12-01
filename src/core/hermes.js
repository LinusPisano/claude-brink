// Brink core — Hermes Agent usage sensor (1.5.0).
//
// Hermes has no statusline that pipes rate_limits to Brink. Its one tokenless view of
// the account windows is `hermes usage --json`: Hermes does its own OAuth auth and asks
// the Anthropic usage endpoint, zero model calls, ~3 s. Too slow for a hook's hot path,
// so it runs in a detached poller (src/hermes-poll.js) and the adapter only ever reads
// the file the poller wrote. Same split as the Fable sensor (core/fable.js).
//
// Files, all under <brinkDir>/hermes/ (never mixed into Claude's state.json / history):
//   state-<profile>.json     normalized reading (or {valid:false, error} = no evidence)
//   poll-<profile>.json      {last_attempt, last_ok, fail_count, last_error}
//   poll-<profile>.lock      exists while a poll runs; stale after lock_sec
//   history-<profile>.jsonl  usage-history samples for the burn-rate projection
//   turn-<sid>.json          last user message of a session (pre_llm_call), for HANDOFF.md
//
// <profile> is the Hermes profile name from the hook payload, sanitized (default
// "default"). Each profile can sit on a different credential, so each gets its own file.
//
// Everything here is best-effort and never throws: it runs inside hooks that must FAIL
// OPEN. Only a document that is provably the Anthropic account with BOTH shared windows
// ("Current session" = five_hour, "Current week" = seven_day) becomes a reading; model-
// scoped rows (Opus week, Sonnet week) are ignored, and anything else is "no data".
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const SUBDIR = 'hermes';
const DEFAULTS = Object.freeze({ refresh_sec: 60, timeout_sec: 30, lock_sec: 60 });
// Repeated failures (exit 1, a non-Anthropic profile, ...) back off up to this cap, so a
// profile Brink cannot read does not cost a 3 s Hermes process every minute forever.
const BACKOFF_CAP_SEC = 900;
const TURN_TTL_MS = 14 * 24 * 3600 * 1000;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v, d, min, max) => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : d);
const nowSec = () => Math.floor(Date.now() / 1000);

// cfg = the WHOLE brink config; reads its `hermes` block.
function hermesCfg(cfg) {
  const u = isObj(cfg) && isObj(cfg.hermes) ? cfg.hermes : {};
  const out = {
    refresh_sec: num(u.refresh_sec, DEFAULTS.refresh_sec, 15, 3600),
    timeout_sec: num(u.timeout_sec, DEFAULTS.timeout_sec, 5, 300),
    lock_sec: num(u.lock_sec, DEFAULTS.lock_sec, 10, 3600),
  };
  // A lock must outlive the longest legitimate poll (timeout + the poller's hard-exit
  // slack), or a second poller would steal it mid-run.
  out.lock_sec = Math.max(out.lock_sec, out.timeout_sec + 20);
  return out;
}

// Hermes profile name -> a filename-safe key. No path separators survive, and every
// file name carries a fixed prefix, so a key can never point outside the hermes dir.
function profileKey(p) {
  const s = typeof p === 'string' ? p.trim() : '';
  const k = s.replace(/[^\w.-]/g, '_').slice(0, 64);
  return k && !/^\.+$/.test(k) ? k : 'default';
}
const sidKey = (sid) => String(sid == null ? '' : sid).replace(/[^\w.-]/g, '_').slice(0, 128);

const hermesDir = (dir) => path.join(dir, SUBDIR);
const statePath = (dir, key) => path.join(hermesDir(dir), `state-${profileKey(key)}.json`);
const pollStatePath = (dir, key) => path.join(hermesDir(dir), `poll-${profileKey(key)}.json`);
const lockPath = (dir, key) => path.join(hermesDir(dir), `poll-${profileKey(key)}.lock`);
const historyFile = (key) => `history-${profileKey(key)}.jsonl`;
const turnPath = (dir, sid) => path.join(hermesDir(dir), `turn-${sidKey(sid)}.json`);

function readJson(p) {
  try {
    const raw = fs.readFileSync(p, 'utf8');
    return JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
  } catch { return null; }
}

// Unique tmp name + guarded rename: concurrent sessions share the dir, and a shared tmp
// name races on rename (the state.json lesson, sensor-record.js).
function writeJsonAtomic(p, obj) {
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(obj));
    try { fs.renameSync(tmp, p); } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
    return true;
  } catch { return false; }
}

// ISO string / epoch seconds / epoch ms -> epoch seconds, or null.
function toEpochSec(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v > 1e12 ? v / 1000 : v);
  if (typeof v === 'string' && v.trim()) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  return null;
}

// ---------------------------------------------------------------- parsing

const LABEL_FIVE = 'current session'; // Hermes: five_hour -> "Current session"
const LABEL_WEEK = 'current week';    // Hermes: seven_day -> "Current week"

// `hermes usage --json` stdout -> { result: {...} | null, error: string | null }.
// The document is one pretty-printed JSON object; a warning line printed ahead of it is
// tolerated by falling back to the outermost {...} span.
function parseUsageDoc(text) {
  if (typeof text !== 'string' || !text.trim()) return { result: null, error: 'empty output' };
  let doc = null;
  try { doc = JSON.parse(text.trim()); } catch {
    const a = text.indexOf('{'); const b = text.lastIndexOf('}');
    if (a >= 0 && b > a) { try { doc = JSON.parse(text.slice(a, b + 1)); } catch {} }
  }
  if (!isObj(doc)) return { result: null, error: 'output is not a JSON document' };
  if (doc.provider !== 'anthropic') {
    return { result: null, error: `provider ${JSON.stringify(doc.provider == null ? null : doc.provider)} is not supported (Brink reads the Anthropic account windows only)` };
  }
  if (doc.unavailable_reason) return { result: null, error: 'unavailable: ' + String(doc.unavailable_reason).slice(0, 200) };
  const wins = Array.isArray(doc.windows) ? doc.windows : [];
  const find = (label) => wins.find((w) => isObj(w) && typeof w.label === 'string' && w.label.trim().toLowerCase() === label);
  const five = find(LABEL_FIVE);
  const week = find(LABEL_WEEK);
  if (!five || !week) return { result: null, error: 'missing the "Current session" / "Current week" windows' };
  const pct = (w) => (typeof w.used_percent === 'number' && Number.isFinite(w.used_percent) && w.used_percent >= 0 ? w.used_percent : null);
  if (pct(five) === null || pct(week) === null) return { result: null, error: 'a window has no numeric used_percent' };
  return {
    result: {
      five_pct: pct(five),
      week_pct: pct(week),
      five_reset: toEpochSec(five.resets_at),
      week_reset: toEpochSec(week.resets_at),
      fetched_at: toEpochSec(doc.fetched_at),
    },
    error: null,
  };
}

// ---------------------------------------------------------------- state file

// Build the state record for a successful parse. updated_at is the sensor's clock
// (Hermes' fetched_at), clamped to now: the projection anchors on it (core/thresholds.js).
function stateRecord(result, key, now) {
  const t = typeof now === 'number' ? now : nowSec();
  const f = result && Number.isFinite(result.fetched_at) ? result.fetched_at : null;
  const updated = f !== null && f <= t + 60 && f > t - 3600 ? Math.min(f, t) : t;
  return {
    valid: true,
    provider: 'anthropic',
    five_pct: result.five_pct,
    week_pct: result.week_pct,
    five_reset: result.five_reset,
    week_reset: result.week_reset,
    updated_at: updated,
    fetched_at: f !== null ? new Date(f * 1000).toISOString() : null,
    profile: profileKey(key),
    source: 'hermes usage --json',
  };
}

function readStateRaw(dir, key) {
  const o = readJson(statePath(dir, key));
  return isObj(o) ? o : null;
}

// -> normalized reading {five_pct, week_pct, five_reset, week_reset, updated_at, profile}
//    or null (missing, corrupt, or marked invalid = the last answer was not evidence).
function readState(dir, key) {
  const o = readStateRaw(dir, key);
  if (!o || o.valid !== true || o.provider !== 'anthropic') return null;
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  if (n(o.five_pct) === null && n(o.week_pct) === null) return null;
  return {
    five_pct: n(o.five_pct),
    week_pct: n(o.week_pct),
    five_reset: n(o.five_reset),
    week_reset: n(o.week_reset),
    updated_at: n(o.updated_at),
    profile: profileKey(o.profile || key),
  };
}

function writeState(dir, key, rec) { return writeJsonAtomic(statePath(dir, key), rec); }

// The last answer was definitively not a usable reading (another provider, an API-key
// credential, missing windows). Replacing the reading means the gate stops acting on an
// older number from a credential the profile no longer uses.
function writeInvalidState(dir, key, error, now) {
  return writeJsonAtomic(statePath(dir, key), {
    valid: false, provider: null, error: String(error || 'unknown').slice(0, 300),
    updated_at: typeof now === 'number' ? now : nowSec(), profile: profileKey(key),
  });
}

// ---------------------------------------------------------------- poll status + lock

function readPollState(dir, key) {
  const o = readJson(pollStatePath(dir, key));
  if (!isObj(o)) return null;
  return {
    last_attempt: toEpochSec(o.last_attempt),
    last_ok: toEpochSec(o.last_ok),
    fail_count: Number.isFinite(o.fail_count) && o.fail_count > 0 ? Math.floor(o.fail_count) : 0,
    last_error: typeof o.last_error === 'string' ? o.last_error : null,
  };
}

function writePollState(dir, key, st) {
  return writeJsonAtomic(pollStatePath(dir, key), {
    last_attempt: st.last_attempt == null ? null : st.last_attempt,
    last_ok: st.last_ok == null ? null : st.last_ok,
    fail_count: st.fail_count | 0,
    last_error: st.last_error == null ? null : String(st.last_error).slice(0, 300),
  });
}

function lockAge(dir, key, now) {
  try { return now - Math.floor(fs.statSync(lockPath(dir, key)).mtimeMs / 1000); } catch { return null; }
}
function lockHeld(dir, key, cfg, now) {
  const t = typeof now === 'number' ? now : nowSec();
  const age = lockAge(dir, key, t);
  if (age === null) return false;
  const ttl = hermesCfg({ hermes: cfg || {} }).lock_sec;
  return age < ttl && age > -ttl; // far-future mtime (clock jump) counts as stale
}
// O_EXCL create; a lock older than lock_sec is stolen. -> true when we own it.
function tryLock(dir, key, cfg, now, token) {
  const t = typeof now === 'number' ? now : nowSec();
  const p = lockPath(dir, key);
  try { fs.mkdirSync(path.dirname(p), { recursive: true }); } catch {}
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(p, 'wx');
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, token: token || '', t })); } finally { fs.closeSync(fd); }
      return true;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') return false;
      if (lockHeld(dir, key, cfg, t)) return false;
      try { fs.unlinkSync(p); } catch {}
    }
  }
  return false;
}
function lockToken(dir, key) {
  const o = readJson(lockPath(dir, key));
  return isObj(o) && typeof o.token === 'string' ? o.token : null;
}
// Release only a lock we own (token match). No token = force.
function releaseLock(dir, key, token) {
  try {
    if (token && lockToken(dir, key) !== token) return false;
    fs.unlinkSync(lockPath(dir, key));
    return true;
  } catch { return false; }
}

// ---------------------------------------------------------------- cadence + spawn

// Is a refresh due? No when a poll is running, when the reading is younger than
// refresh_sec, or when the last attempt is younger than the (backed-off) wait.
function pollDue(dir, key, cfg, now) {
  try {
    const c = hermesCfg({ hermes: cfg || {} });
    const t = typeof now === 'number' ? now : nowSec();
    if (lockHeld(dir, key, c, t)) return false;
    const s = readStateRaw(dir, key);
    const upd = s && Number.isFinite(s.updated_at) ? s.updated_at : null;
    if (s && s.valid === true && upd !== null && t - upd < c.refresh_sec && upd <= t + 300) return false;
    const st = readPollState(dir, key);
    let wait = c.refresh_sec;
    if (st && st.fail_count > 0) {
      wait = Math.max(wait, Math.min(c.refresh_sec * Math.pow(2, Math.min(st.fail_count - 1, 10)), BACKOFF_CAP_SEC));
    }
    const last = st ? st.last_attempt : null;
    if (last === null || last > t + 300) return true; // never polled / clock went backwards
    return t - last >= wait;
  } catch { return false; }
}

// Spawn the detached poller when a refresh is due. The lock is taken HERE (atomically)
// and handed to the child by token, so a burst of hook calls starts one poller, not one
// per call. stdio 'ignore' on purpose: Hermes waits for the hook's pipes to close
// (subprocess.communicate), so a child holding them would stall every tool call for the
// ~3 s the poll takes. The child inherits the hook's env unchanged — Hermes runs hooks
// with the firing profile's HERMES_HOME, so the poll reads that profile's credential.
// Seams: env BRINK_HERMES_NO_SPAWN=1 (never spawn), opts.spawn (spawn replacement),
// opts.now. -> true when a poller was started.
function maybeSpawnPoll(dir, key, cfg, opts) {
  const o = opts || {};
  let token = null;
  try {
    if (!o.spawn && process.env.BRINK_HERMES_NO_SPAWN === '1') return false;
    if (fs.existsSync(path.join(dir, 'DISABLED'))) return false; // `brink off` = no background work
    const c = hermesCfg({ hermes: cfg || {} });
    const t = typeof o.now === 'number' ? o.now : nowSec();
    if (!pollDue(dir, key, c, t)) return false;
    token = crypto.randomBytes(8).toString('hex');
    if (!tryLock(dir, key, c, t, token)) return false;
    const script = path.join(__dirname, '..', 'hermes-poll.js');
    const doSpawn = o.spawn || spawn;
    const child = doSpawn(process.execPath, [script, '--dir', dir, '--profile', profileKey(key), '--lock-token', token],
      { detached: true, stdio: 'ignore', windowsHide: true, cwd: os.tmpdir() });
    const tok = token;
    if (child && typeof child.on === 'function') child.on('error', () => { releaseLock(dir, key, tok); });
    if (child && typeof child.unref === 'function') child.unref();
    return true;
  } catch {
    if (token) releaseLock(dir, key, token);
    return false;
  }
}

// ---------------------------------------------------------------- per-session turn note

// pre_llm_call carries the user's message; PreToolUse-style payloads do not, and Hermes
// keeps no transcript file Brink could read. Remember the last one per session so a
// pause can put "the task" into HANDOFF.md. Change-only, truncated, best-effort.
function recordTurn(dir, sid, userMessage) {
  try {
    if (!sid || typeof userMessage !== 'string' || !userMessage.trim()) return false;
    const msg = userMessage.slice(0, 800);
    const p = turnPath(dir, sid);
    const prev = readJson(p);
    if (isObj(prev) && prev.user_message === msg) return false;
    return writeJsonAtomic(p, { user_message: msg, t: nowSec() });
  } catch { return false; }
}
function readTurn(dir, sid) {
  if (!sid) return null;
  const o = readJson(turnPath(dir, sid));
  return isObj(o) && typeof o.user_message === 'string' ? o.user_message : null;
}
// Drop turn notes nobody will read again (sessions are ephemeral). Run by the poller.
function gcTurns(dir, nowMs) {
  try {
    const cutoff = (typeof nowMs === 'number' ? nowMs : Date.now()) - TURN_TTL_MS;
    const hd = hermesDir(dir);
    for (const f of fs.readdirSync(hd)) {
      if (!/^turn-.*\.json$/.test(f) && !/\.tmp\.\d+\.[0-9a-f]+$/.test(f)) continue;
      const p = path.join(hd, f);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch {}
    }
  } catch {}
}

module.exports = {
  DEFAULTS,
  BACKOFF_CAP_SEC,
  hermesCfg,
  profileKey,
  hermesDir,
  statePath,
  pollStatePath,
  lockPath,
  historyFile,
  turnPath,
  toEpochSec,
  parseUsageDoc,
  stateRecord,
  readState,
  readStateRaw,
  writeState,
  writeInvalidState,
  readPollState,
  writePollState,
  lockHeld,
  tryLock,
  lockToken,
  releaseLock,
  pollDue,
  maybeSpawnPoll,
  recordTurn,
  readTurn,
  gcTurns,
};
