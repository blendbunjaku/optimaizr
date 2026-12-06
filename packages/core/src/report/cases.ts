import { usd } from "../pricing.js";
import { type Case, type CaseTally, findCase, tallyCases } from "../analyze/cases.js";
import { SINCE_RULE, undoCommand } from "../analyze/results.js";
import {
  appliedState,
  blue,
  bold,
  changeName,
  dim,
  green,
  localDay,
  red,
  rule,
  ruleLabel,
  verdictLine,
  visible,
  wrap,
  yellow,
} from "./terminal.js";

/** Below this a month, a waiting case is folded into "+N smaller", as in `apply`. */
export const CASE_MIN_USD = 0.25;

const STATE_WORD: Record<Case["state"], string> = {
  waiting: "waiting",
  dismissed: "dismissed",
  measuring: "measuring",
  "no-baseline": "nothing to compare with",
  proven: "proven",
  "no-change": "no clear effect",
  unclear: "not clear yet",
  worse: "costs more",
  kept: "kept",
  undone: "undone",
};

/**
 * What to type for a case: its rule while that names it alone, a `--since`
 * date's label, else the full id.
 */
export function caseHandle(c: Case, all: readonly Case[]): string {
  if (c.rule === SINCE_RULE) {
    const label = c.change?.label;
    if (label && all.filter((x) => x.change?.label === label).length === 1) return label;
    return c.id;
  }
  return findCase(all, c.rule) === c ? c.rule : c.id;
}

export function caseName(c: Case): string {
  return c.change ? changeName(c.change) : ruleLabel(c.rule);
}

