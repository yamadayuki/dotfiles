const { $ } = globalThis;
import { log } from "./log.mjs";

const PROJECT_META_FRAGMENT = `
  id
  number
  title
  url
  fields(first: 50) {
    nodes {
      ... on ProjectV2SingleSelectField {
        id
        name
        options { id name }
      }
    }
  }
`;

const OWNER_PROJECT_BY_NUMBER_QUERY = `
  query($owner: String!, $number: Int!) {
    repositoryOwner(login: $owner) {
      ... on User {
        projectV2(number: $number) { ${PROJECT_META_FRAGMENT} }
      }
      ... on Organization {
        projectV2(number: $number) { ${PROJECT_META_FRAGMENT} }
      }
    }
  }
`;

const VIEWER_PROJECT_BY_NUMBER_QUERY = `
  query($number: Int!) {
    viewer {
      projectV2(number: $number) { ${PROJECT_META_FRAGMENT} }
    }
  }
`;

const REPO_LINKED_PROJECTS_QUERY = `
  query($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) {
      projectsV2(first: 20) {
        nodes { id number title closed url }
      }
    }
    repositoryOwner(login: $owner) {
      ... on User {
        projectsV2(first: 30) {
          nodes { id number title closed url }
        }
      }
      ... on Organization {
        projectsV2(first: 30) {
          nodes { id number title closed url }
        }
      }
    }
    viewer {
      login
      projectsV2(first: 30) {
        nodes { id number title closed url }
      }
    }
  }
`;

const PROJECT_BY_NODE_ID_QUERY = `
  query($id: ID!) {
    node(id: $id) {
      ... on ProjectV2 { ${PROJECT_META_FRAGMENT} }
    }
  }
`;

const PROJECT_ITEMS_PAGE_QUERY = `
  query($id: ID!, $cursor: String) {
    node(id: $id) {
      ... on ProjectV2 {
        items(first: 100, after: $cursor) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            id
            fieldValueByName(name: "Status") {
              ... on ProjectV2ItemFieldSingleSelectValue {
                name
                optionId
              }
            }
            content {
              ... on Issue {
                number
                title
                body
                state
                url
                repository { nameWithOwner }
                labels(first: 20) { nodes { name } }
              }
            }
          }
        }
      }
    }
  }
`;

export function extractDependencies(body) {
  if (!body) return [];
  const deps = new Set();
  const re = /(?:depends\s+on|blocked\s+by)\s+#(\d+)/gi;
  let match;
  while ((match = re.exec(body)) !== null) {
    deps.add(Number(match[1]));
  }
  return [...deps];
}

export async function isIssueClosed(repo, issueNumber) {
  const r = await $`gh issue view ${String(issueNumber)} --repo ${repo} --json state`.nothrow().quiet();
  if (r.exitCode !== 0) return true;
  return JSON.parse(r.stdout).state === "CLOSED";
}

function isExcludedByLabels(labels, opts) {
  const names = (labels ?? []).map((l) => (typeof l === "string" ? l : l.name).toLowerCase());
  const excluded = new Set([
    opts.blockedLabel.toLowerCase(),
    opts.inProgressLabel.toLowerCase(),
    "ai:blocked",
    "blocked",
    "ai:in-progress",
    "in-progress",
    "epic",
  ]);
  return names.some((n) => excluded.has(n));
}

function isEpicIssue(title, labels) {
  if (/^\[epic\]/i.test(String(title ?? "").trim())) return true;
  const names = (labels ?? []).map((l) => (typeof l === "string" ? l : l.name).toLowerCase());
  return names.includes("epic");
}

function hasReadyLabel(labels, opts) {
  const names = (labels ?? []).map((l) => (typeof l === "string" ? l : l.name).toLowerCase());
  return names.some((n) => opts.readyLabels.includes(n));
}

async function ensureLabels(repo, labels, opts) {
  const existingRes = await $`gh label list --repo ${repo} --limit 200 --json name`.nothrow().quiet();
  const existing = new Set(
    existingRes.exitCode === 0
      ? JSON.parse(existingRes.stdout).map((l) => l.name.toLowerCase())
      : [],
  );
  const colors = {
    [opts.inProgressLabel.toLowerCase()]: "fbca04",
    [opts.blockedLabel.toLowerCase()]: "d93f0b",
  };
  for (const label of labels) {
    if (!existing.has(label.toLowerCase())) {
      const color = colors[label.toLowerCase()] ?? "ededed";
      await $`gh label create ${label} --repo ${repo} --color ${color} --force`.nothrow().quiet();
    }
  }
}

