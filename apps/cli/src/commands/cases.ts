import readline from "node:readline";
import {
  approveText,
  blue,
  bold,
  type Case,
  CASES_SCHEMA,
  CASE_MIN_USD,
  caseHandle,
  caseName,
  casePlan,
  DISMISS_REASONS,
  type DismissReason,
  dim,
  findCase,
  findWaste,
  green,
  red,
  renderCase,
  renderCases,
  SINCE_RULE,
  tallyCases,
  undoCommand,
  verdictLine,
  wrap,
} from "@optimaizr/core";
import { currentCases, forgetChange, recordCaseEvent, syncCases } from "@optimaizr/local";
import type { Args } from "../args.js";
import { load } from "../data.js";
import { cmdApply } from "./apply.js";
import { guardOff, guardOn } from "./guard.js";
import { cmdUndo } from "./live.js";

/**
 * `optimaizr cases`: each change from finding to verdict. Waiting ones come
 * with a plan, made ones with how they are measuring. Nothing here changes a
 * setting unless you say so: `approve` runs the same change `apply` does.
 */
export async function cmdCases(args: Args): Promise<void> {
  const [sub, ref] = args.positional;
  switch (sub) {
    case "approve":
      return approve(args, ref);
    case "done":
      return ref
        ? cmdApply({ ...args, positional: [ref], flags: { ...args.flags, done: true } })
        : usage("done <rule>");
    case "dismiss":
      return dismiss(args, ref);
    case "reopen":
      return reopen(ref);
    case "keep":
    case "forget":
      return mark(args, sub, ref);
    case "review":
      return review(args);
    default:
      return show(args, sub);
  }
}

function usage(what: string): void {
  console.log("");
  console.log(`  ${red("usage:")} optimaizr cases ${what}`);
  console.log("");
  process.exitCode = 1;
}

async function casesNow(args: Args): Promise<Case[]> {
  const data = await load(args);
  const { cases, events } = currentCases(data, findWaste(data));
  syncCases(cases, events);
  return cases;
}

async function show(args: Args, ref: string | undefined): Promise<void> {
  const data = await load(args);
  const { cases, events } = currentCases(data, findWaste(data));
  if (ref) {
    syncCases(cases, events);
    const c = findCase(cases, ref);
    if (!c) return notFound(ref);
    if (args.flags.json) return console.log(JSON.stringify(caseJson(c, cases), null, 2));
    return console.log(renderCase(c, cases));
  }
  if (args.flags.json) {
    syncCases(cases, events);
    console.log(
      JSON.stringify(
        {
          schema: CASES_SCHEMA,
          generatedAt: new Date().toISOString(),
          tally: tallyCases(cases, CASE_MIN_USD),
          cases: cases.map((c) => caseJson(c, cases)),
        },
        null,
        2,
      ),
    );
    return;
  }
  const landed = syncCases(cases, events, { verdicts: true });
  console.log(renderCases(cases, { all: Boolean(args.flags.all), landed }));
}

/** A case for --json: the change and the reading's numbers, not every row. */
function caseJson(c: Case, all: readonly Case[]) {
  const r = c.result;
  return {
    id: c.id,
    handle: caseHandle(c, all),
    rule: c.rule,
    name: caseName(c),
    state: c.state,
    plan: c.plan,
    estimatedMonthlyUsd: c.estimatedMonthlyUsd,
    ...(c.foundAt ? { foundAt: c.foundAt } : {}),
    ...(c.change ? { change: c.change } : {}),
    ...(r
      ? {
          reading: {
            verdict: r.verdict,
            early: r.early,
            measure: r.measure,
            change: r.headline?.change ?? null,
            measuredSavingUsd: r.measuredSavingUsd,
            progress: r.progress,
          },
        }
      : {}),
    ...(c.dismissed ? { dismissed: c.dismissed } : {}),
    ...(c.keptAt ? { keptAt: c.keptAt } : {}),
  };
}

function notFound(ref: string): void {
  console.log("");
  console.log(`  ${red("No case")} ${ref}`);
  console.log(`  ${dim("See them all:")} ${blue("optimaizr cases --all")}`);
  console.log("");
  process.exitCode = 1;
}

/** Guard is how optimAIzr makes the cold-resume change. */
function ruleOf(ref: string): string {
  return ref === "guard" ? "cold-resume" : ref;
}

/** You typed it, so this is the approval: the same change `apply` makes. */
async function approve(args: Args, ref: string | undefined): Promise<void> {
  if (!ref) return usage("approve <rule>");
  const rule = ruleOf(ref);
  if (!casePlan(rule) || rule === SINCE_RULE) return notFound(ref);
  console.log("");
  console.log(`  ${bold(`Approved: ${rule}`)} ${dim(`optimAIzr ${approveText(rule)}.`)}`);
  if (rule === "cold-resume") return guardOn();
  return cmdApply({ ...args, positional: [rule] });
}

