#!/usr/bin/env zx

const { $, chalk, fs, path, sleep } = globalThis;
import { createWakeLock } from "./caffeinate.mjs";
import {
  getCheckpointPath,
  loadCheckpoint,
  restorePlanFromCheckpoint,
  saveCheckpoint,
  savePlanToCheckpoint,
} from "./checkpoint.mjs";
import {
  claimIssue,
  fetchNextQueue,
  isIssueClosed,
  markIssueBlocked,
  markIssueMerged,
  pauseIssue,
} from "./github.mjs";
import { errLog, log, notifyDesktop, warn } from "./log.mjs";
import { parseOptions } from "./options.mjs";
import { planIssueOrder, printExecutionPlan } from "./planner.mjs";
import {
  computeWaitMs,
  formatDuration,
  formatResumeClock,
  probeClaudeAvailability,
} from "./rate-limit.mjs";
import { cleanupWorktree, resolveRepoContext, syncMainBranch } from "./repo.mjs";
import { runIssueSession } from "./session.mjs";

$.verbose = false;

async function waitUntilTarget(ctx, targetMs, label) {
  let lastLogAt = Date.now();
  let loggedFinalMinute = false;

  while (Date.now() < targetMs) {
    const cp = await loadCheckpoint(ctx);
    if (cp.stopAfterCurrent) {
      return { stopped: true };
    }

    const remaining = targetMs - Date.now();
    if (remaining <= 0) break;

    await sleep(Math.min(30_000, remaining));

    const postRemaining = targetMs - Date.now();
    if (postRemaining <= 0) break;

    const now = Date.now();
    if (postRemaining <= 60_000 && !loggedFinalMinute) {
      loggedFinalMinute = true;
      lastLogAt = now;
      log(
        `${label}: remaining ${formatDuration(postRemaining)} (resuming at ${formatResumeClock(targetMs)})...`,
      );
    } else if (now - lastLogAt >= 5 * 60_000) {
      lastLogAt = now;
      log(
        `${label}: remaining ${formatDuration(postRemaining)} (resuming at ${formatResumeClock(targetMs)})...`,
      );
    }
  }

  const cpAfter = await loadCheckpoint(ctx);
  if (cpAfter.stopAfterCurrent) {
    return { stopped: true };
  }
  return { stopped: false };
}

