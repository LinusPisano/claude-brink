// Brink core — Fable weekly-limit sensor (v1.4 "Fable switch", agent A).
//
// The statusline payload only carries the ACCOUNT-WIDE five_hour / seven_day windows,
// even for a Fable session. The Fable-scoped weekly meter exists for an outside
// process only through Claude Code's usage endpoint, and the one tokenless way to reach
// it is to let Claude Code do the auth itself: spawn `claude -p /usage` (hooks off, no
// MCP, no session persistence — zero model calls, cost 0) and read the `usage_report`
// twin out of its stream-json output. That runs in a detached poller (src/fable-poll.js)
// so neither the statusline nor the PreToolUse gate ever waits on it.
//
// This module is the shared, mostly pure part:
//   - the config block (FABLE_DEFAULTS / fableCfg),
//   - parsing (/usage stream-json output, ~/.claude.json cachedUsageUtilization),
//   - the small state files in the brink dir:
//       fable.json        {pct, resets_at, fetched_at, source}   account-wide Fable weekly
//       fable-poll.json   {last_attempt, last_ok, fail_count, last_error}
//       fable-poll.lock   exists while a poll runs; stale after poll.lock_sec
//       model_<sid>       {model, t}  last known model per session
//   - the poll cadence (pollInterval / pollDue) and the detached spawn (maybeSpawnPoll).
//
// Everything that touches disk is best-effort and never throws: the sensor and the gate
// call into here on their hot paths, and the whole feature must FAIL OPEN.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { sanitizeSid } = require('./paths');

const FABLE_FILE = 'fable.json';
const POLL_FILE = 'fable-poll.json';
const LOCK_FILE = 'fable-poll.lock';
const MODEL_PREFIX = 'model_';
// Claude Code itself ignores its usage cache once it is older than an hour; so do we.
const CACHE_MAX_AGE_SEC = 3600;
// Repeated poll failures back off exponentially from poll.backoff_sec up to this cap.
const BACKOFF_CAP_SEC = 3600;
// A ~/.claude.json bigger than this is not something we parse on a hot path.
const CLAUDE_JSON_MAX_BYTES = 32 * 1024 * 1024;

const ALLOWED_MODELS = ['opus', 'claude-opus-5-5', 'sonnet', 'default'];
const ALLOWED_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// ASCII only, like resume.js DEFAULT_CONTINUE: the text is typed into the TUI as key
// events, and an ASCII default never depends on any file-encoding plumbing.
const DEFAULT_SWITCH_PROMPT = 'Brink: the Fable weekly limit reached 99%. This session now runs Opus 5.5 at effort xhigh with ultracode on. Continue the task you were doing before the pause - do not redo finished work.';

function deepFreeze(o) {
  for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v);
  return Object.freeze(o);
}

const FABLE_DEFAULTS = deepFreeze({
  enabled: false,
  warn: [90, 95],
  pause: 99,
  max_age_sec: 900,
  poll: { enabled: true, slow_sec: 600, mid_sec: 120, fast_sec: 60, mid_from: 80, fast_from: 95, backoff_sec: 300, timeout_sec: 45, lock_sec: 90 },
  switch: {
    enabled: true, model: 'opus', effort: 'xhigh', ultracode: true, restore_effort_default: true,
    idle_wait_sec: 600, step_delay_ms: 2500, continue_prompt: DEFAULT_SWITCH_PROMPT,
  },
});

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const bool = (v, d) => (typeof v === 'boolean' ? v : d);
const num = (v, d, min, max) => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : d);
const nowSec = () => Math.floor(Date.now() / 1000);

