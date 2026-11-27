#!/usr/bin/env node
// Brink — Fable switch tests (v1.4, agent B): the pure plan (core/fable-switch-plan.js)
// and the detached actor (src/fable-switch.js) end-to-end.
//
// The actor runs as a real child process against a temp brink dir, with every outside
// effect replaced by a seam: BRINK_FABLE_INJECT = tests/fixtures/fable-fake-inject.js
// (records each call, appends the transcript rows a real TUI would, applies the
// `/effort` settings side effect), BRINK_PID_ALIVE_OVERRIDE / BRINK_DETECT_OVERRIDE
// (no process or terminal is ever inspected), BRINK_SETTINGS_PATH (a temp
// settings.json), BRINK_FABLE_FAST=1 (no real waits), BRINK_SILENT=1 (no toasts; the
// actor logs each toast). No console is attached to and no claude.exe is spawned.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const plan = require('../src/core/fable-switch-plan');
const actor = require('../src/fable-switch');
const paths = require('../src/core/paths');
const { busyMarkerPath } = require('../src/core/watchdog');
const fable = require('../src/core/fable');

let fail = 0;
const ok = (m) => console.log('  ok:   ' + m);
const bad = (m) => { console.log('  FAIL: ' + m); fail = 1; };
const eq = (n, a, e) => (JSON.stringify(a) === JSON.stringify(e)
  ? ok(`${n} = ${JSON.stringify(e)}`)
  : bad(`${n} expected ${JSON.stringify(e)} got ${JSON.stringify(a)}`));
const truthy = (n, v) => (v ? ok(n) : bad(n + ' (was falsey)'));
const throws = (n, fn) => { try { fn(); bad(n + ' (did not throw)'); } catch { ok(n); } };

const ACTOR = path.join(__dirname, '..', 'src', 'fable-switch.js');
const FAKE = path.join(__dirname, 'fixtures', 'fable-fake-inject.js');
const PROMPT = fable.FABLE_DEFAULTS.switch.continue_prompt;

// ---------------------------------------------------------------- realistic rows
let n = 0;
const ts = (offMs) => new Date(Date.now() + (offMs || 0)).toISOString();
const uuid = () => 'u' + (++n);
const userText = (content, extra) => ({ parentUuid: null, isSidechain: false, type: 'user', message: { role: 'user', content }, uuid: uuid(), timestamp: ts(-30000), sessionId: 'S', ...(extra || {}) });
const stdoutRow = (text, extra) => userText(`<local-command-stdout>${text}</local-command-stdout>`, extra);
const sysStdout = (text, extra) => ({ isSidechain: false, type: 'system', subtype: 'local_command', content: `<local-command-stdout>${text}</local-command-stdout>`, level: 'info', timestamp: ts(-30000), uuid: uuid(), ...(extra || {}) });
const assistant = (stop, extra) => ({ parentUuid: null, isSidechain: false, type: 'assistant', uuid: uuid(), timestamp: ts(-30000), effort: 'medium',
  message: { model: 'claude-fable-5-2', role: 'assistant', type: 'message', stop_reason: stop, content: stop === 'tool_use' ? [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] : [{ type: 'text', text: 'Paused.' }] }, ...(extra || {}) });
const toolResult = (isError) => ({ isSidechain: false, type: 'user', uuid: uuid(), timestamp: ts(-30000), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: !!isError, content: isError ? 'Paused by Brink: Fable weekly limit' : 'ok' }] } });
const apiErrorRow = () => ({ isSidechain: false, type: 'assistant', uuid: uuid(), timestamp: ts(-30000), isApiErrorMessage: true, error: 'rate_limit',
  message: { model: '<synthetic>', role: 'assistant', stop_reason: 'stop_sequence', content: [{ type: 'text', text: "You've hit your Fable limit - resets 5pm" }] } });
const apiReq = (model, effort, qs) => ({ type: 'api-request', sessionId: 'S', timestamp: ts(-30000), querySource: qs || 'repl_main_thread', params: { model, output_config: { effort } } });

// ================================================================ plan: allowlist
console.log('buildSequence / allowlist:');
{
  const seq = plan.buildSequence(fable.FABLE_DEFAULTS.switch, PROMPT);
  eq('default sequence (model first, a confirm after every command, prompt last)', seq, [
    { kind: 'command', text: '/model opus' }, { kind: 'confirm' },
    { kind: 'command', text: '/effort xhigh' }, { kind: 'confirm' },
    { kind: 'command', text: '/effort ultracode on' }, { kind: 'confirm' },
    { kind: 'prompt', text: PROMPT },
  ]);
  truthy('every command step passes the allowlist', seq.filter((s) => s.kind === 'command').every((s) => plan.isAllowedCommand(s.text)));
  eq('ultracode:false skips the ultracode step', plan.buildSequence({ model: 'opus', effort: 'xhigh', ultracode: false }, 'go on').map((s) => s.text || s.kind),
    ['/model opus', 'confirm', '/effort xhigh', 'confirm', 'go on']);
  eq('absent fields take the defaults', plan.buildSequence({}, 'go on').map((s) => s.text || s.kind),
    ['/model opus', 'confirm', '/effort xhigh', 'confirm', '/effort ultracode on', 'confirm', 'go on']);
  eq('claude-opus-5-5 / max allowed', plan.buildSequence({ model: 'claude-opus-5-5', effort: 'max' }, 'x')[0].text + '|' + plan.buildSequence({ model: 'claude-opus-5-5', effort: 'max' }, 'x')[2].text, '/model claude-opus-5-5|/effort max');
  eq('continue prompt falls back to switchCfg.continue_prompt, trimmed', plan.buildSequence({ continue_prompt: '  keep going  ' }).pop().text, 'keep going');
  eq('no prompt anywhere -> the ASCII default', plan.buildSequence({}).pop().text, plan.DEFAULT_SWITCH_PROMPT);
  truthy('default prompt is ASCII-only', /^[\x20-\x7e]+$/.test(plan.DEFAULT_SWITCH_PROMPT));

  throws('model "foo; rm" rejected', () => plan.buildSequence({ model: 'foo; rm' }, 'x'));
  throws('model "opus; rm -rf /" rejected', () => plan.buildSequence({ model: 'opus; rm -rf /' }, 'x'));
  throws('model "opus\\n" rejected', () => plan.buildSequence({ model: 'opus\n' }, 'x'));
  throws('non-string model (["opus"]) rejected', () => plan.buildSequence({ model: ['opus'] }, 'x'));
  throws('effort "ultracode off" rejected', () => plan.buildSequence({ effort: 'ultracode off' }, 'x'));
  throws('effort "xhigh && calc" rejected', () => plan.buildSequence({ effort: 'xhigh && calc' }, 'x'));
  throws('prompt starting with / rejected', () => plan.buildSequence({}, '/compact'));
  throws('prompt starting with ! rejected', () => plan.buildSequence({}, '!rm -rf .'));
  throws('prompt starting with @ rejected', () => plan.buildSequence({}, '@secrets.txt'));
  throws('prompt starting with # rejected', () => plan.buildSequence({}, '# remember this'));
  throws('prompt with a newline rejected', () => plan.buildSequence({}, 'line one\nline two'));
  throws('prompt with a CR rejected', () => plan.buildSequence({}, 'line one\rline two'));
  throws('empty prompt rejected', () => plan.buildSequence({}, '   '));
  throws('over-long prompt rejected', () => plan.buildSequence({}, 'x'.repeat(2001)));

  eq('isAllowedCommand("/effort ultracode off")', plan.isAllowedCommand('/effort ultracode off'), false);
  eq('isAllowedCommand("/model foo; rm")', plan.isAllowedCommand('/model foo; rm'), false);
  eq('isAllowedCommand("/model opus\\n") (no trailing newline smuggling)', plan.isAllowedCommand('/model opus\n'), false);
  eq('isAllowedCommand("/model  opus") (exact spacing)', plan.isAllowedCommand('/model  opus'), false);
  eq('isAllowedCommand("/Model opus") (exact case)', plan.isAllowedCommand('/Model opus'), false);
  eq('isAllowedCommand(" /model opus") (anchored)', plan.isAllowedCommand(' /model opus'), false);
  eq('isAllowedCommand("/effort ultracode on")', plan.isAllowedCommand('/effort ultracode on'), true);
  eq('isAllowedCommand(non-string)', plan.isAllowedCommand(['/model opus']), false);
  truthy('every allowlist regex is anchored at both ends', plan.ALLOWED_COMMANDS.every((re) => re.source.startsWith('^') && re.source.endsWith('$') && !re.flags.includes('m')));
  eq('targetModelId', [plan.targetModelId('opus'), plan.targetModelId('claude-opus-5-5'), plan.targetModelId('sonnet'), plan.targetModelId('default')], ['claude-opus-5-5', 'claude-opus-5-5', null, null]);
}

