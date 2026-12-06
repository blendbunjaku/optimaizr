import type { OptimizationFinding } from "../domain/types.js";
import {
  type AppliedChange,
  type ChangeResult,
  type ResultVerdict,
  SINCE_RULE,
} from "./results.js";

/**
 * A case is one change from the moment a finding suggests it until a measured
 * verdict says whether it worked. The findings, changes.jsonl and the results
 * already hold most of it; cases.jsonl adds what only you can say: dismissed,
 * kept, and which verdicts you were shown. Numbers and ids only.
 */

export const CASES_SCHEMA = "optimaizr.cases/1";

export type CaseState =
  | "waiting"
  | "dismissed"
  | "measuring"
  | "no-baseline"
  | "proven"
  | "no-change"
  | "unclear"
  | "worse"
  | "kept"
  | "undone";

export const DISMISS_REASONS = ["too-small", "trade-off", "done-already", "not-now"] as const;
export type DismissReason = (typeof DISMISS_REASONS)[number];

/** A "not now" comes back after this long. */
export const NOT_NOW_DAYS = 14;

export type CaseEvent =
  | { kind: "found"; rule: string; usd: number; at: string }
  | { kind: "dismiss"; rule: string; reason: DismissReason; at: string }
  | { kind: "reopen"; rule: string; at: string }
  | { kind: "keep"; ref: string; at: string }
  | { kind: "verdict"; ref: string; verdict: ResultVerdict; at: string };

/** How much work a change is, what it may cost you, and what counts as it working. */
export interface CasePlan {
  difficulty: "one command" | "a setting" | "a habit" | "a cleanup" | "a code change" | "made";
  tradeOff: string;
  success: string;
}

const PER_PROMPT = "Cost per prompt down 10% or more against every baseline";
const PER_CALL = "Cost per call down 10% or more against every baseline";
const SAME_WORK = "with calls and tool errors per prompt about the same";

export const CASE_PLANS: Readonly<Record<string, CasePlan>> = {
  "context-compaction": {
    difficulty: "one command",
    tradeOff:
      "A summary can drop details from early in a long conversation, and an earlier point compacts more often.",
    success: `${PER_PROMPT}, without more summaries landing mid-task.`,
  },
  "cold-resume": {
    difficulty: "one command",
    tradeOff:
      "Guard holds a message to an expired cache once. You /clear and go on from its note, or send it again.",
    success: `Fewer expired-cache returns a day. ${PER_PROMPT}.`,
  },
  "model-default": {
    difficulty: "a setting",
    tradeOff: "A smaller model can take more calls or more tries on hard work.",
    success: `${PER_PROMPT}, ${SAME_WORK}.`,
  },
  "model-fit": {
    difficulty: "a setting",
    tradeOff: "A smaller model can take more calls or more tries on hard work.",
    success: `More calls on the smaller model. ${PER_PROMPT}, ${SAME_WORK}.`,
  },
  "reasoning-effort": {
    difficulty: "a setting",
    tradeOff: "Less reasoning can mean more tries on the hard turns.",
    success: `Less reasoning per call. ${PER_PROMPT}, ${SAME_WORK}.`,
  },
  "heavy-start": {
    difficulty: "a cleanup",
    tradeOff: "A server, skill or instruction you remove is not there when a task needs it.",
    success: `A smaller first call in each conversation. ${PER_PROMPT}.`,
  },
  "error-loops": {
    difficulty: "a habit",
    tradeOff: "Nothing in the output. It asks you to step in sooner when something fails twice.",
    success: `Fewer tool errors per prompt. ${PER_PROMPT}.`,
  },
  "oversized-tool-output": {
    difficulty: "a habit",
    tradeOff: "Filtered output can hide the line the agent needed.",
    success: `${PER_PROMPT}, ${SAME_WORK}.`,
  },
  "repeat-tool-calls": {
    difficulty: "a code change",
    tradeOff: "A read served from memory can be stale if the file changed.",
    success: `${PER_CALL}.`,
  },
  "cache-churn": {
    difficulty: "a code change",
    tradeOff: "Nothing in the output: the same request in a different order.",
    success: `${PER_CALL}.`,
  },
  "repeated-context": {
    difficulty: "a code change",
    tradeOff: "A 1-hour cache write costs twice the input rate, once.",
    success: `${PER_CALL}.`,
  },
  "prompt-bloat": {
    difficulty: "a code change",
    tradeOff: "Cutting instructions can change answers. Read a few before and after.",
    success: `${PER_CALL}.`,
  },
  "oversized-output": {
    difficulty: "a code change",
    tradeOff: "A tight length budget can cut answers short.",
    success: `${PER_CALL}.`,
  },
  "oversized-input": {
    difficulty: "a code change",
    tradeOff: "Less context can leave out something the model needed.",
    success: `${PER_CALL}.`,
  },
  [SINCE_RULE]: {
    difficulty: "made",
    tradeOff: "Whatever the change was. optimAIzr only reads the cost.",
    success: `${PER_PROMPT}.`,
  },
};