async function setProjectItemStatus(projectMeta, targetNames) {
  if (!projectMeta?.projectId || !projectMeta?.itemId || !projectMeta?.statusFieldId) return;
  const targets = targetNames.map((n) => n.toLowerCase());
  const match = (projectMeta.statusOptions ?? []).find((o) =>
    targets.includes(o.name.trim().toLowerCase()),
  );
  if (!match) return;

  await $`gh project item-edit --id ${projectMeta.itemId} --project-id ${projectMeta.projectId} --field-id ${projectMeta.statusFieldId} --single-select-option-id ${match.id}`
    .nothrow()
    .quiet();
}

function parseProjectSpec(spec, explicitOwner) {
  const s = String(spec).trim();
  if (s === "auto") {
    return { owner: explicitOwner, number: null, title: null, auto: true };
  }

  const urlMatch = s.match(/github\.com\/(?:orgs|users)\/([^/]+)\/projects\/(\d+)/i);
  if (urlMatch) {
    return { owner: urlMatch[1], number: Number(urlMatch[2]), title: null, auto: false };
  }

  const slashMatch = s.match(/^([A-Za-z0-9_.-]+)\/(\d+)$/);
  if (slashMatch) {
    return { owner: slashMatch[1], number: Number(slashMatch[2]), title: null, auto: false };
  }

  if (/^\d+$/.test(s)) {
    return { owner: explicitOwner, number: Number(s), title: null, auto: false };
  }

  return { owner: explicitOwner, number: null, title: s, auto: false };
}

async function queryOwnerProject(owner, number) {
  const res = await $`gh api graphql -f query=${OWNER_PROJECT_BY_NUMBER_QUERY} -F owner=${owner} -F number=${number}`
    .nothrow()
    .quiet();
  if (res.exitCode !== 0) return null;
  return JSON.parse(res.stdout)?.data?.repositoryOwner?.projectV2 ?? null;
}

async function queryViewerProject(number) {
  const res = await $`gh api graphql -f query=${VIEWER_PROJECT_BY_NUMBER_QUERY} -F number=${number}`
    .nothrow()
    .quiet();
  if (res.exitCode !== 0) return null;
  return JSON.parse(res.stdout)?.data?.viewer?.projectV2 ?? null;
}

async function queryProjectByNodeId(nodeId) {
  const res = await $`gh api graphql -f query=${PROJECT_BY_NODE_ID_QUERY} -F id=${nodeId}`
    .nothrow()
    .quiet();
  if (res.exitCode !== 0) return null;
  return JSON.parse(res.stdout)?.data?.node ?? null;
}

async function fetchAllProjectItems(projectId) {
  const allItems = [];
  let cursor = null;

  for (let page = 0; page < 20; page++) {
    const args = ["api", "graphql", "-f", `query=${PROJECT_ITEMS_PAGE_QUERY}`, "-F", `id=${projectId}`];
    if (cursor) {
      args.push("-F", `cursor=${cursor}`);
    }
    const res = await $`gh ${args}`.nothrow().quiet();
    if (res.exitCode !== 0) {
      throw new Error(`Failed to fetch items for GitHub Project: ${res.stderr.trim()}`);
    }
    const conn = JSON.parse(res.stdout)?.data?.node?.items;
    if (!conn) break;

    allItems.push(...(conn.nodes ?? []));
    if (!conn.pageInfo?.hasNextPage || !conn.pageInfo?.endCursor) {
      break;
    }
    cursor = conn.pageInfo.endCursor;
  }

  return allItems;
}

function dedupeProjects(list) {
  const seen = new Set();
  const out = [];
  for (const p of list) {
    if (!p?.id || seen.has(p.id)) continue;
    seen.add(p.id);
    out.push(p);
  }
  return out;
}