// ================================================================ plan: effort snapshot
console.log('\nsnapshotEffort / restoreEffort:');
{
  const ID = 'claude-opus-5-5';
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const base = {
    $schema: 'https://json.schemastore.org/claude-code-settings.json',
    model: 'opus',
    modelSettings: { [ID]: { effortLevel: 'medium', thinking: true }, 'claude-sonnet-5-5': { effortLevel: 'high' } },
    hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'node brink.js claude pause' }] }] },
    permissions: { allow: ['Bash(git status)'] },
  };
  const snap = plan.snapshotEffort(base, ID);
  eq('snapshot values (top absent, per-model medium)', [snap.top, snap.perModel, snap.hadModelSettings, snap.hadModelEntry], [undefined, 'medium', true, true]);
  const after = clone(base); after.modelSettings[ID].effortLevel = 'xhigh'; after.effortLevel = 'xhigh';
  const restored = plan.restoreEffort(after, snap, ID);
  eq('round trip restores the exact original (incl. key order)', JSON.stringify(restored), JSON.stringify(base));
  eq('restoreEffort does not mutate its input', after.modelSettings[ID].effortLevel, 'xhigh');

  // Keys absent before are deleted, containers /effort created are dropped again.
  const bare = { model: 'opus', hooks: {} };
  const s2 = plan.snapshotEffort(bare, ID);
  const a2 = clone(bare); a2.modelSettings = { [ID]: { effortLevel: 'xhigh' } };
  eq('created modelSettings container removed again', JSON.stringify(plan.restoreEffort(a2, s2, ID)), JSON.stringify(bare));
  const other = { modelSettings: { x: { effortLevel: 'low' } } };
  const a3 = clone(other); a3.modelSettings[ID] = { effortLevel: 'xhigh' };
  eq('created per-model entry removed, sibling entry kept', plan.restoreEffort(a3, plan.snapshotEffort(other, ID), ID), other);
  const entryNoEffort = { modelSettings: { [ID]: { thinking: false } } };
  const a4 = clone(entryNoEffort); a4.modelSettings[ID].effortLevel = 'xhigh';
  eq('pre-existing entry without effortLevel keeps its other keys', plan.restoreEffort(a4, plan.snapshotEffort(entryNoEffort, ID), ID), entryNoEffort);
  const topHigh = { effortLevel: 'high', modelSettings: { [ID]: { effortLevel: 'low' } } };
  const a5 = { effortLevel: 'xhigh', modelSettings: { [ID]: { effortLevel: 'xhigh' } } };
  eq('top-level and per-model values put back', plan.restoreEffort(a5, plan.snapshotEffort(topHigh, ID), ID), topHigh);
  // A key that changed for another reason between snapshot and restore is left alone.
  const a6 = clone(after); a6.model = 'sonnet'; a6.permissions.allow.push('Bash(ls)');
  const r6 = plan.restoreEffort(a6, snap, ID);
  eq('untouched keys keep their CURRENT values', [r6.model, r6.permissions.allow.length, r6.modelSettings[ID].effortLevel, r6.modelSettings[ID].thinking], ['sonnet', 2, 'medium', true]);
  eq('no modelId: only the top-level key is restored', plan.restoreEffort({ effortLevel: 'xhigh', modelSettings: { [ID]: { effortLevel: 'xhigh' } } }, { top: undefined }, null),
    { modelSettings: { [ID]: { effortLevel: 'xhigh' } } });
  eq('garbage settings -> {}', plan.snapshotEffort(null, ID).top, undefined);

  // settings.json text format (BOM / indent / EOL / trailing newline) survives a rewrite.
  const txt = '\uFEFF' + JSON.stringify(base, null, 2) + '\n';
  const info = actor.parseSettingsText(txt);
  eq('parseSettingsText sees BOM, 2-space, LF, trailing newline', [info.bom, info.indent, info.eol, info.trailingNewline], [true, '  ', '\n', true]);
  eq('formatSettings round trip is byte-identical (BOM kept)', actor.formatSettings(info, info.obj) === txt, true);
  const crlf = JSON.stringify(base, null, 4).replace(/\n/g, '\r\n');
  const info2 = actor.parseSettingsText(crlf);
  eq('CRLF / 4-space / no trailing newline round trip', actor.formatSettings(info2, info2.obj) === crlf, true);
  eq('unparseable settings -> null', actor.parseSettingsText('{ nope'), null);
}