// Same guard as resume.continue_prompt (core/resume.js): a prompt that starts with a
// TUI-special character (/ ! @ #) would be run as a command / bash / mention instead of
// sent as text, and a newline would submit half of it. \r is refused too (stricter).
function continuePromptOk(text) {
  if (typeof text !== 'string') return false;
  const t = text.trim();
  return !!t && !/^[\/!@#]/.test(t) && !/[\r\n]/.test(t);
}

// cfg = the WHOLE brink config ({..., fable:{...}}). Deep-merges cfg.fable over the
// defaults, validating every field; anything invalid falls back to its default.
// Only known keys are carried, so the result is safe to re-feed (idempotent).
function fableCfg(cfg) {
  const u = (isObj(cfg) && isObj(cfg.fable)) ? cfg.fable : {};
  const d = FABLE_DEFAULTS;
  const up = isObj(u.poll) ? u.poll : {};
  const us = isObj(u.switch) ? u.switch : {};

  const warn = Array.isArray(u.warn) && u.warn.every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= 100)
    ? u.warn.slice().sort((a, b) => a - b) : d.warn.slice();

  const poll = {
    enabled: bool(up.enabled, d.poll.enabled),
    // Polling closer than 60 s only echoes Claude Code's own snapshot — floor at 60.
    slow_sec: num(up.slow_sec, d.poll.slow_sec, 60, 86400),
    mid_sec: num(up.mid_sec, d.poll.mid_sec, 60, 86400),
    fast_sec: num(up.fast_sec, d.poll.fast_sec, 60, 86400),
    mid_from: num(up.mid_from, d.poll.mid_from, 0, 100),
    fast_from: num(up.fast_from, d.poll.fast_from, 0, 100),
    // A failed poll (429, timeout, no Fable row) must back off at least 5 minutes.
    backoff_sec: num(up.backoff_sec, d.poll.backoff_sec, 300, 86400),
    timeout_sec: num(up.timeout_sec, d.poll.timeout_sec, 1, 600),
    lock_sec: num(up.lock_sec, d.poll.lock_sec, 10, 3600),
  };
  // A lock must outlive the longest legitimate poll (timeout + the poller's own
  // hard-exit slack), or a second poller would steal it mid-run.
  poll.lock_sec = Math.max(poll.lock_sec, poll.timeout_sec + 20);

  const model = typeof us.model === 'string' ? us.model.trim().toLowerCase() : '';
  const effort = typeof us.effort === 'string' ? us.effort.trim().toLowerCase() : '';
  const sw = {
    enabled: bool(us.enabled, d.switch.enabled),
    model: ALLOWED_MODELS.includes(model) ? model : d.switch.model,
    effort: ALLOWED_EFFORTS.includes(effort) ? effort : d.switch.effort,
    ultracode: bool(us.ultracode, d.switch.ultracode),
    restore_effort_default: bool(us.restore_effort_default, d.switch.restore_effort_default),
    idle_wait_sec: num(us.idle_wait_sec, d.switch.idle_wait_sec, 5, 86400),
    step_delay_ms: num(us.step_delay_ms, d.switch.step_delay_ms, 500, 60000),
    continue_prompt: continuePromptOk(us.continue_prompt) ? us.continue_prompt.trim() : d.switch.continue_prompt,
  };

  return {
    enabled: u.enabled === true,
    warn,
    pause: num(u.pause, d.pause, 1, 100),
    max_age_sec: num(u.max_age_sec, d.max_age_sec, 60, 86400),
    poll,
    switch: sw,
  };
}

// Accept either a merged fable cfg (from fableCfg) or a whole brink config; both
// normalize to the same validated object (fableCfg is idempotent).
function asFableCfg(c) {
  if (isObj(c) && isObj(c.fable)) return fableCfg(c);
  return fableCfg({ fable: isObj(c) ? c : {} });
}

function isFableModel(model) {
  if (isObj(model)) return isFableModel(model.id) || isFableModel(model.display_name);
  return typeof model === 'string' && /fable/i.test(model);
}

// ---------------------------------------------------------------- small file helpers

function readJson(p) {
  try {
    const raw = fs.readFileSync(p, 'utf8');
    return JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
  } catch { return null; }
}

