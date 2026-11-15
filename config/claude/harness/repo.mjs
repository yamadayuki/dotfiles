const { $, fs, os, path } = globalThis;
import { log } from "./log.mjs";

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

export async function prepareWorktree(ctx, issueNumber) {
  const branch = `issue-${issueNumber}`;
  const worktreePath = path.join(ctx.worktreesDir, branch);
  await fs.ensureDir(ctx.worktreesDir);

  log(`Fetching origin/${ctx.defaultBranch}...`);
  await $({ cwd: ctx.mainRoot })`git fetch origin ${ctx.defaultBranch}`.quiet();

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
    log(`Reusing existing worktree at ${worktreePath}`);
  }

  return { branch, worktreePath };
}

export async function cleanupWorktree(ctx, issueNumber, worktreePath) {
  const branch = `issue-${issueNumber}`;
  log(`Cleaning up worktree ${worktreePath}...`);
  await $({ cwd: ctx.mainRoot })`git worktree remove --force ${worktreePath}`.nothrow().quiet();
  await $({ cwd: ctx.mainRoot })`git branch -D ${branch}`.nothrow().quiet();
}