// ================================================================ plan: transcript evidence
console.log('\ntranscriptEvidence:');
{
  const lines = [
    userText('<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>'),
    stdoutRow('Set model to `Opus 5.5`'),
    stdoutRow('Set effort level to xhigh (saved as your default for new sessions): Deeper reasoning'),
    sysStdout('Ultracode on (this session only). Effort stays xhigh'),
    userText('Brink: the Fable weekly limit reached 99%. Continue.'),
    apiReq('claude-opus-5-5', 'xhigh'),
  ].map((o) => JSON.stringify(o));
  eq('full evidence from realistic rows', plan.transcriptEvidence(lines, 0),
    { modelSet: true, ultracodeOn: true, effortSeen: 'xhigh', apiModel: 'claude-opus-5-5', modelSetTo: 'Opus 5.5', effortSet: 'xhigh' });
  eq('same from JSONL text', plan.transcriptEvidence(lines.join('\n') + '\n', 0).apiModel, 'claude-opus-5-5');

  const blob = { type: 'api-request-blob', sessionId: 'S', message: { role: 'user', content: [{ type: 'text', text: '<local-command-stdout>Set model to `Opus 5.5`</local-command-stdout>\n<local-command-stdout>Ultracode on (this session only)</local-command-stdout>' }] } };
  const e2 = plan.transcriptEvidence([blob], 0);
  eq('api-request-blob (re-embedded OLD conversation) never counts', [e2.modelSet, e2.ultracodeOn], [false, false]);
  eq('subagent api-request ignored', plan.transcriptEvidence([apiReq('claude-fable-5-2', 'low', 'agent:builtin:general-purpose')], 0).apiModel, null);
  eq('newest main-thread api request wins', plan.transcriptEvidence([apiReq('claude-fable-5-2', 'medium'), apiReq('claude-opus-5-5', 'xhigh'), apiReq('claude-fable-5-2', 'low', 'agent:builtin:workflow-subagent')], 0).apiModel, 'claude-opus-5-5');
  eq('sidechain stdout ignored', plan.transcriptEvidence([stdoutRow('Set model to `Opus 5.5`', { isSidechain: true })], 0).modelSet, false);
  eq('"Ultracode off" is not "on"', plan.transcriptEvidence([sysStdout('Ultracode off (this session only)')], 0).ultracodeOn, false);
  const ae = plan.transcriptEvidence([assistant('end_turn', { effort: 'xhigh', message: { model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [] } }), apiErrorRow()], 0);
  eq('assistant row gives model + effort; <synthetic> API error row ignored', [ae.apiModel, ae.effortSeen], ['claude-opus-5-5', 'xhigh']);
  eq('numeric since on an array skips that many entries', plan.transcriptEvidence(lines, 2).modelSet, false);
  const text = lines.join('\n') + '\n';
  const cut = text.indexOf(lines[2]);
  eq('numeric since on text is a character offset', [plan.transcriptEvidence(text, cut).modelSet, plan.transcriptEvidence(text, cut).ultracodeOn], [false, true]);
  const old = stdoutRow('Set model to `Opus 5.5`'); old.timestamp = '2026-01-01T00:00:00.000Z';
  eq('ISO since filters older rows', plan.transcriptEvidence([old], '2026-06-01T00:00:00.000Z').modelSet, false);
  eq('torn first line / non-JSON skipped without throwing', plan.transcriptEvidence('"type":"user"}\nnot json\n' + lines[1], 0).modelSet, true);
  eq('garbage input -> empty evidence', plan.transcriptEvidence(null, 0), { modelSet: false, ultracodeOn: false, effortSeen: null, apiModel: null, modelSetTo: null, effortSet: null });
}

// ================================================================ plan: turn state + idle
console.log('\nlastTurnState / idleState:');
{
  const sys = { type: 'system', subtype: 'stop_hook_summary', isSidechain: false };
  eq('end_turn then system rows', plan.lastTurnState([userText('do it'), assistant('tool_use'), toolResult(true), assistant('end_turn'), sys]), 'end_turn');
  eq('tool_use in flight', plan.lastTurnState([userText('do it'), assistant('tool_use')]), 'tool_use');
  eq('denied tool_result waiting for the model', plan.lastTurnState([assistant('tool_use'), toolResult(true)]), 'pending');
  eq('API error row (Fable limit)', plan.lastTurnState([assistant('tool_use'), toolResult(false), apiErrorRow()]), 'api_error');
  eq('local command rows after end_turn are neutral', plan.lastTurnState([assistant('end_turn'), userText('<command-name>/model</command-name>'), stdoutRow('Set model to `Opus 5.5`')]), 'end_turn');
  eq('user interrupt', plan.lastTurnState([assistant('tool_use'), userText([{ type: 'text', text: '[Request interrupted by user for tool use]' }])]), 'interrupted');
  eq('sidechain assistant ignored', plan.lastTurnState([assistant('end_turn'), assistant('tool_use', { isSidechain: true })]), 'end_turn');
  eq('empty transcript', plan.lastTurnState(''), null);

  const I = (o) => plan.idleState({ busyMarkerExists: false, pidAlive: true, startTimeMatches: true, transcriptStableMs: 10000, lastAssistantStopReason: 'end_turn', watchdogOn: true, ...o });
  const rows = [
    ['pid dead -> gone', { pidAlive: false }, 'gone'],
    ['start time differs (pid reuse) -> gone', { startTimeMatches: false }, 'gone'],
    ['start time unknown, otherwise idle -> idle', { startTimeMatches: null }, 'idle'],
    ['wd on: marker present -> busy', { busyMarkerExists: true }, 'busy'],
    ['wd on: marker gone, stable 2999 ms -> busy', { transcriptStableMs: 2999 }, 'busy'],
    ['wd on: marker gone, stable 3000 ms -> idle', { transcriptStableMs: 3000 }, 'idle'],
    ['wd on: marker gone but tool_use in flight -> busy', { lastAssistantStopReason: 'tool_use' }, 'busy'],
    ['wd on: marker gone but prompt pending -> busy', { lastAssistantStopReason: 'pending' }, 'busy'],
    ['wd on: marker gone, no transcript info -> idle', { lastAssistantStopReason: null, transcriptStableMs: Infinity }, 'idle'],
    ['StopFailure: API error row + stable 3 s idles even with a stale marker', { busyMarkerExists: true, lastAssistantStopReason: 'api_error', transcriptStableMs: 3000 }, 'idle'],
    ['API error row not yet stable -> busy', { busyMarkerExists: true, lastAssistantStopReason: 'api_error', transcriptStableMs: 1000 }, 'busy'],
    // Review finding: Esc fires no Stop hook, so the marker stays behind.
    ['wd on: user interrupt + stable 3 s idles even with a stale marker', { busyMarkerExists: true, lastAssistantStopReason: 'interrupted', transcriptStableMs: 60000 }, 'idle'],
    ['wd on: user interrupt not yet stable -> busy', { busyMarkerExists: true, lastAssistantStopReason: 'interrupted', transcriptStableMs: 2999 }, 'busy'],
    ['wd off: end_turn + stable 5000 -> idle', { watchdogOn: false, transcriptStableMs: 5000 }, 'idle'],
    ['wd off: end_turn + stable 4999 -> busy', { watchdogOn: false, transcriptStableMs: 4999 }, 'busy'],
    ['wd off: tool_use -> busy', { watchdogOn: false, lastAssistantStopReason: 'tool_use', transcriptStableMs: 60000 }, 'busy'],
    ['wd off: interrupted + stable -> idle', { watchdogOn: false, lastAssistantStopReason: 'interrupted', transcriptStableMs: 6000 }, 'idle'],
    ['wd off: pending -> busy', { watchdogOn: false, lastAssistantStopReason: 'pending' }, 'busy'],
    ['wd off: no transcript info -> busy (never type blind)', { watchdogOn: false, lastAssistantStopReason: null, transcriptStableMs: Infinity }, 'busy'],
    ['wd off: stale marker is irrelevant', { watchdogOn: false, busyMarkerExists: true }, 'idle'],
  ];
  for (const [name, o, want] of rows) eq(name, I(o), want);
  eq('no args -> gone', plan.idleState(), 'gone');
}

