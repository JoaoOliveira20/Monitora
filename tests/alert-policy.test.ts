import assert from "node:assert/strict";
import { test } from "node:test";

import type { HostTarget, HttpTarget, LogTarget } from "../src/config/schema.js";
import { evaluateAlert, evaluateAlerts, formatDuration } from "../src/monitoring/alert-policy.js";
import type { CheckResult, HostCheckMetadata, LogCheckMetadata, MonitorState, StateTransition } from "../src/types/index.js";

function buildTarget(overrides: Partial<HttpTarget> = {}): HttpTarget {
  return {
    id: "target-1",
    name: "Example Site",
    type: "http",
    enabled: true,
    intervalSeconds: 60,
    timeoutMs: 5000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
    url: "https://example.com",
    method: "GET",
    ...overrides,
  };
}

function buildLogTarget(overrides: Partial<LogTarget> = {}): LogTarget {
  return {
    id: "target-1",
    name: "Application Log",
    type: "log",
    enabled: true,
    intervalSeconds: 60,
    timeoutMs: 5000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
    path: "/var/log/monitored/app.log",
    patterns: ["ERROR"],
    ...overrides,
  };
}

function buildHostTarget(overrides: Partial<HostTarget> = {}): HostTarget {
  return {
    id: "target-1",
    name: "Application Host",
    type: "host",
    enabled: true,
    intervalSeconds: 60,
    timeoutMs: 5000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
    metricsUrl: "http://node-exporter:9100/metrics",
    diskMountpoint: "/",
    cpuThresholdPercent: 90,
    ...overrides,
  };
}

function buildState(overrides: Partial<MonitorState> = {}): MonitorState {
  return {
    targetId: "target-1",
    status: "DOWN",
    consecutiveFailures: 2,
    consecutiveSuccesses: 0,
    ...overrides,
  };
}

function buildResult(overrides: Partial<CheckResult> & { checkedAt: Date }): CheckResult {
  return {
    targetId: "target-1",
    success: true,
    durationMs: 10,
    metadata: {},
    ...overrides,
  };
}

function buildLogResult(overrides: Partial<CheckResult<LogCheckMetadata>> & { checkedAt: Date }): CheckResult<LogCheckMetadata> {
  return {
    targetId: "target-1",
    success: true,
    durationMs: 10,
    metadata: { matchCount: 0 },
    ...overrides,
  };
}

function buildHostResult(overrides: Partial<CheckResult<HostCheckMetadata>> & { checkedAt: Date }): CheckResult<HostCheckMetadata> {
  return {
    targetId: "target-1",
    success: true,
    durationMs: 10,
    metadata: {},
    ...overrides,
  };
}

function at(secondsFromEpoch: number): Date {
  return new Date(secondsFromEpoch * 1000);
}

test("formatDuration formats seconds only", () => {
  assert.equal(formatDuration(45_000), "45s");
});

test("formatDuration formats minutes and seconds", () => {
  assert.equal(formatDuration((14 * 60 + 28) * 1000), "14m 28s");
});

test("formatDuration formats hours, minutes, and seconds", () => {
  assert.equal(formatDuration((2 * 3600 + 5 * 60 + 3) * 1000), "2h 5m 3s");
});

test("evaluateAlert generates a DOWN event immediately on UP -> DOWN transition, ignoring cooldown", () => {
  const target = buildTarget({ cooldownSeconds: 900 });
  const state = buildState({ status: "DOWN", consecutiveFailures: 2, lastAlertAt: at(0) });
  const transition: StateTransition = {
    targetId: "target-1",
    previousStatus: "UP",
    newStatus: "DOWN",
    occurredAt: at(1),
  };
  const result = buildResult({ success: false, checkedAt: at(1) });

  const event = evaluateAlert(target, state, transition, result, at(1));

  assert.equal(event?.type, "DOWN");
  assert.equal(event?.targetName, "Example Site");
  assert.match(event?.message ?? "", /2 consecutive failures/);
});

test("evaluateAlert generates a DOWN event on UNKNOWN -> DOWN transition", () => {
  const target = buildTarget();
  const state = buildState({ status: "DOWN", consecutiveFailures: 2 });
  const transition: StateTransition = {
    targetId: "target-1",
    previousStatus: "UNKNOWN",
    newStatus: "DOWN",
    occurredAt: at(0),
  };
  const result = buildResult({ success: false, checkedAt: at(0) });

  const event = evaluateAlert(target, state, transition, result, at(0));

  assert.equal(event?.type, "DOWN");
});

