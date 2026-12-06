import fs from "node:fs";
import path from "node:path";

import {
  type AppliedChange,
  baselineDays,
  type FrozenBaseline,
  freezeBaseline,
  measureResults,
  type ResultsInput,
  type ResultsReport,
} from "@optimaizr/core";
import { writeFileAtomic } from "./files.js";
import { optimaizrDir } from "./ledger.js";

/**
 * ~/.optimaizr/baselines.json: the days before each change as numbers, saved
 * while the logs are there, so a reading outlives Claude Code deleting them.
 */
export function baselinesPath(): string {
  return path.join(optimaizrDir(), "baselines.json");
}

function isBaseline(v: unknown): v is FrozenBaseline {
  const b = v as FrozenBaseline;
  return (
    typeof b === "object" &&
    b !== null &&
    typeof b.id === "string" &&
    typeof b.savedAt === "string" &&
    typeof b.period === "object" &&
    b.period !== null &&
    Array.isArray(b.days) &&
    typeof b.rows === "object" &&
    Array.isArray(b.perUnit)
  );
}

export function readBaselines(file = baselinesPath()): Record<string, FrozenBaseline> {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { baselines?: unknown };
    const out: Record<string, FrozenBaseline> = {};
    if (raw?.baselines && typeof raw.baselines === "object") {
      for (const [id, b] of Object.entries(raw.baselines)) if (isBaseline(b)) out[id] = b;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Save a baseline for each change that has none, and redo one the logs now
 * hold more days of (a run that loaded fewer days saved it short). A failed
 * write is left for the next run.
 */
export function freezeBaselines(
  input: ResultsInput,
  changes: readonly AppliedChange[],
  opts: { now?: number; others?: readonly AppliedChange[]; file?: string } = {},
): Record<string, FrozenBaseline> {
  const file = opts.file ?? baselinesPath();
  const saved = readBaselines(file);
  const ids = new Set(changes.map((c) => c.id));
  const all = [...changes, ...(opts.others ?? []).filter((o) => !ids.has(o.id))];
  let changed = false;
  for (const c of changes) {
    const have = saved[c.id];
    if (have && baselineDays(input, c, all) <= have.days.length) continue;
    const fresh = freezeBaseline(input, c, { now: opts.now ?? Date.now(), others: all });
    if (!fresh || (have && fresh.days.length <= have.days.length)) continue;
    saved[c.id] = fresh;
    changed = true;
  }
  if (changed) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeFileAtomic(file, `${JSON.stringify({ version: 1, baselines: saved }, null, 2)}\n`);
    } catch {
      // Read-only home or a full disk: the reading still works from the logs.
    }
  }
  return saved;
}

/** measureResults, with the before side saved first and read back once its logs are gone. */
export function measureSaved(
  input: ResultsInput,
  changes: readonly AppliedChange[],
  opts: { now?: number; others?: readonly AppliedChange[]; file?: string } = {},
): ResultsReport {
  const baselines = freezeBaselines(input, changes, opts);
  return measureResults(input, changes, {
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    ...(opts.others ? { others: opts.others } : {}),
    baselines,
  });
}
