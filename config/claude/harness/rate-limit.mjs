import { spawn } from "node:child_process";
import fs from "node:fs";

const MONTH_MAP = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const FATAL_ERRORS = new Set([
  "authentication_failed",
  "oauth_org_not_allowed",
  "account_on_hold",
  "model_not_found",
  "invalid_request",
  "cloud_credential_error",
]);

export function isStrictLimitBanner(text) {
  const s = String(text ?? "");
  if (!s) return false;
  return (
    /you(?:'|’)ve hit your .*limit/i.test(s) ||
    /claude usage limit reached/i.test(s) ||
    /usage limit.*resets/i.test(s) ||
    /session limit.*resets/i.test(s) ||
    /weekly limit.*resets/i.test(s) ||
    /^api error:\s*(?:429|529|rate limit|overloaded)/im.test(s) ||
    /rate_limit_error|overloaded_error/i.test(s)
  );
}

function getZonedParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = {};
  for (const p of fmt.formatToParts(date)) {
    if (p.type !== "literal") {
      parts[p.type] = Number(p.value);
    }
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour === 24 ? 0 : parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
}

function isValidTimeZone(timeZone) {
  if (!timeZone) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

function getZonedYmd(date, timeZone) {
  if (!isValidTimeZone(timeZone)) {
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
    };
  }
  const p = getZonedParts(date, timeZone);
  return { year: p.year, month: p.month, day: p.day };
}

function zonedTimeToUtc(year, month, day, hour, minute, timeZone) {
  if (!isValidTimeZone(timeZone)) {
    return new Date(year, month - 1, day, hour, minute, 0, 0);
  }
  const targetUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = targetUtc;
  for (let i = 0; i < 2; i++) {
    const shown = getZonedParts(new Date(guess), timeZone);
    const shownUtc = Date.UTC(
      shown.year,
      shown.month - 1,
      shown.day,
      shown.hour,
      shown.minute,
      shown.second,
      0,
    );
    guess -= shownUtc - targetUtc;
  }
  return new Date(guess);
}

function to24Hour(rawHour, ampm) {
  let hour = Number(rawHour);
  if (!Number.isFinite(hour)) return null;
  if (ampm) {
    const ap = ampm.toLowerCase();
    if (hour < 1 || hour > 12) return null;
    if (ap === "am") {
      hour = hour === 12 ? 0 : hour;
    } else if (ap === "pm") {
      hour = hour === 12 ? 12 : hour + 12;
    }
  }
  if (hour < 0 || hour > 23) return null;
  return hour;
}

export function parseResetTime(text, now = new Date()) {
  const s = String(text ?? "");
  if (!s) return null;

  // 1. Labeled Unix epoch seconds
  for (const m of s.matchAll(/"?(?:resets?_?at|reset_?time)"?\s*[:=]\s*(\d{10})\b/gi)) {
    const sec = Number(m[1]);
    if (Number.isFinite(sec) && sec * 1000 > now.getTime() - 60_000) {
      return { resetAt: new Date(sec * 1000), source: "epoch" };
    }
  }

  // 2. ISO 8601 timestamp
  for (const m of s.matchAll(
    /\b(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/g,
  )) {
    const d = new Date(m[1]);
    if (Number.isFinite(d.getTime())) {
      return { resetAt: d, source: "iso8601" };
    }
  }

  // 3. Retry-After seconds
  const retryAfter = s.match(/\bretry-after\s*[:=]\s*(\d+)\b/i);
  if (retryAfter) {
    const sec = Number(retryAfter[1]);
    if (Number.isFinite(sec) && sec > 0) {
      return { resetAt: new Date(now.getTime() + sec * 1000), source: "retry_after" };
    }
  }

  // 4. Relative duration (e.g. "resets in 2 hours 15 minutes", "retry in 30s", "resets in 2h15m")
  const relRe =
    /(?:resets?|retry|try again)\s+(?:in\s+)?(?=\d+\s*(?:days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![a-z]))(?:(\d+)\s*(?:days?|d)(?![a-z])[\s,]*)?(?:(\d+)\s*(?:hours?|hrs?|hr|h)(?![a-z])[\s,]*)?(?:(\d+)\s*(?:minutes?|mins?|min|m)(?![a-z])[\s,]*)?(?:(\d+)\s*(?:seconds?|secs?|sec|s)(?![a-z]))?/i;
  const rel = s.match(relRe);
  if (rel) {
    const days = Number(rel[1] ?? 0);
    const hours = Number(rel[2] ?? 0);
    const mins = Number(rel[3] ?? 0);
    const secs = Number(rel[4] ?? 0);
    const totalMs = (((days * 24 + hours) * 60 + mins) * 60 + secs) * 1000;
    if (totalMs > 0) {
      return { resetAt: new Date(now.getTime() + totalMs), source: "relative" };
    }
  }

  // 5. Month + Day + Time + optional (Timezone)
  const monthDayRe =
    /resets?\s+(?:on\s+)?(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*,?\s*(?:at\s+)?|\s+)(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([A-Za-z0-9_/+:-]+)\))?/gi;
  for (const m of s.matchAll(monthDayRe)) {
    const hasMinute = m[4] !== undefined;
    const ampm = m[5];
    if (!hasMinute && !ampm) continue;

    const month = MONTH_MAP[m[1].toLowerCase().slice(0, 3)];
    const day = Number(m[2]);
    const hour = to24Hour(m[3], ampm);
    const minute = hasMinute ? Number(m[4]) : 0;
    const tz = m[6] ?? null;

    if (!month || day < 1 || day > 31 || hour === null || minute < 0 || minute > 59) continue;

    const nowYmd = getZonedYmd(now, tz);
    let year = nowYmd.year;
    let dt = zonedTimeToUtc(year, month, day, hour, minute, tz);
    if (dt.getTime() < now.getTime() - 5 * 60_000) {
      year += 1;
      dt = zonedTimeToUtc(year, month, day, hour, minute, tz);
    }
    return { resetAt: dt, source: "month_day_time" };
  }

  // 6. Time only + optional (Timezone)
  const timeOnlyRe =
    /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([A-Za-z0-9_/+:-]+)\))?/gi;
  for (const m of s.matchAll(timeOnlyRe)) {
    const hasMinute = m[2] !== undefined;
    const ampm = m[3];
    if (!hasMinute && !ampm) continue;

    const hour = to24Hour(m[1], ampm);
    const minute = hasMinute ? Number(m[2]) : 0;
    const tz = m[4] ?? null;

    if (hour === null || minute < 0 || minute > 59) continue;

    const nowYmd = getZonedYmd(now, tz);
    let dt = zonedTimeToUtc(nowYmd.year, nowYmd.month, nowYmd.day, hour, minute, tz);
    if (dt.getTime() <= now.getTime() - 60_000) {
      const nextCal = new Date(Date.UTC(nowYmd.year, nowYmd.month - 1, nowYmd.day + 1));
      dt = zonedTimeToUtc(
        nextCal.getUTCFullYear(),
        nextCal.getUTCMonth() + 1,
        nextCal.getUTCDate(),
        hour,
        minute,
        tz,
      );
    }
    return { resetAt: dt, source: "time_only" };
  }

  return null;
}

