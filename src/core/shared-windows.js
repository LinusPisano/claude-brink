// Brink core — the shared 5h / 7d window verdict as ONE helper (1.4.0 review fix).
//
// F9 says the shared windows always win over the Fable switch: Opus draws on the same
// account-wide five_hour / seven_day buckets, so switching a session to Opus while one of
// them is at its pause threshold only starts a full-context xhigh turn into the wall the
// pause exists to hold. The PreToolUse gate (brink.js main) always enforced that, but the
// StopFailure backstop and the switch actor (src/fable-switch.js) never looked. All three
// now ask this module, so "would the gate pause on the shared windows right now?" has one
// answer: thresholds (deep-merged), stale-window drop, decide() and the burn-rate
// projection, exactly as the pause path runs them.
const os = require('os');
const path = require('path');
const { decide, projectionCfg, projectedDecision } = require('./thresholds');

// Env overrides read at load time, as brink.js always did.
const DEFAULT_CFG = {
  five_hour: { warn: [75, 85], pause: Number(process.env.BRINK_PAUSE || 93) },
  seven_day: { warn: [80, 90], pause: Number(process.env.BRINK_WEEKLY_PAUSE || 95) },
};

// Deep-merge per window so a partial override ({five_hour:{pause:97}}) cannot
// silently drop the warn bands or the other window's pause (review finding).
function mergeThresholds(user) {
  const out = {};
  for (const w of ['five_hour', 'seven_day']) {
    const d = DEFAULT_CFG[w];
    const u = (user && typeof user[w] === 'object' && user[w]) || {};
    out[w] = {
      warn: Array.isArray(u.warn) && u.warn.every((n) => typeof n === 'number') ? u.warn : d.warn,
      pause: typeof u.pause === 'number' ? u.pause : d.pause,
    };
  }
  return out;
}

// A window whose resets_at is in the past has ROLLED — its stored pct is stale.
// Without this gate a resumed headless session (no statusline running yet) reads
// the pre-pause 99% and denies its own first tool call (review finding: the
// Phase 7 resume would self-block). 60s slack absorbs clock skew.
function dropStaleWindows(usage, nowSec) {
  const now = Number.isFinite(nowSec) ? nowSec : Math.floor(Date.now() / 1000);
  if (typeof usage.five_reset === 'number' && usage.five_reset < now - 60) usage.five_pct = null;
  if (typeof usage.week_reset === 'number' && usage.week_reset < now - 60) usage.week_pct = null;
  return usage;
}

// decide() plus, below the pause threshold, the burn-rate projection (burn-in F1).
// `history` is the usage-history sample array or a function returning it (read lazily:
// only needed when decide() did not already pause). Projection errors never break the
// verdict — it is an enhancement. Returns the decide()-shaped decision.
function sharedDecision(usage, rawCfg, history, nowSec) {
  const cfg = mergeThresholds(rawCfg && rawCfg.thresholds);
  let d = decide(usage, cfg);
  if (d.action !== 'pause' && history) {
    try {
      const proj = projectionCfg(rawCfg || {});
      if (proj.enabled) {
        const samples = typeof history === 'function' ? history() : history;
        const now = Number.isFinite(nowSec) ? nowSec : Math.floor(Date.now() / 1000);
        const p = projectedDecision(usage, samples, cfg, proj, now);
        if (p) d = p;
      }
    } catch { /* projection is an enhancement — never let it break the gate */ }
  }
  return d;
}

// I/O wrapper for the Fable paths: read the Claude state.json of `dir`, judge it like
// the pause path does, and return the PAUSE decision — or null when the shared windows
// do not pause (or there is no readable shared data: no evidence = no veto, the same
// way the gate lets the Fable check run when state.json is missing). Never throws.
function sharedWindowsPause(dir, rawCfg, nowSec) {
  try {
    const d0 = dir || process.env.BRINK_DIR || path.join(os.homedir(), '.claude', 'brink');
    const usage = require('../adapters/claude').readUsage(d0);
    if (!usage) return null;
    const now = Number.isFinite(nowSec) ? nowSec : Math.floor(Date.now() / 1000);
    dropStaleWindows(usage, now);
    const { readHistory } = require('./sensor-record');
    const d = sharedDecision(usage, rawCfg || {}, () => readHistory(d0, 80), now);
    return d && d.action === 'pause' ? d : null;
  } catch { return null; }
}

module.exports = { DEFAULT_CFG, mergeThresholds, dropStaleWindows, sharedDecision, sharedWindowsPause };
