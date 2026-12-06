# Security and data handling

optimAIzr reads how you spend money on models. That data is commercially
sensitive, and it sits next to your prompts and credentials. This page is the
full answer to what happens to it; `optimaizr privacy` prints a summary.

## Reporting a vulnerability

Please report security problems privately through GitHub's
[private vulnerability reporting](https://github.com/blendbunjaku/optimaizr/security/advisories/new) rather than in
a public issue. The failure this project cares most about is optimAIzr leaking
prompt contents, credentials or usage data off your machine.

## Where your data goes

**Nowhere, by default.** Analysis runs entirely on your machine. There is no
account, no upload and no telemetry: no analytics, no usage reporting, no crash
reporting. `optimaizr metrics` is computed from your local data and sent
nowhere.

One request is automatic: once a day, a detached background process asks
`registry.npmjs.org` for the latest optimaizr version number, so the CLI can
say when there is a newer one. It sends nothing about you or your usage, never
runs in CI, with `--json` or when output is piped, and is off with
`OPTIMAIZR_NO_UPDATE_CHECK=1` or `"updateCheck": false` in the config.

Two features make network calls, and only when you ask for them:

- **`optimaizr verify`** replays captured traffic against your own model
  provider (Anthropic or OpenAI), with your own key, exactly as your app would.
- **Jev** (`live --jev`, off in this version unless `OPTIMAIZR_JEV=1` is set)
  sends route names, model ids, median token counts and tool names to
  `api.typesafe.ai`. Never prompts, completions or tool payloads.
  `live --jev --dry-run` prints the exact request instead of sending it.

The Claude Code mod (`mods/optimaizr`) makes no network calls. Inside Claude
Code it reads the session's usage figures (cost, token counts, the context
window's fill, the plan's rate-limit windows) and the commands Claude runs,
which it keeps in memory to spot a retry loop. It never reads your prompts,
Claude's answers or file contents, and stores none of them. It reads
`~/.optimaizr/window-rate.json` for a turn's share of the 5-hour window, and
`overrideScope` and `neverOverride` from `~/.optimaizr/config.json`. With an
`agent:` entry in `neverOverride` it asks Claude Code for each subagent's type.
`claude plugin validate mods/optimaizr` lists every call it makes.

## What is read

| Path                                       | Why                                                             |
| ------------------------------------------ | --------------------------------------------------------------- |
| `~/.claude/projects`                       | Claude Code transcripts (usage per call)                        |
| `~/.codex/sessions`                        | Codex rollouts (usage and plan meter)                           |
| `~/.local/share/opencode/opencode.db`      | opencode history (usage per call), opened read-only             |
| `~/.optimaizr/*.json`                      | Your config (`manageSettings` among it) and custom model prices |
| `~/.claude.json`                           | Only your plan fields, to detect the plan                       |
| Claude Desktop's `plan-usage-history.json` | Its 5-hour meter readings, to learn what 1% of the window costs |
| Files you pass `import`                    | A CSV or JSON usage export                                      |

Transcripts are never copied or modified. From each call optimAIzr takes the
usage figures and how the session was started (the terminal, VS Code, or
headless through `claude -p`, the SDK or `codex exec`), and from each tool
call its name and what it was given: the file path, the command, the search
pattern or URL, and for other tools the first 200 characters of their input. Those are read in memory, to spot repeated
reads and retry loops, and are never written to `~/.optimaizr`; a finding, and
a report you write, can name the file or command it is about. Of a tool's
result only its size is kept, and for a test, build, typecheck or lint command
whether it passed: its output is read in memory for the runner's summary line,
then dropped. Your prompts and Claude's answers are not used,
except by guard's handoff note when you have turned guard on (below).

opencode's database is found under `$XDG_DATA_HOME` when that is set, and read
with Node's built-in SQLite (Node 22.13 or later). optimAIzr queries only
session titles and folders, each reply's record (model, token counts, cost) and
the tool calls. A tool's output stays in the database except for its length,
and your prompts and the text of the replies are never read from it.

## What is written

Everything optimAIzr keeps lives in `~/.optimaizr/` as plain JSON and JSONL.
Nothing is encrypted, because nothing leaves the machine and the files inherit
your user permissions.