// ================================================================ plan: CLI target check
console.log('\nisCliExecutable:');
{
  eq('native CLI under .local\\bin', plan.isCliExecutable('C:\\Users\\x\\.local\\bin\\claude.exe', null), true);
  eq('forward slashes / case', plan.isCliExecutable('c:/users/x/.LOCAL/bin/CLAUDE.EXE', null), true);
  eq('desktop app claude.exe refused', plan.isCliExecutable('C:\\Users\\x\\AppData\\Local\\AnthropicClaude\\app-1.2.0\\claude.exe', null), false);
  eq('desktop app refused even when it equals the resolved path', plan.isCliExecutable('C:\\Users\\x\\AppData\\Local\\AnthropicClaude\\claude.exe', 'C:\\Users\\x\\AppData\\Local\\AnthropicClaude\\claude.exe'), false);
  eq('same dir as the resolved CLI', plan.isCliExecutable('D:\\tools\\claude\\claude.exe', 'D:\\tools\\claude\\claude.cmd'), true);
  eq('node.exe of an npm install is not claude.exe', plan.isCliExecutable('C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\x\\AppData\\Roaming\\npm\\claude.cmd'), false);
  eq('lookalike suffix refused', plan.isCliExecutable('C:\\x\\.local\\bin\\claude.exe.bak', null), false);
  eq('unknown path refused', [plan.isCliExecutable('', null), plan.isCliExecutable(null, null)], [false, false]);
}

// ================================================================ actor end-to-end
console.log('\nfable-switch.js end-to-end (fake injector):');

const DETECT_OK = { HasWinConsole: true, Terminal: 'WindowsTerminal', Confidence: 'High', ExecutablePath: 'C:\\Users\\x\\.local\\bin\\claude.exe' };
const SETTINGS_OBJ = {
  $schema: 'https://json.schemastore.org/claude-code-settings.json',
  model: 'opus',
  modelSettings: { 'claude-opus-5-5': { effortLevel: 'medium' }, 'claude-sonnet-5-5': { effortLevel: 'high' } },
  statusLine: { type: 'command', command: 'node C:\\Users\\x\\.claude\\statusline.js' },
  hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'node brink.js claude pause' }] }] },
  permissions: { allow: ['Bash(git status)'] },
  note: 'unicode survives: \u00e5\u00e4\u00f6 \u2014',
};
const SETTINGS_TEXT = '\uFEFF' + JSON.stringify(SETTINGS_OBJ, null, 2) + '\n';

function pauseTranscript() {
  // An earlier switch's evidence sits BEFORE the injection offset: it must never count.
  return [stdoutRow('Set model to `Opus 5.5`'), sysStdout('Ultracode on (this session only)'), stdoutRow('Set model to `Fable 5.2`'),
    userText('fix the bug'), assistant('tool_use'), toolResult(true), assistant('end_turn'), { type: 'system', subtype: 'stop_hook_summary', isSidechain: false }];
}
function stopFailureTranscript() {
  return [userText('fix the bug'), assistant('tool_use'), toolResult(false), apiErrorRow()];
}