async function resolveProjectV2(ctx, opts) {
  const spec = parseProjectSpec(opts.project, opts.owner);

  if (spec.owner && spec.number !== null) {
    const proj = await queryOwnerProject(spec.owner, spec.number);
    if (!proj) {
      throw new Error(
        `GitHub Project #${spec.number} not found under '${spec.owner}'. (Ensure 'gh auth refresh -s project' is granted)`,
      );
    }
    return proj;
  }

  const listRes = await $`gh api graphql -f query=${REPO_LINKED_PROJECTS_QUERY} -F owner=${ctx.owner} -F name=${ctx.name}`
    .nothrow()
    .quiet();
  const listData = listRes.exitCode === 0 ? JSON.parse(listRes.stdout)?.data : null;
  const repoLinked = dedupeProjects(
    (listData?.repository?.projectsV2?.nodes ?? []).filter((p) => p && !p.closed),
  );
  const ownerProjects = dedupeProjects(
    (listData?.repositoryOwner?.projectsV2?.nodes ?? []).filter((p) => p && !p.closed),
  );
  const viewerProjects = dedupeProjects(
    (listData?.viewer?.projectsV2?.nodes ?? []).filter((p) => p && !p.closed),
  );
  const allCandidates = dedupeProjects([...repoLinked, ...ownerProjects, ...viewerProjects]);

  if (spec.number !== null) {
    const linkedMatch = repoLinked.find((p) => p.number === spec.number);
    if (linkedMatch?.id) {
      const p = await queryProjectByNodeId(linkedMatch.id);
      if (p) return p;
    }
    const ownerMatch = await queryOwnerProject(ctx.owner, spec.number);
    if (ownerMatch) return ownerMatch;

    const viewerMatch = await queryViewerProject(spec.number);
    if (viewerMatch) return viewerMatch;

    throw new Error(
      `GitHub Project #${spec.number} not found in repo-linked projects, under '${ctx.owner}', or under your account.`,
    );
  }

  if (spec.auto) {
    // 1. Single project linked directly to the repository
    if (repoLinked.length === 1) {
      const p = await queryProjectByNodeId(repoLinked[0].id);
      if (p) return p;
    }
    // 2. Project whose title matches the repository name (e.g. repo "alexeed" -> project "Alexeed")
    const repoNameLower = ctx.name.toLowerCase();
    const sameNameMatch = allCandidates.find(
      (p) => p.title?.trim().toLowerCase() === repoNameLower,
    );
    if (sameNameMatch?.id) {
      const p = await queryProjectByNodeId(sameNameMatch.id);
      if (p) return p;
    }
    // 3. Single open project across owner/viewer
    if (allCandidates.length === 1) {
      const p = await queryProjectByNodeId(allCandidates[0].id);
      if (p) return p;
    }
    if (allCandidates.length > 1) {
      const choices = allCandidates.map((p) => `#${p.number} "${p.title}" (${p.url})`).join(", ");
      throw new Error(
        `Multiple GitHub Projects found (${choices}). Please specify one with --project <number|title|url>.`,
      );
    }
    throw new Error(
      `No open GitHub Projects found for ${ctx.repo}. (Ensure 'gh auth refresh -s project' is granted, or pass --project <url>)`,
    );
  }

  const needle = spec.title.toLowerCase();
  const matched =
    allCandidates.find((p) => p.title?.toLowerCase() === needle) ??
    allCandidates.find((p) => p.title?.toLowerCase().includes(needle));
  if (matched?.id) {
    const p = await queryProjectByNodeId(matched.id);
    if (p) return p;
  }

  throw new Error(`GitHub Project matching "${spec.title}" not found.`);
}

async function fetchProjectQueue(ctx, opts, activeIssueNumber = null) {
  const proj = await resolveProjectV2(ctx, opts);
  log(`Using GitHub Project #${proj.number}: "${proj.title}" (${proj.url})`);

  const items = await fetchAllProjectItems(proj.id);
  const statusField = (proj.fields?.nodes ?? []).find((f) => f?.name?.toLowerCase() === "status");
  const readyStatuses = new Set(["ready", "todo", "to do", "backlog"]);
  const eligible = [];

  for (const item of items) {
    const content = item?.content;
    if (!content?.number) continue;
    if (content.repository?.nameWithOwner?.toLowerCase() !== ctx.repo.toLowerCase()) continue;
    if (content.state !== "OPEN") continue;

    const isPausedActive = activeIssueNumber !== null && content.number === activeIssueNumber;
    const statusName = (item.fieldValueByName?.name ?? "").trim().toLowerCase();
    if (!isPausedActive && !readyStatuses.has(statusName)) continue;

    const labels = content.labels?.nodes ?? [];
    if (isEpicIssue(content.title, labels)) {
      log(`Skipping Epic Issue #${content.number}: ${content.title}`);
      continue;
    }
    if (!isPausedActive && isExcludedByLabels(labels, opts)) continue;

    eligible.push({
      number: content.number,
      title: content.title,
      body: content.body ?? "",
      url: content.url,
      labels,
      projectMeta: {
        projectId: proj.id,
        itemId: item.id,
        statusFieldId: statusField?.id ?? null,
        statusOptions: statusField?.options ?? [],
      },
    });
  }

  return eligible;
}

