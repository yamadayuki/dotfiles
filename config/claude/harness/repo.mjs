const { $, fs, os, path } = globalThis;
import { log, warn } from "./log.mjs";

const WORKTREES_ROOT = path.join(os.homedir(), ".herdr", "worktrees");

export async function resolveRepoContext() {
  const commonDirRes = await $`git rev-parse --path-format=absolute --git-common-dir`.nothrow().quiet();
  if (commonDirRes.exitCode !== 0) {
    throw new Error("Not inside a git repository.");
  }
  const commonDir = commonDirRes.stdout.trim();
  const mainRoot = commonDir.endsWith("/.git") ? commonDir.slice(0, -5) : commonDir;

  const repoRes = await $({ cwd: mainRoot })`gh repo view --json nameWithOwner,owner,name,defaultBranchRef,mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed`
    .nothrow()
    .quiet();
  if (repoRes.exitCode !== 0) {
    throw new Error(`Failed to resolve GitHub repository via gh: ${repoRes.stderr.trim()}`);
  }
  const info = JSON.parse(repoRes.stdout);
  const mergeMethod = info.squashMergeAllowed
    ? "squash"
    : info.mergeCommitAllowed
      ? "merge"
      : info.rebaseMergeAllowed
        ? "rebase"
        : "squash";

  return {
    mainRoot,
    repo: info.nameWithOwner,
    owner: info.owner.login,
    name: info.name,
    defaultBranch: info.defaultBranchRef?.name ?? "main",
    mergeMethod,
    worktreesDir: path.join(WORKTREES_ROOT, info.name),
  };
}

export async function syncMainBranch(ctx) {
  log(`Syncing ${ctx.defaultBranch} with origin/${ctx.defaultBranch}...`);
  await $({ cwd: ctx.mainRoot })`git fetch origin --prune`.quiet();

  const currentBranchRes = await $({ cwd: ctx.mainRoot })`git rev-parse --abbrev-ref HEAD`
    .nothrow()
    .quiet();
  const currentBranch = currentBranchRes.stdout.trim();

  if (currentBranch === ctx.defaultBranch) {
    const statusRes = await $({ cwd: ctx.mainRoot })`git status --porcelain --untracked-files=no`
      .nothrow()
      .quiet();
    if (statusRes.exitCode === 0 && !statusRes.stdout.trim()) {
      const ffRes = await $({ cwd: ctx.mainRoot })`git merge --ff-only origin/${ctx.defaultBranch}`
        .nothrow()
        .quiet();
      if (ffRes.exitCode !== 0) {
        warn(`Could not fast-forward local ${ctx.defaultBranch}: ${ffRes.stderr.trim()}`);
      }
    } else {
      warn(
        `Main worktree (${ctx.mainRoot}) has uncommitted tracked changes; updated origin/${ctx.defaultBranch} without modifying working tree.`,
      );
    }
  } else {
    await $({ cwd: ctx.mainRoot })`git fetch origin ${ctx.defaultBranch}:${ctx.defaultBranch}`
      .nothrow()
      .quiet();
  }

  const headInfoRes = await $({ cwd: ctx.mainRoot })`git log -1 --format=%h\ %s origin/${ctx.defaultBranch}`
    .nothrow()
    .quiet();
  if (headInfoRes.exitCode === 0 && headInfoRes.stdout.trim()) {
    log(`Latest origin/${ctx.defaultBranch} is at ${headInfoRes.stdout.trim()}`);
  }
}

export async function prepareWorktree(ctx, issueNumber) {
  const branch = `issue-${issueNumber}`;
  const worktreePath = path.join(ctx.worktreesDir, branch);
  await fs.ensureDir(ctx.worktreesDir);

  await syncMainBranch(ctx);

  const wtListRes = await $({ cwd: ctx.mainRoot })`git worktree list --porcelain`.quiet();
  const exists = wtListRes.stdout
    .split("\n")
    .some((line) => line.trim() === `worktree ${worktreePath}`);

  if (!exists) {
    log(`Creating worktree at ${worktreePath} (branch: ${branch})...`);
    const remoteBranchRes = await $({ cwd: ctx.mainRoot })`git ls-remote --heads origin ${branch}`
      .nothrow()
      .quiet();
    const startRef = remoteBranchRes.stdout.trim()
      ? `origin/${branch}`
      : `origin/${ctx.defaultBranch}`;

    const addRes = await $({ cwd: ctx.mainRoot })`git worktree add -B ${branch} ${worktreePath} ${startRef}`
      .nothrow()
      .quiet();
    if (addRes.exitCode !== 0) {
      throw new Error(`git worktree add failed: ${addRes.stderr.trim()}`);
    }
  } else {
    log(`Reusing existing worktree at ${worktreePath} (rebasing onto origin/${ctx.defaultBranch})...`);
    const st = await $({ cwd: worktreePath })`git status --porcelain`.nothrow().quiet();
    if (st.exitCode === 0 && !st.stdout.trim()) {
      await $({ cwd: worktreePath })`git rebase origin/${ctx.defaultBranch}`.nothrow().quiet();
    }
  }

  return { branch, worktreePath };
}

export async function cleanupWorktree(ctx, issueNumber, worktreePath) {
  const branch = `issue-${issueNumber}`;
  log(`Cleaning up worktree ${worktreePath}...`);
  await $({ cwd: ctx.mainRoot })`git worktree remove --force ${worktreePath}`.nothrow().quiet();
  await $({ cwd: ctx.mainRoot })`git branch -D ${branch}`.nothrow().quiet();
  await $({ cwd: ctx.mainRoot })`git push origin --delete ${branch}`.nothrow().quiet();
}