const roots = [];
function setup(o) {
  const opt = o || {};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brink-fsw-'));
  roots.push(root);
  const dir = path.join(root, 'brink');
  fs.mkdirSync(dir);
  const sid = opt.sid || 'sess-fable-1';
  const cwd = path.join(root, 'proj');
  const sdir = paths.sessionDir(dir, cwd, sid);
  fs.mkdirSync(sdir, { recursive: true });
  const handoff = path.join(sdir, 'HANDOFF.md');
  fs.writeFileSync(handoff, '# handoff\n');
  const tp = path.join(root, 'transcript.jsonl');
  fs.writeFileSync(tp, (opt.transcript || pauseTranscript()).map((r) => JSON.stringify(r)).join('\n') + '\n');
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(tp, past, past);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ watchdog: { mode: opt.watchdog || 'auto' }, fable: { enabled: true, switch: opt.switch || {} } }));
  const settings = path.join(root, 'settings.json');
  const settingsText = opt.settingsText != null ? opt.settingsText : SETTINGS_TEXT;
  fs.writeFileSync(settings, settingsText);
  const now = Math.floor(Date.now() / 1000);
  const ctx = { sid, pid: 4242, start_time: '2026-11-27T09:00:00.0000000+01:00', transcript_path: tp, cwd, handoff, created: now - 5, trigger: opt.trigger || 'pause' };
  const ctxFile = path.join(dir, `fableswitch_${sid}.json`);
  fs.writeFileSync(ctxFile, JSON.stringify(ctx));
  if (opt.busy) fs.writeFileSync(busyMarkerPath(dir, sid), '\uFEFF' + JSON.stringify({ sid, pid: 4242, start_time: ctx.start_time }));
  fs.writeFileSync(path.join(dir, 'model_' + sid), JSON.stringify(opt.modelRec || { model: 'claude-fable-5-2', t: now - 100 }));
  fs.writeFileSync(path.join(dir, 'fable.json'), JSON.stringify({ pct: 99, resets_at: null, fetched_at: now, source: 'poll' }));
  return { root, dir, sid, sdir, tp, ctx, ctxFile, settings, settingsText, calls: path.join(root, 'calls.jsonl'),
    onceFile: path.join(dir, `fableswitched_${sid}`), logFile: path.join(sdir, 'fable-switch.log') };
}
function actorEnv(s, extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(BRINK_|FAKE_INJECT_)/.test(k)) env[k] = v;
  Object.assign(env, {
    BRINK_DIR: s.dir, BRINK_SILENT: '1', BRINK_FABLE_FAST: '1', BRINK_FABLE_INJECT: FAKE,
    BRINK_SETTINGS_PATH: s.settings, BRINK_PID_ALIVE_OVERRIDE: '1', BRINK_DETECT_OVERRIDE: JSON.stringify(DETECT_OK),
    BRINK_FABLE_NO_SPAWN: '1', FAKE_INJECT_CALLS: s.calls, FAKE_INJECT_TRANSCRIPT: s.tp,
  });
  for (const [k, v] of Object.entries(extra || {})) { if (v == null) delete env[k]; else env[k] = v; }
  return env;
}
function runActor(s, extra) {
  return spawnSync(process.execPath, [ACTOR, '--dir', s.dir, '--sid', s.sid], { env: actorEnv(s, extra), encoding: 'utf8', timeout: 60000 });
}
const readCalls = (s) => { try { return fs.readFileSync(s.calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const shape = (calls) => calls.map((c) => (c.enterOnly ? '<Enter>' : c.text));
const logText = (s) => { try { return fs.readFileSync(s.logFile, 'utf8'); } catch { return ''; } };
const onceResult = (s) => { try { return JSON.parse(fs.readFileSync(s.onceFile, 'utf8')).result; } catch { return null; } };
const modelNow = (s) => { try { return JSON.parse(fs.readFileSync(path.join(s.dir, 'model_' + s.sid), 'utf8')).model; } catch { return null; } };
const FULL = ['/model opus', '<Enter>', '/effort xhigh', '<Enter>', '/effort ultracode on', '<Enter>', PROMPT];

// --- happy path: pause trigger, watchdog on, marker gone --------------------------
let happy;
{
  const s = setup();
  happy = s;
  const r = runActor(s);
  eq('exit code 0', r.status, 0);
  const calls = readCalls(s);
  eq('exact injected sequence', shape(calls), FULL);
  truthy('every call targets the recorded pid', calls.length > 0 && calls.every((c) => c.pid === '4242'));
  truthy('confirm steps are -EnterOnly with no -Text', calls.filter((c) => c.enterOnly).length === 3 && calls.filter((c) => c.enterOnly).every((c) => c.text === null));
  truthy('every call gets an injector -LogFile in the session dir', calls.every((c) => c.logFile && path.dirname(c.logFile) === s.sdir));
  eq('settings.json restored byte-identical (BOM, 2-space, untouched keys, medium again)', fs.readFileSync(s.settings, 'utf8') === s.settingsText, true);
  eq('model_<sid> records the switched model', modelNow(s), 'claude-opus-5-5');
  eq('once-flag result', onceResult(s), 'switched');
  eq('switch context consumed', fs.existsSync(s.ctxFile), false);
  const log = logText(s);
  truthy('log lives in the HANDOFF.md session dir', fs.existsSync(s.logFile));
  truthy('success toast logged', log.includes('toast: Fable limit 99%: switched to Opus xhigh + ultracode'));
  truthy('restore logged', /saved-defaults restore: put back modelSettings\.claude-opus-5-5\.effortLevel/.test(log));
  truthy('every command confirmed before the next keystroke', ['/model opus', '/effort xhigh', '/effort ultracode on'].every((c) => log.includes(`after ${c}: confirmed by the session`)));
  eq('shared saved-defaults snapshot removed by the last actor out', fs.existsSync(path.join(s.dir, actor.SNAP_FILE)), false);
  truthy('injector log folded into the actor log', log.includes('inj| [fake] INJECTOR START'));
}

// --- once-guard: a second run for the same sid does nothing -------------------------
{
  const s = happy;
  fs.writeFileSync(s.ctxFile, JSON.stringify(s.ctx));
  const before = readCalls(s).length;
  const r = runActor(s);
  eq('second run exit 0', r.status, 0);
  eq('second run injects nothing (once-guard; call count unchanged)', readCalls(s).length, before);
  eq('once-flag keeps the first outcome', onceResult(s), 'switched');
}

// --- two actors racing for the same sid: exactly one sequence ----------------------
(async () => {
  {
    const s = setup({ sid: 'sess-race' });
    const one = () => new Promise((res) => {
      const c = spawn(process.execPath, [ACTOR, '--dir', s.dir, '--sid', s.sid], { env: actorEnv(s), stdio: 'ignore' });
      c.on('exit', res); c.on('error', res);
    });
    await Promise.all([one(), one()]);
    eq('racing actors: one sequence only (O_EXCL once-guard)', shape(readCalls(s)), FULL);
  }

  // --- gone session ----------------------------------------------------------------
  {
    const s = setup();
    const r = runActor(s, { BRINK_PID_ALIVE_OVERRIDE: '0' });
    eq('gone: exit 0', r.status, 0);
    eq('gone: nothing injected', readCalls(s).length, 0);
    eq('gone: once-flag result', onceResult(s), 'gone');
    eq('gone: context consumed', fs.existsSync(s.ctxFile), false);
    truthy('gone: toast logged', logText(s).includes('toast: Fable switch skipped: session gone'));
    eq('gone: settings untouched', fs.readFileSync(s.settings, 'utf8') === s.settingsText, true);
  }
  {
    const s = setup();
    runActor(s, { BRINK_PID_ALIVE_OVERRIDE: 'mismatch' });
    eq('pid reused (start time differs): nothing injected, result gone', [readCalls(s).length, onceResult(s)], [0, 'gone']);
  }

  // --- refusals: not injectable / desktop app -------------------------------------
  {
    const s = setup();
    runActor(s, { BRINK_DETECT_OVERRIDE: JSON.stringify({ ...DETECT_OK, HasWinConsole: true, Terminal: 'VSCode' }) });
    eq('VS Code terminal: nothing injected, refused', [readCalls(s).length, onceResult(s)], [0, 'refused']);
    truthy('VS Code terminal: manual-instructions toast', logText(s).includes('run /model opus, /effort xhigh, /effort ultracode on yourself'));
  }
  {
    const s = setup();
    runActor(s, { BRINK_DETECT_OVERRIDE: JSON.stringify({ ...DETECT_OK, ExecutablePath: 'C:\\Users\\x\\AppData\\Local\\AnthropicClaude\\app-1.2.0\\claude.exe' }) });
    eq('desktop-app claude.exe: nothing injected, refused', [readCalls(s).length, onceResult(s)], [0, 'refused']);
  }

  // --- busy: marker never goes away -> timeout, no typing ----------------------------
  {
    const s = setup({ busy: true });
    const t0 = Date.now();
    runActor(s);
    eq('busy marker stays: nothing injected, busy-timeout', [readCalls(s).length, onceResult(s)], [0, 'busy-timeout']);
    truthy('busy: waited (FAST-shrunk idle wait) before giving up', Date.now() - t0 >= 1000);
  }

  // --- StopFailure: stale marker + API error row -> idle ------------------------------
  {
    const s = setup({ busy: true, trigger: 'stopfailure', transcript: stopFailureTranscript() });
    runActor(s);
    eq('stopfailure with a stale marker: full sequence', shape(readCalls(s)), FULL);
    eq('stopfailure: switched', onceResult(s), 'switched');
  }

  // --- watchdog off: transcript decides -------------------------------------------
  {
    const s = setup({ watchdog: 'off' });
    runActor(s);
    eq('watchdog off + end_turn: switched', [shape(readCalls(s)).length, onceResult(s)], [7, 'switched']);
  }
  {
    const s = setup({ watchdog: 'off', transcript: [userText('fix the bug'), assistant('tool_use'), toolResult(true)] });
    runActor(s);
    eq('watchdog off + turn still pending: no typing', [readCalls(s).length, onceResult(s)], [0, 'busy-timeout']);
  }

  // --- injector failure midway: stop, restore the half-applied effort -----------------
  {
    const s = setup();
    runActor(s, { FAKE_INJECT_FAIL_ON: '/effort xhigh' });
    eq('injector failure: stops at the failing step', shape(readCalls(s)), ['/model opus', '<Enter>', '/effort xhigh']);
    eq('injector failure: result failed', onceResult(s), 'failed');
    truthy('injector failure: failure toast', logText(s).includes('toast: Fable switch failed - run /model opus, /effort xhigh, /effort ultracode on yourself'));
    eq('injector failure: effort default still restored', fs.readFileSync(s.settings, 'utf8') === s.settingsText, true);
    eq('injector failure: model_<sid> still Fable', modelNow(s), 'claude-fable-5-2');
  }

  // --- verification failure: keystrokes "written" but nothing reached the session -----
  {
    // Gated state machine (review finding): `/model opus` never showed its output, so
    // NOTHING after it is typed — no /effort that would land on Fable, no continue prompt.
    const s = setup();
    runActor(s, { FAKE_INJECT_EVIDENCE: 'none' });
    eq('no evidence: stops after the unconfirmed /model (no /effort, no prompt)', shape(readCalls(s)), ['/model opus', '<Enter>']);
    eq('no evidence (old pre-offset evidence ignored): failed', onceResult(s), 'failed');
    eq('no evidence: model_<sid> still Fable', modelNow(s), 'claude-fable-5-2');
    truthy('no evidence: toast names the unconfirmed command', logText(s).includes('toast: Fable switch stopped: the session did not confirm /model opus - run /model opus, /effort xhigh, /effort ultracode on yourself'));
  }
  {
    const s = setup();
    runActor(s, { FAKE_INJECT_NO_EVIDENCE_FOR: '/effort xhigh' });
    eq('/effort not confirmed: stops before ultracode and the prompt', shape(readCalls(s)), ['/model opus', '<Enter>', '/effort xhigh', '<Enter>']);
    eq('/effort not confirmed: failed', onceResult(s), 'failed');
    eq('/effort not confirmed: saved effort default still restored', fs.readFileSync(s.settings, 'utf8') === s.settingsText, true);
  }
  {
    // Backstop: an /effort that saved under the FABLE model id is put back too.
    const s = setup();
    runActor(s, { FAKE_INJECT_EFFORT_MODEL: 'claude-fable-5-2' });
    eq('/effort saved under claude-fable-5-2: restored byte-identical', fs.readFileSync(s.settings, 'utf8') === s.settingsText, true);
  }
  {
    // Re-check before every keystroke (review finding): a prompt submitted right after
    // /model -> nothing more is typed into the now-running turn.
    const s = setup();
    runActor(s, { FAKE_INJECT_ACTIVITY_AFTER: '/model opus' });
    eq('turn started mid-sequence: stops before /effort', shape(readCalls(s)), ['/model opus', '<Enter>']);
    eq('turn started mid-sequence: aborted-busy', onceResult(s), 'aborted-busy');
    truthy('turn started mid-sequence: toast', logText(s).includes('toast: Fable switch stopped: the session started working again'));
  }
  {
    // Turn already running again by the time the idle verdict is re-checked: a pending
    // user prompt row newer than the verdict must keep everything un-typed.
    const s = setup({ transcript: [...pauseTranscript(), userText('one more thing')] });
    runActor(s);
    eq('pending prompt after end_turn: nothing typed', [readCalls(s).length, onceResult(s)], [0, 'busy-timeout']);
  }
  {
    const s = setup();
    runActor(s, { FAKE_INJECT_EVIDENCE: 'fable-api' });
    eq('api request still on Fable: failed', onceResult(s), 'failed');
    // The pre-prompt record (TUI said "Set model to Opus") is undone when the API is
    // provably still on Fable: the gate must keep judging the session as Fable.
    truthy('api still on Fable: the pre-prompt model record was made', /model switch confirmed before the prompt/.test(logText(s)));
    eq('api still on Fable: model_<sid> put back to the Fable api model', modelNow(s), 'claude-fable-5-2');
  }
  {
    // A tool call of the resumed turn must see the switch even before the post-prompt
    // verification: model_<sid> is already Opus by the time the prompt is typed.
    const s = setup();
    const probeFile = path.join(s.root, 'model-at-prompt.txt');
    const wrapper = path.join(s.root, 'inject-wrap.js');
    fs.writeFileSync(wrapper, `const fs = require('fs'); const a = process.argv.slice(2);
if (a.includes('-Text') && !/^\\//.test(a[a.indexOf('-Text') + 1])) {
  try { fs.writeFileSync(${JSON.stringify(probeFile)}, JSON.parse(fs.readFileSync(${JSON.stringify(path.join(s.dir, 'model_' + s.sid))}, 'utf8')).model); } catch (e) { fs.writeFileSync(${JSON.stringify(probeFile)}, 'ERR'); }
}
process.argv = [process.argv[0], ${JSON.stringify(FAKE)}, ...a]; require(${JSON.stringify(FAKE)});`);
    runActor(s, { BRINK_FABLE_INJECT: wrapper });
    eq('pre-prompt record: model_<sid> is Opus when the continue prompt is typed', fs.readFileSync(probeFile, 'utf8'), 'claude-opus-5-5');
    eq('pre-prompt record: run still switched', onceResult(s), 'switched');
  }

  // --- effort restore variants ------------------------------------------------------
  {
    const s = setup();
    runActor(s, { FAKE_INJECT_TOP_EFFORT: '1' });
    eq('top-level effortLevel that was absent before is deleted again', fs.readFileSync(s.settings, 'utf8') === s.settingsText, true);
  }
  {
    const noMs = { ...SETTINGS_OBJ }; delete noMs.modelSettings;
    const txt = JSON.stringify(noMs, null, 2) + '\n';
    const s = setup({ settingsText: txt });
    runActor(s);
    eq('no BOM, no modelSettings before: created container removed, no BOM added', fs.readFileSync(s.settings, 'utf8') === txt, true);
  }
  {
    const s = setup({ switch: { restore_effort_default: false } });
    runActor(s);
    const now = JSON.parse(fs.readFileSync(s.settings, 'utf8').replace(/^\uFEFF/, ''));
    eq('restore_effort_default:false leaves the saved xhigh alone', now.modelSettings['claude-opus-5-5'].effortLevel, 'xhigh');
  }

  // --- config-driven plan -----------------------------------------------------------
  {
    const s = setup({ switch: { ultracode: false, continue_prompt: 'Keep going on the task.' } });
    runActor(s);
    eq('ultracode:false + custom prompt', shape(readCalls(s)), ['/model opus', '<Enter>', '/effort xhigh', '<Enter>', 'Keep going on the task.']);
    eq('ultracode:false: switched without ultracode evidence', onceResult(s), 'switched');
    truthy('ultracode:false: toast without "+ ultracode"', /toast: Fable limit 99%: switched to Opus xhigh\n/.test(logText(s)));
  }
  {
    const s = setup({ switch: { model: 'foo; rm', continue_prompt: '/compact' } });
    runActor(s);
    const c = shape(readCalls(s));
    eq('invalid config values fall back to defaults (never typed)', [c[0], c[c.length - 1]], ['/model opus', PROMPT]);
  }

  // --- skips --------------------------------------------------------------------------
  {
    const s = setup({ modelRec: { model: 'claude-opus-5-5', t: Math.floor(Date.now() / 1000) } });
    runActor(s);
    eq('already switched by hand while waiting: nothing typed', [readCalls(s).length, onceResult(s)], [0, 'skipped']);
  }
  {
    const s = setup();
    fs.writeFileSync(path.join(s.dir, 'released_' + s.sid), '');
    runActor(s);
    eq('brink release <sid>: nothing typed', [readCalls(s).length, onceResult(s)], [0, 'skipped']);
  }
  {
    const s = setup();
    fs.writeFileSync(path.join(s.dir, 'DISABLED'), '');
    runActor(s);
    eq('brink off: nothing typed', [readCalls(s).length, onceResult(s)], [0, 'skipped']);
  }
  {
    const s = setup();
    fs.unlinkSync(s.ctxFile);
    const r = runActor(s);
    eq('no switch context: exit 0, nothing typed, no once-flag', [r.status, readCalls(s).length, fs.existsSync(s.onceFile)], [0, 0, false]);
  }
  {
    const s = setup();
    const ctx = { ...s.ctx }; delete ctx.pid;
    fs.writeFileSync(s.ctxFile, JSON.stringify(ctx));
    runActor(s);
    eq('no pid in the context: refused, nothing typed', [readCalls(s).length, onceResult(s)], [0, 'refused']);
  }

  // --- review fixes (1.4.0): interrupt, F9 in the actor, /model default, no transcript ---
  {
    // Esc interrupt: no Stop hook, so the busy marker stays (watchdog auto).
    const s = setup({ busy: true, transcript: [userText('fix the bug'), assistant('tool_use'),
      userText([{ type: 'text', text: '[Request interrupted by user for tool use]' }])] });
    runActor(s);
    eq('interrupted turn + stale busy marker (watchdog on): switched', [shape(readCalls(s)), onceResult(s)], [FULL, 'switched']);
  }
  {
    // F9: the 5h window crossed its pause threshold while the actor waited -> type nothing.
    const s = setup();
    const now = Math.floor(Date.now() / 1000);
    fs.writeFileSync(path.join(s.dir, 'state.json'), JSON.stringify({ five_pct: 97, week_pct: 20, five_reset: now + 3600, week_reset: now + 400000, updated_at: now, session_id: s.sid }));
    runActor(s);
    eq('shared 5h window at 97% (pause 93): nothing typed', readCalls(s).length, 0);
    truthy('shared window: logged + held toast', /actor end: shared-window-paused/.test(logText(s)) && logText(s).includes('toast: Fable switch held: the shared 5h window is at 97%'));
    eq('shared window: once-flag released (nothing was typed; a later pause may switch)', fs.existsSync(s.onceFile), false);
    eq('shared window: context consumed', fs.existsSync(s.ctxFile), false);
    eq('shared window: settings untouched', fs.readFileSync(s.settings, 'utf8') === s.settingsText, true);
  }
  {
    // 5h below its threshold: the actor's F9 check does not get in the way.
    const s = setup();
    const now = Math.floor(Date.now() / 1000);
    fs.writeFileSync(path.join(s.dir, 'state.json'), JSON.stringify({ five_pct: 40, week_pct: 20, five_reset: now + 3600, week_reset: now + 400000, updated_at: now, session_id: s.sid }));
    runActor(s);
    eq('shared windows low: switched', onceResult(s), 'switched');
  }
  {
    // `/model` saves the default too ("... and saved as your default for new sessions").
    const fableDefault = { ...SETTINGS_OBJ, model: 'claude-fable-5-2' };
    const txt = '﻿' + JSON.stringify(fableDefault, null, 2) + '\n';
    const s = setup({ settingsText: txt });
    runActor(s, { FAKE_INJECT_SAVE_MODEL: '1' });
    eq('/model saved "opus" as default: the previous default is put back byte-identical', fs.readFileSync(s.settings, 'utf8') === txt, true);
    truthy('/model default restore logged', /saved-defaults restore: put back [^\n]*\bmodel\b/.test(logText(s)));
  }
  {
    const s = setup();
    const ctx = { ...s.ctx, transcript_path: '' };
    fs.writeFileSync(s.ctxFile, JSON.stringify(ctx));
    runActor(s);
    eq('no transcript path: refused, nothing typed (cannot gate a single step)', [readCalls(s).length, onceResult(s)], [0, 'refused']);
  }

  // --- turnActivity / restoreSavedDefaults / shared snapshot (pure + in-process) -------
  {
    const neutral = [userText('<command-name>/model</command-name>'), stdoutRow('Set model to `Opus 5.5`'), sysStdout('Ultracode on (this session only)'),
      { type: 'system', subtype: 'stop_hook_summary', isSidechain: false }, userText('caveat', { isMeta: true })].map((o) => JSON.stringify(o)).join('\n');
    eq('turnActivity: the actor\'s own command rows are neutral', plan.turnActivity(neutral), false);
    eq('turnActivity: a submitted prompt counts', plan.turnActivity(neutral + '\n' + JSON.stringify(userText('one more thing'))), true);
    eq('turnActivity: a main-thread api-request counts', plan.turnActivity([apiReq('claude-fable-5-2', 'medium')]), true);
    eq('turnActivity: a subagent api-request does not', plan.turnActivity([apiReq('claude-fable-5-2', 'low', 'agent:builtin:general-purpose')]), false);
    eq('turnActivity: a main-thread assistant row counts', plan.turnActivity([assistant('end_turn')]), true);
    eq('turnActivity: a sidechain assistant row does not', plan.turnActivity([assistant('tool_use', { isSidechain: true })]), false);

    const ID = 'claude-opus-5-5';
    const pre = plan.savedDefaultsSnapshot({ model: 'claude-fable-5-2', env: { SECRET: 'x' }, modelSettings: { [ID]: { effortLevel: 'medium', thinking: true } } });
    eq('savedDefaultsSnapshot keeps only the switch keys (no env, no other entry keys)', pre, { model: 'claude-fable-5-2', modelSettings: { [ID]: { effortLevel: 'medium' } } });
    const cur = { model: 'opus', env: { SECRET: 'x' }, modelSettings: { [ID]: { effortLevel: 'xhigh', thinking: true } } };
    const r1 = plan.restoreSavedDefaults(cur, pre, { ids: [ID], efforts: ['xhigh'], modelTarget: 'opus' });
    eq('CAS restore: what the switch wrote goes back', r1.next, { model: 'claude-fable-5-2', env: { SECRET: 'x' }, modelSettings: { [ID]: { effortLevel: 'medium', thinking: true } } });
    const cur2 = { model: 'sonnet', modelSettings: { [ID]: { effortLevel: 'high', thinking: true } } };
    const r2 = plan.restoreSavedDefaults(cur2, pre, { ids: [ID], efforts: ['xhigh'], modelTarget: 'opus' });
    eq('CAS restore: values another session wrote meanwhile are left alone', [r2.changed, r2.next], [[], cur2]);
    eq('modelWrittenBySwitch: Fable is never "written by" the Opus switch', plan.modelWrittenBySwitch('opus', true, 'claude-fable-5-2'), false);

    // Two actors, one settings.json (review finding: B snapshotted A's saved xhigh as
    // "the original" and, restoring last, made xhigh permanent).
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brink-fsnap-'));
    roots.push(root);
    const sp = path.join(root, 'settings.json');
    const write = (lvl) => fs.writeFileSync(sp, '﻿' + JSON.stringify({ model: 'opus', modelSettings: { [ID]: { effortLevel: lvl } } }, null, 2) + '\n');
    const level = () => JSON.parse(fs.readFileSync(sp, 'utf8').replace(/^﻿/, '')).modelSettings[ID].effortLevel;
    const live = new Set([111, 222]);
    const alive = (pid) => live.has(pid);
    const restoreWith = (pre0) => {
      const info = actor.parseSettingsText(fs.readFileSync(sp, 'utf8'));
      const { next, changed } = plan.restoreSavedDefaults(info.obj, pre0, { ids: [ID], efforts: ['xhigh'], modelTarget: 'opus' });
      if (changed.length) actor.writeSettingsAtomic(sp, actor.formatSettings(info, next));
      return changed;
    };
    write('medium');
    const a = actor.joinSavedDefaults(root, sp, { pid: 111, alive });
    write('xhigh'); // A's /effort xhigh saved it
    const b = actor.joinSavedDefaults(root, sp, { pid: 222, alive });
    eq('second actor joins the shared snapshot (pre = medium, not the xhigh A saved)', [a.mode, b.mode, b.pre.modelSettings[ID].effortLevel], ['created', 'joined', 'medium']);
    actor.leaveSavedDefaults(root, sp, a, restoreWith, { pid: 111, alive });
    live.delete(111);
    eq('first actor out restores medium, the snapshot stays for the second', [level(), fs.existsSync(path.join(root, actor.SNAP_FILE))], ['medium', true]);
    write('xhigh'); // B's /effort xhigh lands after A restored
    actor.leaveSavedDefaults(root, sp, b, restoreWith, { pid: 222, alive });
    eq('last actor out restores medium and removes the snapshot', [level(), fs.existsSync(path.join(root, actor.SNAP_FILE))], ['medium', false]);
    write('high'); // another window's /effort high during a later switch
    const c = actor.joinSavedDefaults(root, sp, { pid: 333, alive: () => true });
    actor.leaveSavedDefaults(root, sp, c, restoreWith, { pid: 333, alive: () => true });
    eq('restore never clobbers a value the switch did not write', level(), 'high');
  }

  // --- inject-continue.ps1: -EnterOnly contract (static; never run against a console) ---
  {
    const ps1 = fs.readFileSync(path.join(__dirname, '..', 'src', 'inject-continue.ps1'), 'utf8');
    truthy('inject-continue.ps1 is ASCII-only', /^[\x00-\x7f]*$/.test(ps1));
    truthy('inject-continue.ps1 declares [switch]$EnterOnly', /\[switch\]\$EnterOnly/.test(ps1));
    truthy('-Text stays mandatory in the default parameter set', /DefaultParameterSetName='Type'/.test(ps1) && /Mandatory=\$true, ParameterSetName='Type'/.test(ps1));
    if (os.platform() === 'win32') {
      const p = path.join(__dirname, '..', 'src', 'inject-continue.ps1').replace(/'/g, "''");
      const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        `$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${p}',[ref]$t,[ref]$e);$e.Count`],
        { encoding: 'utf8', timeout: 60000, windowsHide: true });
      eq('inject-continue.ps1 parses with 0 errors', (r.stdout || '').trim(), '0');
    }
  }

  for (const r of roots) { try { fs.rmSync(r, { recursive: true, force: true }); } catch {} }
  console.log('');
  if (fail) { console.log('SOME FAILED'); process.exit(1); } else { console.log('ALL PASS'); }
})();
