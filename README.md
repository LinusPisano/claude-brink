# Brink

> **Usage limits should be checkpoints, not walls.**

Brink pauses Claude Code gracefully at your usage limit, writes a handoff of exactly what was in flight, and — on Windows — resumes your live session in place the moment your quota resets. Elsewhere, you get the pause and the handoff; you resume by hand.

[![tests](https://github.com/LinusPisano/claude-brink/actions/workflows/test.yml/badge.svg)](https://github.com/LinusPisano/claude-brink/actions/workflows/test.yml) [![version](https://img.shields.io/badge/version-1.5.0-blue)](#status) [![platform](https://img.shields.io/badge/Claude%20Code-Windows%20%7C%20macOS%20%7C%20Linux-informational)](#support-matrix) [![license](https://img.shields.io/badge/license-MIT-blue)](#license)

<!-- DEMO GIF GOES HERE — replace with docs/demo.gif (captured separately: a real pause -> reset -> in-place resume cycle) -->
<p align="center"><em>[ demo.gif — Brink pausing at the limit, then nudging the same session back to life on reset ]</em></p>

## Quickstart

```bash
npm i -g claude-brink
brink init      # wires the hooks + usage sensor into Claude Code
brink doctor    # verifies the whole chain on YOUR machine
```

That's it. `brink init` is idempotent, backs up your `settings.json` first, and never clobbers an existing custom statusline (see [Config](#config)). Run `brink doctor` after — it exercises the real chain end-to-end and tells you loudly if anything on your machine isn't wired.

### Turn on auto-resume (opt-in — it ships OFF)

Out of the box Brink **pauses and writes the handoff, but does not resume anything**. If you also want it to bring your session back when the quota resets, flip one flag — two ways:

**Option A — edit the config yourself.** In `~/.claude/brink/config.json`:

```json
"resume": { "enabled": true }
```

**Option B — let your agent do it.** Paste this into Claude Code:

> Enable Brink auto-resume: in `~/.claude/brink/config.json`, set `resume.enabled` to `true`. Change nothing else, then show me the resulting `resume` block.

Why off by default? Auto-resume spends your fresh quota unattended and (on Windows) types into your live terminal — that's a choice you should make, not inherit. See [Config](#config) for the guardrails around it (`resume.max_chain`, `resume.skip_permissions`).

## How it works

1. A statusline sensor reads your usage percentage every refresh and writes it to a small state file. Sessions without a statusline (the Claude desktop app) can have it read in the background instead: set `usage_poll.enabled` (since 1.6.0).
2. A `PreToolUse` hook checks that file before every tool call. Below your threshold, it does nothing.
3. At threshold, it **blocks the next tool call** and writes a handoff — the task, the recent actions, what's next — captured from the session transcript itself, not asked of the model.
4. When your limit resets, Brink resumes: on Windows, it injects a `continue` into the *same* window that paused (in place, no new process); everywhere else, you pick the handoff back up yourself. See the support matrix below.

The deny is the mechanism — it's a real `PreToolUse` block, not a warning, so the pause actually happens before the wall.

## Support matrix

Brink v1 supports **Claude Code**. Here's exactly what you get and where:

| | Windows Terminal / conhost | Other Windows terminals (VS Code, Cursor, WSL, tmux, JetBrains) | macOS / Linux |
|---|---|---|---|
| Pause + `HANDOFF.md` | ✅ | ✅ | ✅ |
| Desktop notification | ✅ (toast) | ✅ (toast) | ✅ (`osascript` / `notify-send`, falls back to stderr if unsupported) |
| Resume on reset | ✅ **in place** — injects `continue` into your live session | ✅ automatic **headless fallback** (`claude --resume` in a fresh process) | ❌ not yet — pause + handoff only; resume manually. Auto-resume is Windows-only for now (roadmap). |

In-place resume is the headline feature, but it depends on being able to write keystrokes into your terminal's console buffer — that only works in Windows Terminal and classic conhost today. Everywhere else on Windows, Brink automatically falls back to relaunching `claude --resume` headlessly, so a reset is never a no-op. `brink doctor` confirms whether Brink can classify your current terminal at all, and warns if it can't — a warning means in-place will fall back to headless.

> **macOS / Linux:** the pause + handoff + notifier logic is plain, cross-platform Node. Since 2026-08-05 the test suite **runs on real macOS and Linux runners on every push** ([CI](https://github.com/LinusPisano/claude-brink/actions/workflows/test.yml)), so the cross-platform core — threshold and burn-rate maths, reset handling, handoff writing, `settings.json` install/uninstall, path handling, and the notifier's command construction and stderr fallback — is now continuously verified there rather than assumed.
>
> Two gaps remain, and they are the honest ones: the Windows-only suites self-skip on those runners (nothing to verify — that code is `.ps1`), and CI cannot prove the **end-to-end** story. Nobody has yet run Brink on a macOS or Linux desktop against a live Claude Code install and watched a real pause fire, or confirmed that `osascript` / `notify-send` actually surface a visible notification — the tests assert the command Brink *builds*, not that the desktop displays it. If you run it there, `brink doctor` output in an issue is still gold.

## Config

Brink reads `~/.claude/brink/config.json` (a starter copy is scaffolded there the first time you run `brink init` — see `config.example.json` in this repo for the annotated version).

| Key | Default | What it does |
|---|---|---|
| `thresholds.five_hour.pause` | `93` | % of the 5h window at which Brink pauses. |
| `thresholds.seven_day.pause` | `95` | % of the 7-day window at which Brink pauses. |
| `thresholds.*.warn` | `[warn1, warn2]` | Earlier heads-up percentages (notification only, no pause). |
| `projection.headroom` | `20` | How far below the pause threshold the burn-rate projection starts looking (so from `93 - 20 = 73%` on the 5h window). Raised from `12` after the 2026-08-19 sensor freeze, where the projection never got a vote. |
| `projection.windows` | `["five_hour", "seven_day"]` | Which windows the projection may pause **early**. `["five_hour"]` keeps the 5h projection and leaves the weekly window on its raw `seven_day.pause` threshold only (field report 2026-12-03: a weekly pre-emptive pause at 83%). Unknown or empty lists fall back to both; use `projection.enabled: false` to turn the projection off. |
| `projection.blind_cap_sec` | `300` | Caps how far a measured burn rate may be carried across a **frozen** reading when estimating current usage. Bounds the estimate so idling can't pause you. |
| `notify.desktop` | `true` | Desktop notifications on/off. |
| `resume.enabled` | `false` | **Opt-in.** Turns on auto-resume after a reset. |
| `resume.in_place` | `true` | When resume is enabled: try injecting into the live session before falling back to headless. |
| `resume.skip_permissions` | `false` | Relaunches the headless fallback with `--dangerously-skip-permissions`. **This runs an autonomous agent unattended, in your project, with no permission prompts, while you're away.** Leave it `false` unless you fully accept that. |
| `resume.max_chain` | `5` | Caps consecutive auto-resumes per session so a runaway pause→resume loop can't burn every window for days (`0` = unlimited). |
| `resume.continue_prompt` | *(a default string)* | The text injected on **in-place resume only**. Must be plain text — no leading `/ ! @ #`, no newline. The headless fallback ignores this and uses a fixed "Read `<handoff>` and continue…" prompt. |
| `staleness.enabled` | `true` | Warn when the usage reading has gone stale (see the background fan-out caveat). Never pauses on age alone. |
| `staleness.max_age_sec` | `300` | How old a reading may be before Brink says it may be far behind. |
| `usage_poll.enabled` | `false` | **Opt-in.** Read the 5h / 7-day windows in the background (`claude -p /usage`: zero model calls) when the statusline has not reported them lately. Needed for pauses in the Claude desktop app, which has no statusline. |
| `usage_poll.*` | `slow_sec 300`, `mid_sec 120` from `mid_from 50`%, `fast_sec 60` from `fast_from 80`% | How old the reading may get, by how full the 5h window is (`week_from 90`% of the weekly window also gives `mid_sec`). `backoff_sec 300` after a failure, `timeout_sec 45`, `lock_sec 90`. |
| `watchdog.mode` | `off` | **Opt-in, Windows-only.** The revive-after-kill watchdog (see below). `ask` = notify only; `auto` = revive automatically after the cancel window. Turn on with `brink watchdog on`, not by hand — the daemon needs registering too. |
| `watchdog.cancel_window_seconds` | `60` | `auto` mode: grace period between the "reviving in Ns" toast and the actual revive. `brink cancel` aborts it. |
| `watchdog.max_revives_per_hour` | `3` | Global backstop across all sessions (`0` = unlimited). Revives also count toward `resume.max_chain` per session. |
| `fable.enabled` | `false` | **Opt-in.** Track the Fable weekly limit for sessions running on Fable and switch them to another model at the limit (see [Fable switch](#fable-switch-opt-in)). |
| `fable.warn` / `fable.pause` | `[90, 95]` / `99` | Fable weekly toast percentages / the percentage at which a Fable session is paused and switched. |
| `fable.max_age_sec` | `900` | A Fable reading older than this is ignored — the gate allows rather than act on an old number. |
| `fable.poll.*` | `slow_sec 600`, `mid_sec 120` from `mid_from 80`%, `fast_sec 60` from `fast_from 95`% | Cadence of the tokenless background `/usage` read; `backoff_sec 300` after a failure, `timeout_sec 45`, `lock_sec 90`. |
| `fable.switch.model` / `.effort` / `.ultracode` | `opus` / `xhigh` / `true` | What the session is switched to. `model` ∈ `opus`, `claude-opus-5-5`, `sonnet`, `default`; `effort` ∈ `low`…`max`; anything else falls back to the default. |
| `fable.switch.restore_effort_default` | `true` | `/effort` (and `/model`) also save your defaults; this puts the previous saved `effortLevel` / `model` values back after the switch, compare-and-set (the switched session keeps `xhigh`). |
| `fable.switch.continue_prompt` | *(a default string)* | Typed after the switch. Same guards as `resume.continue_prompt`. |
| `hermes.refresh_sec` | `60` | [Hermes Agent](#hermes-agent-150): how old the background `hermes usage --json` reading may get before a hook starts a refresh (`15`–`3600`). |
| `hermes.timeout_sec` / `hermes.lock_sec` | `30` / `60` | Hermes poller: kill `hermes usage` after this long / treat a poll lock this old as stale (raised to `timeout_sec + 20`). |

**Where files live:** Brink never writes into your repo. Everything — `HANDOFF.md`, resume context, the resume log — lives under `~/.claude/brink/<project-slug>/<session-id>/`, keyed off your project path so it never collides and never shows up in `git status`. Run **`brink handoff`** to print the newest one without hunting for the path yourself.

## Commands

```
brink init [--no-statusline] [--settings <path>]   install hooks + usage sensor
brink doctor [--no-toast]                          verify the whole chain end-to-end
brink handoff                                      print the newest paused session's HANDOFF.md
brink watchdog on [--mode auto|ask] | off | status revive-after-kill daemon (Windows)
brink revive [<session-id>]                        revive the newest dead mid-work session now
brink cancel                                       abort a pending auto-revive in its cancel window
brink fable                                        Fable switch status: reading, poll, sessions on Fable, switches
brink hermes-hooks [--profile <name>] [--yaml]     print the hooks block for a Hermes Agent config.yaml
brink hermes-poll [--profile <name>]               refresh the Hermes usage reading now and show it
brink off | on                                      kill switch — instant disable / re-enable
brink release <session-id> [--undo]                lift the pause for ONE session only
brink uninstall [--purge]                          remove cleanly, restores your original statusline
brink version
```

`brink off` is the escape hatch: it drops a file that makes every hook a no-op immediately, no reinstall needed. It disarms **every** session on the machine, though — for a weekly pause with a multi-day horizon, that can be more than you meant. `brink release <session-id>` is the surgical version: it lifts enforcement for that one session while everything else stays protected (the pause message prints the exact command with the id filled in; `--undo` re-arms it). While paused, a narrow slice of the `brink` CLI is let through the tool-call gate so the agent can tell you *why* it stopped and what your options are: `brink --help`, `brink doctor`, `brink version`. Args must be plain words on a single line — no shell metacharacters, no newlines, no chaining.

Everything that would actually lift the pause is denied to the agent, including `release` and `handoff`. That is deliberate: `brink release <sid>` disables enforcement for the session, so letting the paused agent run it would mean the agent can release itself, and the pause would only hold until it decided otherwise. Lifting the pause is yours. The pause message prints the exact command with your session id already filled in — run it in any terminal, including this one.

`brink uninstall` is surgical too — it removes Brink's own hook entries, restores your statusline (from the original the wrapper carries, so a statusline you adopted *after* installing Brink comes back correctly), and unregisters Brink's Windows scheduler entries: the watchdog logon task and any pending one-shot resumes. It never touches anything else in `settings.json`.

## Watchdog: survive a closed terminal (opt-in, Windows)

A usage pause arms its own resume *before* the session stops. But close the terminal window mid-task — or crash, or reboot — and the session dies with **nothing armed**: no hook fires, so nothing can bring it back. The watchdog closes that gap.

How it works:

1. Hooks keep a tiny **busy marker** per session: written when you submit a prompt, deleted when the turn finishes cleanly (or the session exits on purpose). A marker that outlives its process means *died mid-work*. No marker means you closed an idle session deliberately — it stays dead.
2. A single hidden **daemon** (a logon Task Scheduler job — no console window, ever) scans the markers every minute. Dead process + surviving marker → it revives the session headlessly: `claude --resume <session> -p "…continue the task…"` from your project root, using the absolute claude path recorded while the session was alive.
3. In `auto` mode you get a toast and a **cancel window** (default 60s — `brink cancel` aborts); in `ask` mode you just get the toast and decide yourself with `brink revive`.

Safety rails: revives count toward the same `resume.max_chain` cap as scheduled resumes; a global `max_revives_per_hour` backstop stops kill-loops; if a usage window is already at its pause threshold the revive **waits for the reset** instead of burning a chain link; and `brink watchdog off` (or the `DISABLED` kill-switch file) shuts the whole thing down.

Turn it on with `brink watchdog on` (defaults to `auto`; use `--mode ask` for notify-only). `brink doctor` verifies the hooks, the task, and that the daemon is actually alive.

## Fable switch (opt-in)

Fable has its own weekly limit on top of the shared 5h / 7-day windows, and the statusline payload Brink reads does not carry it. With `fable.enabled: true`, a session running on Fable is also judged against that bucket — and at the limit Brink does not wait for a reset: it switches **the same session, in the same terminal window**, to Opus 5.5 at effort `xhigh` with ultracode on, and the work continues.

How it works:

1. **Sensor.** The statusline sensor records which model each session runs. While a Fable session is active, Brink reads the Fable weekly figure in the background by running `claude -p /usage` — a **tokenless** read: zero model calls, no OAuth token touched by Brink (Claude Code does its own auth), about five seconds. The cadence tightens as the meter climbs (every 10 min, every 2 min from 80%, every minute from 95%), backs off after a failure, and falls back to Claude Code's own cached figure. The pause gate runs on subagent tool calls too, so the read keeps going through a fan-out while the main session sits idle.
2. **Gate.** At `fable.pause` (99%) the next tool call of a Fable session is denied exactly like a usage pause — `HANDOFF.md` written, the in-flight call reported as not run — and the model is told to make no further tool calls and end the turn with a one-line note. Warn percentages (90, 95) are a toast only.
3. **Switch.** Once the turn has ended (busy marker gone — or the turn ended on an API error or an Esc interrupt, which fire no Stop hook — process alive, transcript quiet), a detached actor types into the session: `/model opus`, `/effort xhigh`, `/effort ultracode on`, then the continue prompt — confirming the "switch model?" dialogs with a lone Enter. Each step is **gated**: the next keystroke only goes in once the session's transcript shows the previous command's own output ("Set model to …", "Set effort level to …", "Ultracode on …") and no new turn has started since the idle check; the first miss stops the sequence (no further command, no continue prompt) with a toast listing the commands to run yourself. The success toast is only sent once model, effort and ultracode are all confirmed. Every command Brink types is checked against a strict in-code allowlist. One switch per session, ever; `brink fable` shows pending and finished switches, and each actor writes `fable-switch.log` next to the session's `HANDOFF.md`.

**The shared windows always win.** If the 5h or 7-day window is at its pause threshold (or projected past it), you get the ordinary wait-for-reset pause and no switch — Opus draws on the same shared windows and would be paused straight away. The same check runs in the `StopFailure` backstop and again in the actor right before it types, so a window that crosses its threshold while the turn winds down holds the switch too (toast; nothing is typed, and a later Fable pause can still switch).

Limits, plainly:

- **The reading lags by up to one poll interval** — a minute at the fast cadence. A heavy fan-out can cross 100% between two reads; then Claude Code ends the turn with its own "You've hit your Fable limit" error. A `StopFailure` hook (installed by `brink init`) is the backstop: for a session Brink knows runs on Fable, that exact error row records Fable at 100% and still lines up the switch for that session.
- **Windows only, and only a CLI session in Windows Terminal or conhost** — the same keystroke injection in-place resume uses. Claude desktop-app sessions, and terminals Brink cannot type into, get the pause and a toast with the commands to run yourself.
- **`/effort xhigh` and `/model` also save your defaults** (`effortLevel` for that model, and the top-level `model` — "saved as your default for new sessions"). Brink snapshots those keys before the switch and puts them back afterwards (`fable.switch.restore_effort_default`), so a session you had put on Fable with `/model fable` leaves Fable as the default for new sessions. The restore is compare-and-set: a key only goes back while it still holds what the switch wrote, so an `/effort high` you run in another window is left alone; several sessions switching at once share one snapshot. The switched session keeps its values because Claude Code does not re-read settings mid-session.
- **Subagents started on Fable stay on Fable.** `/model` changes the main loop only; background agents and workflow agents that were already running keep their model, and once the main session is switched the gate no longer tells their tool calls apart (they can still run into Fable's hard 100%). Let a fan-out finish, or stop it, before relying on the switch.
- **Headless resumes are not judged by the interactive model.** A `claude --resume -p` run (the headless resume fallback, a watchdog revive) has no statusline, so Brink drops the session's recorded model before it launches one; the next interactive run records it again.
- It types into your live terminal. That is why it ships **off**; `brink release <session-id>` opts a single session out, `brink off` disables everything.

## Hermes Agent (1.5.0)

Brink also guards [Hermes Agent](https://hermes-agent.nousresearch.com) sessions that run on an Anthropic (Claude OAuth) account — same thresholds, same projection, same `brink off` / `brink release`.

**What works:** the pause (`pre_tool_call` is blocked with Hermes' own `{"action":"block"}` and a message telling the model which window, the %, the reset time, to stop starting new work and to summarise where the task stands for you), a `HANDOFF.md` per session (the last user message and the blocked tool call — Hermes keeps sessions in SQLite, so there is no transcript for Brink to read), warn toasts, the staleness warning, burn-rate projection (from a Hermes-only history), the per-session release hatch with Hermes' session id, the kill switch, and the `brink --help` / `doctor` / `version` slice through Hermes' `terminal` tool while paused.

**What doesn't:** no auto-resume (scheduled or in place), no watchdog, no Fable switch — those drive a Claude Code process and terminal and have no Hermes counterpart. After the reset you continue the task yourself.

**The sensor.** Hermes has no statusline, so Brink reads `hermes usage --json` — Hermes does its own OAuth auth (no token ever touches Brink), zero model calls, about three seconds. That is too slow for a hook, so it runs in a detached background poller that writes `~/.claude/brink/hermes/state-<profile>.json`; the hooks only read that file and start a refresh when it is older than `hermes.refresh_sec` (default 60 s; failures back off up to 15 min). Only an `anthropic` document with both the "Current session" (5h) and "Current week" (7d) windows counts — model-scoped rows (Opus week, Sonnet week) are ignored, and anything else (another provider, an API key, a failed fetch) is "no data", which never pauses. Each Hermes profile gets its own reading, read with that profile's `HERMES_HOME`.

**Install the hooks** (Brink never edits Hermes' config):

```bash
brink hermes-hooks            # prints the block for the default profile's config.yaml
brink hermes-hooks --profile <name>
brink hermes-poll             # one refresh now + the parsed state (also shown by brink doctor)
```

It prints, with the absolute path of your install:

```yaml
hooks:
  pre_tool_call:
    - command: 'node <abs path>/src/brink.js hermes pause'
      timeout: 10
  post_tool_call:
    - command: 'node <abs path>/src/brink.js hermes warn'
      timeout: 10
  pre_llm_call:
    - command: 'node <abs path>/src/brink.js hermes turn'
      timeout: 10
```

Merge it into the profile's `config.yaml`. **Hermes hook consent must be granted:** each `(event, command)` pair needs approval once. A foreground `hermes chat` asks on first use; Desktop, the gateway and cron never ask and silently skip an unapproved hook — approve once with `hermes --accept-hooks chat` (or add the exact command strings to the profile's `shell-hooks-allowlist.json`), then check `hermes hooks list` / `hermes hooks doctor`. The hooks are fail-open on purpose (no `fail_closed`): a Brink bug must never block your tools.

Same caveat as Claude Code, sharper: the reading is only refreshed while hooks fire, and a long single tool call (a big `delegate_task`) is not interrupted. Claude Code and Hermes on the same account each pause at their own threshold; their toasts are not deduplicated.

## Roadmap

v1 is Claude Code first (plus [Hermes Agent](#hermes-agent-150) since 1.5.0). Planned next, in no particular order:

- **Codex CLI** — adapter is already built and field-verified against Codex's own source, but Codex's `rate_limits` data is null upstream today ([openai/codex#14880](https://github.com/openai/codex/issues/14880)), so it can't arm yet.
- **Gemini CLI**
- **GitHub Copilot CLI**
- **Cursor**
- Auto-resume for macOS/Linux (launchd/cron equivalents of the Windows Task Scheduler path).
- **Model-aware weekly thresholds** — the statusline meter Brink reads has no model dimension (the 5h / 7-day windows are shared across models). Since 1.4.0 the one model-scoped bucket that matters today, Fable's weekly limit, is tracked separately through the [Fable switch](#fable-switch-opt-in); other per-model buckets would follow the same pattern if they appear.

If you want one of these sooner, open an issue — real usage shapes the order.

## Honest caveats

- **Resume is opt-in and young.** It's off by default. Enabling it means an agent can restart and keep working **unattended, while you're away** — read the `skip_permissions` warning above before turning that on too.
- **In-place resume writes keystrokes, it doesn't confirm the model acted on them.** A successful injection means the text reached your terminal's input buffer, not that the turn ran to completion. Since 1.1.0 the dispatcher watches the session's own transcript after injecting — if it doesn't grow within a minute, the keystrokes are presumed to have landed in the wrong window and it falls back to a headless resume, logging every step to the session's `.claude-resume.log`. That verifies the input *arrived*; it still can't prove the turn ran to completion.
- **The watchdog can revive a session you killed on purpose.** If you force-kill mid-turn *because* the agent was doing something wrong, `auto` mode will try to bring it back — that's what the toast + cancel window (and `ask` mode) are for. And if you already resumed the session yourself elsewhere, a revive creates a second branch of the same conversation. The watchdog can't tell these apart; the cancel window is the guard.
- **The usage sensor depends on an undocumented Claude Code surface.** Claude Code pipes `rate_limits` to the statusline today; that's not a versioned API. Some API-key/enterprise setups don't receive usage data at all — `brink doctor` tells you if that's you.
- **A 5h reset doesn't clear the weekly cap.** Brink tracks both windows independently and tells you which one you're actually hitting.
- **A single long tool call can still burn past the thresholds.** The gate runs before each tool call and cannot interrupt one mid-flight — a heavy parallel-subagent run once crossed the limit *inside* a call and died on the raw API error. Burn-rate projection (on by default, `projection.enabled: false` to opt out) pauses pre-emptively when the sustained burn rate projects past the threshold; it narrows this gap, it doesn't close it.
- **Background fan-out can outrun the usage reading.** Work that burns tokens *away* from the main conversation — a background workflow, a large parallel subagent fan-out — can leave Brink's usage reading frozen. The reading comes from the statusline, which only refreshes on main-session activity, so while the main session waits, the number stops moving even as the real usage climbs. Observed on 2026-07-22: a fan-out spent ~5M tokens across 104 agents in ~15 minutes and hit the session limit with no warning and no pause. Again on 2026-08-19: a 10-agent workflow took the 5h window from 75% to 102% inside an 8-minute gap with no reading at all. **Since 1.0.1 Brink tells you when this is happening** — if the reading is older than `staleness.max_age_sec` (default 5 min) it warns that the number may be far behind. It deliberately does *not* pause on age alone: a stale reading cannot tell anyone the real usage, and pausing on no evidence would be worse than saying so. **Since 1.3.0 the burn-rate projection does partially cover it:** it measures the rate over the interval the sensor actually observed and carries it across the blind interval to estimate where the meter stands now, capped by `projection.blind_cap_sec` so idling alone can never push you over. That is an extrapolation, not a measurement — it covers a burn that was already visibly climbing when the reading froze, and nothing about one that starts afterwards. Still treat the staleness warning as "go check your usage yourself." **Since 1.6.0 `usage_poll.enabled` replaces the frozen number instead:** the gate runs on subagent tool calls too, so a fan-out keeps starting fresh background reads. The first call after a long silence is still judged on the old number, because the read takes several seconds.
- **Several concurrent sessions share one account budget.** Each session pauses itself correctly, but Brink doesn't coordinate a budget *split* across sessions, and after a reset several armed resumes can wake together. The watchdog serializes its revives and holds them while the window is still at the pause threshold; deeper cross-session coordination is on the roadmap.
- **The provider can adjust the usage meter out-of-band.** We've observed the weekly meter drop 95% → 4% with the reset time unchanged. Within a window real usage only climbs, so Brink treats a big same-window drop as "budget is back" and notifies you — but a pause that fired just before such an adjustment will have quoted a reset date you didn't actually have to wait for.
- **The handoff is transcript text, and resume feeds it back to a model.** `HANDOFF.md` is assembled from your session — the last request, plus the recent tool targets (filenames, commands). On resume the model is told to read that file and continue, so anything in it is read in an instruction position. Not all of it is necessarily yours: hook- or MCP-injected context arrives as user-role text, and a filename in a repo you read is attacker-influenceable. Since 1.0.2 the transcript block is delivered as an explicitly-labelled untrusted, fenced block with fence sequences neutralised, so embedded text cannot break out or pose as directives. **This matters most if you enable `resume.skip_permissions`** — that combination hands an unattended, prompt-free agent a document it cannot vouch for. Leave it `false` unless you have a reason.
- **No unattended commits, ever.** Brink blocks a tool call and writes a file. It never touches your branch.

## Status

**v1.6.0 — pauses without a statusline.** Opt-in (`usage_poll.enabled`). The reading every pause is judged on was only ever written by the statusline, so a session in the Claude desktop app was never paused. The hooks do run there, so they now start the read themselves: a detached, tokenless `claude -p /usage` whenever the reading is too old for how full the window is. It goes through the same recorder as the statusline, so thresholds, projection, handoff and resume are unchanged, and nothing extra runs while a terminal session keeps the reading fresh. `brink doctor` reports a failing read instead of a missing statusline.

**v1.5.0 — Hermes Agent.** Brink's pause now works in [Hermes Agent](#hermes-agent-150) sessions on an Anthropic account: a `pre_tool_call` hook blocks with Hermes' own block JSON, writes `HANDOFF.md`, and honours `brink release` / `brink off`; `post_tool_call` warns; `pre_llm_call` keeps the reading fresh. The sensor is `hermes usage --json` (tokenless — Hermes does the auth) in a detached poller, one reading and one projection history per Hermes profile, never mixed into Claude Code's. No resume, watchdog or Fable switch in Hermes. `brink hermes-hooks` prints the config block, `brink hermes-poll` refreshes on demand. The Claude Code path is unchanged.

**v1.4.0 — the Fable switch.** Opt-in (`fable.enabled`). A session running on Fable is now also judged against the Fable weekly limit, read by a tokenless background `claude -p /usage` (the statusline never carried it). At 99% the session is paused the usual Brink way — deny + `HANDOFF.md` — and then switched in place, same terminal window, to Opus 5.5 at effort `xhigh` with ultracode on, and the task continues. The shared 5h / 7-day windows still take precedence; a `StopFailure` hook backstops a fan-out that crosses 100% between two reads; `brink fable` and `brink doctor` show the state. Also: `brink doctor` classifies the terminal from `CLAUDE_PID` when it runs inside a session, so it stops misreporting it under Git Bash. Re-run `brink init` to wire the new `StopFailure` hook.

**v1.3.0 — the projection stops going blind when the sensor does.** On 2026-08-19 a 10-agent workflow took a 5h window from 75% to 102% inside an 8-minute gap with no reading at all, on a `brink doctor` 16/16-green install. The gate ran throughout — a `stale_` marker written five minutes into the gap proves it — and read the same frozen 75% every time. Two defects, both found by replaying the real `usage-history.jsonl` through this repo's own `projectedDecision()`: the burn-rate projection only woke at `pause - headroom` = 81%, so at 75% it never got a vote; and it measured the rate over the span to *now* while the reading was pinned at `updated_at`, so during a freeze the rate decayed toward zero exactly when it mattered — 4.3/min when the sensor froze, 0.33/min five minutes later. Now the rate is measured over the interval the sensor actually observed and carried across the blind interval to estimate current usage, capped by `projection.blind_cap_sec` so idling alone can't pause you; `projection.headroom` default moves `12 → 20`. Also fixed: contradictory same-second rows in the history (two readings 47 points apart, same session, same second) could be picked as the rate baseline and manufacture a pause out of noise. **Existing installs keep their pinned values** — `brink init` writes every default into your `config.json`, so if yours says `"headroom": 12` you keep 12. Edit it or re-scaffold to pick this up. See `docs/sensor-freeze-report-2026-08-19.md`.

**v1.2.0 — the escape hatches actually work now.** A second whole-repo review (multi-agent, every finding adversarially verified before it counted) found that `brink off` and `brink release` were only honoured on the pause path: an already-armed resume ignored both and would still nudge a live session at reset. It also found that the paused-session CLI allowlist admitted *every* `brink` subcommand — so a paused agent could run `brink off` or `brink uninstall --purge` and disarm the thing holding it. Both are fixed, along with a handoff that could be deleted for a resume that never ran, and a diagnostic log written in two incompatible encodings. Reviewing those fixes then caught four regressions inside them, which are fixed too. Every change ships with a regression test verified failing first. **If you are on 1.1.0 or earlier, upgrade** — `brink release <sid>` is only a real per-session disable from 1.2.0 on.

**v1.1.0 — first public release series.** The pause + handoff core has been through an adversarial review pass and twelve days of continuous dogfooding on **Windows 11** (12 real 5h pauses, a first weekly pause, 13 chained auto-resumes, 3 watchdog revives — the full record, including what it got wrong, is in [`docs/burn-in-report-2026-07.md`](docs/burn-in-report-2026-07.md)). 1.1.0 is the field-report release: per-session `brink release`, transcript-verified in-place resume with a dispatch log, handoff preservation, and model recording all come out of two dogfooding reports ([`docs/concurrent-resume-report-2026-07-27.md`](docs/concurrent-resume-report-2026-07-27.md), [`docs/model-blind-weekly-pause-report-2026-07-31.md`](docs/model-blind-weekly-pause-report-2026-07-31.md)). Resume and the cross-platform notifier are newer and have days, not months, of real-world runtime — that's why resume ships off by default and `brink doctor` exists. The macOS/Linux path is cross-platform by design and its core is now **exercised on real macOS and Linux runners in CI on every push**, but nobody has yet run it end-to-end against a live Claude Code install on those desktops (see the [support matrix](#support-matrix) for exactly what that does and doesn't cover). If you hit something, `brink doctor` output in a GitHub issue is the fastest way to help fix it.

Anthropic explicitly declined a configurable usage-threshold-alert feature request ([claude-code#17431](https://github.com/anthropics/claude-code/issues/17431)). Brink is that feature, built as a drop-in — plus the handoff and resume layer on top.

## Sponsors

Brink is free and MIT-licensed — no paywall, no gated features, and no plans to add one to v1. If it saves you a lockout, consider sponsoring the work: see the Sponsor button on this repo, or [github.com/sponsors/LinusPisano](https://github.com/sponsors/LinusPisano).

## License

[MIT](LICENSE).

## Author

Built by **Linus Pisano** — CAD + full-stack + agentic AI.

- [pisanolinus.com](https://pisanolinus.com)
- [linkedin.com/in/linus-pisano](https://www.linkedin.com/in/linus-pisano)
- [pisanolinus@gmail.com](mailto:pisanolinus@gmail.com)
