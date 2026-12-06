import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  analyze,
  buildProfile,
  ingestClaudeCode,
  measureResults,
  recoverableMonthly,
  recoverableWindow,
  renderProfile,
  setDecisionStore,
  summarize,
  toRecommendations,
} from "@optimaizr/core";
import "@optimaizr/local";

const execFileAsync = promisify(execFile);

/**
 * `profile` is a composition of numbers other commands already report. The
 * invariants under test are that it agrees with them, that it degrades cleanly
 * when there is nothing to say, and that looking at it changes nothing.
 */

/* ------------------------------------------------------------------ *
 * Fixtures
 * ------------------------------------------------------------------ */

const call = ({ id, ts, session, usage, content }) => ({
  type: "assistant",
  timestamp: ts,
  sessionId: session,
  cwd: "/Users/someone/project",
  message: { id, model: "claude-sonnet-5", stop_reason: "end_turn", usage, content },
});

const bash = (i) => [
  { type: "tool_use", id: `t${i}`, name: "Bash", input: { command: `echo ${i}` } },
];

const day = (i) => `2026-09-${String((i % 28) + 1).padStart(2, "0")}`;

/** Mostly small calls, plus a top decile carrying a whole session's context. */
function oversizedRecords() {
  const records = [];
  for (let i = 0; i < 40; i++) {
    records.push(
      call({
        id: `small${i}`,
        ts: `${day(i)}T10:00:00.000Z`,
        session: "s-small",
        usage: {
          input_tokens: 10,
          output_tokens: 100,
          cache_read_input_tokens: 5_000,
          cache_creation_input_tokens: 500,
        },
        content: bash(i),
      }),
    );
  }
  for (let i = 0; i < 10; i++) {
    records.push(
      call({
        id: `big${i}`,
        ts: `${day(i)}T11:00:00.000Z`,
        session: "s-big",
        usage: {
          input_tokens: 20,
          output_tokens: 120,
          cache_read_input_tokens: 400_000,
          cache_creation_input_tokens: 2_000,
        },
        content: bash(i),
      }),
    );
  }
  return records;
}

/** A handful of ordinary, uniform calls: nothing for any detector to find. */
function quietRecords() {
  return [0, 1, 2].map((i) =>
    call({
      id: `q${i}`,
      ts: `${day(i)}T10:00:00.000Z`,
      session: "s-q",
      usage: { input_tokens: 800, output_tokens: 300 },
      content: [{ type: "text", text: "Here is a thoughtful answer." }],
    }),
  );
}

/** Lay records out where the transcript reader looks: <root>/<project>/<session>.jsonl */
function writeProjects(root, records) {
  const dir = path.join(root, "-Users-someone-project");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "session.jsonl"),
    records.map((r) => JSON.stringify(r)).join("\n") + "\n",
  );
  return root;
}

async function profileOf(records) {
  const root = writeProjects(fs.mkdtempSync(path.join(os.tmpdir(), "optimaizr-prof-")), records);
  const data = await ingestClaudeCode({ root });
  const summary = summarize(data);
  const { findings } = analyze(data);
  return { data, summary, findings, profile: buildProfile(data, summary, findings) };
}

/* ------------------------------------------------------------------ *
 * buildProfile
 * ------------------------------------------------------------------ */

test("profile figures are the engine's figures, not new ones", async () => {
  const { data, summary, findings, profile } = await profileOf(oversizedRecords());

  assert.equal(profile.calls, summary.calls);
  assert.equal(profile.spendUsd, summary.totalCost);
  assert.equal(profile.tokens.total, summary.totalTokens);
  assert.equal(profile.savingsMonthlyUsd, recoverableMonthly(findings));
  assert.equal(profile.wasteWindowUsd, recoverableWindow(findings));

  // Levers ("up to") are listed on their own, never as opportunities.
  const recs = toRecommendations(findings, data.events.length).filter((r) => r.tier !== "test");
  assert.ok(recs.length > 0, "fixture should produce at least one recommendation");
  assert.deepEqual(
    profile.opportunities.map((r) => r.id),
    recs.slice(0, 3).map((r) => r.id),
  );
  assert.equal(profile.bottleneck?.id, recs[0].id);
  // The screen leads with the biggest win of any tier, and the next step follows it.
  // These are Claude Code calls, so the step is apply's, not an SDK simulation.
  const lead = profile.biggestWin?.recommendation ?? recs[0];
  assert.equal(profile.nextCommand, `optimaizr apply ${lead.id}`);
});

