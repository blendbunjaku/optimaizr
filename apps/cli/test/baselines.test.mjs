import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildCases, renderCase, sinceArg } from "@optimaizr/core";
import {
  applyGuard,
  changeId,
  changesFrom,
  forgetChange,
  freezeBaselines,
  measureSaved,
  readBaselines,
  readChanges,
  recordSince,
  undoGuard,
} from "@optimaizr/local";

const DAY = 86_400_000;
const AT = Date.UTC(2026, 9, 1, 0, 0);
const iso = (t) => new Date(t).toISOString();
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `optimaizr-${name}-`));
const strip = (s) => s.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");

const made = {
  id: `context-compaction:claude-code:${iso(AT)}`,
  rule: "context-compaction",
  source: "claude-code",
  value: "200000",
  how: "optimaizr",
  at: iso(AT),
};

/** `prompts` prompts a day from day `from` to `to` (0 is the change), each costing `usd`. */
function usage(from, to, prompts, usd) {
  const out = [];
  for (let d = from; d < to; d++) {
    for (let p = 0; p < prompts; p++) {
      const session = `s${d}`;
      for (let c = 0; c < 2; c++) {
        out.push({
          id: `${d}-${p}-${c}`,
          source: "claude-code",
          provider: "anthropic",
          ts: iso(AT + d * DAY + 3_600_000 + p * 120_000 + c * 1_000),
          model: "claude-opus-5-5",
          sessionId: session,
          project: "/Users/someone/secret-app",
          turnId: `${session}:${p}`,
          inputTokens: 10,
          outputTokens: 200,
          thinkingTokens: 0,
          cacheReadTokens: 100_000,
          cacheWrite5mTokens: 0,
          cacheWrite1hTokens: 0,
          tools: [],
          cost: { total: usd / 2 },
        });
      }
    }
  }
  return out;
}

const before = usage(-14, 0, 30, 1);
const after = usage(0, 14, 30, 0.6);
const NOW = AT + 14 * DAY;

/* Frozen baselines */

test("baselines: the days before a change are saved as numbers, with no path or model in them", () => {
  const file = path.join(tmp("baselines"), "baselines.json");
  const r = measureSaved({ events: [...before, ...after] }, [made], { now: NOW, file }).results[0];
  assert.equal(r.verdict, "working");
  const saved = readBaselines(file)[made.id];
  assert.ok(saved, "saved under the change's id");
  assert.equal(saved.days.length, 14);
  assert.equal(saved.period.prompts, 14 * 30);
  const text = fs.readFileSync(file, "utf8");
  assert.equal(JSON.parse(text).version, 1);
  assert.doesNotMatch(text, /secret-app|someone|claude-opus|s-?\d+:\d+/);
});

test("baselines: once the logs before a change are deleted, the saved days give the same verdict", () => {
  const file = path.join(tmp("baselines-gone"), "baselines.json");
  const full = measureSaved({ events: [...before, ...after] }, [made], { now: NOW, file })
    .results[0];

  // Claude Code removed the transcripts from before the change.
  const later = measureSaved({ events: after }, [made], { now: NOW, file }).results[0];
  assert.equal(later.verdict, "working");
  assert.equal(later.rows[0].before, full.rows[0].before);
  assert.ok(Math.abs(later.rows[0].before - 1) < 1e-9, String(later.rows[0].before));
  assert.ok(
    later.caveats.some((c) =>
      /^The days before the change are the numbers saved on \d{4}-\d\d-\d\d: their logs are gone since\.$/.test(
        c,
      ),
    ),
    later.caveats.join("\n"),
  );
  assert.ok(
    !full.caveats.some((c) => /numbers saved on/.test(c)),
    "with the logs there, they are read",
  );

  // Nothing saved and the logs gone: there is nothing to compare with.
  const none = path.join(tmp("baselines-none"), "baselines.json");
  const blind = measureSaved({ events: after }, [made], { now: NOW, file: none }).results[0];
  assert.equal(blind.verdict, "no-baseline");
});

test("baselines: a run that loaded fewer days never shortens one, and one that loaded more redoes it", () => {
  const file = path.join(tmp("baselines-short"), "baselines.json");
  freezeBaselines({ events: usage(-5, 0, 30, 1) }, [made], { now: NOW, file });
  assert.equal(readBaselines(file)[made.id].days.length, 5);
  freezeBaselines({ events: before }, [made], { now: NOW, file });
  assert.equal(readBaselines(file)[made.id].days.length, 14);
  freezeBaselines({ events: usage(-3, 0, 30, 1) }, [made], { now: NOW, file });
  assert.equal(readBaselines(file)[made.id].days.length, 14);
});

test("baselines: a home it can't write still gets a reading from the logs", () => {
  const file = path.join(tmp("baselines-ro"), "baselines.json");
  fs.mkdirSync(file);
  const r = measureSaved({ events: [...before, ...after] }, [made], { now: NOW, file }).results[0];
  assert.equal(r.verdict, "working");
  assert.deepEqual(readBaselines(file), {});
});

/* Change ids, forget, --since */

test("changes: an id has no path in it, and two switches written at once get two", () => {
  const at = iso(AT);
  assert.equal(changeId({ rule: "model-default", at }), `model-default:all:${at}`);
  const a = changeId({
    rule: "model-mismatch",
    source: "claude-code",
    project: "/Users/someone/app",
    from: "claude-opus-5-5",
    at,
  });
  const b = changeId({
    rule: "model-mismatch",
    source: "claude-code",
    project: "/Users/someone/web",
    from: "claude-opus-5-5",
    at,
  });
  assert.match(
    a,
    new RegExp(`^model-mismatch:claude-code:${at.replace(/\./g, "\\.")}:[0-9a-f]{8}$`),
  );
  assert.notEqual(a, b);
  assert.doesNotMatch(a, /someone|app/);
  assert.equal(
    changeId({
      rule: "model-mismatch",
      source: "claude-code",
      project: "/Users/someone/app",
      from: "claude-opus-5-5",
      at,
    }),
    a,
    "the same change gets the same id on every run",
  );
});

