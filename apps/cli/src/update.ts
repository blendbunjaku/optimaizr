import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { blue, bold, dim, yellow } from "@optimaizr/core";
import { optimaizrDir } from "@optimaizr/local";
import { VERSION } from "./version.js";

/**
 * Update awareness. At most once a day a detached process asks the npm registry
 * for the latest version number; nothing about you or your usage is sent, and a
 * command never waits for it. The answer is shown, once a day, on a later run.
 */

const DAY = 86_400_000;
const REGISTRY = "https://registry.npmjs.org/optimaizr/latest";

export interface UpdateState {
  checkedAt?: string;
  latest?: string;
  /** The last version that ran here, so an upgrade can say what's new once. */
  seenVersion?: string;
  noticedAt?: string;
}

/** A few lines on what a version changed, shown once after upgrading to it. */
const WHATS_NEW: Record<string, string[]> = {
  "0.9.0": [
    "Your Claude plan is detected, no --plan needed.",
    "Savings in exact dollars, split by how sure they are, plus the levers worth testing.",
    "live shows its work: a status line, context warnings, and Y to compact earlier.",
    "Detection is stricter, so figures are lower than 0.8 and hold up when checked.",
  ],
  "0.12.1": [
    "The profile opens with all it found, never counted twice, as more work per 5-hour window.",
    "Your 5-hour limit is learned from Claude Code's transcripts, nothing to set up.",
    "Guard warns once a window when the last hour's pace runs the limit out before it resets.",
    'Holds say their share of your 5-hour limit, and a bare "continue" goes through.',
    "The weekly line counts your stops at the limit, against the week before.",
  ],
  "0.13.0": [
    "optimAIzr for VS Code: the cache countdown, context and 5-hour window in its status bar.",
    "Search optimAIzr in VS Code's Extensions, or: code --install-extension optimAIzr.optimaizr-vscode",
    "Big opencode and Codex histories, 100k+ calls, are read again instead of left out.",
    "On Windows, guard and the update check no longer open a console window.",
  ],
  "0.13.1": [
    "Settings kept in a dotfiles repo: optimaizr guard print shows the hooks, nothing is written.",
    '"manageSettings": false in ~/.optimaizr/config.json stops every write to Claude Code and Codex settings.',
    "Settings are written in one step, and a symlinked settings file stays a symlink.",
    "Guard keeps a hash of a held command, not its text, and drops receipts after 30 days.",
    "Fable 5.2 and GPT-6.1 priced, and a model with no price yet says so.",
    "Claude Code's Fable limit: profile and live say when Fable is back.",
  ],
  "0.14.0": [
    "results prices a finished piece of work too: a conversation that ended on a passing test, build or typecheck.",
    "optimaizr results --since 2026-10-20 --label rtk measures a change you made anywhere else.",
    "sessions shows pieces of work and what fix loops cost: a check failed, files changed, it passed.",
  ],
  "0.15.0": [
    "optimaizr cases: every finding and change, from waiting to measuring to proven, with a plan for each.",
    "The days before a change are saved as numbers, so it can still be judged once the logs are gone.",
    "results --since dates are kept as cases. cases forget <label> drops one.",
    "Rework counts: a passed piece reopened on a failing check within a day is charged back to it.",
  ],
  "0.15.1": [
    "Opus 5.6, Sonnet 5.6, GPT-6.3 Astra and the GPT-6.2 models priced.",
    "Sonnet 5.5 cache reads are $0.10/M, not $0.20/M: Sonnet costs and switch estimates were off.",
    "A newer GPT version is priced as the one before it, and says so.",
    "GPT-6.3 Astra's easy calls step down to GPT-6.2 Sol, not gpt-5-mini.",
  ],
};

export function updatePath(): string {
  return path.join(optimaizrDir(), "update.json");
}

export function readUpdateState(file = updatePath()): UpdateState {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

function writeUpdateState(file: string, state: UpdateState): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state, null, 2) + "\n");
  } catch {
    /* an unwritable home must not break a command */
  }
}

