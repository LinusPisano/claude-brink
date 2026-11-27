// Brink core — Fable switch plan (pure, no I/O). v1.4 "Fable switch", agent B.
//
// When a session running on Fable hits the Fable weekly pause threshold, the gate
// (brink.js) pauses it the usual way and hands off to a detached actor
// (src/fable-switch.js) that switches the SAME live session to Opus by typing into its
// TUI. Nothing else can do that: no hook output and no settings hot-reload changes a
// running session's model / effort / ultracode — only typed slash commands do.
//
// This module is everything about that switch that can be decided without touching a
// process or a file, so it is unit-testable in isolation:
//   ALLOWED_COMMANDS   the ONLY slash commands Brink will ever type (strict allowlist)
//   buildSequence      the ordered keystroke plan (model -> effort -> ultracode -> prompt)
//   snapshotEffort /   `/effort xhigh` also SAVES modelSettings[<model>].effortLevel to
//   restoreEffort      ~/.claude/settings.json permanently; the actor snapshots the saved
//                      default before and puts it back afterwards
//   transcriptEvidence did the switch really happen in THIS session? (per-sid transcript)
//   lastTurnState /    is the session's main turn over, so the TUI accepts input?
//   idleState
//   isCliExecutable    only Claude Code CLI processes may be typed into (never the
//                      Claude desktop app, which also runs processes named claude.exe)

// ---------------------------------------------------------------- allowlist

// The injector itself has no text guard, and the config guard on continue prompts
// (core/resume.js) refuses anything starting with "/" on purpose. Brink-generated
// slash commands therefore pass THIS allowlist instead — exact, anchored, nothing else.
// (JS `$` without the m flag matches only at the very end of the input, so a trailing
// "\n" or "; rm ..." can never ride along.)
const ALLOWED_COMMANDS = Object.freeze([
  /^\/model (opus|claude-opus-5-5|sonnet|default)$/,
  /^\/effort (low|medium|high|xhigh|max)$/,
  /^\/effort ultracode on$/,
]);

const SWITCH_MODELS = Object.freeze(['opus', 'claude-opus-5-5', 'sonnet', 'default']);
const SWITCH_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
// Model id that `/effort` keys its saved default under, per switch target. 'opus' is a
// built-in alias for claude-opus-5-5 (fast path, no server probe). sonnet/default have
// no fixed id here — the actor resolves those from the transcript's api model.
const MODEL_IDS = Object.freeze({ 'opus': 'claude-opus-5-5', 'claude-opus-5-5': 'claude-opus-5-5' });

// ASCII only (typed as key events; see resume.js DEFAULT_CONTINUE for the history).
const DEFAULT_SWITCH_PROMPT = 'Brink: the Fable weekly limit reached 99%. This session now runs Opus 5.5 at effort xhigh with ultracode on. Continue the task you were doing before the pause - do not redo finished work.';
const MAX_PROMPT_CHARS = 2000; // typed one key event pair per char — keep it sane

// Control characters other than plain space never belong in typed TUI input.
const CONTROL_RE = /[\x00-\x1f\x7f]/;

function isAllowedCommand(text) {
  return typeof text === 'string' && !CONTROL_RE.test(text) && ALLOWED_COMMANDS.some((re) => re.test(text));
}