async function fetchLabelQueue(ctx, opts, activeIssueNumber = null) {
  if (opts.issue) {
    const r = await $`gh issue view ${String(opts.issue)} --repo ${ctx.repo} --json number,title,body,state,labels,url`
      .nothrow()
      .quiet();
    if (r.exitCode !== 0) {
      throw new Error(`Failed to view Issue #${opts.issue}: ${r.stderr.trim()}`);
    }
    const issue = JSON.parse(r.stdout);
    if (issue.state !== "OPEN") {
      log(`Issue #${issue.number} is already ${issue.state}.`);
      return [];
    }
    return [issue];
  }

  const r = await $`gh issue list --repo ${ctx.repo} --state open --limit 100 --json number,title,body,labels,url,createdAt`
    .nothrow()
    .quiet();
  if (r.exitCode !== 0) {
    throw new Error(`Failed to list issues: ${r.stderr.trim()}`);
  }
  const issues = JSON.parse(r.stdout).sort((a, b) => a.number - b.number);
  const eligible = [];

  for (const issue of issues) {
    if (isEpicIssue(issue.title, issue.labels)) continue;
    const isPausedActive = activeIssueNumber !== null && issue.number === activeIssueNumber;
    if (!isPausedActive && isExcludedByLabels(issue.labels, opts)) continue;
    if (!isPausedActive && !opts.all && !hasReadyLabel(issue.labels, opts)) continue;
    eligible.push(issue);
  }
  return eligible;
}

export async function fetchNextQueue(ctx, opts, activeIssueNumber = null) {
  if (opts.project && !opts.issue) {
    return fetchProjectQueue(ctx, opts, activeIssueNumber);
  }
  return fetchLabelQueue(ctx, opts, activeIssueNumber);
}

export async function claimIssue(ctx, issue, opts) {
  await ensureLabels(ctx.repo, [opts.inProgressLabel, opts.blockedLabel], opts);
  const currentLabels = (issue.labels ?? []).map((l) => (typeof l === "string" ? l : l.name));
  const readyToRemove = currentLabels.filter((l) => opts.readyLabels.includes(l.toLowerCase()));

  const args = [
    "issue",
    "edit",
    String(issue.number),
    "--repo",
    ctx.repo,
    "--add-label",
    opts.inProgressLabel,
  ];
  for (const rem of readyToRemove) {
    args.push("--remove-label", rem);
  }
  await $`gh ${args}`.nothrow().quiet();

  if (issue.projectMeta) {
    await setProjectItemStatus(issue.projectMeta, ["in progress", "in_progress", "doing", "active"]);
  }
}

export async function pauseIssue(ctx, issue, opts) {
  const args = [
    "issue",
    "edit",
    String(issue.number),
    "--repo",
    ctx.repo,
    "--remove-label",
    opts.inProgressLabel,
  ];
  if (!opts.project && !opts.all && opts.readyLabels.length > 0) {
    args.push("--add-label", opts.readyLabels[0]);
  }
  await $`gh ${args}`.nothrow().quiet();

  if (issue.projectMeta) {
    await setProjectItemStatus(issue.projectMeta, ["todo", "to do", "ready", "backlog"]);
  }
}

export async function markIssueMerged(ctx, issue, opts) {
  await $`gh issue edit ${String(issue.number)} --repo ${ctx.repo} --remove-label ${opts.inProgressLabel}`
    .nothrow()
    .quiet();
  const v = await $`gh issue view ${String(issue.number)} --repo ${ctx.repo} --json state`
    .nothrow()
    .quiet();
  if (v.exitCode === 0 && JSON.parse(v.stdout).state === "OPEN") {
    await $`gh issue close ${String(issue.number)} --repo ${ctx.repo} --reason completed`
      .nothrow()
      .quiet();
  }
  if (issue.projectMeta) {
    await setProjectItemStatus(issue.projectMeta, ["done", "completed", "closed", "in review"]);
  }
}

export async function markIssueBlocked(ctx, issue, state, worktreePath, opts) {
  await ensureLabels(ctx.repo, [opts.blockedLabel], opts);
  await $`gh issue edit ${String(issue.number)} --repo ${ctx.repo} --remove-label ${opts.inProgressLabel} --add-label ${opts.blockedLabel}`
    .nothrow()
    .quiet();

  if (issue.projectMeta) {
    await setProjectItemStatus(issue.projectMeta, ["blocked", "on hold", "needs input"]);
  }

  if (!state.commentPosted) {
    const resumeCmd = state.sessionId
      ? `cd ${worktreePath} && claude --resume ${state.sessionId}`
      : `cd ${worktreePath} && claude`;
    const body = [
      `⚠️ **Claude Code Harness: Task Blocked**`,
      ``,
      `- **Reason**: ${state.reason ?? "Task could not be completed automatically within retry limits."}`,
      state.prUrl ? `- **PR**: ${state.prUrl}` : null,
      `- **Worktree**: \`${worktreePath}\``,
      `- **Resume session**:`,
      `  \`\`\`sh`,
      `  ${resumeCmd}`,
      `  \`\`\``,
    ]
      .filter((line) => line !== null)
      .join("\n");

    await $`gh issue comment ${String(issue.number)} --repo ${ctx.repo} --body ${body}`
      .nothrow()
      .quiet();
  }
}