| File                       | Contents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `events.jsonl`             | One record per call from `wrap()` or `import`: model, time, token counts, cost, latency, each tool call's name and the first 200 characters of its input, and a hash of the prefix.                                                                                                                                                                                                                                                                                                                                                                                              |
| `samples.jsonl`            | **Only if you enable capture.** Redacted request/response pairs for `verify`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `decisions.json`           | Which recommendations you viewed, simulated or applied.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `verifications.json`       | The current verification state per rule, which `apply` checks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `verifications.jsonl`      | Every verification attempt, append-only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `overrides.json`           | Model swaps you accepted in `live`, applied by `wrap()` and the Claude Code mod until you run `optimaizr undo`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `mod/sessions/*.json`      | Written by the Claude Code mod, one per session: its id, working directory, mod version, times and Claude Code's own plan meters. Removed after 7 days.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `changes.jsonl`            | Every change optimAIzr made, every one you recorded with `apply --done`, every date you measured with `results --since` and the label you gave it, `guard on` and `guard off`, and every undo: rule, agent, project, the value set and when. `cases forget` adds a line that hides one, and the line it hides stays. Append-only, for `optimaizr results` and `optimaizr cases`. No usage, prompts or code.                                                                                                                                                                      |
| `cases.jsonl`              | What you decided on each case and which verdicts you were shown, so each verdict is told once across the CLI and VS Code: the kind (found, dismiss, reopen, keep, verdict), the rule or change id, a dismiss reason from a fixed list, a dollar figure and the time. Append-only. No prompts, paths or project names.                                                                                                                                                                                                                                                            |
| `baselines.json`           | The days before each change as numbers, saved while the agent logs are there, so a result still reads after Claude Code deletes old transcripts: the change id it belongs to, the dates with calls, the counts of calls, prompts and conversations, the cost, each `results` row's before value, cost per prompt over its last 3, 5 and 7 days, and the pieces of work by how they ended, with their cost. One entry per change, saved by the first report, `results`, `cases`, `live` or the VS Code extension that measures it. No prompts, code, file names or project names. |
| `settings-changes.json`    | What `apply context-compaction` changed in Claude Code or Codex, so `undo` can put it back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `update.json`              | When the version check last ran, the latest version it saw, and the last version that ran here.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `meter.jsonl`              | Claude Code's 5-hour meter as the status line sees it: the time and the percent, one line each time it moves.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `window-rate.json`         | What 1% of the 5-hour window costs at list prices, learned from the meter, for `live` and the mod's turn line.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `limits.jsonl`             | Times you recorded hitting a Claude session limit with `optimaizr limit`. Hits Claude Code records itself are read from its transcripts and not copied here.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `guard/installed.json`     | The hook command `guard on` set and the settings file it is in, so `guard off` takes out only its own. Written only after the settings file was.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `guard/marks.json`         | What guard has held, so each hold comes once: the session id, the kind, and the file it was about or a hash of the command, never the command's text, with the time. Also when the weekly line and the pace warning were last worked out or shown. Entries older than 7 days are dropped, and so is any entry from before 0.14 that held a command as text.                                                                                                                                                                                                                      |
| `guard/receipts.jsonl`     | One line per thing guard did, and per held step that went through after all: the time, the session id, the kind (a hold, a nudge, a note used), and the cost, file or command it was about. Of a command only the first 80 characters are kept, with passwords, tokens and keys masked. A used note names the conversation it came from. For `guard`, `live`, `results`, `sessions`, the profile and the status line. No prompts or code. Lines older than 30 days are dropped.                                                                                                  |
| `guard/handoffs/*.json`    | Only when guard holds a message to an expired cache: a short note built from that conversation's transcript (the last prompt, the files changed, commands that kept failing and edits turned down or undone, open todos, the start of the last reply), so a `/clear` of that conversation can start the new one from it. Read once and deleted; a note nobody reads is deleted by the first prompt, turn end or session start after 30 minutes, and `guard off` deletes any that are left.                                                                                       |
| `guard/compact-point.json` | Where Claude Code really compacts under your setting: the median context of its last automatic compactions, how many, the setting and when. Written by `optimaizr guard week`, read by the end-of-turn hook for its nudge. No prompts, code or file names.                                                                                                                                                                                                                                                                                                                       |
| `guard/week.json`          | The week's line: the Monday it is for, and one sentence comparing the last 7 days with the 7 before (the share of spend on re-reading, returns to a cold cache, stops at the 5-hour limit). Written by `optimaizr guard week`, which guard's end-of-turn hook starts in the background once a week; it reads the last 14 days of agent logs like any report and makes no network calls. No prompts, code or file names.                                                                                                                                                          |
| `guard/offered.json`       | When `optimaizr` offered to turn guard on, so it asks once. Only the time.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `guard/pace.json`          | Whether the 5-hour window runs out before it resets at the last hour's pace: when it would run out, the reset, the share used and when it was worked out. Written by `optimaizr guard pace`, which guard's end-of-turn hook starts in the background at most every 10 minutes on a Claude plan with a learned limit; it reads the last day of agent logs like any report and makes no network calls. No prompts, code or file names.                                                                                                                                             |

Outside that directory, optimAIzr writes only:

