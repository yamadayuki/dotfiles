import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  classifyHookLimit,
  computeWaitMs,
  formatDuration,
  formatResumeClock,
  isStrictLimitBanner,
  parseResetTime,
  readTranscriptTailError,
} from "../rate-limit.mjs";

test("parseResetTime parses time-only with IANA timezone (same day vs next-day rollover)", () => {
  // 2026-11-20T06:00:00Z = 2026-11-20 15:00 Asia/Tokyo
  const nowBefore = new Date("2026-11-20T06:00:00Z");
  const sameDay = parseResetTime("You've hit your limit · resets 5pm (Asia/Tokyo)", nowBefore);
  assert.ok(sameDay);
  assert.equal(sameDay.source, "time_only");
  assert.equal(sameDay.resetAt.toISOString(), "2026-11-20T08:00:00.000Z");

  // 2026-11-20T10:00:00Z = 2026-11-20 19:00 Asia/Tokyo -> 5pm rolls over to Nov 21 17:00 JST
  const nowAfter = new Date("2026-11-20T10:00:00Z");
  const nextDay = parseResetTime("You've hit your limit · resets 5pm (Asia/Tokyo)", nowAfter);
  assert.ok(nextDay);
  assert.equal(nextDay.resetAt.toISOString(), "2026-11-21T08:00:00.000Z");

  // UTC timezone rollover across UTC midnight
  const utcLate = new Date("2026-11-20T22:00:00Z");
  const utcReset = parseResetTime("Session limit reached · resets at 1:30am (UTC)", utcLate);
  assert.ok(utcReset);
  assert.equal(utcReset.resetAt.toISOString(), "2026-11-21T01:30:00.000Z");
});

test("parseResetTime parses local time without timezone", () => {
  const now = new Date(2026, 10, 20, 14, 0, 0, 0);
  const res = parseResetTime("You've hit your session limit · resets 3:45pm", now);
  assert.ok(res);
  assert.equal(res.source, "time_only");
  const expected = new Date(2026, 10, 20, 15, 45, 0, 0);
  assert.equal(res.resetAt.getTime(), expected.getTime());

  const later = new Date(2026, 10, 20, 16, 0, 0, 0);
  const rolled = parseResetTime("You've hit your session limit · resets 3:45pm", later);
  assert.ok(rolled);
  const expectedTomorrow = new Date(2026, 10, 21, 15, 45, 0, 0);
  assert.equal(rolled.resetAt.getTime(), expectedTomorrow.getTime());
});

test("parseResetTime parses Month+Day+Time formats and year rollover", () => {
  const now = new Date("2026-11-20T06:00:00Z");
  const res1 = parseResetTime("Weekly limit reached · resets Nov 21 at 3am (Asia/Tokyo)", now);
  assert.ok(res1);
  assert.equal(res1.source, "month_day_time");
  assert.equal(res1.resetAt.toISOString(), "2026-11-20T18:00:00.000Z");

  const res2 = parseResetTime("Usage limit · resets Nov 21, 17:30 (UTC)", now);
  assert.ok(res2);
  assert.equal(res2.resetAt.toISOString(), "2026-11-21T17:30:00.000Z");

  // Year rollover (Dec -> Jan)
  const decNow = new Date("2026-12-30T10:00:00Z");
  const janRes = parseResetTime("resets Jan 2 at 3am (Asia/Tokyo)", decNow);
  assert.ok(janRes);
  assert.equal(janRes.resetAt.toISOString(), "2027-01-01T18:00:00.000Z");
});