export function casePlan(rule: string): CasePlan | null {
  return Object.prototype.hasOwnProperty.call(CASE_PLANS, rule) ? CASE_PLANS[rule]! : null;
}

export interface Case {
  /** The change's id once it is made, the rule until then. */
  id: string;
  rule: string;
  state: CaseState;
  plan: CasePlan | null;
  /** From this window's finding: projected, never a result. */
  estimatedMonthlyUsd: number | null;
  /** When optimAIzr first saw the finding, from cases.jsonl. */
  foundAt?: string;
  change?: AppliedChange;
  result?: ChangeResult;
  dismissed?: { reason: DismissReason; at: string };
  keptAt?: string;
}

export interface CasesInput {
  findings: readonly OptimizationFinding[];
  changes: readonly AppliedChange[];
  results: readonly ChangeResult[];
  events: readonly CaseEvent[];
  now?: number;
}

const DAY = 86_400_000;

function stateOf(r: ChangeResult | undefined, c: AppliedChange, kept: boolean): CaseState {
  if (c.until) return "undone";
  if (kept) return "kept";
  switch (r?.verdict) {
    case "working":
      return "proven";
    case "no-baseline":
    case "no-change":
    case "unclear":
    case "worse":
      return r.verdict;
    default:
      return "measuring";
  }
}

/** The last dismiss or reopen for each rule, with a "not now" past its days dropped. */
function dismissals(events: readonly CaseEvent[], now: number) {
  const out = new Map<string, { reason: DismissReason; at: string }>();
  for (const e of events) {
    if (e.kind === "dismiss") out.set(e.rule, { reason: e.reason, at: e.at });
    if (e.kind === "reopen") out.delete(e.rule);
  }
  for (const [rule, d] of out) {
    if (d.reason === "not-now" && now - Date.parse(d.at) >= NOT_NOW_DAYS * DAY) out.delete(rule);
  }
  return out;
}

/**
 * Every case: each change made, then each finding no change covers yet. A
 * finding for a lever already changed is that change's case, not a new one.
 */