// Per-PID tmp + guarded rename (same pattern as state.json in sensor-record.js):
// sessions share the brink dir, and a shared tmp name races on rename.
function writeJsonAtomic(p, obj) {
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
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

const clampPct = (p) => Math.max(0, Math.min(100, Math.round(p)));

// ---------------------------------------------------------------- fable.json

function normFable(o) {
  if (!isObj(o) || typeof o.pct !== 'number' || !Number.isFinite(o.pct)) return null;
  const fetched = toEpochSec(o.fetched_at);
  if (fetched === null) return null;
  return {
    pct: clampPct(o.pct),
    resets_at: toEpochSec(o.resets_at),
    fetched_at: fetched,
    source: typeof o.source === 'string' ? o.source : 'poll',
  };
}

function readFable(dir) {
  return normFable(readJson(path.join(dir, FABLE_FILE)));
}

function writeFable(dir, obj) {
  const o = { ...(isObj(obj) ? obj : {}) };
  if (o.fetched_at == null) o.fetched_at = nowSec();
  const n = normFable(o);
  if (!n) return false;
  return writeJsonAtomic(path.join(dir, FABLE_FILE), n);
}

// ---------------------------------------------------------------- parsing

// The Fable row of a limits[] array, as Claude Code itself classifies it: a
// weekly_scoped meter whose model scope is named Fable. Never classify on a label.
function isFableLimit(e) {
  if (!isObj(e) || e.kind !== 'weekly_scoped' || !isObj(e.scope) || !isObj(e.scope.model)) return false;
  const m = e.scope.model;
  return /^fable\b/i.test(String(m.display_name || '')) || /fable/i.test(String(m.id || ''));
}

function limitPct(e) {
  const p = typeof e.percent === 'number' ? e.percent
    : typeof e.used_percentage === 'number' ? e.used_percentage : null;
  return p !== null && Number.isFinite(p) ? clampPct(p) : null;
}

// A seeded / unavailable read (e.g. after a 429) is old data dressed up as new —
// Claude Code drops the limits from it, but refuse it explicitly too if marked.
const DEGRADED = /^(seeded|unavailable)$/i;
function markedDegraded(o) {
  return isObj(o) && (DEGRADED.test(String(o.status || '')) || DEGRADED.test(String(o.state || '')));
}

// Depth-first search for any `limits` array holding a row `match` accepts. Returns the
// LAST match (the newest report wins if a stream carries several). Bounded depth.
function findLimit(node, depth, degraded, match) {
  if (depth > 12 || node === null || typeof node !== 'object') return null;
  let hit = null;
  if (Array.isArray(node)) {
    for (const v of node) { const h = findLimit(v, depth + 1, degraded, match); if (h) hit = h; }
    return hit;
  }
  const deg = degraded || markedDegraded(node);
  if (Array.isArray(node.limits)) {
    for (const e of node.limits) {
      if (match(e) && limitPct(e) !== null) hit = { entry: e, degraded: deg };
    }
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === 'limits' || v === null || typeof v !== 'object') continue;
    const h = findLimit(v, depth + 1, deg, match);
    if (h) hit = h;
  }
  return hit;
}

// One limits[] row out of `claude -p /usage` stream-json output, with the reason when
// there is none. `what` names the row in that reason (1.6.0: shared with usage-poll.js).
// -> { result: {pct, resets_at} | null, error: string | null }
function parseLimitRow(text, match, what) {
  if (typeof text !== 'string' || !text.trim()) return { result: null, error: 'empty output' };
  let parsedAny = false;
  let hit = null;
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || (s[0] !== '{' && s[0] !== '[')) continue;
    let o;
    try { o = JSON.parse(s); } catch { continue; }
    parsedAny = true;
    const h = findLimit(o, 0, false, match);
    if (h) hit = h;
  }
  if (!parsedAny) return { result: null, error: 'no JSON lines in output' };
  if (!hit) return { result: null, error: `no ${what} row in usage report` };
  if (hit.degraded) return { result: null, error: 'usage report is seeded/unavailable (stale)' };
  return { result: { pct: limitPct(hit.entry), resets_at: toEpochSec(hit.entry.resets_at) }, error: null };
}

// Detailed variant for the poller (it records WHY a poll gave no data).
function parseUsageDetailed(text) {
  return parseLimitRow(text, isFableLimit, 'Fable weekly');
}

// stream-json lines of `claude -p /usage` -> {pct, resets_at(epoch s)|null} | null.
function parseUsageOutput(text) {
  try { return parseUsageDetailed(text).result; } catch { return null; }
}

// ~/.claude.json cachedUsageUtilization {fetchedAtMs, accountUuid?, utilization:{limits[]}}
// -> {pct, resets_at, fetched_at} | null (null when older than an hour, like Claude Code).
function parseCachedUsage(obj, now) {
  try {
    if (!isObj(obj)) return null;
    const t = typeof now === 'number' ? now : nowSec();
    const fetched = toEpochSec(obj.fetchedAtMs);
    if (fetched === null) return null;
    if (t - fetched > CACHE_MAX_AGE_SEC) return null;
    const hit = findLimit(isObj(obj.utilization) ? obj.utilization : obj, 0, false, isFableLimit);
    if (!hit || hit.degraded) return null;
    return { pct: limitPct(hit.entry), resets_at: toEpochSec(hit.entry.resets_at), fetched_at: Math.min(fetched, t) };
  } catch { return null; }
}

function claudeJsonPath(opts) {
  if (opts && typeof opts.claudeJsonPath === 'string' && opts.claudeJsonPath) return opts.claudeJsonPath;
  if (process.env.BRINK_CLAUDE_JSON) return process.env.BRINK_CLAUDE_JSON;
  return path.join(os.homedir(), '.claude.json');
}