// Same guard as resume.continue_prompt (core/resume.js:35): no leading / ! @ # (the TUI
// would run it as a command / bash / mention instead of sending it), no newline (it
// would submit half of it). Stricter here: no control chars at all, bounded length.
function promptAllowed(text) {
  if (typeof text !== 'string') return false;
  const t = text.trim();
  return !!t && t.length <= MAX_PROMPT_CHARS && !/^[\/!@#]/.test(t) && !CONTROL_RE.test(t);
}

// switchCfg = the validated fable.switch block (core/fable.js fableCfg). Absent fields
// take the defaults; PRESENT-but-invalid ones throw (the caller must never type a
// command it did not ask for). Order matters: model FIRST — switching model resets the
// session effort, and `/effort` keys off the current model. Every slash command is
// followed by a lone Enter ("confirm"): it confirms a cache-confirm dialog ("Switch
// model?" / "Change effort level?", default focus Yes) when one opened, and is a no-op
// on an empty prompt otherwise.
function buildSequence(switchCfg, continuePrompt) {
  const sw = (switchCfg && typeof switchCfg === 'object') ? switchCfg : {};
  const model = sw.model == null ? 'opus' : sw.model;
  const effort = sw.effort == null ? 'xhigh' : sw.effort;
  if (typeof model !== 'string') throw new Error('fable switch: model must be a string');
  if (typeof effort !== 'string') throw new Error('fable switch: effort must be a string');
  const cmds = ['/model ' + model, '/effort ' + effort];
  if (sw.ultracode !== false) cmds.push('/effort ultracode on');
  const seq = [];
  for (const c of cmds) {
    if (!isAllowedCommand(c)) throw new Error('fable switch: command not on the allowlist: ' + JSON.stringify(c));
    seq.push({ kind: 'command', text: c }, { kind: 'confirm' });
  }
  const p = continuePrompt != null ? continuePrompt
    : (sw.continue_prompt != null ? sw.continue_prompt : DEFAULT_SWITCH_PROMPT);
  if (!promptAllowed(p)) throw new Error('fable switch: continue prompt fails the TUI guard');
  seq.push({ kind: 'prompt', text: p.trim() });
  return seq;
}

// The model id `/effort` will save its default under for this switch target, or null
// when it cannot be known up front (sonnet / default).
function targetModelId(model) {
  return MODEL_IDS[String(model || '').toLowerCase()] || null;
}

// ---------------------------------------------------------------- effort snapshot

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// -> { top, perModel, hadModelSettings, hadModelEntry }. top/perModel are the raw
// values, `undefined` when the key was absent (JSON has no undefined, so that is
// unambiguous). The two had* flags let restore remove containers `/effort` created.
function snapshotEffort(settingsObj, modelId) {
  const s = isObj(settingsObj) ? settingsObj : {};
  const ms = isObj(s.modelSettings) ? s.modelSettings : null;
  const entry = ms && modelId && isObj(ms[modelId]) ? ms[modelId] : null;
  return {
    top: has(s, 'effortLevel') ? s.effortLevel : undefined,
    perModel: entry && has(entry, 'effortLevel') ? entry.effortLevel : undefined,
    hadModelSettings: !!ms,
    hadModelEntry: !!entry,
  };
}

// New settings object with ONLY top-level effortLevel and modelSettings[modelId]
// .effortLevel put back to the snapshot (absent-before keys are deleted, and an
// entry/container that only exists because `/effort` created it is dropped again).
// Everything else is carried over untouched, in its original key order.
function restoreEffort(settingsObj, snapshot, modelId) {
  const out = isObj(settingsObj) ? JSON.parse(JSON.stringify(settingsObj)) : {};
  const snap = isObj(snapshot) ? snapshot : {};
  if (snap.top === undefined) delete out.effortLevel;
  else out.effortLevel = snap.top;
  if (!modelId) return out;
  if (snap.perModel === undefined) {
    if (isObj(out.modelSettings) && isObj(out.modelSettings[modelId])) {
      delete out.modelSettings[modelId].effortLevel;
      if (!snap.hadModelEntry && Object.keys(out.modelSettings[modelId]).length === 0) delete out.modelSettings[modelId];
    }
    if (!snap.hadModelSettings && isObj(out.modelSettings) && Object.keys(out.modelSettings).length === 0) delete out.modelSettings;
  } else {
    if (!isObj(out.modelSettings)) out.modelSettings = {};
    if (!isObj(out.modelSettings[modelId])) out.modelSettings[modelId] = {};
    out.modelSettings[modelId].effortLevel = snap.perModel;
  }
  return out;
}

// ---------------------------------------------------------------- transcript reading

function toEntries(lines, since) {
  let arr;
  if (typeof lines === 'string') {
    const text = typeof since === 'number' && since > 0 ? lines.slice(since) : lines;
    arr = text.split(/\r?\n/);
  } else if (Array.isArray(lines)) {
    arr = typeof since === 'number' && since > 0 ? lines.slice(since) : lines;
  } else return [];
  const sinceMs = typeof since === 'string' ? Date.parse(since) : (since instanceof Date ? since.getTime() : NaN);
  const out = [];
  for (const l of arr) {
    let e = l;
    if (typeof l === 'string') {
      const s = l.trim();
      if (!s || s[0] !== '{') continue;
      try { e = JSON.parse(s); } catch { continue; } // a torn first/last line is skipped
    }
    if (!isObj(e)) continue;
    if (Number.isFinite(sinceMs) && typeof e.timestamp === 'string') {
      const t = Date.parse(e.timestamp);
      if (Number.isFinite(t) && t < sinceMs) continue;
    }
    out.push(e);
  }
  return out;
}

// The text of a user/system transcript entry. ONLY these two types are read for
// command output: an `api-request-blob` entry re-embeds the whole earlier conversation
// (including OLD "Set model to" lines) and must never count as evidence.
function entryText(e) {
  if (e.type !== 'user' && e.type !== 'system') return '';
  if (typeof e.content === 'string') return e.content; // system / local_command
  const m = e.message;
  if (!isObj(m)) return '';
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) {
    return m.content.filter((b) => isObj(b) && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
  }
  return '';
}

function localStdouts(text) {
  const out = [];
  const re = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/g;
  let m;
  while ((m = re.exec(text))) out.push(m[1]);
  return out;
}

const mainThread = (e) => e.isSidechain !== true;

// lines: JSONL text (string) or an array of lines / parsed entries.
// sinceOffsetOrIso: number = skip that many CHARACTERS (string input) or ENTRIES (array
// input); ISO string / Date = ignore entries timestamped before it. The actor reads the
// file from its pre-injection byte size itself and passes the tail with since = 0.
// -> { modelSet, ultracodeOn, effortSeen, apiModel, modelSetTo, effortSet }
//    modelSet    a local-command stdout "Set model to ..." (modelSetTo = what it named)
//    ultracodeOn a local-command stdout "Ultracode on ..."
//    effortSet   from "Set effort level to <x>" / "Effort stays <x>" stdout
//    apiModel /  the newest MAIN-THREAD api-request params.model / output_config.effort
//    effortSeen  (or assistant message.model / effort) — what the API actually got
function transcriptEvidence(lines, sinceOffsetOrIso) {
  const ev = { modelSet: false, ultracodeOn: false, effortSeen: null, apiModel: null, modelSetTo: null, effortSet: null };
  for (const e of toEntries(lines, sinceOffsetOrIso)) {
    if (!mainThread(e)) continue;
    if (e.type === 'user' || e.type === 'system') {
      for (const s of localStdouts(entryText(e))) {
        const mm = /\bSet model to\b\s*([^\n]*)/.exec(s);
        if (mm) {
          ev.modelSet = true;
          ev.modelSetTo = mm[1].replace(/`/g, '').trim().slice(0, 120) || null;
        }
        if (/\bUltracode on\b/.test(s)) ev.ultracodeOn = true;
        const es = /\bSet effort level to (\w+)/i.exec(s) || /\bEffort stays (\w+)/i.exec(s);
        if (es) ev.effortSet = es[1].toLowerCase();
      }
      continue;
    }
    if (e.type === 'api-request') {
      // Subagent requests (querySource agent:...) carry their own model/effort.
      if (typeof e.querySource === 'string' && !/main_thread/.test(e.querySource)) continue;
      const p = isObj(e.params) ? e.params : {};
      if (typeof p.model === 'string' && p.model) ev.apiModel = p.model;
      if (isObj(p.output_config) && typeof p.output_config.effort === 'string') ev.effortSeen = p.output_config.effort;
      continue;
    }
    if (e.type === 'assistant' && e.isApiErrorMessage !== true && isObj(e.message)) {
      const m = e.message.model;
      if (typeof m === 'string' && m && m !== '<synthetic>') ev.apiModel = m;
      if (typeof e.effort === 'string' && e.effort) ev.effortSeen = e.effort;
    }
  }
  return ev;
}

// User entries that do not start or continue a model turn: local slash-command
// echoes / output / caveats, meta rows, compact summaries.
function neutralUser(e) {
  if (e.isMeta === true || e.isCompactSummary === true) return true;
  const t = entryText(e).trim();
  return /^<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)>/.test(t);
}

// The state of the main thread's LAST turn, read from the newest transcript entries:
//   'end_turn' / other stop_reason  the last assistant entry's stop_reason
//   'api_error'                     the turn ended on an API error row (e.g. the Fable
//                                   limit) — StopFailure fires instead of Stop
//   'interrupted'                   the user interrupted (Esc); the TUI is idle
//   'pending'                       a prompt / tool_result is waiting for the model
//   null                            nothing readable
function lastTurnState(lines) {
  const entries = toEntries(lines);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (!mainThread(e)) continue;
    if (e.type === 'assistant') {
      if (e.isApiErrorMessage === true) return 'api_error';
      const sr = isObj(e.message) ? e.message.stop_reason : null;
      return typeof sr === 'string' && sr ? sr : null;
    }
    if (e.type === 'user') {
      if (neutralUser(e)) continue;
      if (/\[Request interrupted by user/.test(entryText(e)) || hasInterruptBlock(e)) return 'interrupted';
      return 'pending';
    }
    // system / attachment / queue-operation / api-request / file-history rows: skip.
  }
  return null;
}

function hasInterruptBlock(e) {
  const c = isObj(e.message) ? e.message.content : null;
  if (!Array.isArray(c)) return false;
  return c.some((b) => isObj(b) && typeof b.content === 'string' && /\[Request interrupted by user/.test(b.content));
}

// Did the main thread start (or continue) a model turn in these entries? `lines` is the
// transcript written SINCE the idle verdict. The actor re-checks this right before every
// command it types and before the continue prompt (review finding: the idle verdict was
// never looked at again, so a prompt Linus submitted, or a turn started by background
// agents' task notifications, in the seconds after it got `/model opus` typed into a
// running Fable turn). Activity = a main-thread assistant row, a main-thread
// api-request, or a user row that is not neutral. The actor's OWN slash commands leave
// only neutral rows (command echo / local-command stdout) and system rows, so they
// never count.
function turnActivity(lines) {
  for (const e of toEntries(lines)) {
    if (!mainThread(e)) continue;
    if (e.type === 'assistant') return true;
    if (e.type === 'api-request' && typeof e.querySource === 'string' && /main_thread/.test(e.querySource)) return true;
    if (e.type === 'user' && !neutralUser(e)) return true;
  }
  return false;
}

// ---------------------------------------------------------------- saved defaults (CAS)

// The settings.json keys a switch can change as a side effect — top-level effortLevel,
// top-level model (`/model` saves the default too: "Set model to `Opus 5.5` and saved as
// your default for new sessions") and modelSettings[*].effortLevel — as a MINIMAL
// projection of the file. Never the whole object: settings.json can hold env secrets,
// and this snapshot is shared through a file in the brink dir. Rebuilt into a settings-
// shaped object, it gives snapshotEffort() exactly the answers the full file would
// (entry present <=> it was an object before; effortLevel present <=> it was set).
function savedDefaultsSnapshot(settingsObj) {
  const s = isObj(settingsObj) ? settingsObj : {};
  const out = {};
  if (has(s, 'effortLevel')) out.effortLevel = s.effortLevel;
  if (has(s, 'model')) out.model = s.model;
  if (isObj(s.modelSettings)) {
    out.modelSettings = {};
    for (const k of Object.keys(s.modelSettings)) {
      const v = s.modelSettings[k];
      if (isObj(v)) out.modelSettings[k] = has(v, 'effortLevel') ? { effortLevel: v.effortLevel } : {};
    }
  }
  return out;
}

// Would `/model <target>` have written this top-level "model" value?
function modelWrittenBySwitch(target, present, val) {
  const t = String(target || '').toLowerCase();
  if (t === 'default') return !present || val === 'default';
  if (!present || typeof val !== 'string' || /fable/i.test(val)) return false;
  if (t === 'opus' || t === 'claude-opus-5-5') return /opus/i.test(val);
  if (t === 'sonnet') return /sonnet/i.test(val);
  return false;
}

// Compare-and-set restore (review findings: concurrent actors / a concurrent `/effort`
// in another window). A key is put back to `pre` ONLY while it still holds a value the
// switch itself writes, and differs from `pre`:
//   effortLevel (top) and modelSettings[id].effortLevel for id in opts.ids (every id
//   with opts.scan)                    -> only while the value is in opts.efforts
//   model (top)                         -> only while it is what `/model <opts.modelTarget>`
//                                          writes (an Opus-ish id for opus, ...)
// Anything else — including a different value another session wrote meanwhile — stays.
// -> { next (new object; input untouched), changed: [key paths] }
function restoreSavedDefaults(cur, pre, opts) {
  const o = isObj(opts) ? opts : {};
  const p = isObj(pre) ? pre : {};
  const efforts = new Set((Array.isArray(o.efforts) ? o.efforts : []).filter((x) => typeof x === 'string' && x));
  let next = isObj(cur) ? JSON.parse(JSON.stringify(cur)) : {};
  const changed = [];
  if (has(next, 'effortLevel') && efforts.has(next.effortLevel) && !(has(p, 'effortLevel') && p.effortLevel === next.effortLevel)) {
    if (has(p, 'effortLevel')) next.effortLevel = p.effortLevel; else delete next.effortLevel;
    changed.push('effortLevel');
  }
  const ids = [];
  const add = (id) => { if (typeof id === 'string' && id && !ids.includes(id)) ids.push(id); };
  (Array.isArray(o.ids) ? o.ids : []).forEach(add);
  if (o.scan && isObj(next.modelSettings)) Object.keys(next.modelSettings).forEach(add);
  for (const id of ids) {
    const ms = isObj(next.modelSettings) ? next.modelSettings : null;
    const entry = ms && isObj(ms[id]) ? ms[id] : null;
    if (!entry || !has(entry, 'effortLevel') || !efforts.has(entry.effortLevel)) continue;
    const sn = snapshotEffort(p, id);
    if (sn.perModel === entry.effortLevel) continue;
    // restoreEffort also sets the top-level key from the snapshot: hand it the CURRENT
    // top value so only the per-model key moves (the top key was judged above).
    next = restoreEffort(next, { ...sn, top: has(next, 'effortLevel') ? next.effortLevel : undefined }, id);
    changed.push(`modelSettings.${id}.effortLevel`);
  }
  if (o.modelTarget) {
    const present = has(next, 'model');
    const same = present === has(p, 'model') && (!present || JSON.stringify(next.model) === JSON.stringify(p.model));
    if (!same && modelWrittenBySwitch(o.modelTarget, present, next.model)) {
      if (has(p, 'model')) next.model = p.model; else delete next.model;
      changed.push('model');
    }
  }
  return { next, changed };
}

// Is the target session's TUI ready for typed input?
//   'gone'  the recorded pid is dead, or it is alive but is a DIFFERENT process
//           (start time differs: pid reuse)
//   'idle'  the main turn is over:
//           - API error row or user interrupt + transcript stable >= 3 s: neither
//             fires the Stop hook (StopFailure replaces it; Claude Code skips Stop on
//             an Esc interrupt), so a busy marker stays behind and must not count
//             (review finding: an interrupted Fable-paused turn waited out the whole
//             idle_wait_sec and the switch was lost), else
//           - watchdog on:  busy marker gone (deleted at Stop) + transcript stable
//                           >= 3 s, and the transcript does not show a turn still in
//                           flight (tool_use / pending) — guards a session whose
//                           marker was never written
//           - watchdog off: no markers exist at all, so the transcript decides: last
//                           turn ended (end_turn / api_error / interrupted) + stable
//                           >= 5 s
//   'busy'  anything else (keep waiting)
// startTimeMatches === null/undefined = unknown (no recorded start time): not 'gone'.
function idleState({ busyMarkerExists, pidAlive, startTimeMatches, transcriptStableMs, lastAssistantStopReason, watchdogOn } = {}) {
  if (!pidAlive || startTimeMatches === false) return 'gone';
  const st = typeof transcriptStableMs === 'number' && !Number.isNaN(transcriptStableMs) ? transcriptStableMs : 0;
  const r = lastAssistantStopReason;
  if (r === 'api_error' && st >= 3000) return 'idle';
  if (watchdogOn) {
    if (r === 'interrupted' && st >= 3000) return 'idle'; // Esc: no Stop hook, stale marker
    return !busyMarkerExists && st >= 3000 && r !== 'tool_use' && r !== 'pending' ? 'idle' : 'busy';
  }
  return (r === 'end_turn' || r === 'api_error' || r === 'interrupted') && st >= 5000 ? 'idle' : 'busy';
}

// ---------------------------------------------------------------- target check

const winPath = (s) => String(s).replace(/\//g, '\\').toLowerCase();
const winDir = (s) => s.slice(0, Math.max(0, s.lastIndexOf('\\')));

// The Claude desktop app also runs processes named claude.exe — those are never typed
// into. Allowlist, not blocklist: only the native CLI install (~\.local\bin\claude.exe)
// or the CLI that resolves on PATH (same directory as resolvedCliPath) qualifies.
function isDesktopAppPath(exePath) {
  if (typeof exePath !== 'string' || !exePath) return false;
  return /\\anthropicclaude\\|\\windowsapps\\|\\claude\\app-[^\\]*\\|\\programs\\claude\\/.test(winPath(exePath));
}

function isCliExecutable(exePath, resolvedCliPath) {
  if (typeof exePath !== 'string' || !exePath.trim()) return false;
  const p = winPath(exePath.trim());
  if (isDesktopAppPath(p)) return false;
  if (/\\\.local\\bin\\claude(\.exe)?$/.test(p)) return true;
  if (typeof resolvedCliPath === 'string' && resolvedCliPath.trim()) {
    const r = winPath(resolvedCliPath.trim());
    if (p === r) return true;
    if (/\\claude(\.exe)?$/.test(p) && winDir(p) && winDir(p) === winDir(r)) return true;
  }
  return false;
}

module.exports = {
  ALLOWED_COMMANDS,
  SWITCH_MODELS,
  SWITCH_EFFORTS,
  MODEL_IDS,
  DEFAULT_SWITCH_PROMPT,
  isAllowedCommand,
  promptAllowed,
  buildSequence,
  targetModelId,
  snapshotEffort,
  restoreEffort,
  transcriptEvidence,
  lastTurnState,
  turnActivity,
  savedDefaultsSnapshot,
  restoreSavedDefaults,
  modelWrittenBySwitch,
  idleState,
  isDesktopAppPath,
  isCliExecutable,
};
