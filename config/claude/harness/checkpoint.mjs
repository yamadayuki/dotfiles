const { fs, path } = globalThis;

export function getCheckpointPath(ctx) {
  return path.join(ctx.worktreesDir, ".harness-checkpoint.json");
}

export async function loadCheckpoint(ctx) {
  const file = getCheckpointPath(ctx);
  if (!(await fs.pathExists(file))) {
    return {
      repo: ctx.repo,
      updatedAt: null,
      stopAfterCurrent: false,
      plan: null,
      activeTask: null,
    };
  }
  try {
    const data = await fs.readJson(file);
    return {
      repo: ctx.repo,
      updatedAt: data.updatedAt ?? null,
      stopAfterCurrent: Boolean(data.stopAfterCurrent),
      plan: data.plan ?? null,
      activeTask: data.activeTask ?? null,
    };
  } catch {
    return {
      repo: ctx.repo,
      updatedAt: null,
      stopAfterCurrent: false,
      plan: null,
      activeTask: null,
    };
  }
}

export async function saveCheckpoint(ctx, patch) {
  await fs.ensureDir(ctx.worktreesDir);
  const current = await loadCheckpoint(ctx);
  const next = {
    ...current,
    ...patch,
    repo: ctx.repo,
    updatedAt: new Date().toISOString(),
  };
  await fs.writeJson(getCheckpointPath(ctx), next, { spaces: 2 });
  return next;
}

export async function savePlanToCheckpoint(ctx, plannedNumbers, depMap, reasonMap) {
  const depsObj = {};
  for (const [k, v] of depMap.entries()) {
    depsObj[String(k)] = v;
  }
  const reasonsObj = {};
  for (const [k, v] of reasonMap.entries()) {
    reasonsObj[String(k)] = v;
  }
  return saveCheckpoint(ctx, {
    plan: {
      plannedNumbers,
      deps: depsObj,
      reasons: reasonsObj,
    },
  });
}

export function restorePlanFromCheckpoint(checkpoint) {
  if (!checkpoint?.plan?.plannedNumbers?.length) return null;
  const depMap = new Map();
  for (const [k, v] of Object.entries(checkpoint.plan.deps ?? {})) {
    depMap.set(Number(k), Array.isArray(v) ? v.map(Number) : []);
  }
  const reasonMap = new Map();
  for (const [k, v] of Object.entries(checkpoint.plan.reasons ?? {})) {
    reasonMap.set(Number(k), String(v));
  }
  return {
    plannedNumbers: checkpoint.plan.plannedNumbers.map(Number),
    depMap,
    reasonMap,
  };
}