// Pull ONLY the cachedUsageUtilization value out of ~/.claude.json's text — the rest of
// that file (account, projects, history) is never materialized. Balanced-brace scan
// from the key's value, string/escape aware, then JSON.parse of just that slice.
function extractCachedUsage(raw) {
  const re = /"cachedUsageUtilization"\s*:\s*/g;
  let m;
  while ((m = re.exec(raw))) {
    const start = m.index + m[0].length;
    if (raw[start] !== '{') continue;
    let depth = 0; let inStr = false; let esc = false;
    for (let i = start; i < raw.length; i++) {
      const c = raw[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') {
        depth--;
        if (depth === 0) {
          try {
            const o = JSON.parse(raw.slice(start, i + 1));
            if (isObj(o) && typeof o.fetchedAtMs === 'number') return o;
          } catch {}
          break;
        }
      }
    }
  }
  return null;
}

function readCachedUsage(opts, now) {
  try {
    const p = claudeJsonPath(opts);
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > CLAUDE_JSON_MAX_BYTES) return null;
    const raw = fs.readFileSync(p, 'utf8');
    const parsed = parseCachedUsage(extractCachedUsage(raw), now);
    return parsed ? { ...parsed, source: 'cache' } : null;
  } catch { return null; }
}

// The freshest Fable reading we have: fable.json and (unless opts.noCache) Claude Code's
// own cache. A reading whose window already rolled (resets_at in the past) is dropped —
// its pct belongs to the previous week (same rule as brink.js dropStaleWindows).
// Null when nothing is younger than cfg.max_age_sec: no data => never act blind.
function readFreshFable(dir, cfg, now, opts) {
  try {
    const c = asFableCfg(cfg);
    const t = typeof now === 'number' ? now : nowSec();
    const o = opts || {};
    const cands = [readFable(dir)];
    if (!o.noCache) cands.push(readCachedUsage(o, t));
    let best = null;
    for (const f of cands) {
      if (!f) continue;
      if (typeof f.resets_at === 'number' && f.resets_at < t - 60) continue;
      if (!best || f.fetched_at > best.fetched_at) best = f;
    }
    if (!best || t - best.fetched_at > c.max_age_sec) return null;
    return { pct: best.pct, resets_at: best.resets_at, fetched_at: best.fetched_at, source: best.source };
  } catch { return null; }
}

// ---------------------------------------------------------------- per-session model

function modelPath(dir, sid) {
  return path.join(dir, MODEL_PREFIX + sanitizeSid(sid));
}

function readSessionModel(dir, sid) {
  if (!sid) return null;
  const o = readJson(modelPath(dir, sid));
  return isObj(o) && typeof o.model === 'string' && o.model ? o.model : null;
}

// Change-only: the statusline refreshes constantly, so an unchanged model is no write.
// -> true when the file was (re)written.
function recordSessionModel(dir, sid, model) {
  try {
    if (!sid || typeof model !== 'string' || !model.trim()) return false;
    const m = model.trim().slice(0, 200);
    if (readSessionModel(dir, sid) === m) return false;
    return writeJsonAtomic(modelPath(dir, sid), { model: m, t: nowSec() });
  } catch { return false; }
}

// ---------------------------------------------------------------- poll cadence

function pollInterval(pct, cfg) {
  const p = asFableCfg(cfg).poll;
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return p.slow_sec;
  if (pct >= p.fast_from) return p.fast_sec;
  if (pct >= p.mid_from) return p.mid_sec;
  return p.slow_sec;
}

// `file` (optional, 1.6.0) in the poll-state and lock helpers below: another file name in
// `dir` - the shared-window poller (core/usage-poll.js) keeps its own state and lock.
function readPollState(dir, file) {
  const o = readJson(path.join(dir, file || POLL_FILE));
  if (!isObj(o)) return null;
  return {
    last_attempt: toEpochSec(o.last_attempt),
    last_ok: toEpochSec(o.last_ok),
    fail_count: Number.isFinite(o.fail_count) && o.fail_count > 0 ? Math.floor(o.fail_count) : 0,
    last_error: typeof o.last_error === 'string' ? o.last_error : null,
  };
}

function writePollState(dir, st, file) {
  return writeJsonAtomic(path.join(dir, file || POLL_FILE), {
    last_attempt: st.last_attempt == null ? null : st.last_attempt,
    last_ok: st.last_ok == null ? null : st.last_ok,
    fail_count: st.fail_count | 0,
    last_error: st.last_error == null ? null : String(st.last_error).slice(0, 300),
  });
}

// The lock's age in seconds (mtime based), or null when there is no lock.
function lockAge(dir, now, file) {
  try { return now - Math.floor(fs.statSync(path.join(dir, file || LOCK_FILE)).mtimeMs / 1000); } catch { return null; }
}

function lockHeld(dir, cfg, now, file) {
  const age = lockAge(dir, now, file);
  if (age === null) return false;
  const ttl = asFableCfg(cfg).poll.lock_sec;
  return age < ttl && age > -ttl; // far-future mtime (clock jump) counts as stale
}

