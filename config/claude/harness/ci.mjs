const { $ } = globalThis;

export const FAILED_STATES = new Set([
  "FAILURE",
  "ERROR",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);

export function evaluateRollup(rollup) {
  if (!rollup?.length) return "none";
  let pending = false;
  for (const c of rollup) {
    const state =
      c.__typename === "StatusContext"
        ? String(c.state ?? "").toUpperCase()
        : String(c.status ?? "").toUpperCase() === "COMPLETED"
          ? String(c.conclusion ?? "").toUpperCase()
          : "PENDING";
    if (FAILED_STATES.has(state)) return "failure";
    if (
      state === "PENDING" ||
      state === "EXPECTED" ||
      state === "IN_PROGRESS" ||
      state === "QUEUED"
    ) {
      pending = true;
    }
  }
  return pending ? "pending" : "success";
}

export function evaluateWorkflowRuns(allRuns) {
  const runs = (allRuns ?? []).filter((r) => r.event !== "schedule");
  if (!runs.length) return { state: "none", failedRunId: null, failedNames: [] };

  const headSha = runs[0]?.headSha ?? null;
  const latest = [];
  const seen = new Set();

  for (const r of runs) {
    if (r.headSha !== headSha || seen.has(r.workflowName)) continue;
    seen.add(r.workflowName);
    const st =
      String(r.status ?? "").toLowerCase() !== "completed"
        ? "pending"
        : FAILED_STATES.has(String(r.conclusion ?? "").toUpperCase())
          ? "failure"
          : "success";
    latest.push({ ...r, computedState: st });
  }

  const failed = latest.filter((r) => r.computedState === "failure");
  if (failed.length > 0) {
    return {
      state: "failure",
      failedRunId: failed[0].databaseId,
      failedNames: failed.map((r) => r.workflowName),
    };
  }
  if (latest.some((r) => r.computedState === "pending")) {
    return { state: "pending", failedRunId: null, failedNames: [] };
  }
  return { state: "success", failedRunId: null, failedNames: [] };
}

export async function fetchFailedCiLog(repo, failedRunId, prNumber) {
  if (failedRunId) {
    const logRes = await $`gh run view ${String(failedRunId)} --repo ${repo} --log-failed`
      .nothrow()
      .quiet();
    if (logRes.exitCode === 0 && logRes.stdout.trim()) {
      const lines = logRes.stdout.trim().split("\n");
      return lines.slice(-120).join("\n");
    }
  }
  const checksRes = await $`gh pr checks ${String(prNumber)} --repo ${repo}`.nothrow().quiet();
  return (checksRes.stdout || checksRes.stderr || "Failed to retrieve detailed CI logs.").trim();
}
