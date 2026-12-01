// Brink adapter — Hermes Agent (1.5.0). Implements the adapter contract:
//   readUsage(hookOrProfile) -> normalized usage | null   |   denyOutput(reason) -> block
// plus the Hermes-only helpers brink.js uses on that path (refresh, readHistory,
// pollRunning, pauseReason, handoffEvents).
//
// Usage source: <brinkDir>/hermes/state-<profile>.json, written by the detached poller
// (src/hermes-poll.js) from `hermes usage --json`. This module never runs Hermes itself:
// when the reading is missing or older than hermes.refresh_sec it STARTS the poller
// (detached, unref'd) and returns what is cached right now — null when nothing is, and
// null means "no evidence", so the gate allows (never act blind).
const fs = require('fs');
const os = require('os');
const path = require('path');
const core = require('../core/hermes');
const { readHistory: readHistoryFile } = require('../core/sensor-record');

const dir = () => process.env.BRINK_DIR || path.join(os.homedir(), '.claude', 'brink');

function loadRawCfg(d) {
  try {
    const raw = fs.readFileSync(path.join(d, 'config.json'), 'utf8');
    return JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw) || {};
  } catch { return {}; }
}
// A hook payload ({profile: ...}) or a bare profile name.
function profileOf(arg) {
  if (typeof arg === 'string') return core.profileKey(arg);
  return core.profileKey(arg && typeof arg === 'object' ? arg.profile : null);
}

// Kick a detached refresh when one is due. Never waits on it. -> true when started.
function refresh(hookOrProfile, opts) {
  try {
    const d = (opts && opts.dir) || dir();
    return core.maybeSpawnPoll(d, profileOf(hookOrProfile), core.hermesCfg(loadRawCfg(d)), opts);
  } catch { return false; }
}

function readUsage(hookOrProfile, opts) {
  try {
    const d = (opts && opts.dir) || dir();
    refresh(hookOrProfile, { ...(opts || {}), dir: d });
    const s = core.readState(d, profileOf(hookOrProfile));
    if (!s) return null;
    const hook = hookOrProfile && typeof hookOrProfile === 'object' ? hookOrProfile : {};
    return {
      provider: 'hermes',
      five_pct: s.five_pct,
      week_pct: s.week_pct,
      five_reset: s.five_reset,
      week_reset: s.week_reset,
      updated_at: s.updated_at,
      session_id: typeof hook.session_id === 'string' ? hook.session_id : '',
      cwd: typeof hook.cwd === 'string' ? hook.cwd : '',
      model: '',
      profile: s.profile,
    };
  } catch { return null; }
}

// The burn-rate projection's samples — this profile's own Hermes history, never Claude's.
function readHistory(hookOrProfile, limit, opts) {
  const d = (opts && opts.dir) || dir();
  return readHistoryFile(core.hermesDir(d), limit, core.historyFile(profileOf(hookOrProfile)));
}

// A refresh is in flight right now (lock held): a stale reading is about to be replaced,
// so the staleness toast would only cry wolf.
function pollRunning(hookOrProfile, opts) {
  try {
    const d = (opts && opts.dir) || dir();
    return core.lockHeld(d, profileOf(hookOrProfile), core.hermesCfg(loadRawCfg(d)));
  } catch { return false; }
}

// pre_llm_call: remember the user's message for the handoff, refresh if due.
function onTurn(hook, opts) {
  try {
    const d = (opts && opts.dir) || dir();
    const extra = hook && typeof hook.extra === 'object' && hook.extra ? hook.extra : {};
    if (hook && hook.session_id) core.recordTurn(d, hook.session_id, extra.user_message);
  } catch {}
  return refresh(hook, opts);
}

// What Brink can say about the session in HANDOFF.md: Hermes keeps no transcript file,
// so this synthesizes the two things it knows — the last user message (pre_llm_call)
// and the tool call being blocked — in the transcript-event shape core/handoff.js reads.
function handoffEvents(hook, opts) {
  const events = [];
  try {
    const d = (opts && opts.dir) || dir();
    const msg = hook && hook.session_id ? core.readTurn(d, hook.session_id) : null;
    if (msg) events.push({ type: 'user', message: { role: 'user', content: msg } });
    if (hook && typeof hook.tool_name === 'string' && hook.tool_name) {
      const input = hook.tool_input && typeof hook.tool_input === 'object' ? hook.tool_input : {};
      events.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: `${hook.tool_name} (blocked by Brink)`, input }] } });
    }
  } catch {}
  return events;
}

const WINDOW_NAMES = { '5h': '5-hour window ("Current session")', weekly: '7-day window ("Current week")' };

// Deny reason for a Hermes session. Hermes gets no scheduled resume, no in-place resume
// and no watchdog (all Claude Code-specific), so it never promises one; the model's own
// reply is the session's best record, so it is asked to write it.
function pauseReason({ pct, window, resetText, file, projected, sid }) {
  const p = Number.isFinite(Number(pct)) ? Math.round(Number(pct)) : '?';
  const w = WINDOW_NAMES[window] || `${window} window`;
  const head = projected
    ? `Paused by Brink (pre-emptive): this Hermes session's Anthropic account is at ${p}% of its ${w} usage limit and burning ~${projected.rate_per_min}%/min - projected past the ${projected.threshold}% pause threshold within ${projected.lookahead_min} min`
    : `Paused by Brink: this Hermes session's Anthropic account is at ${p}% of its ${w} usage limit`;
  const denied = 'The tool call that was in flight was BLOCKED and did NOT run - nothing this turn said it was doing has taken effect. Re-verify any such action before relying on it. ';
  const saved = file
    ? `A short handoff note is saved to ${file}. `
    : 'A handoff file could NOT be written. ';
  const stop = 'Stop starting new work: make no further tool calls. In your reply, summarise for the user where the task stands - what is done, what is half-done or unverified, and the next steps - because that reply is the record of this session. ';
  const resume = 'Brink does not resume Hermes sessions automatically; the user continues the task after the reset. ';
  const release = sid
    ? `Tell the user that only THEY can lift the pause: \`brink release ${sid}\` for just this session, or \`brink off\` for all sessions (do not run these yourself).`
    : 'Tell the user that only THEY can lift the pause: `brink off` disables Brink for all sessions (do not run it yourself).';
  return head + `${resetText ? `, which resets at ${resetText}` : ''}. ` + denied + saved + stop + resume + release;
}

// Hermes pre_tool_call block, Hermes-canonical shape, on stdout; exit 0.
function denyOutput(reason) {
  return { stdout: JSON.stringify({ action: 'block', message: reason }), exitCode: 0 };
}

module.exports = { name: 'hermes', readUsage, denyOutput, refresh, readHistory, pollRunning, onTurn, handoffEvents, pauseReason };
