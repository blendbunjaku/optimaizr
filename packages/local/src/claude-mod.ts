import fs from "node:fs";
import path from "node:path";

import { priceFor, projectName } from "@optimaizr/core";
import type {
  ClaudeWindowReading,
  ClaudeWindows,
  OptimizationFinding,
  ProposedChange,
  RequestRewriter,
  TrafficSlice,
} from "@optimaizr/core";
import { type OverridePolicy, overridePolicy } from "./files.js";
import { optimaizrDir } from "./ledger.js";
import {
  type ModelOverride,
  overridesPath,
  readOverrides,
  sameSlot,
  writeOverrides,
} from "./overrides.js";

/**
 * The optimAIzr mod for Claude Code (mods/optimaizr in the repo). Every session
 * running it keeps a small file under ~/.optimaizr/mod/sessions, so `live` can
 * tell whether accepting a swap reaches a running session. The mod reads its
 * entries in overrides.json before each request.
 */

export interface ModSession {
  id: string;
  version: string;
  cwd: string;
  startedAt: string;
  seenAt: string;
  endedAt?: string;
  /** Claude Code's own 5-hour and weekly meters, from 0.9.0 of the mod. */
  windows?: ClaudeWindows;
}

export function modSessionsDir(): string {
  return path.join(optimaizrDir(), "mod", "sessions");
}

// The mod rewrites its file every minute, so three missed beats mean it's gone.
const ALIVE_MS = 3 * 60_000;
// Files of sessions that stopped long ago are removed as they're read.
const KEEP_MS = 7 * 24 * 60 * 60_000;

function isModSession(v: unknown): v is ModSession {
  const s = v as ModSession;
  return (
    typeof s === "object" &&
    s !== null &&
    typeof s.id === "string" &&
    typeof s.cwd === "string" &&
    typeof s.seenAt === "string" &&
    !Number.isNaN(Date.parse(s.seenAt))
  );
}

/** Every session the mod has reported from, newest first. */
export function readModSessions(dir = modSessionsDir(), now = new Date()): ModSession[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const out: ModSession[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const s: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!isModSession(s)) continue;
      if (now.getTime() - Date.parse(s.seenAt) > KEEP_MS) {
        fs.rmSync(file, { force: true });
        continue;
      }
      out.push(s);
    } catch {
      // A file mid-write reads as broken; the next beat fixes it.
    }
  }
  return out.sort((a, b) => b.seenAt.localeCompare(a.seenAt));
}

/** Sessions with the mod loaded right now. */
export function activeModSessions(opts: { dir?: string; now?: Date } = {}): ModSession[] {
  const now = opts.now ?? new Date();
  return readModSessions(opts.dir, now).filter(
    (s) => !s.endedAt && now.getTime() - Date.parse(s.seenAt) < ALIVE_MS,
  );
}

// A reading older than this says little about the window now.
const WINDOWS_FRESH_MS = 15 * 60_000;

function isReading(v: unknown): v is ClaudeWindowReading {
  const r = v as ClaudeWindowReading;
  return typeof r === "object" && r !== null && Number.isFinite(r.percentUsed);
}

/**
 * Claude Code's real plan meters, from the newest recent reading any mod session
 * wrote. A meter whose reset time has passed is dropped: it has started over.
 */
export function latestClaudeWindows(opts: { dir?: string; now?: Date } = {}): ClaudeWindows | null {
  const now = (opts.now ?? new Date()).getTime();
  const readings = readModSessions(opts.dir, opts.now)
    .map((s) => s.windows)
    .filter((w): w is ClaudeWindows => {
      const at = Date.parse(w?.at ?? "");
      return Number.isFinite(at) && now - at < WINDOWS_FRESH_MS;
    })
    .sort((a, b) => b.at.localeCompare(a.at));
  const live = (r: unknown) =>
    isReading(r) && (!r.resetsAt || Date.parse(r.resetsAt) > now) ? r : undefined;
  for (const w of readings) {
    const fiveHour = live(w.fiveHour);
    const sevenDay = live(w.sevenDay);
    if (fiveHour || sevenDay) {
      return { at: w.at, ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}) };
    }
  }
  return null;
}

const label = (id: string) => priceFor(id)?.label ?? id;

/**
 * The repository a folder belongs to. Claude Code records the folder each call
 * ran in, which can be a subfolder, while the mod matches a session by the
 * root it started in.
 */
export function projectRoot(dir: string): string {
  for (let d = dir; ;) {
    if (fs.existsSync(path.join(d, ".git"))) return d;
    const up = path.dirname(d);
    if (up === d) return dir;
    d = up;
  }
}

/** `shop-api subagents: Opus 5.5 -> Sonnet 5.5`. */
export function describeClaudeOverride(o: ModelOverride): string {
  const who = o.subagent === true ? " subagents" : o.subagent === false ? " main" : "";
  const what = o.effort
    ? `${label(o.from)} at ${o.effort} effort`
    : `${label(o.from)} -> ${label(o.to)}`;
  return `${projectName(o.project)}${who}: ${what}`;
}

/**
 * A switch moves every request in its slice, so a finding must cover most of
 * that slice's spend first. Same bar as the global settings change, but per
 * project and per agent, where findings are far more uniform.
 */
const MIN_SLICE_SHARE = 0.8;

