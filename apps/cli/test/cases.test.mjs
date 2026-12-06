import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildCases,
  CASE_MIN_USD,
  caseHandle,
  findCase,
  measureChange,
  NOT_NOW_DAYS,
  newlyFound,
  newVerdicts,
  renderCase,
  renderCases,
  tallyCases,
  tallyText,
  undoCommand,
} from "@optimaizr/core";
import { readCaseEvents, recordCaseEvent, syncCases } from "@optimaizr/local";

const DAY = 86_400_000;
const AT = Date.UTC(2026, 9, 1, 0, 0);
const NOW = AT + 20 * DAY;
const iso = (t) => new Date(t).toISOString();
const strip = (s) => s.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `optimaizr-${name}-`));

const finding = (rule, monthlyUsd, over = {}) => ({ rule, savings: { monthlyUsd }, ...over });

const change = (rule, over = {}) => ({
  id: `${rule}:all:${iso(AT)}`,
  rule,
  how: "optimaizr",
  at: iso(AT),
  ...over,
});

/** A reading with just what cases look at: the change and its verdict. */
const reading = (c, verdict, over = {}) => ({ change: c, verdict, ...over });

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
          project: "/w",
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

/* Building cases */

test("cases: a finding waits with its plan, best one per rule, advisory and unknown rules left out", () => {
  const cases = buildCases({
    findings: [
      finding("model-default", 2.73),
      finding("model-default", 1.1),
      finding("cold-resume", 2.28),
      finding("context-compaction", 9, { advisory: true }),
      finding("not-a-rule", 50),
    ],
    changes: [],
    results: [],
    events: [],
    now: NOW,
  });
  assert.deepEqual(
    cases.map((c) => [c.rule, c.state, c.estimatedMonthlyUsd]),
    [
      ["model-default", "waiting", 2.73],
      ["cold-resume", "waiting", 2.28],
    ],
  );
  assert.equal(cases[0].plan.difficulty, "a setting");
  assert.match(cases[0].plan.success, /Cost per prompt down 10% or more against every baseline/);
  assert.equal(cases[1].plan.difficulty, "one command");
});

test("cases: a made change is measured, with no projection next to it", () => {
  const c = change("model-default", { how: "by-hand" });
  const cases = buildCases({
    findings: [finding("model-default", 2.73)],
    changes: [c],
    results: [reading(c, "too-early")],
    events: [],
    now: NOW,
  });
  // The finding for a lever already changed is that change's case, not a second one.
  assert.equal(cases.length, 1);
  assert.equal(cases[0].state, "measuring");
  assert.equal(cases[0].estimatedMonthlyUsd, null);
});

test("cases: each verdict is a state, keep and undo win over it", () => {
  const states = ["working", "no-change", "unclear", "worse", "no-baseline", "too-early"].map(
    (verdict) => {
      const c = change("model-default", { id: verdict });
      return buildCases({
        findings: [],
        changes: [c],
        results: [reading(c, verdict)],
        events: [],
      })[0].state;
    },
  );
  assert.deepEqual(states, ["proven", "no-change", "unclear", "worse", "no-baseline", "measuring"]);

  const c = change("model-default");
  const kept = buildCases({
    findings: [],
    changes: [c],
    results: [reading(c, "worse")],
    events: [{ kind: "keep", ref: c.id, at: iso(NOW) }],
  });
  assert.equal(kept[0].state, "kept");
  assert.equal(kept[0].keptAt, iso(NOW));

  const undone = { ...c, until: iso(AT + 5 * DAY) };
  const back = buildCases({
    findings: [finding("model-default", 2)],
    changes: [undone],
    results: [reading(undone, "worse")],
    events: [],
  });
  // Undone, the finding is open again.
  assert.deepEqual(
    back.map((x) => x.state),
    ["undone", "waiting"],
  );
});