test("evaluateAlert includes lastError in the DOWN message and metadata when present", () => {
  const target = buildTarget();
  const state = buildState({ lastError: "connection refused" });
  const transition: StateTransition = {
    targetId: "target-1",
    previousStatus: "UP",
    newStatus: "DOWN",
    occurredAt: at(0),
  };
  const result = buildResult({ success: false, error: "connection refused", checkedAt: at(0) });

  const event = evaluateAlert(target, state, transition, result, at(0));

  assert.match(event?.message ?? "", /connection refused/);
  assert.deepEqual(event?.metadata, { consecutiveFailures: 2, lastError: "connection refused" });
});

test("evaluateAlert generates a RECOVERED event on DOWN -> UP transition with formatted downtime", () => {
  const target = buildTarget();
  const state = buildState({ status: "UP", consecutiveFailures: 0, consecutiveSuccesses: 1 });
  const transition: StateTransition = {
    targetId: "target-1",
    previousStatus: "DOWN",
    newStatus: "UP",
    occurredAt: at(900),
    downtimeMs: (14 * 60 + 28) * 1000,
  };
  const result = buildResult({ success: true, checkedAt: at(900) });

  const event = evaluateAlert(target, state, transition, result, at(900));

  assert.equal(event?.type, "RECOVERED");
  assert.match(event?.message ?? "", /14m 28s/);
  assert.deepEqual(event?.metadata, { downtimeMs: (14 * 60 + 28) * 1000 });
});

test("evaluateAlert generates a RECOVERED event even when the cooldown has not elapsed", () => {
  const target = buildTarget({ cooldownSeconds: 900 });
  const state = buildState({ status: "UP", lastAlertAt: at(890) });
  const transition: StateTransition = {
    targetId: "target-1",
    previousStatus: "DOWN",
    newStatus: "UP",
    occurredAt: at(900),
    downtimeMs: 900_000,
  };
  const result = buildResult({ success: true, checkedAt: at(900) });

  const event = evaluateAlert(target, state, transition, result, at(900));

  assert.equal(event?.type, "RECOVERED");
});

test("evaluateAlert does not alert when there is no transition and the target is UP", () => {
  const target = buildTarget();
  const state = buildState({ status: "UP", consecutiveFailures: 0 });
  const result = buildResult({ success: true, checkedAt: at(0) });

  const event = evaluateAlert(target, state, undefined, result, at(0));

  assert.equal(event, undefined);
});

test("evaluateAlert does not send a reminder before cooldownSeconds has elapsed", () => {
  const target = buildTarget({ cooldownSeconds: 900 });
  const state = buildState({ status: "DOWN", lastAlertAt: at(0) });
  const result = buildResult({ success: false, checkedAt: at(500) });

  const event = evaluateAlert(target, state, undefined, result, at(500));

  assert.equal(event, undefined);
});

test("evaluateAlert sends a reminder once cooldownSeconds has elapsed for a persistent outage", () => {
  const target = buildTarget({ cooldownSeconds: 900 });
  const state = buildState({ status: "DOWN", lastAlertAt: at(0) });
  const result = buildResult({ success: false, checkedAt: at(900) });

  const event = evaluateAlert(target, state, undefined, result, at(900));

  assert.equal(event?.type, "DOWN");
});

test("evaluateAlert sends a reminder when the target is DOWN and no alert was ever sent", () => {
  const target = buildTarget();
  const state = buildState({ status: "DOWN", lastAlertAt: undefined });
  const result = buildResult({ success: false, checkedAt: at(0) });

  const event = evaluateAlert(target, state, undefined, result, at(0));

  assert.equal(event?.type, "DOWN");
});

test("evaluateAlert generates a LOG_MATCH event immediately when a log target matches, ignoring failureThreshold", () => {
  const target = buildLogTarget({ failureThreshold: 5 });
  const state = buildState({ status: "UNKNOWN", consecutiveFailures: 1 });
  const result = buildLogResult({
    success: false,
    error: 'pattern "ERROR" matched 1 new line(s)',
    checkedAt: at(0),
    metadata: { matchedPattern: "ERROR", matchedLine: "ERROR disk full", matchCount: 1 },
  });

  const event = evaluateAlert(target, state, undefined, result, at(0));

  assert.equal(event?.type, "LOG_MATCH");
  assert.match(event?.message ?? "", /ERROR disk full/);
  assert.deepEqual(event?.metadata, { matchedPattern: "ERROR", matchedLine: "ERROR disk full", matchCount: 1 });
});

test("evaluateAlert never generates DOWN or RECOVERED for a log target, even if the State Store reports a transition", () => {
  const target = buildLogTarget();
  const state = buildState({ status: "DOWN" });
  const transition: StateTransition = {
    targetId: "target-1",
    previousStatus: "UP",
    newStatus: "DOWN",
    occurredAt: at(0),
  };
  const result = buildLogResult({ success: false, checkedAt: at(0), metadata: { matchCount: 1 } });

  const event = evaluateAlert(target, state, transition, result, at(0));

  assert.equal(event?.type, "LOG_MATCH");
});