// O_EXCL create; a lock older than poll.lock_sec is stolen. -> true when we own it.
function tryLock(dir, cfg, now, token, file) {
  const t = typeof now === 'number' ? now : nowSec();
  const p = path.join(dir, file || LOCK_FILE);
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(p, 'wx');
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, token: token || '', t })); } finally { fs.closeSync(fd); }
      return true;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') return false;
      if (lockHeld(dir, cfg, t, file)) return false;
      try { fs.unlinkSync(p); } catch {}
    }
  }
  return false;
}

function lockToken(dir, file) {
  const o = readJson(path.join(dir, file || LOCK_FILE));
  return isObj(o) && typeof o.token === 'string' ? o.token : null;
}

// Release only a lock we own (token match) — never someone else's. No token = force.
function releaseLock(dir, token, file) {
  try {
    if (token && lockToken(dir, file) !== token) return false;
    fs.unlinkSync(path.join(dir, file || LOCK_FILE));
    return true;
  } catch { return false; }
}

// Is a poll due now? Cadence by the last known Fable pct (slow / mid / fast), failures
// back off exponentially from poll.backoff_sec (capped at an hour), and a fresh lock
// means one is already running.
function pollDue(dir, cfg, now) {
  try {
    const c = asFableCfg(cfg);
    const t = typeof now === 'number' ? now : nowSec();
    if (lockHeld(dir, c, t)) return false;
    const f = readFable(dir);
    let pct = f ? f.pct : null;
    if (f && typeof f.resets_at === 'number' && f.resets_at < t - 60) pct = null; // rolled
    let wait = pollInterval(pct, c);
    const st = readPollState(dir);
    if (st && st.fail_count > 0) {
      const back = Math.min(c.poll.backoff_sec * Math.pow(2, Math.min(st.fail_count - 1, 10)), BACKOFF_CAP_SEC);
      wait = Math.max(wait, back, c.poll.backoff_sec);
    }
    const last = st ? st.last_attempt : null;
    if (last === null || last > t + 300) return true; // never polled / clock went backwards
    return t - last >= wait;
  } catch { return false; }
}

// Spawn the detached poller when the feature is on and a poll is due. The lock is
// taken HERE (atomically) and handed to the child by token, so a burst of statusline
// ticks / gate calls spawns exactly one poller, not one per caller.
// Seams: env BRINK_FABLE_NO_SPAWN=1 (never spawn), opts.spawn (spawn replacement),
// opts.now. -> true when a poller was started.
function maybeSpawnPoll(dir, cfg, opts) {
  const o = opts || {};
  let token = null;
  try {
    const c = asFableCfg(cfg);
    if (!c.enabled || !c.poll.enabled) return false;
    if (!o.spawn && process.env.BRINK_FABLE_NO_SPAWN === '1') return false;
    if (fs.existsSync(path.join(dir, 'DISABLED'))) return false; // `brink off` = no background work
    const t = typeof o.now === 'number' ? o.now : nowSec();
    if (!pollDue(dir, c, t)) return false;
    token = crypto.randomBytes(8).toString('hex');
    if (!tryLock(dir, c, t, token)) return false;
    const script = path.join(__dirname, '..', 'fable-poll.js');
    const doSpawn = o.spawn || spawn;
    const child = doSpawn(process.execPath, [script, '--dir', dir, '--lock-token', token],
      { detached: true, stdio: 'ignore', windowsHide: true, cwd: os.tmpdir() });
    const tok = token;
    if (child && typeof child.on === 'function') child.on('error', () => { releaseLock(dir, tok); });
    if (child && typeof child.unref === 'function') child.unref();
    return true;
  } catch {
    if (token) releaseLock(dir, token);
    return false;
  }
}

module.exports = {
  FABLE_DEFAULTS,
  DEFAULT_SWITCH_PROMPT,
  ALLOWED_MODELS,
  ALLOWED_EFFORTS,
  FABLE_FILE,
  POLL_FILE,
  LOCK_FILE,
  MODEL_PREFIX,
  fableCfg,
  continuePromptOk,
  isFableModel,
  readFable,
  writeFable,
  readFreshFable,
  parseUsageOutput,
  parseUsageDetailed,
  parseLimitRow,
  parseCachedUsage,
  extractCachedUsage,
  recordSessionModel,
  readSessionModel,
  pollInterval,
  pollDue,
  readPollState,
  writePollState,
  tryLock,
  releaseLock,
  lockToken,
  lockHeld,
  maybeSpawnPoll,
};