test("flagged calls are the union of what clear-waste findings counted", async () => {
  const { data, findings, profile } = await profileOf(oversizedRecords());
  const recoverable = findings.filter((f) => !f.advisory && f.tier === "fix");
  const union = data.events.filter((e) => recoverable.some((f) => f.affects(e)));

  assert.equal(profile.flaggedCalls, union.length);
  assert.ok(profile.flaggedCalls > 0);
  assert.ok(profile.flaggedCalls <= profile.calls);
  assert.equal(profile.flaggedShare, union.length / profile.calls);
});

test("with nothing recoverable, the profile says so and points at why", async () => {
  const { profile } = await profileOf(quietRecords());

  assert.equal(profile.bottleneck, null);
  assert.equal(profile.opportunities.length, 0);
  assert.equal(profile.flaggedCalls, 0);
  assert.equal(profile.nextCommand, "optimaizr why");

  const text = renderProfile(profile);
  assert.match(text, /No clear waste and no levers worth testing were found/);
  assert.match(text, /optimaizr why/);
  assert.doesNotMatch(text, /Biggest win/);
});

test("building a profile never writes a decision", async () => {
  let saves = 0;
  setDecisionStore({ load: () => ({}), save: () => saves++ });
  try {
    const { profile } = await profileOf(oversizedRecords());
    renderProfile(profile);
  } finally {
    setDecisionStore({ load: () => ({}), save: () => {} });
  }
  assert.equal(saves, 0);
});

test("the rendered profile answers usage, waste and what next", async () => {
  const { profile } = await profileOf(oversizedRecords());
  const text = renderProfile(profile);

  for (const heading of [
    "Biggest win",
    "What happened",
    "Why it matters",
    "What to do",
    "Where it goes",
    "item by item",
    "Next step",
  ]) {
    assert.ok(text.includes(heading), `missing section: ${heading}`);
  }
  // Everything together leads when it is worth a line, else each tier on its own.
  assert.ok(text.includes(profile.allIn?.share >= 0.05 ? "comes from" : "Savings found"));
  assert.ok(text.includes(profile.nextCommand));
});

/* ------------------------------------------------------------------ *
 * Applied changes
 * ------------------------------------------------------------------ */

const change = (rule, extra = {}) => ({
  id: `${rule}:all:2026-09-29T00:00:00.000Z`,
  rule,
  how: "by-hand",
  at: "2026-09-29T00:00:00.000Z",
  ...extra,
});

test("a change still in place drops out of the savings and the biggest win", async () => {
  const { data, summary, findings, profile } = await profileOf(oversizedRecords());
  const top = profile.opportunities[0].rule;
  const changes = [change(top)];
  const after = buildProfile(data, summary, findings, undefined, undefined, {
    changes,
    results: measureResults(data, changes).results,
  });

  assert.deepEqual(after.appliedRules, [top]);
  assert.ok(!after.opportunities.some((r) => r.rule === top));
  assert.notEqual(after.biggestWin?.recommendation.rule, top);
  assert.equal(after.savingsMonthlyUsd, recoverableMonthly(findings.filter((f) => f.rule !== top)));
  assert.equal(after.firstLook, null);

  const text = renderProfile(after);
  assert.match(text, /Applied/);
  assert.match(text, /optimaizr results/);
  assert.ok(text.indexOf("Applied") < text.indexOf("Next step"));
});

test("an undone change, or one for another project, still leaves the finding", async () => {
  const { data, summary, findings, profile } = await profileOf(oversizedRecords());
  const top = profile.opportunities[0].rule;
  for (const c of [
    change(top, { until: "2026-09-30T00:00:00.000Z" }),
    change(top, { project: "/Users/someone/elsewhere" }),
  ]) {
    const p = buildProfile(data, summary, findings, undefined, undefined, {
      changes: [c],
      results: [],
    });
    assert.deepEqual(p.appliedRules, []);
    assert.equal(p.opportunities[0].rule, top);
  }
});

test("before anything is applied, the profile opens with one fact and one command", async () => {
  const { profile } = await profileOf(oversizedRecords());
  assert.ok(profile.firstLook, "expected a first look");
  assert.match(profile.firstLook.fact, /re-reading the conversation/);
  assert.match(profile.firstLook.command, /^optimaizr /);

  const text = renderProfile(profile);
  assert.match(text, /Start here:/);
  assert.doesNotMatch(text, /Applied/);
});

