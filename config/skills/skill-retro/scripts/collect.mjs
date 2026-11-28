#!/usr/bin/env node
// Collects how the given skills were used in local Claude Code and Antigravity
// conversation history, and prints it as JSON. Read-only: it never writes
// anywhere, and the output contains project paths and message excerpts, so it
// must stay on this machine.
//
//   node collect.mjs [--since YYYY-MM-DD] [--skills a,b] [--max-messages N]
//
// Claude Code: ~/.claude/projects/<project>/<session>.jsonl (subagent
// transcripts are skipped; they hold no human messages).
// Antigravity: ~/.gemini/antigravity{,-cli}/conversations/<id>.db, SQLite whose
// steps hold protobuf payloads. There is no published schema; the field paths
// below were found by inspection and may change with an Antigravity update, in
// which case those conversations are reported under `antigravity.unreadable`.

import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir, hostname } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const since = new Date(opt('since', new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10)));
if (Number.isNaN(since.getTime())) throw new Error('--since must be YYYY-MM-DD');
const skills = opt('skills', 'pre-flight-intent,review-guard').split(',').map((s) => s.trim()).filter(Boolean);
const maxMessages = Number(opt('max-messages', '20'));
const MESSAGE_CHARS = 400;
const home = homedir();

const clip = (s) => (s.length > MESSAGE_CHARS ? `${s.slice(0, MESSAGE_CHARS)}…` : s);
// Only `gh pr create` in command position, so a grep for the phrase doesn't count.
const isPrCreate = (cmd) => /(?:^|[;&|(]|\n)\s*(?:\w+=\S*\s+)*gh\s+pr\s+create\b/.test(cmd ?? '');

// ---------------------------------------------------------------- Claude Code

function humanText(entry) {
  if (entry.type !== 'user' || entry.isSidechain) return null;
  if ((entry.origin?.kind ?? entry.turnOrigin) !== 'human') return null;
  const c = entry.message?.content;
  const text = typeof c === 'string'
    ? c
    : Array.isArray(c) ? c.filter((p) => p.type === 'text').map((p) => p.text).join('\n') : '';
  return text.trim() || null;
}

function readClaudeSession(file) {
  const s = { tool: 'claude-code', id: basename(file, '.jsonl'), project: null, start: null, end: null,
    invocations: [], prCreated: false, messages: [] };
  let firstInvocationAt = null;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.cwd && !s.project) s.project = e.cwd;
    if (e.timestamp) { s.start ??= e.timestamp; s.end = e.timestamp; }
    if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
      for (const p of e.message.content) {
        if (p.type !== 'tool_use') continue;
        if (p.name === 'Skill' && skills.includes(p.input?.skill)) {
          s.invocations.push({ skill: p.input.skill, via: 'model', at: e.timestamp, args: p.input.args ?? null });
          firstInvocationAt ??= e.timestamp;
        }
        if (p.name === 'Bash' && isPrCreate(p.input?.command)) s.prCreated = true;
      }
    }
    const text = humanText(e);
    if (text) {
      for (const m of text.matchAll(/<command-name>\/?([^<\s]+)<\/command-name>/g)) {
        if (skills.includes(m[1])) {
          s.invocations.push({ skill: m[1], via: 'user', at: e.timestamp });
          firstInvocationAt ??= e.timestamp;
        }
      }
      if (firstInvocationAt && e.timestamp >= firstInvocationAt && s.messages.length < maxMessages) {
        s.messages.push({ at: e.timestamp, text: clip(text) });
      }
    }
  }
  return s;
}

function collectClaude() {
  const root = join(home, '.claude', 'projects');
  const out = { scanned: 0, sessions: [] };
  if (!existsSync(root)) return { ...out, missing: root };
  for (const dir of readdirSync(root)) {
    let files;
    try { files = readdirSync(join(root, dir)).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const file = join(root, dir, f);
      if (statSync(file).mtime < since) continue;
      const s = readClaudeSession(file);
      if (!s.end || new Date(s.end) < since) continue;
      out.scanned++;
      if (s.invocations.length || s.prCreated) out.sessions.push(s);
    }
  }
  return out;
}

// ---------------------------------------------------------------- Antigravity

function varint(b, i) {
  let r = 0n, shift = 0n;
  for (;;) {
    if (i >= b.length) throw new Error('truncated varint');
    const x = b[i++];
    r |= BigInt(x & 0x7f) << shift;
    shift += 7n;
    if (!(x & 0x80)) return [r, i];
  }
}

// Returns the values at a protobuf field path such as [20, 7] (repeated
// fields yield several values). Leaf values are Buffers (length-delimited) or
// BigInts (varints).
function pbGet(buf, path) {
  const [head, ...rest] = path;
  const found = [];
  let i = 0;
  while (i < buf.length) {
    const [key, j] = varint(buf, i);
    i = j;
    const field = Number(key >> 3n), wire = Number(key & 7n);
    let value;
    if (wire === 0) [value, i] = varint(buf, i);
    else if (wire === 1) { i += 8; continue; }
    else if (wire === 5) { i += 4; continue; }
    else if (wire === 2) {
      const [len, k] = varint(buf, i);
      const end = k + Number(len);
      if (end > buf.length) throw new Error('truncated field');
      value = buf.subarray(k, end);
      i = end;
    } else throw new Error(`unsupported wire type ${wire}`);
    if (field !== head) continue;
    if (!rest.length) found.push(value);
    else if (Buffer.isBuffer(value)) found.push(...pbGet(value, rest));
  }
  return found;
}
const str = (v) => (Buffer.isBuffer(v) ? v.toString('utf8') : null);