test("cases: dismissed until reopened, and not-now comes back by itself", () => {
  const input = (events, now = NOW) =>
    buildCases({
      findings: [finding("cold-resume", 2.28)],
      changes: [],
      results: [],
      events,
      now,
    })[0];
  const at = iso(NOW - DAY);
  const d = input([{ kind: "dismiss", rule: "cold-resume", reason: "trade-off", at }]);
  assert.equal(d.state, "dismissed");
  assert.deepEqual(d.dismissed, { reason: "trade-off", at });
  const r = input([
    { kind: "dismiss", rule: "cold-resume", reason: "trade-off", at },
    { kind: "reopen", rule: "cold-resume", at: iso(NOW) },
  ]);
  assert.equal(r.state, "waiting");
  const later = [{ kind: "dismiss", rule: "cold-resume", reason: "not-now", at: iso(NOW) }];
  assert.equal(input(later, NOW + (NOT_NOW_DAYS - 1) * DAY).state, "dismissed");
  assert.equal(input(later, NOW + NOT_NOW_DAYS * DAY).state, "waiting");
  // Only not-now runs out.
  const small = [{ kind: "dismiss", rule: "cold-resume", reason: "too-small", at: iso(NOW) }];
  assert.equal(input(small, NOW + 90 * DAY).state, "dismissed");
});

test("cases: found by id, label, rule (newest in place) or a unique start of an id", () => {
  const old = change("model-default", {
    id: "model-default:all:a",
    at: iso(AT),
    until: iso(AT + DAY),
  });
  const now = change("model-default", { id: "model-default:all:b", at: iso(AT + 2 * DAY) });
  const rtk = change("since", { id: "since:all:x", label: "rtk", how: "by-hand" });
  const cases = buildCases({
    findings: [],
    changes: [old, now, rtk],
    results: [],
    events: [],
  });
  assert.equal(findCase(cases, "since:all:x").change.label, "rtk");
  assert.equal(findCase(cases, "rtk").id, "since:all:x");
  assert.equal(findCase(cases, "model-default").id, "model-default:all:b");
  assert.equal(findCase(cases, "since:a").id, "since:all:x");
  assert.equal(findCase(cases, "model-default:all:"), null, "a start two ids share finds neither");
  assert.equal(findCase(cases, "nope"), null);
  // What to type: the rule for the newest, the id for an older one, the label for a date.
  assert.equal(caseHandle(cases[1], cases), "model-default");
  assert.equal(caseHandle(cases[0], cases), "model-default:all:a");
  assert.equal(caseHandle(cases[2], cases), "rtk");
});

test("cases: the tally folds small waiting ones and counts kept as proven", () => {
  const a = change("model-default", { id: "a" });
  const b = change("cold-resume", { id: "b" });
  const c = change("heavy-start", { id: "c" });
  const cases = buildCases({
    findings: [finding("reasoning-effort", 3), finding("error-loops", 0.1)],
    changes: [a, b, c],
    results: [reading(a, "working"), reading(b, "worse"), reading(c, "too-early")],
    events: [{ kind: "keep", ref: "a", at: iso(NOW) }],
  });
  const t = tallyCases(cases, CASE_MIN_USD);
  assert.deepEqual(t, { waiting: 1, measuring: 1, proven: 1, toReview: 1 });
  assert.equal(tallyText(t), "1 waiting · 1 measuring · 1 proven · 1 to look at");
  assert.equal(tallyText({ waiting: 0, measuring: 0, proven: 0, toReview: 0 }), null);
});

test("cases: a verdict is new once it settles, and again only when it moves", () => {
  const c = change("model-default");
  const of = (verdict) =>
    buildCases({ findings: [], changes: [c], results: [reading(c, verdict)], events: [] });
  assert.equal(newVerdicts(of("too-early"), []).length, 0, "not settled");
  assert.equal(newVerdicts(of("no-baseline"), []).length, 0, "nothing to compare is no verdict");
  assert.equal(newVerdicts(of("working"), []).length, 1);
  const seen = [{ kind: "verdict", ref: c.id, verdict: "working", at: iso(NOW) }];
  assert.equal(newVerdicts(of("working"), seen).length, 0);
  assert.equal(newVerdicts(of("worse"), seen).length, 1);
  const undone = { ...c, until: iso(NOW) };
  const gone = buildCases({
    findings: [],
    changes: [undone],
    results: [reading(undone, "worse")],
    events: [],
  });
  assert.equal(newVerdicts(gone, []).length, 0);
});

