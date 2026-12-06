import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { type AppliedChange, SINCE_RULE, sameLever } from "@optimaizr/core";
import { optimaizrDir } from "./ledger.js";
import { type ModelOverride, readOverrides } from "./overrides.js";

/**
 * Every change optimAIzr made or you told it about, one JSON line each, so
 * `optimaizr results` can split your usage at the moment it happened. Nothing
 * is ever rewritten: an undo is a line of its own.
 */

export interface ChangeEntry {
  /** "forget" drops the change `ref` names, for a date or a record made by mistake. */
  kind: "apply" | "record" | "undo" | "forget";
  rule: string;
  source?: AppliedChange["source"];
  project?: string;
  subagent?: boolean;
  from?: string;
  to?: string;
  value?: string;
  /** Your name for a `results --since` date. */
  label?: string;
  /** The id of the change a forget entry drops. */
  ref?: string;
  at: string;
}

export interface ChangePaths {
  journal?: string;
  /** Compaction settings written before 0.11, which kept no journal. */
  settingsLedger?: string;
  overrides?: string;
}

export function changesPath(): string {
  return path.join(optimaizrDir(), "changes.jsonl");
}

function isEntry(v: unknown): v is ChangeEntry {
  const e = v as ChangeEntry;
  return (
    typeof e === "object" &&
    e !== null &&
    (e.kind === "apply" || e.kind === "record" || e.kind === "undo" || e.kind === "forget") &&
    typeof e.rule === "string" &&
    typeof e.at === "string" &&
    Number.isFinite(Date.parse(e.at))
  );
}

export function readChanges(file = changesPath()): ChangeEntry[] {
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
      return isEntry(parsed) ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

export function recordChange(entry: ChangeEntry, file = changesPath()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(entry) + "\n");
}

/** Compaction settings written before the journal existed, as apply entries. */
function fromSettingsLedger(file: string): ChangeEntry[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const changes = Array.isArray(parsed?.changes) ? parsed.changes : [];
    return changes.flatMap((c: { agent?: unknown; value?: unknown; at?: unknown }) =>
      (c.agent === "claude-code" || c.agent === "codex") && typeof c.at === "string"
        ? [
            {
              kind: "apply" as const,
              rule: "context-compaction",
              source: c.agent,
              value: typeof c.value === "string" ? c.value : undefined,
              at: c.at,
            },
          ]
        : [],
    );
  } catch {
    return [];
  }
}

/** A model override as a journal entry. An effort switch keeps the model and records the level. */
export function overrideEntry(o: ModelOverride): ChangeEntry {
  return {
    kind: "apply",
    rule: o.rule,
    source: o.source ?? "sdk",
    project: o.project,
    ...(o.subagent !== undefined ? { subagent: o.subagent } : {}),
    from: o.from,
    ...(o.effort ? { value: o.effort } : { to: o.to }),
    at: o.at,
  };
}

/** Model overrides the mod and `live` write straight to overrides.json. */
function fromOverrides(file: string): ChangeEntry[] {
  return readOverrides(file).map(overrideEntry);
}

const MINUTE = 60_000;

/** The same change seen twice: in the journal and in the file it was written to. */
function sameEntry(a: ChangeEntry, b: ChangeEntry): boolean {
  return (
    a.kind === b.kind &&
    a.rule === b.rule &&
    (a.source ?? null) === (b.source ?? null) &&
    (a.project ?? null) === (b.project ?? null) &&
    (a.to ?? null) === (b.to ?? null) &&
    Math.abs(Date.parse(a.at) - Date.parse(b.at)) < MINUTE
  );
}

/**
 * Every change with its own period: from when it was made until it was undone
 * or replaced by the next change to the same lever.
 */
export function appliedChanges(paths: ChangePaths = {}): AppliedChange[] {
  const journal = readChanges(paths.journal);
  const extra = [
    ...fromSettingsLedger(
      paths.settingsLedger ?? path.join(optimaizrDir(), "settings-changes.json"),
    ),
    ...fromOverrides(paths.overrides ?? path.join(optimaizrDir(), "overrides.json")),
  ].filter((e) => !journal.some((j) => sameEntry(j, e)));
  return changesFrom([...journal, ...extra]);
}

/**
 * The id a change gets, stable across runs: the rule, the agent and when, and
 * for a switch a short hash of its project, agent and model, since one `live`
 * accept writes several at the same moment. No path is in it.
 */
export function changeId(
  e: Pick<ChangeEntry, "rule" | "source" | "at" | "project" | "subagent" | "from">,
): string {
  const base = `${e.rule}:${e.source ?? "all"}:${e.at}`;
  if (!e.project && e.subagent === undefined && !e.from) return base;
  const slot = `${e.project ?? ""}|${e.subagent ?? ""}|${e.from ?? ""}`;
  return `${base}:${createHash("sha256").update(slot).digest("hex").slice(0, 8)}`;
}