/** True when `a` is a later release than `b` (x.y.z, pre-release tags ignored). */
const VERSION_SHAPE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;

export function newer(a: string, b: string): boolean {
  const parts = (v: string) =>
    v
      .split("-")[0]!
      .split(".")
      .map((n) => Number(n) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  }
  return false;
}

/** Off in CI, for --json, when output isn't a terminal, or when switched off. */
export function updatesEnabled(opts: {
  env: NodeJS.ProcessEnv;
  isTTY: boolean;
  json: boolean;
  configured?: boolean;
}): boolean {
  const off = opts.env.OPTIMAIZR_NO_UPDATE_CHECK;
  if (off && off !== "0" && off.toLowerCase() !== "false") return false;
  if (opts.env.CI) return false;
  return opts.isTTY && !opts.json && opts.configured !== false;
}

/**
 * What to print after a command: what's new after an upgrade, then a newer
 * release. `usedBefore` covers upgrades from versions that kept no record.
 */
export function updateLines(
  state: UpdateState,
  now: number,
  opts: { version?: string; usedBefore?: boolean } = {},
): string[] {
  const version = opts.version ?? VERSION;
  const out: string[] = [];
  const seen = state.seenVersion ?? (opts.usedBefore ? "0.0.0" : undefined);
  if (seen && seen !== version && newer(version, seen)) {
    const notes = WHATS_NEW[version];
    out.push(`  ${yellow("✨")} ${bold(`optimAIzr ${version}`)} ${dim("· what's new")}`);
    for (const line of notes ?? [`Updated from ${seen}.`]) {
      out.push(`     ${dim(line)}`);
    }
    out.push(`     ${dim("Everything that changed:")} ${blue("optimaizr changelog")}`);
  }
  const due = !state.noticedAt || now - Date.parse(state.noticedAt) > DAY;
  // The number came over the network and ends up in a command someone pastes.
  const latest = state.latest && VERSION_SHAPE.test(state.latest) ? state.latest : null;
  if (latest && newer(latest, version) && due) {
    if (out.length) out.push("");
    out.push(
      `  ${yellow("✨")} ${bold(`optimAIzr ${latest} is available`)} ${dim(`· you have ${version}`)}`,
    );
    out.push(
      `     ${blue(`npm i -g optimaizr@${latest}`)} ${dim("· what's in it: optimaizr changelog")}`,
    );
  }
  return out;
}

/**
 * After a command: print any notice, remember what was shown, and start a
 * background check when the last one is over a day old.
 */
export function afterCommand(cliPath: string, file = updatePath(), now = Date.now()): void {
  const state = readUpdateState(file);
  const usedBefore = !fs.existsSync(file) && fs.existsSync(path.dirname(file));
  const lines = updateLines(state, now, { usedBefore });
  if (lines.length) {
    console.log("");
    for (const line of lines) console.log(line);
    console.log("");
  }
  const next: UpdateState = { ...state, seenVersion: VERSION };
  if (state.latest && newer(state.latest, VERSION) && lines.some((l) => l.includes("available"))) {
    next.noticedAt = new Date(now).toISOString();
  }
  writeUpdateState(file, next);

  const stale = !state.checkedAt || now - Date.parse(state.checkedAt) > DAY;
  if (!stale) return;
  try {
    const child = spawn(process.execPath, [cliPath, "__update-check"], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
  } catch {
    /* no background check this time */
  }
}

/** The background half: one request for one version number, with a short timeout. */
export async function runUpdateCheck(file = updatePath()): Promise<void> {
  const state = readUpdateState(file);
  try {
    const res = await fetch(REGISTRY, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) throw new Error(String(res.status));
    const body = (await res.json()) as { version?: unknown };
    const latest = typeof body.version === "string" ? body.version : undefined;
    writeUpdateState(file, {
      ...readUpdateState(file),
      latest,
      checkedAt: new Date().toISOString(),
    });
  } catch {
    // Offline or blocked: try again tomorrow rather than on every command.
    writeUpdateState(file, { ...state, checkedAt: new Date().toISOString() });
  }
}