test("cases: a finding is noted once, in cents", () => {
  const cases = buildCases({
    findings: [finding("cold-resume", 2.2849)],
    changes: [],
    results: [],
    events: [],
  });
  assert.deepEqual(newlyFound(cases, []), [{ rule: "cold-resume", usd: 2.28 }]);
  assert.deepEqual(
    newlyFound(cases, [{ kind: "found", rule: "cold-resume", usd: 2.28, at: iso(NOW) }]),
    [],
  );
});

/* The journal */

test("cases.jsonl: lines that are not a case event are skipped, and sync tells each verdict once", () => {
  const file = path.join(tmp("cases-journal"), "cases.jsonl");
  recordCaseEvent({ kind: "found", rule: "cold-resume", usd: 2.28, at: iso(NOW) }, file);
  fs.appendFileSync(
    file,
    [
      "not json",
      JSON.stringify({ kind: "dismiss", rule: "cold-resume", reason: "bored", at: iso(NOW) }),
      JSON.stringify({ kind: "keep", ref: "x", at: "yesterday" }),
      JSON.stringify({ kind: "verdict", ref: "x" }),
      "",
    ].join("\n"),
  );
  assert.deepEqual(readCaseEvents(file), [
    { kind: "found", rule: "cold-resume", usd: 2.28, at: iso(NOW) },
  ]);

  const c = change("model-default");
  const cases = buildCases({
    findings: [finding("cold-resume", 2.28), finding("reasoning-effort", 1.5)],
    changes: [c],
    results: [reading(c, "working")],
    events: readCaseEvents(file),
  });
  const quiet = syncCases(cases, readCaseEvents(file), { file, now: new Date(NOW) });
  assert.deepEqual(quiet, [], "without verdicts, only findings are noted");
  const landed = syncCases(cases, readCaseEvents(file), {
    file,
    verdicts: true,
    now: new Date(NOW),
  });
  assert.deepEqual(
    landed.map((x) => x.id),
    [c.id],
  );
  assert.deepEqual(syncCases(cases, readCaseEvents(file), { file, verdicts: true }), []);
  const kinds = readCaseEvents(file).map((e) => `${e.kind}:${e.rule ?? e.ref}`);
  assert.deepEqual(kinds, ["found:cold-resume", "found:reasoning-effort", `verdict:${c.id}`]);
  // Numbers and names only.
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /\/w|prompt|claude-opus/);
});

test("cases.jsonl: a write that fails leaves the verdict for next time", () => {
  const c = change("model-default");
  const cases = buildCases({
    findings: [],
    changes: [c],
    results: [reading(c, "working")],
    events: [],
  });
  const dir = tmp("cases-ro");
  const file = path.join(dir, "cases.jsonl");
  fs.mkdirSync(file);
  assert.deepEqual(syncCases(cases, [], { file, verdicts: true }), []);
});

/* What it says */

test("cases: the list splits measured from projected and says which is which", () => {
  const made = change("context-compaction", { value: "200000", source: "claude-code" });
  const events = [...usage(-14, 0, 30, 1), ...usage(0, 14, 30, 0.6)];
  const r = measureChange({ events }, made, { now: AT + 14 * DAY });
  assert.equal(r.verdict, "working");
  const cases = buildCases({
    findings: [
      finding("model-default", 2.73),
      finding("cold-resume", 2.28),
      finding("error-loops", 0.1),
      finding("heavy-start", 0.2),
    ],
    changes: [made],
    results: [r],
    events: [],
  });
  const out = strip(renderCases(cases, { landed: [cases[0]] }));
  assert.match(out, /1 proven/);
  assert.match(out, /New verdict Compact earlier/);
  assert.match(out, /Proven\n/);
  assert.match(out, /\$\d+\.\d\d saved since, measured/);
  assert.match(out, /Waiting projected from this window, not a result/);
  assert.match(out, /model-default .* \$2\.73\/mo {2}a setting/);
  assert.match(out, /\+2 smaller, under \$0\.25\/mo each/);
  assert.match(
    out,
    /Estimates are projections\. Measured numbers are your own usage since the change\./,
  );
  assert.doesNotMatch(out, /—/);
  for (const line of out.split("\n")) assert.ok(line.length <= 100, line);
});