test("evaluateAlert does not alert for a log target when the check has no match", () => {
  const target = buildLogTarget();
  const state = buildState({ status: "UP" });
  const result = buildLogResult({ success: true, checkedAt: at(0) });

  const event = evaluateAlert(target, state, undefined, result, at(0));

  assert.equal(event, undefined);
});

test("evaluateAlert respects cooldownSeconds between repeated log matches", () => {
  const target = buildLogTarget({ cooldownSeconds: 900 });
  const state = buildState({ status: "DOWN", lastAlertAt: at(0) });
  const result = buildLogResult({ success: false, checkedAt: at(500), metadata: { matchCount: 1 } });

  const event = evaluateAlert(target, state, undefined, result, at(500));

  assert.equal(event, undefined);
});

test("evaluateAlert generates a new LOG_MATCH once cooldownSeconds has elapsed since the last one", () => {
  const target = buildLogTarget({ cooldownSeconds: 900 });
  const state = buildState({ status: "DOWN", lastAlertAt: at(0) });
  const result = buildLogResult({ success: false, checkedAt: at(900), metadata: { matchCount: 2 } });

  const event = evaluateAlert(target, state, undefined, result, at(900));

  assert.equal(event?.type, "LOG_MATCH");
});

test("evaluateAlert generates CHECK_ERROR instead of a false LOG_MATCH when log file reading fails with zero matches", () => {
  const target = buildLogTarget();
  const state = buildState({ status: "UP", consecutiveFailures: 0 });
  const result = buildLogResult({
    success: false,
    error: "log file not found",
    checkedAt: at(60),
    metadata: { matchCount: 0 },
  });

  const event = evaluateAlert(target, state, undefined, result, at(60));

  assert.equal(event?.type, "CHECK_ERROR");
  assert.match(event?.message ?? "", /log file not found/);
});

test("evaluateAlert generates CHECK_ERROR instead of a false HOST_THRESHOLD when Node Exporter is unreachable", () => {
  const target = buildHostTarget();
  const state = buildState({ status: "DOWN", lastError: "connection refused" });
  const transition: StateTransition = {
    targetId: "target-1",
    previousStatus: "UP",
    newStatus: "DOWN",
    occurredAt: at(60),
  };
  const result = buildHostResult({
    success: false,
    error: "connection refused",
    checkedAt: at(60),
    metadata: {},
  });

  const event = evaluateAlert(target, state, transition, result, at(60));

  assert.equal(event?.type, "CHECK_ERROR");
  assert.match(event?.message ?? "", /connection refused/);
});

test("evaluateAlert generates a HOST_THRESHOLD event immediately on UP -> DOWN transition, ignoring cooldown", () => {
  const target = buildHostTarget({ cooldownSeconds: 900 });
  const state = buildState({ status: "DOWN", lastAlertAt: at(0) });
  const transition: StateTransition = {
    targetId: "target-1",
    previousStatus: "UP",
    newStatus: "DOWN",
    occurredAt: at(1),
  };
  const result = buildHostResult({
    success: false,
    checkedAt: at(1),
    metadata: { cpuPercent: 94.2, memoryPercent: 68.1, diskPercent: 72.4 },
  });

  const event = evaluateAlert(target, state, transition, result, at(1));

  assert.equal(event?.type, "HOST_THRESHOLD");
  assert.deepEqual(event?.metadata, { cpuPercent: 94.2, memoryPercent: 68.1, diskPercent: 72.4 });
  assert.match(event?.message ?? "", /CPU: 94\.2%/);
  assert.match(event?.message ?? "", /Memory: 68\.1%/);
  assert.match(event?.message ?? "", /Disk: 72\.4%/);
});

test("evaluateAlert generates a RECOVERED event on DOWN -> UP transition for a host target", () => {
  const target = buildHostTarget();
  const state = buildState({ status: "UP" });
  const transition: StateTransition = {
    targetId: "target-1",
    previousStatus: "DOWN",
    newStatus: "UP",
    occurredAt: at(900),
    downtimeMs: 60_000,
  };
  const result = buildHostResult({ success: true, checkedAt: at(900) });

  const event = evaluateAlert(target, state, transition, result, at(900));

  assert.equal(event?.type, "RECOVERED");
});

test("evaluateAlert does not send a host reminder before cooldownSeconds has elapsed", () => {
  const target = buildHostTarget({ cooldownSeconds: 900 });
  const state = buildState({ status: "DOWN", lastAlertAt: at(0) });
  const result = buildHostResult({ success: false, checkedAt: at(500), metadata: { cpuPercent: 95 } });

  const event = evaluateAlert(target, state, undefined, result, at(500));

  assert.equal(event, undefined);
});