export interface ClaudeModRewriterOptions {
  /** Override the overrides file, for tests. */
  file?: string;
  /** Override where the mod's session files are, for tests. */
  sessionsDir?: string;
  minShare?: number;
  now?: () => Date;
  /** Mark what it writes as applied by `live --auto`. */
  auto?: boolean;
  /** Override overrideScope and neverOverride from config.json, for tests. */
  policy?: OverridePolicy;
}

/** Would the policy keep the mod from ever applying a switch on this slice? */
function ruledOut(p: OverridePolicy, s: { model: string; subagent?: boolean }): boolean {
  if (p.scope === "main" && s.subagent === true) return true;
  if (p.scope === "subagents" && s.subagent === false) return true;
  const id = s.model.toLowerCase();
  const label = (priceFor(s.model)?.label ?? s.model).toLowerCase();
  return p.never.some((n) => !n.startsWith("agent:") && (id.includes(n) || label.includes(n)));
}

/**
 * Apply a model swap, or lower reasoning effort, in running Claude Code sessions
 * through the mod, from their next request. Supported only while at least one
 * session has it loaded.
 */
export function claudeModRewriter(opts: ClaudeModRewriterOptions = {}): RequestRewriter {
  const file = opts.file ?? overridesPath();
  const now = opts.now ?? (() => new Date());
  const minShare = opts.minShare ?? MIN_SLICE_SHARE;
  const running = () => activeModSessions({ dir: opts.sessionsDir, now: now() });

  return {
    kind: "optimAIzr mod",

    supports(change: ProposedChange): boolean {
      if (change.kind !== "swap-model" && change.kind !== "lower-effort") return false;
      if (!change.traffic?.slices.some((s) => s.source === "claude-code")) return false;
      return running().length > 0;
    },

    install(change: ProposedChange, finding: OptimizationFinding) {
      const slices = change.traffic?.slices.filter((s) => s.source === "claude-code") ?? [];
      const at = now().toISOString();
      const added: ModelOverride[] = [];
      const narrow: TrafficSlice[] = [];
      const policy = opts.policy ?? overridePolicy();
      let pinned = 0;

      // An effort switch keeps the model and asks it to think less.
      const effort = change.kind === "lower-effort" ? (finding.candidate?.to ?? "low") : undefined;

      for (const s of slices) {
        const to = effort ? s.model : (finding.candidate?.targetFor?.(s.model) ?? change.toModelId);
        if (!to || priceFor(to)?.provider !== "anthropic") continue;
        if (!effort && to === s.model) continue;
        if (ruledOut(policy, s)) {
          pinned += 1;
          continue;
        }
        if ((s.share ?? 1) < minShare) {
          narrow.push(s);
          continue;
        }
        added.push({
          rule: finding.rule,
          source: "claude-code",
          project: projectRoot(s.project),
          ...(s.subagent !== undefined
            ? { subagent: s.subagent }
            : policy.scope !== "both"
              ? { subagent: policy.scope === "subagents" }
              : {}),
          from: s.model,
          to,
          ...(effort ? { effort } : {}),
          ...(opts.auto ? { auto: true } : {}),
          at,
        });
      }

      if (added.length === 0) {
        const top = Math.max(0, ...narrow.map((s) => s.share ?? 0));
        return {
          ok: false,
          declined: true,
          detail:
            pinned > 0 && narrow.length === 0
              ? "overrideScope or neverOverride in ~/.optimaizr/config.json rules this switch out"
              : narrow.length > 0
                ? `the flagged calls are only ${Math.round(top * 100)}% of their project's spend ` +
                  `on that model, so a switch would move work the rule never called mechanical`
                : effort
                  ? "no Claude Code call in this finding runs on an Anthropic model"
                  : "no Claude Code call in this finding has an Anthropic model to move to",
        };
      }

      try {
        const kept = readOverrides(file).filter((o) => !added.some((a) => sameSlot(o, a)));
        writeOverrides([...kept, ...added], file);
      } catch (err) {
        return {
          ok: false,
          detail: `could not write ${file}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      const n = running().length;
      return {
        ok: true,
        detail:
          `${added.map(describeClaudeOverride).join(", ")}. ` +
          `${n} Claude Code session${n === 1 ? "" : "s"} running the optimAIzr mod ` +
          `switch${n === 1 ? "es" : ""} from the next request, no restart. ` +
          // A new model can't reuse the cached conversation. /effort keeps it, low
          // too; the mod's own switch to low cost one uncached read on 2.1.286.
          (effort
            ? "In its one test, the mod's switch read the conversation once without the cache; /effort typed in the session keeps it. "
            : "Subagents switch now. A conversation already under way switches once reloading " +
              "it into the new model's cache pays back within 10 requests; until then the mod " +
              "shows it as waiting. ") +
          `Harder task? \`/optimaizr off\` in a session goes back for that session; ` +
          `\`optimaizr undo ${finding.rule}\` reverts it everywhere.`,
      };
    },
  };
}

/**
 * Whether `live --auto` may apply a finding without asking: a model or effort
 * switch, not low confidence, covering Claude Code traffic, with the mod running.
 */
export function autoEligible(
  rec: {
    finding: OptimizationFinding;
    traffic: { slices: TrafficSlice[] };
    withheld?: unknown;
  },
  running: number,
): boolean {
  const kind = rec.finding.candidate?.kind;
  return (
    !rec.withheld &&
    rec.finding.tier !== "test" &&
    (kind === "swap-model" || kind === "lower-effort") &&
    rec.finding.savings.confidence !== "low" &&
    rec.traffic.slices.some((s) => s.source === "claude-code") &&
    running > 0
  );
}