- `~/.claude/settings.json`, and only when you press **Y** on a model swap in
  `live` while no session is running the mod (it merges the `model` key), or
  accept compacting earlier (it merges `env.CLAUDE_CODE_AUTO_COMPACT_WINDOW`).
  Everything else is left alone, and it prints what changed and how to undo it.
- `~/.claude/settings.json` again when you run `optimaizr guard on`: it adds
  its own command to the `hooks` key, next to any hooks you have, and
  `optimaizr guard off` takes out only that command.
- `~/.codex/config.toml`, only when you accept compacting earlier for Codex. It
  sets the top-level `model_auto_compact_token_limit` line and keeps the rest of
  the file, comments included.
- `optimaizr-report.html`, `optimaizr-card.html`/`.svg` and
  `optimaizr-change.md` in the current directory, when you run `report`,
  `card` or `apply`.

A settings file is written in one step: a temp file next to it, then a rename
over it, so a crash or a full disk leaves the old file. A symlinked settings
file is followed, so the link stays a link, and the file keeps its mode. A
write that fails is reported and nothing is recorded as installed.

To see the hooks before they are written, `optimaizr guard print` prints them
as JSON and changes nothing. To keep optimAIzr out of those files altogether,
put this in `~/.optimaizr/config.json`:

```json
{ "manageSettings": false }
```

Then nothing in the CLI or the VS Code extension writes
`~/.claude/settings.json` or `~/.codex/config.toml`. `guard on`,
`statusline on`, `apply context-compaction` and a model swap in `live` print
what to add by hand instead, and hooks you added yourself count as guard being
on. It is read from that one file only, never from a project's
`optimaizr.config.json`.

## Prompt contents

**Not stored by default.** A usage record holds token _counts_, not contents.
The prefix hash is a SHA-1 of your tools and system prompt, cut to 12
characters, used to spot cache-defeating churn. It can't be reversed.

The one exception is what your app's model asked its tools to do. A record from
`wrap()` keeps the first 200 characters of each tool call's input, so a
repeated call can be matched. If your tools take personal data as input, that
is where it would show.

With `optimaizr guard on`, a message held because its cache expired leaves a
handoff note in `guard/handoffs/`: your last prompt and the start of Claude's
last reply, clipped, with the files changed, what was tried and dropped (a
command that kept failing, an edit turned down or undone) and open todos. It
is built from the transcript on your machine, without a model, read once by
the `/clear` of the conversation it was held in and then deleted, or deleted
by the first prompt, turn end or session start after 30 minutes. `guard off`
deletes any that are left.

Guard also sees the commands Claude runs, to spot one failing twice unchanged.
It keeps a hash of the command to recognise it, and in its receipt the first
80 characters with anything that looks like a password, token or key masked.
The masking is pattern-based, a safety net like capture's redaction.

`verify` is the only feature that needs real prompts, because it replays them.
So capture is:

- **opt-in**: off unless you pass `capture` to `wrap()`
- **sampled**: `{ rate: 0.02 }` keeps one call in fifty
- **capped**: `maxPerRoute` bounds how much accumulates
- **redacted before write**: emails, `sk-` API keys, bearer tokens, long digit
  runs and card-shaped numbers are masked in memory first
- **local**: read back only by `verify`, on your machine

```ts
optimaizr.wrap(client, { service: "checkout-api", capture: { rate: 0.02 } });
```

You can pass your own `redact` function. Redaction is pattern-based, so treat it
as a safety net, not a guarantee: if your prompts carry regulated data, leave
capture off.

## Credentials

optimAIzr never stores, logs or prints an API key.

- `verify` checks only that `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` is _set_,
  then constructs the provider's own SDK client, which reads the value itself.
- Jev reads `TYPESAFE_API_KEY` and sends it to `api.typesafe.ai` as the
  request's bearer token. That is the only key optimAIzr handles directly, and
  only when you enable Jev.

## Reports you share

`optimaizr report` and `optimaizr card` produce files meant to be forwarded, so
they treat their input as untrusted. Model, project and route names come from
transcripts, directory names and imported files, any of which could carry
markup. Every such value is escaped, the embedded chart data can't close its
script block, and chart rows are built with `textContent`. Tests fail if any of
that escaping is removed. The report loads nothing over the network.

A report contains costs, token counts, and model and project names. The card
contains totals only. Neither contains prompt contents or credentials.

## Retention and deletion

Data is kept until you delete it. Four things clean up after themselves:
guard's marks (7 days), its receipts (30 days), its handoff notes (30 minutes)
and the mod's session files (7 days).

```bash
rm -rf ~/.optimaizr               # everything optimAIzr has stored
rm ~/.optimaizr/samples.jsonl     # only captured prompts
```