/* ------------------------------------------------------------------ *
 * The built CLI
 * ------------------------------------------------------------------ */

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const HAS_CLI = fs.existsSync(CLI);
const skip = HAS_CLI ? false : "dist/cli.js is not built";

function fixtureHome(records) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "optimaizr-prof-cli-"));
  if (records) writeProjects(path.join(home, ".claude", "projects"), records);
  return {
    HOME: home,
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    OPTIMAIZR_DIR: path.join(home, ".optimaizr"),
  };
}

async function runCli(argv, env) {
  try {
    const { stdout } = await execFileAsync(process.execPath, [CLI, ...argv], {
      env: { ...process.env, ...env, NO_COLOR: "1" },
      cwd: env.HOME,
    });
    return { code: 0, stdout };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? "" };
  }
}

test("profile prints the snapshot and writes nothing", { skip }, async () => {
  const env = fixtureHome(oversizedRecords());
  const { code, stdout } = await runCli(["profile"], env);

  assert.equal(code, 0);
  assert.match(stdout, /optimAIzr \| profile/);
  assert.match(stdout, /Biggest win/);
  assert.match(stdout, /optimaizr apply [a-z-]+/);
  assert.equal(fs.existsSync(env.OPTIMAIZR_DIR), false, "profile must not create state");
});

test("profile --json is machine-readable and matches the text", { skip }, async () => {
  const env = fixtureHome(oversizedRecords());
  const { code, stdout } = await runCli(["profile", "--json"], env);
  assert.equal(code, 0);

  const p = JSON.parse(stdout);
  assert.equal(p.calls, 50);
  assert.ok(p.savingsMonthlyUsd > 0);
  assert.equal(
    p.nextCommand,
    `optimaizr apply ${(p.biggestWin?.recommendation ?? p.bottleneck).id}`,
  );
  assert.deepEqual(p.errors, []);
});

test("profile with no usage data explains how to get some", { skip }, async () => {
  const env = fixtureHome(null);
  const { code, stdout } = await runCli(["profile"], env);

  assert.equal(code, 0);
  assert.match(stdout, /nothing to analyse yet/);
  assert.match(stdout, /optimaizr import/);
});

test("help keeps the older views under help all", { skip }, async () => {
  const short = (await runCli(["--help"], fixtureHome(null))).stdout;
  assert.match(short, /optimaizr live/);
  assert.doesNotMatch(short, /optimaizr scan/);
  assert.match(short, /optimaizr help all/);

  const all = (await runCli(["help", "all"], fixtureHome(null))).stdout;
  assert.match(all, /optimaizr profile/);
  assert.match(all, /optimaizr scan/);
  assert.match(all, /optimaizr verify/);
});

test("a command's --help shows its own flags", { skip }, async () => {
  const { code, stdout } = await runCli(["live", "--help"], fixtureHome(null));
  assert.equal(code, 0);
  assert.match(stdout, /--backfill N/);
  assert.match(stdout, /--days N/);

  // An alias finds the same page; a command that reads no usage skips --days.
  assert.match((await runCli(["help", "watch"], fixtureHome(null))).stdout, /--backfill N/);
  assert.doesNotMatch((await runCli(["privacy", "--help"], fixtureHome(null))).stdout, /--days/);
});

test("profile says where the cases stand, and --json carries the tally", { skip }, async () => {
  const env = fixtureHome(oversizedRecords());
  fs.mkdirSync(env.OPTIMAIZR_DIR, { recursive: true });
  const at = new Date(Date.now() - 2 * 86_400_000).toISOString();
  fs.writeFileSync(
    path.join(env.OPTIMAIZR_DIR, "changes.jsonl"),
    JSON.stringify({ kind: "record", rule: "model-default", at }) + "\n",
  );
  const { code, stdout } = await runCli(["profile"], env);
  assert.equal(code, 0, stdout);
  assert.match(stdout, /Cases: (\d+ waiting · )?1 measuring {3}optimaizr cases/);

  const p = JSON.parse((await runCli(["profile", "--json"], env)).stdout);
  assert.equal(p.cases.measuring, 1);
  assert.equal(p.cases.proven, 0);
  // A profile only reads cases; deciding is for `optimaizr cases`.
  assert.equal(fs.existsSync(path.join(env.OPTIMAIZR_DIR, "cases.jsonl")), false);
});

test("profile with no cases has no Cases line", { skip }, async () => {
  const { stdout } = await runCli(["profile"], fixtureHome(quietRecords()));
  assert.doesNotMatch(stdout, /Cases:/);
});