function dismiss(args: Args, ref: string | undefined): void {
  if (!ref) return usage("dismiss <rule> --reason too-small|trade-off|done-already|not-now");
  const rule = ruleOf(ref);
  const reason = args.flags.reason;
  console.log("");
  if (!casePlan(rule) || rule === SINCE_RULE) return notFound(ref);
  if (typeof reason !== "string" || !(DISMISS_REASONS as readonly string[]).includes(reason)) {
    console.log(`  ${red("--reason takes one of:")} ${DISMISS_REASONS.join(", ")}`);
    console.log(
      `  ${dim("not-now comes back in 14 days. done-already is for a change made before optimAIzr saw it.")}`,
    );
    console.log("");
    process.exitCode = 1;
    return;
  }
  recordCaseEvent({
    kind: "dismiss",
    rule,
    reason: reason as DismissReason,
    at: new Date().toISOString(),
  });
  const back = reason === "not-now" ? " It comes back in 14 days." : "";
  console.log(`  ${green("Dismissed")} ${rule} ${dim(`(${reason}).${back}`)}`);
  console.log(`  ${dim("Bring it back:")} ${blue(`optimaizr cases reopen ${rule}`)}`);
  console.log("");
}

function reopen(ref: string | undefined): void {
  if (!ref) return usage("reopen <rule>");
  const rule = ruleOf(ref);
  console.log("");
  if (!casePlan(rule) || rule === SINCE_RULE) return notFound(ref);
  recordCaseEvent({ kind: "reopen", rule, at: new Date().toISOString() });
  console.log(`  ${green("Reopened")} ${rule} ${dim("· optimaizr cases")}`);
  console.log("");
}

async function mark(args: Args, what: "keep" | "forget", ref: string | undefined): Promise<void> {
  if (!ref) return usage(`${what} <id|rule|label>`);
  const cases = await casesNow(args);
  const c = findCase(cases, ruleOf(ref));
  if (!c?.change) return notFound(ref);
  console.log("");
  if (what === "keep") {
    recordCaseEvent({ kind: "keep", ref: c.id, at: new Date().toISOString() });
    console.log(`  ${green("Kept")} ${caseName(c)} ${dim("· it stays out of cases review")}`);
    console.log("");
    return;
  }
  // A change optimAIzr made and still has in place would keep working unseen.
  if (c.change.how === "optimaizr" && !c.change.until) {
    console.log(`  ${caseName(c)} ${dim("is still in place, so it stays in cases.")}`);
    console.log(`  ${dim("Undo it first:")} ${blue(undoCommand(c.change!))}`);
    console.log("");
    process.exitCode = 1;
    return;
  }
  forgetChange(c.change);
  console.log(`  ${green("Forgot")} ${caseName(c)} ${dim("· gone from cases and results")}`);
  console.log("");
}

// Enter is the default. Ctrl-C or Ctrl-D is skip.
function choose(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let answer: string | null = null;
    rl.on("SIGINT", () => rl.close());
    rl.on("close", () => {
      if (answer === null) process.stdout.write("\n");
      resolve((answer ?? "").trim().toLowerCase());
    });
    rl.question(question, (a) => {
      answer = a;
      rl.close();
    });
  });
}

/** Put a change back the way `undo` does it. */
function undoCase(args: Args, c: Case): void {
  if (c.rule === "cold-resume" && c.change?.value === "guard") return guardOff();
  return cmdUndo({ ...args, positional: [c.rule] });
}

/**
 * `cases review`: each settled verdict you have not kept, one at a time.
 * Skipping is the default and undo is never picked for you. Outside a
 * terminal it prints the commands instead.
 */
async function review(args: Args): Promise<void> {
  const cases = await casesNow(args);
  const due = cases.filter(
    (c) =>
      c.state === "worse" ||
      c.state === "no-change" ||
      c.state === "unclear" ||
      c.state === "proven",
  );
  console.log("");
  console.log(`  ${bold("optimAIzr")} ${dim("|")} cases review`);
  console.log("");
  if (due.length === 0) {
    console.log(`  ${dim("Nothing to decide: no verdict is waiting on you.")}`);
    console.log(`  ${dim("Where each one stands:")} ${blue("optimaizr cases")}`);
    console.log("");
    return;
  }
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !process.env.CI;
  for (const c of due) {
    const handle = caseHandle(c, cases);
    const canUndo = c.rule !== SINCE_RULE && !c.change?.until;
    console.log(`  ${bold(caseName(c))}`);
    for (const line of wrap(verdictLine(c.result!), 70)) console.log(`    ${line}`);
    if (!interactive) {
      console.log(`    ${dim("Keep:")} ${blue(`optimaizr cases keep ${handle}`)}`);
      if (canUndo) {
        console.log(`    ${dim("Undo:")} ${blue(undoCommand(c.change!))}`);
      }
      console.log("");
      continue;
    }
    const options = canUndo ? "[k]eep, [u]ndo or [S]kip" : "[k]eep or [S]kip";
    const answer = await choose(`    ${options}? `);
    if (answer === "k" || answer === "keep") {
      recordCaseEvent({ kind: "keep", ref: c.id, at: new Date().toISOString() });
      console.log(`    ${green("Kept")}`);
    } else if (canUndo && (answer === "u" || answer === "undo")) {
      undoCase(args, c);
    } else {
      console.log(`    ${dim("Skipped: it is here next time.")}`);
    }
    console.log("");
  }
}