test("cases: hidden ones are counted, and shown with --all", () => {
  const undone = change("model-default", { until: iso(AT + DAY) });
  const cases = buildCases({
    findings: [finding("cold-resume", 2.28), finding("model-default", 1)],
    changes: [undone],
    results: [],
    events: [{ kind: "dismiss", rule: "cold-resume", reason: "trade-off", at: iso(NOW) }],
    now: NOW,
  });
  const out = strip(renderCases(cases));
  assert.match(out, /1 dismissed, 1 undone: optimaizr cases --all/);
  const all = strip(renderCases(cases, { all: true }));
  assert.match(all, /Undone\n/);
  assert.match(all, /Dismissed\n {4}cold-resume +trade-off, /);
  assert.match(all, /Bring one back: optimaizr cases reopen <rule>/);
});

test("cases: empty, it says how to measure a change made outside optimAIzr", () => {
  const out = strip(renderCases([]));
  assert.match(out, /nothing found to change in this window/);
  assert.match(out, /optimaizr results --since <date> --label <name>/);
});

test("case: a waiting one shows its plan and the three ways forward", () => {
  const cases = buildCases({
    findings: [finding("cold-resume", 2.28)],
    changes: [],
    results: [],
    events: [],
  });
  const out = strip(renderCase(cases[0], cases));
  assert.match(out, /Difficulty +one command/);
  assert.match(out, /Trade-off +Guard holds a message/);
  assert.match(out, /Success +Fewer expired-cache returns a day/);
  assert.match(out, /Estimated +\$2\.28\/mo, projected from this window's finding/);
  assert.match(out, /optimaizr cases approve cold-resume +turns guard on/);
  assert.match(out, /optimaizr cases done cold-resume/);
  assert.match(out, /optimaizr cases dismiss cold-resume --reason <why>/);
});

test("case: one made by hand can be forgotten, one optimAIzr made is undone", () => {
  const hand = change("model-default", { how: "by-hand" });
  const made = change("context-compaction", { value: "200000", source: "claude-code" });
  const guard = change("cold-resume", { value: "guard" });
  const cases = buildCases({ findings: [], changes: [hand, made, guard], results: [], events: [] });
  const [h, m, g] = cases.map((c) => strip(renderCase(c, cases)));
  assert.match(h, /optimaizr cases forget model-default/);
  assert.match(h, /optimaizr undo model-default/);
  assert.doesNotMatch(m, /cases forget/);
  assert.match(m, /optimaizr undo context-compaction +put it back/);
  assert.match(g, /optimaizr guard off/);
  // Measuring: nothing to keep yet.
  assert.doesNotMatch(h, /cases keep/);
  assert.equal(undoCommand(guard), "optimaizr guard off");
  assert.equal(undoCommand(made), "optimaizr undo context-compaction");
});

/* The command */

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");

/** The CLI in a home of its own, with `files` written into ~/.optimaizr first. */
function cli(home, ...argv) {
  const env = {
    ...process.env,
    HOME: home,
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    CODEX_HOME: path.join(home, ".codex"),
    OPTIMAIZR_DIR: path.join(home, ".optimaizr"),
    OPTIMAIZR_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
  };
  delete env.CI;
  const r = spawnSync(process.execPath, [CLI, ...argv], { env, cwd: home, encoding: "utf8" });
  return { code: r.status, out: strip(r.stdout) };
}

function home(changes = []) {
  const dir = tmp("cases-cli");
  fs.mkdirSync(path.join(dir, ".optimaizr"), { recursive: true });
  if (changes.length) {
    fs.writeFileSync(
      path.join(dir, ".optimaizr", "changes.jsonl"),
      changes.map((c) => JSON.stringify(c)).join("\n") + "\n",
    );
  }
  return dir;
}

const lines = (dir, file) => {
  try {
    return fs
      .readFileSync(path.join(dir, ".optimaizr", file), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};

const skip = { skip: !fs.existsSync(CLI) };

test("cases: an empty home has none, and --json says so in its schema", skip, () => {
  const dir = home();
  const r = cli(dir, "cases");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /No cases yet/);
  const json = JSON.parse(cli(dir, "cases", "--json").out);
  assert.equal(json.schema, "optimaizr.cases/1");
  assert.deepEqual(json.cases, []);
  assert.deepEqual(json.tally, { waiting: 0, measuring: 0, proven: 0, toReview: 0 });
});

test("cases: a change recorded by hand is listed, kept, then forgotten", skip, () => {
  const at = iso(Date.now() - 3 * DAY);
  const dir = home([{ kind: "record", rule: "model-default", at }]);
  const list = cli(dir, "cases");
  assert.match(list.out, /Nothing to compare with|Measuring/);
  const one = JSON.parse(cli(dir, "case", "model-default", "--json").out);
  assert.equal(one.handle, "model-default");
  assert.equal(one.change.how, "by-hand");
  assert.equal(one.estimatedMonthlyUsd, null);

  assert.match(cli(dir, "cases", "keep", "model-default").out, /Kept/);
  assert.equal(lines(dir, "cases.jsonl").at(-1).kind, "keep");

  const gone = cli(dir, "cases", "forget", "model-default");
  assert.equal(gone.code, 0, gone.out);
  assert.match(gone.out, /Forgot/);
  assert.equal(lines(dir, "changes.jsonl").at(-1).kind, "forget");
  assert.match(cli(dir, "cases").out, /No cases yet/);
});

test("cases: forget will not drop a change optimAIzr still has in place", skip, () => {
  const at = iso(Date.now() - 3 * DAY);
  const dir = home([
    { kind: "apply", rule: "context-compaction", source: "claude-code", value: "200000", at },
  ]);
  const r = cli(dir, "cases", "forget", "context-compaction");
  assert.equal(r.code, 1);
  assert.match(r.out, /Undo it first: optimaizr undo context-compaction/);
  assert.equal(lines(dir, "changes.jsonl").length, 1);
});

test("cases dismiss: takes one of four reasons and says how to bring it back", skip, () => {
  const dir = home();
  const bad = cli(dir, "cases", "dismiss", "cold-resume", "--reason", "meh");
  assert.equal(bad.code, 1);
  assert.match(bad.out, /--reason takes one of: too-small, trade-off, done-already, not-now/);
  assert.equal(lines(dir, "cases.jsonl").length, 0);
  const ok = cli(dir, "cases", "dismiss", "guard", "--reason", "not-now");
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /Dismissed cold-resume \(not-now\)\. It comes back in 14 days\./);
  assert.match(ok.out, /optimaizr cases reopen cold-resume/);
  assert.match(cli(dir, "cases", "reopen", "cold-resume").out, /Reopened cold-resume/);
  assert.deepEqual(
    lines(dir, "cases.jsonl").map((e) => [e.kind, e.rule]),
    [
      ["dismiss", "cold-resume"],
      ["reopen", "cold-resume"],
    ],
  );
  assert.equal(cli(dir, "cases", "dismiss", "nope", "--reason", "too-small").code, 1);
});

test("cases: an unknown case or a missing argument exits 1", skip, () => {
  const dir = home();
  for (const argv of [
    ["cases", "nope"],
    ["cases", "approve"],
    ["cases", "approve", "since"],
    ["cases", "keep", "x"],
  ]) {
    assert.equal(cli(dir, ...argv).code, 1, argv.join(" "));
  }
});

test(
  "cases review: outside a terminal it prints the commands, and with nothing settled says so",
  skip,
  () => {
    const dir = home();
    const r = cli(dir, "cases", "review");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Nothing to decide: no verdict is waiting on you\./);
  },
);