test("parseResetTime parses relative duration, Retry-After, ISO 8601, and Unix epoch", () => {
  const now = new Date("2026-11-20T06:00:00Z");

  const rel = parseResetTime("Rate limit exceeded, resets in 2 hours 15 minutes", now);
  assert.ok(rel);
  assert.equal(rel.source, "relative");
  assert.equal(rel.resetAt.toISOString(), "2026-11-20T08:15:00.000Z");

  const relCompact = parseResetTime("resets in 2h15m30s", now);
  assert.ok(relCompact);
  assert.equal(relCompact.source, "relative");
  assert.equal(relCompact.resetAt.toISOString(), "2026-11-20T08:15:30.000Z");

  const retryAfter = parseResetTime("HTTP 429 Too Many Requests; Retry-After: 120", now);
  assert.ok(retryAfter);
  assert.equal(retryAfter.source, "retry_after");
  assert.equal(retryAfter.resetAt.toISOString(), "2026-11-20T06:02:00.000Z");

  const iso = parseResetTime("Limit resets at 2026-11-20T09:30:00Z", now);
  assert.ok(iso);
  assert.equal(iso.source, "iso8601");
  assert.equal(iso.resetAt.toISOString(), "2026-11-20T09:30:00.000Z");

  const epochSec = Math.floor(new Date("2026-11-20T11:00:00Z").getTime() / 1000);
  const epoch = parseResetTime(`{"resetsAt": ${epochSec}}`, now);
  assert.ok(epoch);
  assert.equal(epoch.source, "epoch");
  assert.equal(epoch.resetAt.toISOString(), "2026-11-20T11:00:00.000Z");
});

test("parseResetTime rejects bare integers without :MM or am/pm", () => {
  const now = new Date("2026-11-20T06:00:00Z");
  assert.equal(parseResetTime("resets 5", now), null);
  assert.equal(parseResetTime("resets 12 things", now), null);
});

test("classifyHookLimit handles StopFailure error types properly", () => {
  const now = new Date("2026-11-20T06:00:00Z");

  const rl = classifyHookLimit(
    {
      hook_event_name: "StopFailure",
      error: "rate_limit",
      last_assistant_message: "You've hit your limit · resets 5pm (Asia/Tokyo)",
    },
    null,
    now,
  );
  assert.equal(rl.kind, "rate_limit");
  assert.equal(rl.errorType, "rate_limit");
  assert.equal(rl.resetAt?.toISOString(), "2026-11-20T08:00:00.000Z");

  const srv = classifyHookLimit(
    {
      hook_event_name: "StopFailure",
      error: "server_error",
      last_assistant_message: "API Error: 529 overloaded",
    },
    null,
    now,
  );
  assert.equal(srv.kind, "transient");
  assert.equal(srv.errorType, "server_error");

  const mot = classifyHookLimit(
    {
      hook_event_name: "StopFailure",
      error: "max_output_tokens",
      last_assistant_message: "Max output tokens exceeded",
    },
    null,
    now,
  );
  assert.equal(mot.kind, "transient");
  assert.equal(mot.errorType, "max_output_tokens");

  const auth = classifyHookLimit(
    {
      hook_event_name: "StopFailure",
      error: "authentication_failed",
      last_assistant_message: "Invalid OAuth token",
    },
    null,
    now,
  );
  assert.equal(auth.kind, "fatal");
  assert.equal(auth.errorType, "authentication_failed");

  const billingFatal = classifyHookLimit(
    {
      hook_event_name: "StopFailure",
      error: "billing_error",
      last_assistant_message: "Credit balance too low",
    },
    null,
    now,
  );
  assert.equal(billingFatal.kind, "fatal");

  const billingReset = classifyHookLimit(
    {
      hook_event_name: "StopFailure",
      error: "billing_error",
      last_assistant_message: "Monthly spend limit reached · resets Dec 1 at 12am (UTC)",
    },
    null,
    now,
  );
  assert.equal(billingReset.kind, "rate_limit");
});