/** "2 waiting · 1 measuring · 1 proven", for the profile; null with nothing to say. */
export function tallyText(t: CaseTally): string | null {
  const parts = [
    t.waiting ? `${t.waiting} waiting` : "",
    t.measuring ? `${t.measuring} measuring` : "",
    t.proven ? `${t.proven} proven` : "",
    t.toReview ? `${t.toReview} to look at` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

function stateColor(c: Case): (s: string) => string {
  if (c.state === "proven" || c.state === "kept") return green;
  if (c.state === "worse") return red;
  if (c.state === "unclear" || c.state === "no-change") return yellow;
  return (s: string) => s;
}

/** Measured since the change, when there is a reading: never an estimate. */
function measuredText(c: Case): string | null {
  const v = c.result?.measuredSavingUsd;
  if (v === null || v === undefined || Math.abs(v) < 0.01) return null;
  return v > 0 ? `${usd(v)} saved since, measured` : `${usd(-v)} more since, measured`;
}

function changeLine(c: Case, all: readonly Case[]): string[] {
  const name = `${caseName(c)} ${dim(`since ${localDay(c.change!.at)}`)}`;
  const state = c.result ? appliedState(c.result) : dim("no usage in its scope to read yet");
  const line = `    ${name} ${dim("·")} ${state}`;
  const out = visible(line) <= 84 ? [line] : [`    ${name}`, `      ${state}`];
  const measured = measuredText(c);
  const handle = caseHandle(c, all);
  const extra = [
    measured ? dim(measured) : "",
    c.state === "kept" ? dim(`kept ${localDay(c.keptAt!)}`) : "",
    c.state === "undone" ? dim(`undone ${localDay(c.change!.until!)}`) : "",
  ].filter(Boolean);
  if (extra.length) out.push(`      ${extra.join(dim(" · "))}`);
  if (c.state === "no-change" || c.state === "unclear" || c.state === "worse") {
    out.push(
      `      ${dim("Decide:")} ${blue("optimaizr cases review")}  ${dim("or")} ${blue(`optimaizr cases ${handle}`)}`,
    );
  }
  return out;
}

export function renderCases(
  cases: readonly Case[],
  opts: { all?: boolean; landed?: readonly Case[] } = {},
): string {
  const out: string[] = ["", `  ${bold("optimAIzr")} ${dim("|")} cases`];
  const tally = tallyText(tallyCases(cases, CASE_MIN_USD));
  out.push(`  ${dim(tally ?? "nothing found to change in this window")}`, "", rule(), "");

  for (const c of opts.landed ?? []) {
    out.push(`  ${bold("New verdict")} ${caseName(c)}`);
    for (const line of wrap(verdictLine(c.result!), 70)) out.push(`    ${line}`);
    out.push("");
  }

  const group = (title: string, states: readonly Case["state"][]) => {
    const list = cases.filter((c) => states.includes(c.state) && c.change);
    if (list.length === 0) return;
    out.push(`  ${bold(title)}`);
    for (const c of list) out.push(...changeLine(c, cases));
    out.push("");
  };
  group("To look at", ["worse", "no-change", "unclear"]);
  group("Proven", ["proven", "kept"]);
  group("Measuring", ["measuring"]);
  group("Nothing to compare with", ["no-baseline"]);

  const waiting = cases.filter((c) => c.state === "waiting");
  const shown = waiting.filter((c) => (c.estimatedMonthlyUsd ?? 0) >= CASE_MIN_USD);
  if (waiting.length > 0) {
    out.push(`  ${bold("Waiting")} ${dim("projected from this window, not a result")}`);
    for (const c of shown) {
      const saves = `${usd(c.estimatedMonthlyUsd ?? 0)}/mo`.padStart(10);
      out.push(
        `    ${c.rule.padEnd(24)}${ruleLabel(c.rule).padEnd(24)}${saves}  ${dim(c.plan?.difficulty ?? "")}`,
      );
    }
    if (waiting.length > shown.length) {
      const n = waiting.length - shown.length;
      out.push(`    ${dim(`+${n} smaller, under $0.25/mo each`)}`);
    }
    out.push(
      `    ${dim("The plan for one:")} ${blue("optimaizr cases <rule>")}${dim(". Make it:")} ${blue("optimaizr cases approve <rule>")}`,
    );
    out.push("");
  }

  const dismissed = cases.filter((c) => c.state === "dismissed");
  const undone = cases.filter((c) => c.state === "undone");
  if (opts.all) {
    group("Undone", ["undone"]);
    if (dismissed.length > 0) {
      out.push(`  ${bold("Dismissed")}`);
      for (const c of dismissed) {
        out.push(
          `    ${c.rule.padEnd(24)}${dim(`${c.dismissed!.reason}, ${localDay(c.dismissed!.at)}`)}`,
        );
      }
      out.push(`    ${dim("Bring one back:")} ${blue("optimaizr cases reopen <rule>")}`);
      out.push("");
    }
  } else if (dismissed.length + undone.length > 0) {
    const hidden = [
      dismissed.length ? `${dismissed.length} dismissed` : "",
      undone.length ? `${undone.length} undone` : "",
    ].filter(Boolean);
    out.push(`  ${dim(`${hidden.join(", ")}:`)} ${blue("optimaizr cases --all")}`, "");
  }

  if (cases.length === 0) {
    out.push("  No cases yet: this window has nothing worth changing, and no change is recorded.");
    out.push(
      `  ${dim("A change made outside optimAIzr:")} ${blue("optimaizr results --since <date> --label <name>")}`,
    );
    out.push("");
  }
  out.push(
    `  ${dim("Estimates are projections. Measured numbers are your own usage since the change.")}`,
  );
  out.push("");
  return out.join("\n");
}

/** What `cases approve` does for a rule, said before it is run. */
export function approveText(ruleName: string): string {
  if (ruleName === "context-compaction") {
    return "sets the compaction point in Claude Code's and Codex's settings, keeping the old value for undo";
  }
  if (ruleName === "cold-resume")
    return "turns guard on: optimAIzr's hooks in ~/.claude/settings.json";
  return "shows the steps. optimAIzr cannot make this one for you";
}

/** The date as you would type it to --since: the local day, and the time unless midnight. */
export function sinceArg(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  if (d.getHours() === 0 && d.getMinutes() === 0) return day;
  return `${day}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function renderCase(c: Case, all: readonly Case[]): string {
  const out: string[] = ["", `  ${bold("optimAIzr")} ${dim("|")} case`, ""];
  const handle = caseHandle(c, all);
  out.push(`  ${bold(caseName(c))}`);
  const since = c.change
    ? ` · ${c.change.rule === SINCE_RULE ? "from" : c.change.how === "by-hand" ? "made by hand" : "applied"} ${localDay(c.change.at)}`
    : c.foundAt
      ? ` · found ${localDay(c.foundAt)}`
      : "";
  out.push(`  ${stateColor(c)(STATE_WORD[c.state])}${dim(since)}`, "");

  const row = (k: string, v: string) => {
    const lines = wrap(v, 60);
    out.push(`  ${dim(k.padEnd(12))}${lines[0] ?? ""}`);
    for (const line of lines.slice(1)) out.push(`  ${" ".repeat(12)}${line}`);
  };
  if (c.plan) {
    row("Difficulty", c.plan.difficulty);
    row("Trade-off", c.plan.tradeOff);
    row("Success", c.plan.success);
  }
  if (c.estimatedMonthlyUsd !== null) {
    row("Estimated", `${usd(c.estimatedMonthlyUsd)}/mo, projected from this window's finding`);
  }
  if (c.result) {
    out.push("");
    for (const line of wrap(verdictLine(c.result), 70)) out.push(`  ${line}`);
    const measured = measuredText(c);
    if (measured) out.push(`  ${dim(measured)}`);
  }
  if (c.dismissed) row("Dismissed", `${c.dismissed.reason}, ${localDay(c.dismissed.at)}`);
  out.push("");

  const steps: [string, string][] = [];
  const cmd = (command: string, why: string) => steps.push([command, why]);
  out.push(`  ${bold("Next")}`);
  if (c.state === "waiting" || c.state === "dismissed") {
    cmd(`optimaizr cases approve ${c.rule}`, approveText(c.rule));
    cmd(`optimaizr cases done ${c.rule}`, "you made it yourself: measure it from now");
    if (c.state === "waiting") {
      cmd(
        `optimaizr cases dismiss ${c.rule} --reason <why>`,
        "too-small, trade-off, done-already or not-now",
      );
    } else {
      cmd(`optimaizr cases reopen ${c.rule}`, "list it again");
    }
  } else {
    const rule = c.rule === SINCE_RULE ? "--since" : c.rule;
    if (c.rule === SINCE_RULE) {
      cmd(
        `optimaizr results --since ${sinceArg(c.change!.at)}`,
        "before against after, row by row",
      );
    } else {
      cmd(`optimaizr results ${rule}`, "before against after, row by row");
    }
    if (c.state !== "kept" && c.state !== "undone" && c.state !== "measuring") {
      cmd(`optimaizr cases keep ${handle}`, "you have seen it and it stays");
    }
    const inPlace = c.change && !c.change.until && c.rule !== SINCE_RULE;
    const next =
      c.result?.next ?? (inPlace ? [{ command: undoCommand(c.change!), why: "put it back" }] : []);
    for (const n of next) cmd(n.command, n.why);
    if (c.change?.how === "by-hand" || c.rule === SINCE_RULE) {
      cmd(`optimaizr cases forget ${handle}`, "drop it from cases and results");
    }
  }
  // Commands in one column; one too long for it puts its reason underneath.
  const width = Math.min(44, Math.max(...steps.map(([c]) => c.length)));
  const indent = `    ${" ".repeat(width)}  `;
  for (const [command, why] of steps) {
    const [first = "", ...rest] = wrap(why, 100 - indent.length);
    if (command.length <= width) out.push(`    ${blue(command.padEnd(width))}  ${dim(first)}`);
    else out.push(`    ${blue(command)}`, `${indent}${dim(first)}`);
    for (const line of rest) out.push(`${indent}${dim(line)}`);
  }
  out.push("");
  return out.join("\n");
}