export function buildCases(input: CasesInput): Case[] {
  const now = input.now ?? Date.now();
  const kept = new Map<string, string>();
  const found = new Map<string, string>();
  for (const e of input.events) {
    if (e.kind === "keep") kept.set(e.ref, e.at);
    if (e.kind === "found" && !found.has(e.rule)) found.set(e.rule, e.at);
  }
  const resultOf = new Map(input.results.map((r) => [r.change.id, r]));
  const best = new Map<string, OptimizationFinding>();
  for (const f of input.findings) {
    if (f.advisory || !casePlan(f.rule)) continue;
    const have = best.get(f.rule);
    if (!have || f.savings.monthlyUsd > have.savings.monthlyUsd) best.set(f.rule, f);
  }

  const out: Case[] = [];
  for (const c of input.changes) {
    const r = resultOf.get(c.id);
    const keptAt = kept.get(c.id);
    out.push({
      id: c.id,
      rule: c.rule,
      state: stateOf(r, c, keptAt !== undefined),
      plan: casePlan(c.rule),
      // Made: from here it is measured, so no projection sits next to it.
      estimatedMonthlyUsd: null,
      ...(found.has(c.rule) ? { foundAt: found.get(c.rule)! } : {}),
      change: c,
      ...(r ? { result: r } : {}),
      ...(keptAt ? { keptAt } : {}),
    });
  }

  const inPlace = new Set(input.changes.filter((c) => !c.until).map((c) => c.rule));
  const dismissed = dismissals(input.events, now);
  for (const f of [...best.values()].sort((a, b) => b.savings.monthlyUsd - a.savings.monthlyUsd)) {
    if (inPlace.has(f.rule)) continue;
    const d = dismissed.get(f.rule);
    out.push({
      id: f.rule,
      rule: f.rule,
      state: d ? "dismissed" : "waiting",
      plan: casePlan(f.rule),
      estimatedMonthlyUsd: f.savings.monthlyUsd,
      ...(found.has(f.rule) ? { foundAt: found.get(f.rule)! } : {}),
      ...(d ? { dismissed: d } : {}),
    });
  }
  return out;
}

/** A case by its id, the start of one, or its rule (the newest change for it). */
export function findCase(cases: readonly Case[], ref: string): Case | null {
  const exact = cases.find((c) => c.id === ref);
  if (exact) return exact;
  const labelled = cases.filter((c) => c.change?.label === ref);
  if (labelled.length === 1) return labelled[0]!;
  const byRule = cases
    .filter((c) => c.rule === ref)
    .sort((a, b) => (b.change?.at ?? "").localeCompare(a.change?.at ?? ""));
  if (byRule.length > 0) return byRule.find((c) => c.state !== "undone") ?? byRule[0]!;
  const started = cases.filter((c) => c.id.startsWith(ref));
  return started.length === 1 ? started[0]! : null;
}

export interface CaseTally {
  waiting: number;
  measuring: number;
  proven: number;
  /** No change, unclear or worse: a verdict worth a look. */
  toReview: number;
}

/** For the profile line and the extension: where the cases stand. */
export function tallyCases(cases: readonly Case[], minUsd = 0): CaseTally {
  const t: CaseTally = { waiting: 0, measuring: 0, proven: 0, toReview: 0 };
  for (const c of cases) {
    if (c.state === "waiting" && (c.estimatedMonthlyUsd ?? 0) >= minUsd) t.waiting++;
    else if (c.state === "measuring") t.measuring++;
    else if (c.state === "proven" || c.state === "kept") t.proven++;
    else if (c.state === "no-change" || c.state === "unclear" || c.state === "worse") t.toReview++;
  }
  return t;
}

const SETTLED: ReadonlySet<ResultVerdict> = new Set(["working", "no-change", "unclear", "worse"]);

/**
 * Verdicts you have not been shown yet: a reading that settled, or moved to
 * another verdict, since cases.jsonl last recorded one for that change.
 */
export function newVerdicts(cases: readonly Case[], events: readonly CaseEvent[]): Case[] {
  const last = new Map<string, ResultVerdict>();
  for (const e of events) if (e.kind === "verdict") last.set(e.ref, e.verdict);
  return cases.filter(
    (c) =>
      c.result !== undefined &&
      c.change !== undefined &&
      !c.change.until &&
      SETTLED.has(c.result.verdict) &&
      last.get(c.id) !== c.result.verdict,
  );
}

/** Rules a finding was seen for that cases.jsonl has no "found" line for yet. */
export function newlyFound(
  cases: readonly Case[],
  events: readonly CaseEvent[],
): { rule: string; usd: number }[] {
  const seen = new Set(events.flatMap((e) => (e.kind === "found" ? [e.rule] : [])));
  return cases.flatMap((c) =>
    c.state === "waiting" && !seen.has(c.rule) && c.estimatedMonthlyUsd !== null
      ? [{ rule: c.rule, usd: Math.round(c.estimatedMonthlyUsd * 100) / 100 }]
      : [],
  );
}
