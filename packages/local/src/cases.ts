import fs from "node:fs";
import path from "node:path";

import {
  buildCases,
  type Case,
  type CaseEvent,
  DISMISS_REASONS,
  newlyFound,
  newVerdicts,
  type OptimizationFinding,
  type ResultsInput,
} from "@optimaizr/core";
import { measureSaved } from "./baselines.js";
import { appliedChanges, type ChangePaths } from "./changes.js";
import { optimaizrDir } from "./ledger.js";

/**
 * ~/.optimaizr/cases.jsonl: what you said about each case and which verdicts
 * you were shown, one JSON line each. Rule names, change ids, dollar figures
 * and dates only: no prompts, paths or project names.
 */
export function casesPath(): string {
  return path.join(optimaizrDir(), "cases.jsonl");
}

const KINDS = new Set(["found", "dismiss", "reopen", "keep", "verdict"]);

function isCaseEvent(v: unknown): v is CaseEvent {
  const e = v as Record<string, unknown>;
  if (typeof e !== "object" || e === null || !KINDS.has(e.kind as string)) return false;
  if (typeof e.at !== "string" || !Number.isFinite(Date.parse(e.at))) return false;
  switch (e.kind) {
    case "found":
      return typeof e.rule === "string" && typeof e.usd === "number" && Number.isFinite(e.usd);
    case "dismiss":
      return (
        typeof e.rule === "string" &&
        (DISMISS_REASONS as readonly string[]).includes(e.reason as string)
      );
    case "reopen":
      return typeof e.rule === "string";
    default:
      return typeof e.ref === "string" && (e.kind === "keep" || typeof e.verdict === "string");
  }
}

export function readCaseEvents(file = casesPath()): CaseEvent[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return text.split("\n").flatMap((line) => {
    if (!line.trim()) return [];
    try {
      const parsed = JSON.parse(line);
      return isCaseEvent(parsed) ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

export function recordCaseEvent(e: CaseEvent, file = casesPath()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(e) + "\n");
}

export interface CasePaths extends ChangePaths {
  cases?: string;
  baselines?: string;
}

/** Every case now: the findings given, each change made, and how each is going. */
export function currentCases(
  input: ResultsInput,
  findings: readonly OptimizationFinding[],
  opts: { now?: number; paths?: CasePaths } = {},
): { cases: Case[]; events: CaseEvent[] } {
  const now = opts.now ?? Date.now();
  const changes = appliedChanges(opts.paths);
  const results = measureSaved(input, changes, {
    now,
    ...(opts.paths?.baselines ? { file: opts.paths.baselines } : {}),
  }).results;
  const events = readCaseEvents(opts.paths?.cases);
  return { cases: buildCases({ findings, changes, results, events, now }), events };
}

/**
 * Note new findings, and with `verdicts`, the verdicts that just settled, so
 * each is told once on whichever surface shows it first. Returns those
 * verdicts. A failed write leaves them for the next run.
 */
export function syncCases(
  cases: readonly Case[],
  events: readonly CaseEvent[],
  opts: { now?: Date; file?: string; verdicts?: boolean } = {},
): Case[] {
  const at = (opts.now ?? new Date()).toISOString();
  const file = opts.file ?? casesPath();
  const landed = opts.verdicts ? newVerdicts(cases, events) : [];
  try {
    for (const f of newlyFound(cases, events)) recordCaseEvent({ kind: "found", ...f, at }, file);
    for (const c of landed) {
      recordCaseEvent({ kind: "verdict", ref: c.id, verdict: c.result!.verdict, at }, file);
    }
  } catch {
    return [];
  }
  return landed;
}