/** Entries a later forget line drops; the same date saved again after it stays. */
function forgotten(entries: readonly ChangeEntry[]): Set<ChangeEntry> {
  const out = new Set<ChangeEntry>();
  entries.forEach((f, i) => {
    if (f.kind !== "forget" || !f.ref) return;
    for (const e of entries.slice(0, i))
      if (e.kind !== "forget" && changeId(e) === f.ref) out.add(e);
  });
  return out;
}

export function changesFrom(entries: readonly ChangeEntry[]): AppliedChange[] {
  const gone = forgotten(entries);
  // A stable sort keeps the journal's order for entries made at the same time.
  const sorted = entries
    .filter((e) => e.kind !== "forget" && !gone.has(e))
    .sort((a, b) => a.at.localeCompare(b.at));
  const out: AppliedChange[] = [];
  const open: AppliedChange[] = [];
  const close = (match: (c: AppliedChange) => boolean, at: string) => {
    for (let i = open.length - 1; i >= 0; i--) {
      if (!match(open[i]!)) continue;
      open[i]!.until = at;
      open.splice(i, 1);
    }
  };
  for (const e of sorted) {
    if (e.kind === "undo") {
      close(
        (c) =>
          c.rule === e.rule &&
          (!e.source || c.source === e.source) &&
          (!e.project || c.project === e.project),
        e.at,
      );
      continue;
    }
    const change: AppliedChange = {
      id: changeId(e),
      rule: e.rule,
      ...(e.source ? { source: e.source } : {}),
      ...(e.project ? { project: e.project } : {}),
      ...(e.subagent !== undefined ? { subagent: e.subagent } : {}),
      ...(e.from ? { from: e.from } : {}),
      ...(e.to ? { to: e.to } : {}),
      ...(e.value ? { value: e.value } : {}),
      ...(e.label ? { label: e.label } : {}),
      how: e.kind === "record" ? "by-hand" : "optimaizr",
      at: e.at,
    };
    // The same change written again, a date given a new label, say: the later line wins.
    const twin = out.find((c) => c.id === change.id);
    if (twin) {
      if (change.label) twin.label = change.label;
      continue;
    }
    // Applying the same value again changes nothing, so it isn't a new period.
    const same = open.find((c) => sameLever(c, change));
    if (same && same.value === change.value && same.to === change.to) continue;
    close((c) => sameLever(c, change), e.at);
    open.push(change);
    out.push(change);
  }
  return out;
}

/**
 * Undoing removes the record of what was applied, so that goes into the
 * journal first, then the undo itself.
 */
export function recordUndo(
  rule: string,
  undone: readonly ChangeEntry[],
  opts: { journal?: string; now?: Date } = {},
): void {
  const file = opts.journal ?? changesPath();
  const journal = readChanges(file);
  for (const e of undone) if (!journal.some((j) => sameEntry(j, e))) recordChange(e, file);
  const at = (opts.now ?? new Date()).toISOString();
  for (const source of new Set(undone.map((e) => e.source))) {
    recordChange({ kind: "undo", rule, ...(source ? { source } : {}), at }, file);
  }
}

/**
 * Drop a change from results and cases: a `--since` date you are done with,
 * or `apply --done` recorded by mistake. The line stays; a forget line hides it.
 */
export function forgetChange(
  change: Pick<AppliedChange, "id" | "rule">,
  opts: { journal?: string; now?: Date } = {},
): void {
  recordChange(
    {
      kind: "forget",
      rule: change.rule,
      ref: change.id,
      at: (opts.now ?? new Date()).toISOString(),
    },
    opts.journal ?? changesPath(),
  );
}

/**
 * The `results --since` date at this time, saved once so it keeps being
 * measured. Returns the change, and whether it was new.
 */
export function recordSince(
  at: string,
  label: string | undefined,
  opts: { journal?: string } = {},
): { change: AppliedChange; added: boolean } {
  const file = opts.journal ?? changesPath();
  const t = Date.parse(at);
  const known = changesFrom(readChanges(file)).find(
    (c) => c.rule === SINCE_RULE && Math.abs(Date.parse(c.at) - t) < MINUTE,
  );
  if (known && (!label || known.label === label)) return { change: known, added: false };
  // A new label for a known date is written at its time, and wins.
  const entry: ChangeEntry = {
    kind: "record",
    rule: SINCE_RULE,
    ...(label ? { label } : {}),
    at: known?.at ?? at,
  };
  recordChange(entry, file);
  return { change: changesFrom([entry])[0]!, added: !known };
}

/** Changes still in place for a rule, newest first, for `undo` to journal. */
export function openChanges(rule: string, paths: ChangePaths = {}): AppliedChange[] {
  return appliedChanges(paths)
    .filter((c) => c.rule === rule && !c.until)
    .sort((a, b) => b.at.localeCompare(a.at));
}