const STEP_USER_INPUT = 14;
const STEP_PLANNER = 15;
const skillPathRe = new RegExp(`/(${skills.map((s) => s.replace(/[-]/g, '\\-')).join('|')})/SKILL\\.md$`);

function readAntigravitySession(file, tool) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const s = { tool, id: basename(file, '.db'), project: null, start: null, end: null,
      invocations: [], prCreated: false, messages: [] };
    const meta = db.prepare('select data from trajectory_metadata_blob limit 1').get();
    if (meta?.data) s.project = Buffer.from(meta.data).toString('latin1').match(/file:\/\/(\/[^\s"\x00-\x1f]+)/)?.[1] ?? null;
    const rows = db.prepare('select idx, step_type, step_payload from steps where step_type in (?, ?) order by idx')
      .all(STEP_USER_INPUT, STEP_PLANNER);
    let firstInvocationAt = null;
    for (const r of rows) {
      if (!r.step_payload) continue;
      const b = Buffer.from(r.step_payload);
      const secs = pbGet(b, [5, 1, 1])[0];
      const at = typeof secs === 'bigint' ? new Date(Number(secs) * 1000).toISOString() : null;
      if (at) { s.start ??= at; s.end = at; }
      if (r.step_type === STEP_USER_INPUT) {
        const text = str(pbGet(b, [19, 2])[0])?.trim();
        if (text && firstInvocationAt && at >= firstInvocationAt && s.messages.length < maxMessages) {
          s.messages.push({ at, text: clip(text) });
        }
        continue;
      }
      for (const call of pbGet(b, [20, 7])) {
        const name = str(pbGet(call, [2])[0]);
        let input = {};
        try { input = JSON.parse(str(pbGet(call, [3])[0]) ?? '{}'); } catch {}
        if (name === 'read_file') {
          const m = String(input.Path ?? '').match(skillPathRe);
          if (m && !s.invocations.some((x) => x.skill === m[1] && x.at === at)) {
            s.invocations.push({ skill: m[1], via: 'model', at });
            firstInvocationAt ??= at;
          }
        }
        if (name === 'run_command' && isPrCreate(input.CommandLine)) s.prCreated = true;
      }
    }
    return s;
  } finally {
    db.close();
  }
}

function collectAntigravity() {
  const out = { scanned: 0, sessions: [], unreadable: [] };
  for (const [tool, dir] of [['antigravity', '.gemini/antigravity'], ['antigravity-cli', '.gemini/antigravity-cli']]) {
    const root = join(home, dir, 'conversations');
    if (!existsSync(root)) continue;
    for (const f of readdirSync(root).filter((x) => x.endsWith('.db'))) {
      const file = join(root, f);
      if (statSync(file).mtime < since) continue;
      try {
        const s = readAntigravitySession(file, tool);
        if (s.end && new Date(s.end) < since) continue;
        out.scanned++;
        if (s.invocations.length || s.prCreated) out.sessions.push(s);
      } catch (err) {
        out.unreadable.push({ tool, id: basename(f, '.db'), error: String(err.message ?? err) });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- Summary

const claude = collectClaude();
const antigravity = collectAntigravity();
const all = [...claude.sessions, ...antigravity.sessions];
const summary = {};
for (const skill of skills) {
  const per = {};
  for (const s of all) {
    for (const inv of s.invocations.filter((x) => x.skill === skill)) {
      const k = `${s.tool}/${inv.via}`;
      per[k] = (per[k] ?? 0) + 1;
    }
  }
  summary[skill] = {
    invocations: Object.values(per).reduce((a, b) => a + b, 0),
    sessions: all.filter((s) => s.invocations.some((x) => x.skill === skill)).length,
    byToolAndTrigger: per,
  };
}
// When each skill was installed (from the skills CLI lock), so sessions from
// before a skill existed don't count as missed triggers.
let installedAt = {};
try {
  const lock = JSON.parse(readFileSync(join(home, '.agents', '.skill-lock.json'), 'utf8'));
  for (const skill of skills) if (lock.skills?.[skill]?.installedAt) installedAt[skill] = lock.skills[skill].installedAt;
} catch {}
// Heuristic only: a session that opened a PR without review-guard is a
// candidate for a missed trigger, not proof of one.
const missedReviewGuard = skills.includes('review-guard')
  ? all.filter((s) => s.prCreated && !s.invocations.some((x) => x.skill === 'review-guard')
    && (!installedAt['review-guard'] || s.end >= installedAt['review-guard']))
    .map(({ tool, id, project, end }) => ({ tool, id, project, end }))
  : [];

console.log(JSON.stringify({
  generatedAt: new Date().toISOString(),
  host: hostname(),
  since: since.toISOString().slice(0, 10),
  skills,
  installedAt,
  summary,
  missedReviewGuardCandidates: missedReviewGuard,
  claudeCode: { scanned: claude.scanned, ...(claude.missing ? { missing: claude.missing } : {}) },
  antigravity: { scanned: antigravity.scanned, unreadable: antigravity.unreadable },
  sessions: all.filter((s) => s.invocations.length).map((s) => ({ ...s, prCreated: undefined })),
}, null, 2));
