#!/usr/bin/env zx

const { $, chalk, sleep } = globalThis;
import {
  claimIssue,
  fetchNextQueue,
  isIssueClosed,
  markIssueBlocked,
  markIssueMerged,
} from "./github.mjs";
import { errLog, log, notifyDesktop, warn } from "./log.mjs";
import { parseOptions } from "./options.mjs";
import { planIssueOrder, printExecutionPlan } from "./planner.mjs";
import { cleanupWorktree, resolveRepoContext } from "./repo.mjs";
import { runIssueSession } from "./session.mjs";

$.verbose = false;

async function main() {
  const opts = parseOptions();
  const ctx = await resolveRepoContext();
  log(
    `Repository: ${chalk.bold(ctx.repo)} (default branch: ${ctx.defaultBranch}, merge: ${ctx.mergeMethod})`,
  );

  let plannedNumbers = [];
  let depMap = new Map();
  let reasonMap = new Map();
  const mergedIssues = new Set();
  const blockedIssues = new Set();
  const skippedNoticePrinted = new Set();

  async function ensurePlan(rawQueue) {
    if (rawQueue.length === 0) return [];
    const knownSet = new Set(plannedNumbers);
    const hasUnplanned = rawQueue.some((i) => !knownSet.has(i.number));

    if (plannedNumbers.length === 0 || hasUnplanned) {
      const plan = await planIssueOrder(ctx, rawQueue, opts);
      plannedNumbers = plan.orderedIssues.map((i) => i.number);
      depMap = plan.depMap;
      reasonMap = plan.reasonMap;
      printExecutionPlan(plan.orderedIssues, depMap, reasonMap);
    }

    const rank = new Map(plannedNumbers.map((num, idx) => [num, idx]));
    return [...rawQueue].sort(
      (a, b) => (rank.get(a.number) ?? 999999) - (rank.get(b.number) ?? 999999),
    );
  }

  if (opts.dryRun) {
    const rawQueue = await fetchNextQueue(ctx, opts);
    if (rawQueue.length === 0) {
      log("No eligible Ready issues found.");
      return;
    }
    await ensurePlan(rawQueue);
    return;
  }

  let processedCount = 0;

  while (true) {
    const rawQueue = await fetchNextQueue(ctx, opts);
    const orderedQueue = await ensurePlan(rawQueue);
    const queueSet = new Set(orderedQueue.map((i) => i.number));

    // Pick the first issue whose prerequisites are all satisfied (closed/merged)
    let nextIssue = null;
    for (const candidate of orderedQueue) {
      const deps = depMap.get(candidate.number) ?? [];
      let unmetDep = null;

      for (const dep of deps) {
        if (mergedIssues.has(dep)) continue;
        if (blockedIssues.has(dep) || queueSet.has(dep)) {
          unmetDep = dep;
          break;
        }
        const closed = await isIssueClosed(ctx.repo, dep);
        if (closed) {
          mergedIssues.add(dep);
        } else {
          unmetDep = dep;
          break;
        }
      }

      if (unmetDep !== null) {
        if (!skippedNoticePrinted.has(`${candidate.number}:${unmetDep}`)) {
          warn(
            `Skipping Issue #${candidate.number} (${candidate.title}) — waiting on prerequisite Issue #${unmetDep}.`,
          );
          skippedNoticePrinted.add(`${candidate.number}:${unmetDep}`);
        }
        continue;
      }

      nextIssue = candidate;
      break;
    }

    if (!nextIssue) {
      if (opts.watch && !opts.issue) {
        log(`No runnable issues right now. Polling again in ${opts.interval}s... (Ctrl+C to stop)`);
        await sleep(opts.interval * 1000);
        continue;
      }
      log(`All eligible tasks processed (${processedCount} completed).`);
      await notifyDesktop(
        "Claude Harness",
        `Queue completed (${processedCount} issue(s) processed) in ${ctx.repo}`,
      );
      break;
    }

    const reason = reasonMap.get(nextIssue.number);
    log(
      `Claiming Issue #${nextIssue.number}: ${chalk.bold(nextIssue.title)}${reason ? chalk.gray(` (${reason})`) : ""}`,
    );
    await claimIssue(ctx, nextIssue, opts);

    const { finalState, worktreePath } = await runIssueSession(ctx, nextIssue, opts);

    if (finalState.status === "merged") {
      mergedIssues.add(nextIssue.number);
      log(
        `${chalk.green("✔")} Issue #${nextIssue.number} merged (${finalState.prUrl ?? "PR merged"})!`,
      );
      await markIssueMerged(ctx, nextIssue, opts);
      await cleanupWorktree(ctx, nextIssue.number, worktreePath);
      await notifyDesktop(
        "Claude Harness: Merged",
        `#${nextIssue.number} ${nextIssue.title} was merged.`,
      );
      processedCount++;
    } else if (finalState.status === "blocked") {
      blockedIssues.add(nextIssue.number);
      warn(
        `Issue #${nextIssue.number} marked as Blocked: ${finalState.reason ?? "Needs human attention"}`,
      );
      await markIssueBlocked(ctx, nextIssue, finalState, worktreePath, opts);
      await notifyDesktop(
        "Claude Harness: Blocked",
        `#${nextIssue.number} is blocked and was skipped.`,
      );
      processedCount++;
    } else {
      warn(
        `Session for Issue #${nextIssue.number} exited manually while status="${finalState.status}".`,
      );
      warn(`Worktree kept at: ${worktreePath}`);
      await $`gh issue edit ${String(nextIssue.number)} --repo ${ctx.repo} --remove-label ${opts.inProgressLabel}`
        .nothrow()
        .quiet();
      break;
    }

    if (opts.issue) {
      break;
    }
  }
}

main().catch((err) => {
  errLog(err?.message ?? String(err));
  process.exit(1);
});
