# Field report 2026-12-03: a long-lived session hit `max_chain` and was never resumed

**Version:** 1.5.0 (`a63cc19`), Windows 11, Node v24.18.0, `resume.enabled: true`, `in_place: true`, `max_chain: 5`.
**Session:** `b20ac8db` (one interactive Claude Code session, running since 2026-11-27 with many compactions).
**Symptom:** a 5h pause at 85 % (projected) was correctly enforced, the window reset at 12:50, and nothing happened. The session sat idle until the user came back and asked why.

Two other sessions paused in the same 5h block (`7c67f6ee`, `f98c3f92`) were armed at 12:49 and resumed in place at 12:51. The arm, schedule and inject pipeline works. Only `b20ac8db` was skipped.

## Defects

### D1: `max_chain` is cumulative per session, but the docs promise *consecutive*

README, Config table: "Caps **consecutive** auto-resumes per session so a runaway pause→resume loop can't burn every window for days."
In the code, `chain_<sid>` is incremented by `resume-once.ps1` (headless), `resume-dispatch.ps1` (in place) and `watchdog.ps1` (revive). Nothing ever resets it, except the 14-day flag TTL sweep.

Evidence from `~/.claude/brink/`:

| File | Value / mtime |
|---|---|
| `chain_b20ac8db…` | `5`, last written 2026-12-01 13:21 |
| `armed_b20ac8db…_1795777200` | 2026-11-27 10:29 |
| `armed_b20ac8db…_1795795200` | 2026-11-27 15:14 |
| `armed_b20ac8db…_1796041200` | 2026-11-30 12:39 |
| `armed_b20ac8db…_1796059200` | 2026-11-30 16:15 |
| `armed_b20ac8db…_1796127600` | 2026-12-01 11:44 |
| `armed_b20ac8db…_1796298600` | **missing** (the 12:50 reset today) |

There were five auto-resumes over five days, and the user typed many prompts in between, so none of them were part of a runaway loop. The sixth pause found `chain = 5`, `chainAllowed(cfg, 5) === false`, and `src/brink.js` (the arm block) skipped arming.

Reproduced against the live config:

```
chainAllowed(5) = false   chainAllowed(4) = true
```

The cap protects against an *unattended* loop. A human prompt between two resumes proves someone is watching, so it should end the chain.

**Suggested fix:** reset `chain_<sid>` to 0 on a real `UserPromptSubmit`. The `busy` hook already runs there for the watchdog. The continue prompt Brink injects itself must not count as a human prompt. Match it against `resume.continue_prompt` / `watchdog.revive_prompt`, or have the injector drop a one-shot `injected_<sid>` marker that the next UserPromptSubmit consumes instead of resetting.
**Tests:** (a) 5 resumes with a human prompt between each → the 6th still arms; (b) 5 resumes with only injected prompts → the 6th is refused.

### D2: the deny reason says "NOT armed" but not *why*

The paused model received only:

> auto-resume is NOT armed — tell the user this session must be resumed manually after the reset

The real reason ("chain cap reached (5)") went only to a desktop toast. That toast is easy to miss, and it does not reach the user when they follow the session from another device. The model told the user the session had to be resumed manually, but could not say why, and could not suggest the one-line fix.

**Suggested fix:** pass a `notArmedReason` (`chain_cap` | `arm_failed` | `resume_disabled` | `platform`) into `pauseReason()`. For `chain_cap`, say so and print the remedy, e.g. delete `chain_<sid>` or raise `resume.max_chain`. A `brink release`-style `brink rechain <sid>` would be cleaner.

### D3: HANDOFF.md is empty when the transcript is larger than V8's string limit

`HANDOFF.md` for this pause:

```
_(could not read the original request from the transcript)_
_(no recent tool actions captured)_
```

`readTranscript()` (`src/core/handoff.js`) does `fs.readFileSync(p, 'utf8')` on the whole file. This transcript is **615,550,245 bytes**. Node's `MAX_STRING_LENGTH` is 536,870,888, so the read throws `ERR_STRING_TOO_LONG`, the catch returns `[]`, and the handoff is written blank.

Reproduced:

```
transcript bytes = 615550245
read FAILS: ERR_STRING_TOO_LONG
```

Long-lived sessions with many compactions are exactly the ones that reach the pause path repeatedly, so this will recur. It also costs time on the hot path: a full read and JSON parse of hundreds of MB inside a PreToolUse hook.

**Suggested fix:** read only the tail. `summarize()` needs the last user message and the recent tool actions, so read the last few MB from the end with `fs.openSync` + `fs.readSync` at `size - N`, and drop the first, partial line. Widen the window if no user prose is found. Apply the same fix to any other whole-file reads of the transcript, including the in-place verification in `resume-dispatch.ps1` if it reads the full file.
**Test:** a fixture larger than N with the last user message near the end → the handoff contains it, and no full read happens.

## What worked

- The projection pause fired before the hard limit, as configured.
- The deny correctly reported `armed: false` instead of claiming a resume that was never scheduled.
- The other two sessions in the same window were armed and resumed in place within about 1 minute of the reset.

## Workaround until fixed

Delete `~/.claude/brink/chain_<sid>`, or set `resume.max_chain` higher, before a long-lived session's next pause.

## Addendum: weekly pre-emptive pause at 83 %

Later the same day, the projection paused this session at **83 % weekly** ("projected past the 95 % pause threshold within 10 min"). The user's rule: the weekly window pauses at its raw threshold of 95 % and never earlier. Until now, the only option was `projection.enabled: false`, which also drops the 5h projection, and that one has earned its keep.

**Fixed in this change:** `projection.windows` (default both) lists the windows the projection may pause early. With `["five_hour"]`, the weekly window pauses only at `seven_day.pause`. Tests are in `tests/projection.test.js`. A proj object without `windows`, built by hand by an older caller, keeps the old both-windows behaviour.