test("changes: a --since date is saved once, a new label renames it, and forget drops it", () => {
  const journal = path.join(tmp("since"), "changes.jsonl");
  const at = iso(AT);
  const list = () => changesFrom(readChanges(journal));

  const first = recordSince(at, "rtk", { journal });
  assert.equal(first.added, true);
  assert.equal(first.change.id, `since:all:${at}`);
  assert.equal(
    recordSince(iso(AT + 20_000), "rtk", { journal }).added,
    false,
    "the same minute is the same date",
  );
  assert.equal(recordSince(at, undefined, { journal }).added, false);
  assert.equal(readChanges(journal).length, 1);

  assert.equal(recordSince(at, "caveman", { journal }).added, false);
  assert.equal(list().length, 1);
  assert.equal(list()[0].label, "caveman");
  assert.equal(list()[0].how, "by-hand");

  forgetChange(list()[0], { journal });
  assert.deepEqual(list(), []);
  assert.equal(readChanges(journal).filter((e) => e.kind !== "forget").length, 2, "the lines stay");

  // Saved again after the forget, it is back.
  assert.equal(recordSince(at, "rtk", { journal }).added, true);
  assert.equal(list().length, 1);
  assert.equal(list()[0].label, "rtk");
});

test("changes: forget drops only the change it names", () => {
  const entries = [
    { kind: "record", rule: "model-default", at: iso(AT) },
    { kind: "record", rule: "cold-resume", at: iso(AT) },
    {
      kind: "forget",
      rule: "model-default",
      ref: `model-default:all:${iso(AT)}`,
      at: iso(AT + DAY),
    },
  ];
  assert.deepEqual(
    changesFrom(entries).map((c) => c.rule),
    ["cold-resume"],
  );
});

/* Guard on and off are a change */

test("guard: on and off are written as a cold-resume change, once each", () => {
  const dir = tmp("guard-journal");
  const opts = { claudeSettings: path.join(dir, "settings.json"), dir: path.join(dir, "guard") };
  fs.writeFileSync(opts.claudeSettings, "{}");
  const journal = path.join(dir, "changes.jsonl");
  const cmd = '"/usr/local/bin/node" "/lib/node_modules/optimaizr/dist/cli.js" guard hook';

  assert.ok(applyGuard(cmd, opts).changed);
  assert.equal(applyGuard(cmd, opts).changed, false);
  // A reinstall from another path moves the command; guard was on all along.
  assert.ok(
    applyGuard('"/opt/node" "/opt/lib/node_modules/optimaizr/dist/cli.js" guard hook', opts)
      .changed,
  );
  let lines = readChanges(journal);
  assert.equal(lines.length, 1);
  assert.deepEqual(
    { kind: lines[0].kind, rule: lines[0].rule, source: lines[0].source, value: lines[0].value },
    { kind: "apply", rule: "cold-resume", source: "claude-code", value: "guard" },
  );

  assert.ok(undoGuard(opts).ok);
  lines = readChanges(journal);
  assert.equal(lines.length, 2);
  assert.equal(lines[1].kind, "undo");
  const [change] = changesFrom(lines);
  assert.equal(change.value, "guard");
  assert.ok(change.until, "off ends the change");
});

test("guard: a journal it can't write leaves the hooks in", () => {
  const dir = tmp("guard-journal-ro");
  const opts = {
    claudeSettings: path.join(dir, "settings.json"),
    dir: path.join(dir, "guard"),
    journal: path.join(dir, "changes.jsonl"),
  };
  fs.writeFileSync(opts.claudeSettings, "{}");
  fs.mkdirSync(opts.journal);
  const r = applyGuard(
    '"/usr/local/bin/node" "/lib/node_modules/optimaizr/dist/cli.js" guard hook',
    opts,
  );
  assert.ok(r.ok && r.changed);
  assert.ok(JSON.parse(fs.readFileSync(opts.claudeSettings, "utf8")).hooks.Stop);
});

/* What a case tells you to type */

test("case: a --since date reads back as you would type it", () => {
  assert.equal(sinceArg(new Date(2026, 9, 20).toISOString()), "2026-10-20");
  assert.equal(sinceArg(new Date(2026, 9, 20, 14, 5).toISOString()), "2026-10-20T14:05");
  const at = new Date(2026, 9, 20).toISOString();
  const change = { id: `since:all:${at}`, rule: "since", how: "by-hand", label: "rtk", at };
  const cases = buildCases({ findings: [], changes: [change], results: [], events: [] });
  const out = strip(renderCase(cases[0], cases));
  assert.match(out, /optimaizr results --since 2026-10-20 /);
  assert.match(out, /optimaizr cases forget rtk/);
});

test("case: its next steps fit 100 columns, a long reason wrapped under its command", () => {
  const cases = buildCases({
    findings: [
      { rule: "context-compaction", savings: { monthlyUsd: 12 } },
      { rule: "cold-resume", savings: { monthlyUsd: 9 } },
    ],
    changes: [],
    results: [],
    events: [],
  });
  for (const c of cases) {
    const out = strip(renderCase(c, cases));
    for (const line of out.split("\n")) assert.ok(line.length <= 100, `${line.length}: ${line}`);
  }
  const compact = strip(
    renderCase(
      cases.find((c) => c.rule === "context-compaction"),
      cases,
    ),
  );
  assert.match(
    compact,
    /sets the compaction point in Claude Code.s and\n {50}Codex.s settings, keeping the old value for undo\n/,
  );
});
