// Brink adapter — Claude Code. Implements the two-method adapter contract:
//   readUsage() -> normalized usage   |   denyOutput(reason) -> how this CLI blocks
// Usage source: the state.json the Brink statusline writes (the cleanest source of all).
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = () => process.env.BRINK_DIR || path.join(os.homedir(), '.claude', 'brink');

// The field list below is a deliberate WHITELIST of the two shared windows. The Fable
// weekly bucket (1.4.0 Fable switch) is NOT carried through here: the statusline payload
// has no Fable figure at all, so it arrives via fable.json (core/fable.js) and is judged
// separately in brink.js — never mixed into the 5h/7d numbers decide() works on.
// `d` (optional): the brink dir to read from — the switch actor and the StopFailure
// check pass the dir they were given; the hook path keeps the BRINK_DIR default.
function readUsage(d) {
  const sp = path.join(typeof d === 'string' && d ? d : dir(), 'state.json');
  if (!fs.existsSync(sp)) return null;
  try {
    const raw = fs.readFileSync(sp, 'utf8');
    const s = JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
    const num = (v) => (typeof v === 'number' ? v : null);
    return {
      provider: 'claude',
      five_pct: num(s.five_pct),
      week_pct: num(s.week_pct),
      five_reset: num(s.five_reset),
      week_reset: num(s.week_reset),
      updated_at: num(s.updated_at),
      session_id: s.session_id || '',
      cwd: s.cwd || '',
      model: s.model || '',
    };
  } catch { return null; }
}

// Claude Code PreToolUse deny: JSON on stdout, exit 0.
function denyOutput(reason) {
  return {
    stdout: JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    }),
    exitCode: 0,
  };
}

module.exports = { name: 'claude', readUsage, denyOutput };
