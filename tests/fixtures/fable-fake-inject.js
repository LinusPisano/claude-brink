#!/usr/bin/env node
// Brink test fixture — fake inject-continue.ps1 for tests/fableswitch.test.js.
// Used via BRINK_FABLE_INJECT; receives the SAME argv the real injector would get
// (-TargetPid N  -Text <t> | -EnterOnly  [-LogFile <f>]). Never touches a console.
//
// It records every call (one JSON line per call) and, like the real Claude Code TUI
// would, appends the transcript rows a successful command leaves behind, and applies
// the `/effort` side effect to the settings file under test.
//   FAKE_INJECT_CALLS       file to append {pid, text, enterOnly, logFile} lines to
//   FAKE_INJECT_TRANSCRIPT  transcript JSONL to append evidence rows to
//   FAKE_INJECT_FAIL_ON     exit 1 on the call whose -Text equals this (side effects
//                           still applied first: the keystrokes "partly landed")
//   FAKE_INJECT_EVIDENCE    'none' = write no transcript rows; 'fable-api' = the
//                           continue prompt's api request still goes to Fable
//   FAKE_INJECT_TOP_EFFORT  '1' = `/effort` also writes a top-level effortLevel
//   FAKE_INJECT_NO_EVIDENCE_FOR  exact -Text whose transcript rows are NOT written (the
//                           command "did not take"; its settings side effect still runs)
//   FAKE_INJECT_EFFORT_MODEL  model id `/effort` saves its default under (default
//                           claude-opus-5-5) — e.g. claude-fable-5-2 = landed on Fable
//   FAKE_INJECT_SAVE_MODEL  '1' = `/model opus` also saves "model": "opus" as the default
//   FAKE_INJECT_ACTIVITY_AFTER  exact -Text after which a NEW main-thread turn starts (a
//                           user prompt row + a main-thread api-request), as if the user
//                           submitted a prompt right then
//   BRINK_SETTINGS_PATH     settings.json the `/effort` / `/model` side effects edit
const fs = require('fs');

const argv = process.argv.slice(2);
const val = (n) => { const i = argv.indexOf(n); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null; };
const call = {
  pid: val('-TargetPid'),
  text: argv.includes('-Text') ? val('-Text') : null,
  enterOnly: argv.includes('-EnterOnly'),
  logFile: val('-LogFile'),
};
const env = process.env;
if (env.FAKE_INJECT_CALLS) fs.appendFileSync(env.FAKE_INJECT_CALLS, JSON.stringify(call) + '\n');
if (call.logFile) { try { fs.writeFileSync(call.logFile, `[fake] INJECTOR START targetPid=${call.pid} enterOnly=${call.enterOnly}\n`); } catch {} }

const tp = env.FAKE_INJECT_TRANSCRIPT;
const ts = () => new Date().toISOString();
const sid = 'fake-session';
const silenced = () => env.FAKE_INJECT_EVIDENCE === 'none' || (env.FAKE_INJECT_NO_EVIDENCE_FOR && call.text === env.FAKE_INJECT_NO_EVIDENCE_FOR);
const row = (o) => { if (tp && !silenced()) fs.appendFileSync(tp, JSON.stringify(o) + '\n'); };
const userRow = (content) => row({ parentUuid: null, isSidechain: false, type: 'user', message: { role: 'user', content }, uuid: Math.random().toString(16).slice(2), timestamp: ts(), sessionId: sid });
const sysRow = (content) => row({ isSidechain: false, type: 'system', subtype: 'local_command', content, level: 'info', timestamp: ts(), sessionId: sid });

function editSettings(fn) {
  const p = env.BRINK_SETTINGS_PATH;
  if (!p) return;
  let raw = '';
  try { raw = fs.readFileSync(p, 'utf8'); } catch {}
  const bom = raw.charCodeAt(0) === 0xFEFF;
  const obj = raw ? JSON.parse(bom ? raw.slice(1) : raw) : {};
  fn(obj);
  fs.writeFileSync(p, (bom ? '﻿' : '') + JSON.stringify(obj, null, 2) + '\n');
}

const t = call.text;
if (t === '/model opus') {
  if (env.FAKE_INJECT_SAVE_MODEL === '1') editSettings((s) => { s.model = 'opus'; });
  userRow('<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>opus</command-args>');
  userRow('<local-command-stdout>Set model to `Opus 5.5`' + (env.FAKE_INJECT_SAVE_MODEL === '1' ? ' and saved as your default for new sessions' : '') + '</local-command-stdout>');
} else if (/^\/effort (low|medium|high|xhigh|max)$/.test(t || '')) {
  const lvl = t.split(' ')[1];
  const mid = env.FAKE_INJECT_EFFORT_MODEL || 'claude-opus-5-5';
  editSettings((s) => {
    s.modelSettings = s.modelSettings || {};
    s.modelSettings[mid] = s.modelSettings[mid] || {};
    s.modelSettings[mid].effortLevel = lvl;
    if (env.FAKE_INJECT_TOP_EFFORT === '1') s.effortLevel = lvl;
  });
  userRow(`<local-command-stdout>Set effort level to ${lvl} (saved as your default for new sessions): Deeper reasoning</local-command-stdout>`);
} else if (t === '/effort ultracode on') {
  sysRow('<local-command-stdout>Ultracode on (this session only). Effort stays xhigh</local-command-stdout>');
} else if (t && !call.enterOnly) {
  // The continue prompt: a subagent request (must be ignored), an api-request-blob that
  // re-embeds OLD conversation text (must be ignored), then the main-thread request.
  const model = env.FAKE_INJECT_EVIDENCE === 'fable-api' ? 'claude-fable-5-2' : 'claude-opus-5-5';
  row({ type: 'api-request', sessionId: sid, timestamp: ts(), querySource: 'agent:builtin:general-purpose', params: { model: 'claude-fable-5-2', output_config: { effort: 'low' } } });
  row({ type: 'api-request-blob', sessionId: sid, message: { role: 'user', content: [{ type: 'text', text: '<local-command-stdout>Set model to `Fable 5.2`</local-command-stdout>' }] } });
  userRow(t);
  row({ type: 'api-request', sessionId: sid, timestamp: ts(), querySource: 'repl_main_thread', params: { model, output_config: { effort: 'xhigh' } } });
}

if (tp && env.FAKE_INJECT_ACTIVITY_AFTER && t === env.FAKE_INJECT_ACTIVITY_AFTER) {
  fs.appendFileSync(tp, JSON.stringify({ parentUuid: null, isSidechain: false, type: 'user', message: { role: 'user', content: 'actually, also update the docs' }, uuid: 'act1', timestamp: ts(), sessionId: sid }) + '\n');
  fs.appendFileSync(tp, JSON.stringify({ type: 'api-request', sessionId: sid, timestamp: ts(), querySource: 'repl_main_thread', params: { model: 'claude-fable-5-2', output_config: { effort: 'medium' } } }) + '\n');
}

if (env.FAKE_INJECT_FAIL_ON && t === env.FAKE_INJECT_FAIL_ON) process.exit(1);
process.exit(0);