test("classifyHookLimit distinguishes normal Stop prose vs strict limit banners and transcript API errors", () => {
  const now = new Date("2026-11-20T06:00:00Z");

  const prose = classifyHookLimit(
    {
      hook_event_name: "Stop",
      last_assistant_message:
        "I updated rate-limiter tests and verified how rate limit handling works in the API.",
    },
    null,
    now,
  );
  assert.equal(prose.kind, "none");
  assert.equal(isStrictLimitBanner("Implemented rate limit retry logic"), false);

  const banner = classifyHookLimit(
    {
      hook_event_name: "Stop",
      last_assistant_message: "You've hit your limit · resets 5pm (Asia/Tokyo)",
    },
    null,
    now,
  );
  assert.equal(banner.kind, "rate_limit");
  assert.equal(banner.resetAt?.toISOString(), "2026-11-20T08:00:00.000Z");

  const transcriptHit = classifyHookLimit(
    {
      hook_event_name: "Stop",
      last_assistant_message: "",
    },
    {
      isApiError: true,
      errorType: "rate_limit",
      text: "Claude usage limit reached · resets 6pm (Asia/Tokyo)",
    },
    now,
  );
  assert.equal(transcriptHit.kind, "rate_limit");
  assert.equal(transcriptHit.resetAt?.toISOString(), "2026-11-20T09:00:00.000Z");
});

test("readTranscriptTailError reads tail entries safely", () => {
  const tmpFile = path.join(os.tmpdir(), `harness-transcript-test-${Date.now()}.jsonl`);
  try {
    const lines = [
      JSON.stringify({ type: "user", message: { content: "Implement feature" } }),
      JSON.stringify({
        type: "assistant",
        isApiErrorMessage: true,
        error: "rate_limit",
        message: {
          content: [{ type: "text", text: "You've hit your limit · resets 5pm (Asia/Tokyo)" }],
        },
      }),
    ];
    fs.writeFileSync(tmpFile, lines.join("\n") + "\n", "utf8");
    const info = readTranscriptTailError(tmpFile);
    assert.ok(info);
    assert.equal(info.isApiError, true);
    assert.equal(info.errorType, "rate_limit");
    assert.match(info.text, /resets 5pm/);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});

test("computeWaitMs calculates buffer, floor, and backoff progression", () => {
  const now = new Date("2026-11-20T06:00:00Z").getTime();

  // Buffer addition
  const withReset = computeWaitMs({
    kind: "rate_limit",
    errorType: "rate_limit",
    resetAt: new Date(now + 10 * 60_000),
    bufferSec: 60,
    now,
  });
  assert.equal(withReset.hasKnownReset, true);
  assert.equal(withReset.waitMs, 11 * 60_000);

  // 30s floor when resetAt is already past or very near
  const floorReset = computeWaitMs({
    kind: "rate_limit",
    errorType: "rate_limit",
    resetAt: new Date(now - 10_000),
    bufferSec: 15,
    now,
  });
  assert.equal(floorReset.waitMs, 30_000);

  // max_output_tokens = 5s
  const mot = computeWaitMs({
    kind: "transient",
    errorType: "max_output_tokens",
    now,
  });
  assert.equal(mot.waitMs, 5_000);
  assert.equal(mot.hasKnownReset, true);

  // server_error backoff: 30s, 60s, 120s, 300s
  assert.deepEqual(
    [0, 1, 2, 3, 4].map(
      (hits) =>
        computeWaitMs({ kind: "transient", errorType: "server_error", consecutiveHits: hits }).waitMs,
    ),
    [30_000, 60_000, 120_000, 300_000, 300_000],
  );

  // rate_limit without resetAt backoff: 5m, 10m, 20m, 30m
  assert.deepEqual(
    [0, 1, 2, 3, 4].map(
      (hits) =>
        computeWaitMs({ kind: "rate_limit", errorType: "rate_limit", consecutiveHits: hits }).waitMs,
    ),
    [300_000, 600_000, 1_200_000, 1_800_000, 1_800_000],
  );
});

test("formatDuration and formatResumeClock format values clearly", () => {
  assert.equal(formatDuration(30_000), "30秒");
  assert.equal(formatDuration(45 * 60_000), "45分");
  assert.equal(formatDuration((2 * 60 + 15) * 60_000), "2時間15分");

  const base = new Date(2026, 10, 20, 14, 0, 0, 0).getTime();
  const sameDay = new Date(2026, 10, 20, 17, 5, 0, 0).getTime();
  const nextDay = new Date(2026, 10, 21, 3, 0, 0, 0).getTime();
  assert.equal(formatResumeClock(sameDay, base), "17:05");
  assert.equal(formatResumeClock(nextDay, base), "11/21 03:00");
});