test("evaluateAlert sends a host threshold reminder once cooldownSeconds has elapsed for a persistent condition", () => {
  const target = buildHostTarget({ cooldownSeconds: 900 });
  const state = buildState({ status: "DOWN", lastAlertAt: at(0) });
  const result = buildHostResult({ success: false, checkedAt: at(900), metadata: { cpuPercent: 96 } });

  const event = evaluateAlert(target, state, undefined, result, at(900));

  assert.equal(event?.type, "HOST_THRESHOLD");
});

test("evaluateAlerts emits CHECK_ERROR for monitoring execution failures and respects cooldown", () => {
  const target = buildLogTarget({ cooldownSeconds: 900 });
  const firstState = buildState({ status: "UP", checkError: "permission denied reading log file", checkErrorSince: at(60) });
  const errorResult = buildLogResult({
    success: false,
    isCheckError: true,
    error: "permission denied reading log file",
    checkedAt: at(60),
    metadata: { matchCount: 0 },
  });

  const firstEvents = evaluateAlerts(target, firstState, undefined, errorResult, at(60));
  assert.equal(firstEvents.length, 1);
  assert.equal(firstEvents[0].type, "CHECK_ERROR");
  assert.match(firstEvents[0].message, /permission denied/);

  const alertedState = buildState({
    ...firstState,
    checkErrorAlerted: true,
    lastCheckErrorAlertAt: at(60),
  });
  const suppressedEvents = evaluateAlerts(target, alertedState, undefined, errorResult, at(300));
  assert.equal(suppressedEvents.length, 0);

  const reminderEvents = evaluateAlerts(target, alertedState, undefined, errorResult, at(960));
  assert.equal(reminderEvents.length, 1);
  assert.equal(reminderEvents[0].type, "CHECK_ERROR");
});

test("evaluateAlerts emits CHECK_RECOVERED when a check error resolves, even alongside a LOG_MATCH", () => {
  const target = buildLogTarget();
  const state = buildState({
    status: "UP",
    checkError: undefined,
    checkErrorRecoveryPending: true,
    checkErrorRecoveredDurationMs: 120_000,
  });
  const result = buildLogResult({
    success: false,
    checkedAt: at(180),
    metadata: { matchCount: 1, matchedPattern: "ERROR", matchedLine: "ERROR recovered with match" },
  });

  const events = evaluateAlerts(target, state, undefined, result, at(180));

  assert.deepEqual(
    events.map((event) => event.type),
    ["CHECK_RECOVERED", "LOG_MATCH"]
  );
  assert.match(events[0].message, /2m 0s/);
});

test("evaluateAlert does not emit a false DOWN or HOST_THRESHOLD reminder on a successful partial-recovery check", () => {
  const httpTarget = buildTarget({ cooldownSeconds: 900, recoveryThreshold: 2 });
  const hostTarget = buildHostTarget({ cooldownSeconds: 900, recoveryThreshold: 2 });
  const state = buildState({
    status: "DOWN",
    consecutiveFailures: 0,
    consecutiveSuccesses: 1,
    lastAlertAt: at(0),
  });

  const httpEvent = evaluateAlert(httpTarget, state, undefined, buildResult({ success: true, checkedAt: at(1000) }), at(1000));
  const hostEvent = evaluateAlert(
    hostTarget,
    state,
    undefined,
    buildHostResult({ success: true, checkedAt: at(1000), metadata: { cpuPercent: 12, memoryPercent: 30, diskPercent: 40 } }),
    at(1000)
  );

  assert.equal(httpEvent, undefined);
  assert.equal(hostEvent, undefined);
});

test("evaluateAlert merges accumulated cooldown log matches with new matches when cooldown expires", () => {
  const target = buildLogTarget({ cooldownSeconds: 900 });
  const state = buildState({
    status: "UP",
    lastAlertAt: at(0),
    pendingLogSummary: {
      totalMatches: 4,
      patternCounts: { ERROR: 4 },
      sampleLine: "ERROR first suppressed",
      firstMatchedAt: at(60),
      lastMatchedAt: at(300),
    },
  });
  const result = buildLogResult({
    success: false,
    checkedAt: at(900),
    metadata: { matchCount: 2, matchedPattern: "FATAL", matchedLine: "FATAL fresh", patternCounts: { FATAL: 2 } },
  });

  const event = evaluateAlert(target, state, undefined, result, at(900));

  assert.equal(event?.type, "LOG_MATCH");
  if (event?.type === "LOG_MATCH") {
    assert.equal(event.metadata.isCooldownSummary, true);
    assert.equal(event.metadata.matchCount, 6);
    assert.deepEqual(event.metadata.patternCounts, { ERROR: 4, FATAL: 2 });
    assert.equal(event.metadata.matchedLine, "ERROR first suppressed");
  }
});