async function main() {
  const opts = parseOptions();
  const ctx = await resolveRepoContext();

  if (opts.stop) {
    await saveCheckpoint(ctx, { stopAfterCurrent: true });
    log(
      `Graceful stop requested for ${chalk.bold(ctx.repo)}. The running harness will stop cleanly after the current Issue finishes.`,
    );
    return;
  }

  log(
    `Repository: ${chalk.bold(ctx.repo)} (default branch: ${ctx.defaultBranch}, merge: ${ctx.mergeMethod})`,
  );

  let checkpoint = await loadCheckpoint(ctx);
  if (checkpoint.stopAfterCurrent) {
    checkpoint = await saveCheckpoint(ctx, { stopAfterCurrent: false });
  }

  let plannedNumbers = [];
  let depMap = new Map();
  let reasonMap = new Map();
  const mergedIssues = new Set();
  const blockedIssues = new Set();
  const skippedNoticePrinted = new Set();

  // Restore cached plan from checkpoint unless --replan is passed
  if (!opts.replan) {
    const restored = restorePlanFromCheckpoint(checkpoint);
    if (restored) {
      plannedNumbers = restored.plannedNumbers;
      depMap = restored.depMap;
      reasonMap = restored.reasonMap;
    }
  }

  async function ensurePlan(rawQueue, isInitial = false) {
    if (rawQueue.length === 0) return [];
    const knownSet = new Set(plannedNumbers);
    const hasUnplanned = rawQueue.some((i) => !knownSet.has(i.number));

    if (plannedNumbers.length === 0 || hasUnplanned) {
      const plan = await planIssueOrder(ctx, rawQueue, opts);
      plannedNumbers = plan.orderedIssues.map((i) => i.number);
      depMap = plan.depMap;
      reasonMap = plan.reasonMap;
      await savePlanToCheckpoint(ctx, plannedNumbers, depMap, reasonMap);
      printExecutionPlan(plan.orderedIssues, depMap, reasonMap);
    } else if (isInitial) {
      log(
        `Loaded saved execution plan from checkpoint (${getCheckpointPath(ctx)}) — use --replan to recompute`,
      );
      const rank = new Map(plannedNumbers.map((num, idx) => [num, idx]));
      const sorted = [...rawQueue].sort(
        (a, b) => (rank.get(a.number) ?? 999999) - (rank.get(b.number) ?? 999999),
      );
      printExecutionPlan(sorted, depMap, reasonMap);
    }

    const rank = new Map(plannedNumbers.map((num, idx) => [num, idx]));
    return [...rawQueue].sort(
      (a, b) => (rank.get(a.number) ?? 999999) - (rank.get(b.number) ?? 999999),
    );
  }

  if (opts.dryRun) {
    const activeNum = checkpoint.activeTask?.issueNumber ?? null;
    const rawQueue = await fetchNextQueue(ctx, opts, activeNum);
    if (rawQueue.length === 0) {
      log("No eligible Ready issues found.");
      return;
    }
    await ensurePlan(rawQueue, true);
    if (checkpoint.activeTask) {
      log(
        `Paused task in checkpoint: #${checkpoint.activeTask.issueNumber} (${checkpoint.activeTask.issueTitle})`,
      );
    }
    return;
  }

  let processedCount = 0;
  let isFirstIteration = true;
  let consecutiveLimitHits = 0;
  let applyFresh = opts.fresh;
  const wakeLock = createWakeLock(opts);
  wakeLock.acquire();

  try {
    while (true) {
      checkpoint = await loadCheckpoint(ctx);
      const activeNum = checkpoint.activeTask?.issueNumber ?? null;
      const rawQueue = await fetchNextQueue(ctx, opts, activeNum);
      const orderedQueue = await ensurePlan(rawQueue, isFirstIteration);
      isFirstIteration = false;
      const queueSet = new Set(orderedQueue.map((i) => i.number));

      let nextIssue = null;

      // 1. Prioritize resuming a paused activeTask if it exists in the queue
      if (activeNum !== null && !applyFresh) {
        const pausedCandidate = orderedQueue.find((i) => i.number === activeNum);
        if (pausedCandidate) {
          nextIssue = pausedCandidate;
        }
      }

      // 2. Otherwise pick the first issue whose prerequisites are all satisfied
      if (!nextIssue) {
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
      }

      if (!nextIssue) {
        if (opts.watch && !opts.issue) {
          if (!opts.remoteControl) {
            wakeLock.release();
          }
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

      wakeLock.acquire();

      const hasResumeWorktree =
        checkpoint.activeTask?.issueNumber === nextIssue.number &&
        !applyFresh &&
        checkpoint.activeTask?.worktreePath &&
        (await fs.pathExists(checkpoint.activeTask.worktreePath));
      const resumeTask = hasResumeWorktree
        ? {
            ...checkpoint.activeTask,
            forceResume: Boolean(
              checkpoint.activeTask?.resumeReason === "rate_limit" ||
                checkpoint.activeTask?.resumeReason === "transient",
            ),
          }
        : null;

      const reason = reasonMap.get(nextIssue.number);
      log(
        `${resumeTask ? "Resuming" : "Claiming"} Issue #${nextIssue.number}: ${chalk.bold(nextIssue.title)}${reason ? chalk.gray(` (${reason})`) : ""}`,
      );
      await claimIssue(ctx, nextIssue, opts);

      await saveCheckpoint(ctx, {
        activeTask: {
          issueNumber: nextIssue.number,
          issueTitle: nextIssue.title,
          sessionId: resumeTask?.sessionId ?? null,
          retryCount: resumeTask?.retryCount ?? 0,
          worktreePath: path.join(ctx.worktreesDir, `issue-${nextIssue.number}`),
          resumeReason: resumeTask?.resumeReason ?? null,
        },
      });
      applyFresh = false;

      const { finalState, worktreePath } = await runIssueSession(
        ctx,
        nextIssue,
        opts,
        resumeTask,
      );

      if (finalState.status === "merged") {
        consecutiveLimitHits = 0;
        mergedIssues.add(nextIssue.number);
        await saveCheckpoint(ctx, { activeTask: null });
        log(
          `${chalk.green("✔")} Issue #${nextIssue.number} merged (${finalState.prUrl ?? "PR merged"})!`,
        );
        await markIssueMerged(ctx, nextIssue, opts);
        await cleanupWorktree(ctx, nextIssue.number, worktreePath);
        await syncMainBranch(ctx);
        await notifyDesktop(
          "Claude Harness: Merged",
          `#${nextIssue.number} ${nextIssue.title} was merged.`,
        );
        processedCount++;
      } else if (finalState.status === "blocked") {
        consecutiveLimitHits = 0;
        blockedIssues.add(nextIssue.number);
        await saveCheckpoint(ctx, { activeTask: null });
        warn(
          `Issue #${nextIssue.number} marked as Blocked: ${finalState.reason ?? "Needs human attention"}`,
        );
        await markIssueBlocked(ctx, nextIssue, finalState, worktreePath, opts);
        await notifyDesktop(
          "Claude Harness: Blocked",
          `#${nextIssue.number} is blocked and was skipped.`,
        );
        processedCount++;
      } else if (finalState.status === "rate_limited") {
        const savedSessionId = finalState.sessionId ?? resumeTask?.sessionId ?? null;
        let currentKind = finalState.rateLimitKind ?? "rate_limit";
        const currentError = finalState.rateLimitError ?? currentKind;
        let currentResetAt = finalState.resetAt ? new Date(finalState.resetAt) : null;
        let currentMessage = finalState.rateLimitMessage ?? "";

        await saveCheckpoint(ctx, {
          activeTask: {
            issueNumber: nextIssue.number,
            issueTitle: nextIssue.title,
            sessionId: savedSessionId,
            retryCount: finalState.retryCount ?? 0,
            worktreePath,
            resumeReason: currentKind,
          },
        });

        let shouldStopWait = false;
        while (true) {
          const { waitMs, hasKnownReset } = computeWaitMs({
            kind: currentKind,
            errorType: currentError,
            resetAt: currentResetAt,
            consecutiveHits: consecutiveLimitHits,
            bufferSec: opts.limitBuffer,
          });

          if (opts.maxLimitWait > 0 && waitMs > opts.maxLimitWait * 60_000) {
            const resetClock = formatResumeClock(
              currentResetAt ? currentResetAt.getTime() : Date.now() + waitMs,
            );
            await pauseIssue(ctx, nextIssue, opts);
            warn(
              `Limit wait (${formatDuration(waitMs)}, resets around ${resetClock}) exceeds --max-limit-wait ${opts.maxLimitWait}m.`,
            );
            log(
              `Checkpoint saved for Issue #${nextIssue.number}. Re-run after ${resetClock}, or pass --max-limit-wait 0 for unlimited wait.`,
            );
            await notifyDesktop(
              "Claude Harness: Limit Exceeded",
              `#${nextIssue.number} paused (resets around ${resetClock}; exceeds --max-limit-wait).`,
            );
            shouldStopWait = true;
            break;
          }

          consecutiveLimitHits += 1;
          const targetMs = Date.now() + waitMs;
          const condensedMsg = String(currentMessage || "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 160);
          warn(
            `Issue #${nextIssue.number} hit ${currentError}${condensedMsg ? ` (${condensedMsg})` : ""}. Waiting ${formatDuration(waitMs)} (until ${formatResumeClock(targetMs)}) before auto-resuming...`,
          );
          await notifyDesktop(
            "Claude Harness: Limit Reached",
            `#${nextIssue.number} paused (${currentError}). Auto-resuming at ${formatResumeClock(targetMs)}.`,
          );

          wakeLock.acquire();
          const waitRes = await waitUntilTarget(
            ctx,
            targetMs,
            `Waiting (${currentError}) for #${nextIssue.number}`,
          );

          if (waitRes.stopped) {
            await saveCheckpoint(ctx, { stopAfterCurrent: false });
            await pauseIssue(ctx, nextIssue, opts);
            log(
              `Graceful stop requested (--stop) during limit wait. Paused Issue #${nextIssue.number} in checkpoint.`,
            );
            await notifyDesktop(
              "Claude Harness: Stopped",
              `Paused #${nextIssue.number} during limit wait.`,
            );
            shouldStopWait = true;
            break;
          }

          if (!hasKnownReset && currentKind === "rate_limit") {
            log("Probing Claude availability after backoff wait...");
            const probe = await probeClaudeAvailability(opts);
            if (!probe.ok && probe.isLimit) {
              currentResetAt = probe.resetAt;
              currentMessage = probe.output || currentMessage;
              warn("Claude limit is still active after backoff wait; extending wait...");
              continue;
            }
          }

          break;
        }

        if (shouldStopWait) {
          break;
        }

        log(`Limit wait complete. Auto-resuming Issue #${nextIssue.number}...`);
        continue;
      } else if (finalState.status === "fatal_error") {
        const savedSessionId = finalState.sessionId ?? resumeTask?.sessionId ?? null;
        await saveCheckpoint(ctx, {
          activeTask: {
            issueNumber: nextIssue.number,
            issueTitle: nextIssue.title,
            sessionId: savedSessionId,
            retryCount: finalState.retryCount ?? 0,
            worktreePath,
            resumeReason: null,
          },
        });
        await pauseIssue(ctx, nextIssue, opts);
        errLog(
          `Fatal API error on Issue #${nextIssue.number} (${finalState.rateLimitError ?? "unknown"}): ${finalState.rateLimitMessage || "Stopped"}`,
        );
        if (finalState.rateLimitError === "authentication_failed") {
          log(`Run ${chalk.bold("claude auth login")} and re-run claude-harness.`);
        }
        await notifyDesktop(
          "Claude Harness: Fatal Error",
          `#${nextIssue.number} stopped (${finalState.rateLimitError ?? "fatal error"}).`,
        );
        break;
      } else {
        // User exited TUI manually (/exit or Ctrl+D) -> save checkpoint for seamless resume
        const savedSessionId = finalState.sessionId ?? resumeTask?.sessionId ?? null;
        await saveCheckpoint(ctx, {
          activeTask: {
            issueNumber: nextIssue.number,
            issueTitle: nextIssue.title,
            sessionId: savedSessionId,
            retryCount: finalState.retryCount ?? 0,
            worktreePath,
            resumeReason: "manual",
          },
        });
        await pauseIssue(ctx, nextIssue, opts);
        warn(`Paused Issue #${nextIssue.number} (${nextIssue.title}).`);
        log(`Worktree & session saved in checkpoint: ${worktreePath}`);
        log(`Run ${chalk.bold("claude-harness")} again with the same flags to resume where you left off.`);
        break;
      }

      if (opts.issue) {
        break;
      }

      const latestCp = await loadCheckpoint(ctx);
      if (latestCp.stopAfterCurrent) {
        await saveCheckpoint(ctx, { stopAfterCurrent: false });
        log(
          `Graceful stop requested (--stop). Stopping cleanly after completing Issue #${nextIssue.number}.`,
        );
        await notifyDesktop(
          "Claude Harness: Stopped",
          `Stopped cleanly after completing #${nextIssue.number}.`,
        );
        break;
      }
    }
  } finally {
    wakeLock.release();
  }
}

main().catch((err) => {
  errLog(err?.message ?? String(err));
  process.exit(1);
});