function extractEntryText(entry) {
  const content = entry?.message?.content ?? entry?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p && p.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n");
  }
  if (typeof entry?.error === "string") return entry.error;
  if (typeof entry?.error?.message === "string") return entry.error.message;
  return "";
}

export function readTranscriptTailError(transcriptPath) {
  if (!transcriptPath) return null;
  let fd = null;
  try {
    const stat = fs.statSync(transcriptPath);
    const size = stat.size;
    if (size <= 0) return null;

    const readBytes = Math.min(size, 16384);
    const offset = size - readBytes;
    const buf = Buffer.allocUnsafe(readBytes);
    fd = fs.openSync(transcriptPath, "r");
    const bytesRead = fs.readSync(fd, buf, 0, readBytes, offset);
    const chunk = buf.subarray(0, bytesRead).toString("utf8");

    const lines = chunk
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const tail = lines.slice(-5).reverse();

    let fallback = null;
    for (const line of tail) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const isApiError = Boolean(entry.isApiErrorMessage || entry.error);
      const errorType =
        typeof entry.error === "string"
          ? entry.error
          : typeof entry.error?.type === "string"
            ? entry.error.type
            : null;
      const text = extractEntryText(entry);

      if (isApiError) {
        return { isApiError: true, errorType, text };
      }
      if (!fallback && (entry.type === "assistant" || text)) {
        fallback = { isApiError: false, errorType, text };
      }
    }
    return fallback;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export function classifyHookLimit(hookInput, transcriptInfo = null, now = new Date()) {
  const input = hookInput ?? {};
  const errorDetailsStr =
    typeof input.error_details === "string"
      ? input.error_details
      : input.error_details
        ? JSON.stringify(input.error_details)
        : "";
  const combined = [input.last_assistant_message, errorDetailsStr, transcriptInfo?.text]
    .filter(Boolean)
    .join("\n");
  const message = String(
    input.last_assistant_message || errorDetailsStr || transcriptInfo?.text || "",
  ).trim();

  if (input.hook_event_name === "StopFailure") {
    const errType = String(input.error ?? "unknown").toLowerCase();

    if (FATAL_ERRORS.has(errType)) {
      return { kind: "fatal", errorType: errType, resetAt: null, message };
    }
    if (errType === "max_output_tokens") {
      return { kind: "transient", errorType: "max_output_tokens", resetAt: null, message };
    }
    if (errType === "server_error") {
      return {
        kind: "transient",
        errorType: "server_error",
        resetAt: parseResetTime(combined, now)?.resetAt ?? null,
        message,
      };
    }
    if (errType === "rate_limit") {
      return {
        kind: "rate_limit",
        errorType: "rate_limit",
        resetAt: parseResetTime(combined, now)?.resetAt ?? null,
        message,
      };
    }
    if (errType === "billing_error") {
      const parsed = parseResetTime(combined, now);
      if (parsed || /resets/i.test(combined)) {
        return {
          kind: "rate_limit",
          errorType: "billing_error",
          resetAt: parsed?.resetAt ?? null,
          message,
        };
      }
      return { kind: "fatal", errorType: "billing_error", resetAt: null, message };
    }

    // unknown or other StopFailure error
    if (/overloaded|529|503/i.test(combined)) {
      return {
        kind: "transient",
        errorType: "server_error",
        resetAt: parseResetTime(combined, now)?.resetAt ?? null,
        message,
      };
    }
    const parsed = parseResetTime(combined, now);
    if (parsed || isStrictLimitBanner(combined)) {
      return {
        kind: "rate_limit",
        errorType: errType,
        resetAt: parsed?.resetAt ?? null,
        message,
      };
    }
    return { kind: "transient", errorType: errType, resetAt: null, message };
  }

  // Defensive fallback for normal Stop hook
  const lastMsg = String(input.last_assistant_message ?? "");
  const transcriptText = String(transcriptInfo?.text ?? "");
  const triggered =
    isStrictLimitBanner(lastMsg) ||
    Boolean(
      transcriptInfo?.isApiError &&
        (transcriptInfo.errorType === "rate_limit" || isStrictLimitBanner(transcriptText)),
    );

  if (!triggered) {
    return { kind: "none", errorType: null, resetAt: null, message: "" };
  }

  const parsed = parseResetTime(combined, now);
  return {
    kind: "rate_limit",
    errorType: transcriptInfo?.errorType ?? "rate_limit",
    resetAt: parsed?.resetAt ?? null,
    message,
  };
}

export function computeWaitMs({
  kind,
  errorType,
  resetAt,
  consecutiveHits = 0,
  bufferSec = 60,
  fallbackBaseSec = 300,
  now = Date.now(),
}) {
  if (errorType === "max_output_tokens") {
    return { waitMs: 5_000, hasKnownReset: true };
  }

  if (resetAt) {
    const resetMs = resetAt instanceof Date ? resetAt.getTime() : new Date(resetAt).getTime();
    if (Number.isFinite(resetMs)) {
      return {
        waitMs: Math.max(30_000, resetMs - now + bufferSec * 1000),
        hasKnownReset: true,
      };
    }
  }

  if (kind === "transient") {
    const steps = [30, 60, 120, 300];
    const sec = steps[Math.min(Math.max(0, consecutiveHits), steps.length - 1)];
    return { waitMs: sec * 1000, hasKnownReset: false };
  }

  const exp = Math.min(Math.max(0, consecutiveHits), 3);
  const sec = Math.min(30 * 60, fallbackBaseSec * Math.pow(2, exp));
  return { waitMs: sec * 1000, hasKnownReset: false };
}

export function formatDuration(ms) {
  const totalSec = Math.max(1, Math.round(ms / 1000));
  if (totalSec < 60) {
    return `${totalSec}秒`;
  }
  if (totalSec < 3600) {
    const mins = Math.ceil(totalSec / 60);
    return `${mins}分`;
  }
  let hours = Math.floor(totalSec / 3600);
  let mins = Math.ceil((totalSec % 3600) / 60);
  if (mins === 60) {
    hours += 1;
    mins = 0;
  }
  return mins > 0 ? `${hours}時間${mins}分` : `${hours}時間`;
}

export function formatResumeClock(targetMs, now = Date.now()) {
  const d = new Date(targetMs);
  const n = new Date(now);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const sameDay =
    d.getFullYear() === n.getFullYear() &&
    d.getMonth() === n.getMonth() &&
    d.getDate() === n.getDate();
  if (sameDay) {
    return `${hh}:${mm}`;
  }
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const da = String(d.getDate()).padStart(2, "0");
  return `${mo}/${da} ${hh}:${mm}`;
}

export async function probeClaudeAvailability(opts = {}) {
  const args = ["-p", "--tools", ""];
  if (opts.model) {
    args.push("--model", opts.model);
  }

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;

    const child = spawn("claude", args, {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      if (!settled) {
        try {
          child.kill("SIGTERM");
        } catch {}
      }
    }, 45_000);

    child.stdout?.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    child.stdin?.on("error", () => {});

    child.on("error", (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve({
        ok: false,
        output: err?.message ?? String(err),
        resetAt: null,
        isLimit: false,
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve({ ok: true });
        return;
      }
      const output = `${stdout}\n${stderr}`.trim();
      const resetAt = parseResetTime(output)?.resetAt ?? null;
      const isLimit =
        isStrictLimitBanner(output) || /rate.?limit|429|overloaded|529|usage limit/i.test(output);
      resolve({ ok: false, output, resetAt, isLimit });
    });

    try {
      child.stdin?.write("Reply with OK\n");
      child.stdin?.end();
    } catch {}
  });
}
