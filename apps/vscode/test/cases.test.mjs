import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { lib, sandbox, snapshot, transcript, view, writeTranscript } from "./helpers.mjs";

const home = sandbox("cases");
const { buildSnapshot, caseTally, cliLine, render, toLookAt, verdictText } = lib;
const SIDEBAR = { mode: "sidebar", open: [] };
const DAY = 86_400_000;

const section = (sections, id) => sections.find(([s]) => s === id)?.[1] ?? "";

const item = (over = {}) => ({
  name: "Opus -> Sonnet",
  since: "2026-11-20T10:00:00.000Z",
  verdict: "working",
  text: "18% less per prompt so far",
  state: "proven",
  handle: "model-default",
  measured: "$4.10 saved since, measured",
  ...over,
});

test("each change carries its case state and what was measured", () => {
  const s = snapshot({
    results: [
      item(),
      item({ name: "Compaction at 200K", state: "worse", verdict: "worse", measured: null }),
    ],
    cases: { waiting: 2, measuring: 0, proven: 1, toReview: 1 },
  });
  const out = section(render(view({ snapshot: s }), SIDEBAR), "results");
  assert.match(out, /chip case proven">Proven</);
  assert.match(out, /chip case worse">Costs more</);
  assert.match(out, /\$4\.10 saved since, measured/);
  assert.match(out, /2 waiting · 1 proven · 1 to look at/);
  // Something to decide opens the review, where undo is typed, never clicked.
  assert.match(
    out,
    /data-action="cases" data-on="true">Decide in a terminal: optimaizr cases review/,
  );
});

test("with nothing to decide the link opens the list", () => {
  const s = snapshot({
    results: [item()],
    cases: { waiting: 0, measuring: 1, proven: 1, toReview: 0 },
  });
  const out = section(render(view({ snapshot: s }), SIDEBAR), "results");
  assert.match(out, /data-on="false">Each one in a terminal: optimaizr cases</);
  assert.doesNotMatch(out, /to look at/);
});

test("a snapshot cached by 0.1.3 still renders, without chips or a tally", () => {
  const out = section(render(view(), SIDEBAR), "results");
  assert.match(out, /Opus → Sonnet/);
  assert.doesNotMatch(out, /chip case/);
  assert.doesNotMatch(out, /data-action="cases"/);
});

test("the tally reads like the profile's Cases line", () => {
  assert.equal(
    caseTally({ waiting: 2, measuring: 1, proven: 0, toReview: 0 }),
    "2 waiting · 1 measuring",
  );
  assert.equal(caseTally({ waiting: 0, measuring: 0, proven: 0, toReview: 0 }), null);
});

test("one verdict is said in full, several by name", () => {
  const one = verdictText([
    { name: "Compaction at 200K", state: "proven", text: "12% less per prompt so far" },
  ]);
  assert.equal(one, 'New verdict on "Compaction at 200K": proven. 12% less per prompt so far.');
  const many = verdictText([
    { name: "A", state: "proven", text: "x" },
    { name: "B", state: "worse", text: "y" },
    { name: "C", state: "no-change", text: "z" },
    { name: "D", state: "unclear", text: "w" },
  ]);
  assert.equal(
    many,
    '4 new verdicts on your changes: "A" proven, "B" costs more, "C" no clear effect, and 1 more.',
  );
  assert.doesNotMatch(one + many, /\u2014/);
});

test("only no effect, not clear and worse ask for a decision", () => {
  const v = (state) => ({ name: "x", state, text: "" });
  assert.deepEqual(
    ["proven", "kept", "no-change", "unclear", "worse", "measuring"].map((s) => toLookAt(v(s))),
    [false, false, true, true, true, false],
  );
});

test("the terminal line uses the name off PATH and quotes a path the user set", () => {
  assert.equal(cliLine("/usr/local/bin/optimaizr", "", "cases review"), "optimaizr cases review");
  assert.equal(
    cliLine("/opt/my tools/optimaizr", "/opt/my tools/optimaizr", "cases", false),
    "'/opt/my tools/optimaizr' cases",
  );
  assert.equal(
    cliLine("/opt/it's/optimaizr", "/opt/it's/optimaizr", "cases", false),
    "'/opt/it'\\''s/optimaizr' cases",
  );
  assert.equal(
    cliLine("C:\\Tools\\optimaizr.cmd", "C:\\Tools\\optimaizr.cmd", "cases", true),
    '& "C:\\Tools\\optimaizr.cmd" cases',
  );
});

test("the snapshot lists a change made by hand as a case, and tells no verdict before one settles", async () => {
  const now = Date.now();
  const cwd = "/work/app";
  const script = [];
  for (let i = 0; i < 6; i++) script.push({ prompt: `step ${i}` }, { read: 40_000, write: 2_000 });
  writeTranscript(
    path.join(home, ".claude", "projects"),
    cwd,
    "s1",
    transcript("s1", cwd, script, now - 3 * DAY),
  );
  const at = new Date(now - 2 * DAY).toISOString();
  fs.writeFileSync(
    path.join(process.env.OPTIMAIZR_DIR, "changes.jsonl"),
    JSON.stringify({ kind: "record", rule: "model-default", at }) + "\n",
  );

  const s = await buildSnapshot({ days: 30, now });
  const change = s.results.find((r) => r.since === at);
  assert.ok(change, "the change is listed");
  assert.equal(change.handle, "model-default");
  assert.ok(["measuring", "no-baseline"].includes(change.state), change.state);
  assert.ok(s.cases);
  assert.deepEqual(s.landed, []);
  // Nothing settled, so cases.jsonl holds no verdict line for any surface to skip.
  const file = path.join(process.env.OPTIMAIZR_DIR, "cases.jsonl");
  const lines = fs.existsSync(file)
    ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean)
    : [];
  assert.equal(lines.filter((l) => JSON.parse(l).kind === "verdict").length, 0);
});
