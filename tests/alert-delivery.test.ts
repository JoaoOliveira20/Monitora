import assert from "node:assert/strict";
import { test } from "node:test";

import type { HttpTarget, LogTarget } from "../src/config/schema.js";
import type { NotifierResult } from "../src/discord/notifier.js";
import { processCheckResult } from "../src/index.js";
import { AlertDeliveryService, buildAlertDedupKey } from "../src/monitoring/alert-delivery.js";
import { StateStore } from "../src/monitoring/state-store.js";
import type { AlertEvent, CheckResult, LogCheckMetadata } from "../src/types/index.js";

function buildHttpTarget(overrides: Partial<HttpTarget> = {}): HttpTarget {
  return {
    id: "site-1",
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
    id: "log-1",
    name: "App Log",
    type: "log",
    enabled: true,
    intervalSeconds: 60,
    timeoutMs: 5000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
    path: "/var/log/app.log",
    patterns: ["ERROR", "FATAL"],
    ...overrides,
  };
}

function buildDownEvent(occurredAt: Date = new Date(1000)): AlertEvent {
  return {
    type: "DOWN",
    targetId: "site-1",
    targetName: "Example Site",
    occurredAt,
    message: "Example Site is DOWN",
    metadata: { consecutiveFailures: 2, lastError: "connection refused" },
  };
}

function buildRecoveredEvent(occurredAt: Date = new Date(2000)): AlertEvent {
  return {
    type: "RECOVERED",
    targetId: "site-1",
    targetName: "Example Site",
    occurredAt,
    message: "Example Site recovered",
    metadata: { downtimeMs: 60_000 },
  };
}

test("AlertDeliveryService retries transient failures with exponential backoff and records delivery only after success", async () => {
  const store = new StateStore();
  const target = buildHttpTarget();
  store.recordCheckResult(target, {
    targetId: target.id,
    success: false,
    checkedAt: new Date(1000),
    durationMs: 10,
    error: "connection refused",
    metadata: {},
  });

  const delays: number[] = [];
  let attempts = 0;
  const currentNow = new Date(2000);

  const delivery = new AlertDeliveryService(
    async () => {
      attempts++;
      if (attempts < 3) {
        assert.equal(store.getState(target.id)?.lastAlertAt, undefined);
        return { success: false, permanent: false, error: "Discord API 503" };
      }
      return { success: true };
    },
    store,
    {
      maxAttempts: 4,
      baseDelayMs: 1000,
      maxDelayMs: 30_000,
      sleep: async (ms) => {
        delays.push(ms);
      },
      now: () => currentNow,
    }
  );

  const outcome = await delivery.deliver(target, buildDownEvent(new Date(1000)));

  assert.equal(outcome, "delivered");
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [1000, 2000]);
  assert.deepEqual(store.getState(target.id)?.lastAlertAt, currentNow);
});

test("AlertDeliveryService honors retryAfterMs up to 60s even when larger than maxDelayMs", async () => {
  const store = new StateStore();
  const target = buildHttpTarget();
  const delays: number[] = [];
  let attempts = 0;

  const delivery = new AlertDeliveryService(
    async () => {
      attempts++;
      if (attempts === 1) {
        return { success: false, permanent: false, retryAfterMs: 45_000, error: "rate limited" };
      }
      return { success: true };
    },
    store,
    {
      maxAttempts: 3,
      baseDelayMs: 1000,
      maxDelayMs: 30_000,
      sleep: async (ms) => {
        delays.push(ms);
      },
    }
  );

  const outcome = await delivery.deliver(target, buildDownEvent());

  assert.equal(outcome, "delivered");
  assert.deepEqual(delays, [45_000]);
});

test("AlertDeliveryService stops immediately on permanent failure without retrying or marking alert sent", async () => {
  const store = new StateStore();
  const target = buildHttpTarget();
  store.recordCheckResult(target, {
    targetId: target.id,
    success: false,
    checkedAt: new Date(1000),
    durationMs: 10,
    metadata: {},
  });

  let attempts = 0;
  const errors: string[] = [];

  const delivery = new AlertDeliveryService(
    async () => {
      attempts++;
      return { success: false, permanent: true, error: "Unknown Webhook (404)" };
    },
    store,
    {
      maxAttempts: 4,
      sleep: async () => {
        assert.fail("should not sleep on permanent failure");
      },
      onError: (_targetId, message) => errors.push(message),
    }
  );

  const outcome = await delivery.deliver(target, buildDownEvent());

  assert.equal(outcome, "permanent_failure");
  assert.equal(attempts, 1);
  assert.equal(store.getState(target.id)?.lastAlertAt, undefined);
  assert.equal(delivery.getPendingDeliveries().length, 0);
  assert.equal(errors.length, 1);
});

test("AlertDeliveryService treats thrown exceptions from sendAlert as transient failures", async () => {
  const store = new StateStore();
  const target = buildHttpTarget();
  let attempts = 0;

  const delivery = new AlertDeliveryService(
    async () => {
      attempts++;
      if (attempts === 1) {
        throw new Error("socket reset");
      }
      return { success: true };
    },
    store,
    {
      maxAttempts: 3,
      sleep: async () => {},
    }
  );

  const outcome = await delivery.deliver(target, buildDownEvent());

  assert.equal(outcome, "delivered");
  assert.equal(attempts, 2);
});

test("AlertDeliveryService preserves backoff across subsequent check cycles when an alert is already pending retry", async () => {
  const store = new StateStore();
  const target = buildHttpTarget();
  store.recordCheckResult(target, {
    targetId: target.id,
    success: false,
    checkedAt: new Date(1000),
    durationMs: 10,
    metadata: {},
  });

  let currentTimeMs = 10_000;
  let shouldSucceed = false;
  let attempts = 0;

  const delivery = new AlertDeliveryService(
    async () => {
      attempts++;
      if (!shouldSucceed) {
        return { success: false, permanent: false, error: "network down" };
      }
      return { success: true };
    },
    store,
    {
      maxAttempts: 2,
      baseDelayMs: 500,
      maxDelayMs: 5000,
      sleep: async () => {},
      now: () => new Date(currentTimeMs),
    }
  );

  const firstOutcome = await delivery.deliver(target, buildDownEvent(new Date(1000)));
  assert.equal(firstOutcome, "queued_for_retry");
  assert.equal(attempts, 2);

  const nextCycleDuplicate = await delivery.deliver(target, buildDownEvent(new Date(61_000)));
  assert.equal(nextCycleDuplicate, "deduplicated");
  assert.equal(attempts, 2);

  const targetsById = new Map([[target.id, target]]);
  await delivery.retryDueDeliveries(targetsById);
  assert.equal(attempts, 2);

  shouldSucceed = true;
  currentTimeMs += 6000;
  await delivery.retryDueDeliveries(targetsById);

  assert.equal(attempts, 3);
  assert.equal(delivery.getPendingDeliveries().length, 0);
  assert.deepEqual(store.getState(target.id)?.lastAlertAt, new Date(currentTimeMs));
});

test("AlertDeliveryService cancels obsolete pending DOWN alert when RECOVERED arrives", async () => {
  const store = new StateStore();
  const target = buildHttpTarget();
  const deliveredTypes: string[] = [];
  let shouldFail = true;

  const delivery = new AlertDeliveryService(
    async (_t, event) => {
      if (shouldFail) {
        return { success: false, permanent: false, error: "503" };
      }
      deliveredTypes.push(event.type);
      return { success: true };
    },
    store,
    {
      maxAttempts: 1,
      maxDelayMs: 1000,
      sleep: async () => {},
      now: () => new Date(10_000),
    }
  );

  await delivery.deliver(target, buildDownEvent(new Date(1000)));
  assert.equal(delivery.getPendingDeliveries().length, 1);

  shouldFail = false;
  await delivery.deliver(target, buildRecoveredEvent(new Date(2000)));

  assert.equal(delivery.getPendingDeliveries().length, 0);
  assert.deepEqual(deliveredTypes, ["RECOVERED"]);
});

test("AlertDeliveryService deduplicates already-delivered events and concurrent in-flight deliveries", async () => {
  const store = new StateStore();
  const target = buildHttpTarget();
  let releaseSend: (() => void) | undefined;
  let sendCount = 0;

  const delivery = new AlertDeliveryService(
    async () => {
      sendCount++;
      await new Promise<void>((resolve) => {
        releaseSend = resolve;
      });
      return { success: true };
    },
    store
  );

  const event = buildDownEvent(new Date(5000));
  const firstPromise = delivery.deliver(target, event);
  const duplicateWhileInFlight = await delivery.deliver(target, event);

  assert.equal(duplicateWhileInFlight, "deduplicated");

  releaseSend?.();
  const firstResult = await firstPromise;
  assert.equal(firstResult, "delivered");

  const duplicateAfterDelivered = await delivery.deliver(target, event);
  assert.equal(duplicateAfterDelivered, "deduplicated");
  assert.equal(sendCount, 1);
});

test("AlertDeliveryService preserves pending deliveries when stop() aborts a retry backoff deterministically", async () => {
  const store = new StateStore();
  const target = buildHttpTarget();
  let enteredSleep: (() => void) | undefined;
  const sleepEntered = new Promise<void>((resolve) => {
    enteredSleep = resolve;
  });

  const delivery = new AlertDeliveryService(
    async () => ({ success: false, permanent: false, error: "503" }),
    store,
    {
      maxAttempts: 4,
      baseDelayMs: 60_000,
      sleep: (_ms, signal) =>
        new Promise<void>((_resolve, reject) => {
          enteredSleep?.();
          signal.addEventListener(
            "abort",
            () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            { once: true }
          );
        }),
    }
  );

  const pendingPromise = delivery.deliver(target, buildDownEvent(new Date(1000)));
  await sleepEntered;

  await delivery.stop(500);
  const outcome = await pendingPromise;

  assert.equal(outcome, "aborted");
  assert.equal(delivery.getPendingDeliveries().length, 1);

  const afterStopOutcome = await delivery.deliver(target, buildDownEvent(new Date(9999)));
  assert.equal(afterStopOutcome, "aborted");
});

test("AlertDeliveryService restores both delivered keys (skipped) and pending deliveries (retried and delivered)", async () => {
  const store = new StateStore();
  const target = buildHttpTarget();
  store.recordCheckResult(target, {
    targetId: target.id,
    success: false,
    checkedAt: new Date(1000),
    durationMs: 10,
    metadata: {},
  });

  const alreadySentEvent = buildDownEvent(new Date(1000));
  const pendingEvent = buildDownEvent(new Date(2000));
  const deliveredKeys: string[] = [];

  const restored = new AlertDeliveryService(
    async (_t, event) => {
      deliveredKeys.push(buildAlertDedupKey(event));
      return { success: true };
    },
    store,
    { now: () => new Date(100_000) }
  );

  restored.restoreDeliveredKeys([buildAlertDedupKey(alreadySentEvent)]);
  restored.restorePendingDeliveries([
    {
      dedupKey: buildAlertDedupKey(alreadySentEvent),
      targetId: target.id,
      event: alreadySentEvent,
      attempts: 2,
      nextRetryAt: new Date(50_000),
    },
    {
      dedupKey: buildAlertDedupKey(pendingEvent),
      targetId: target.id,
      event: pendingEvent,
      attempts: 2,
      nextRetryAt: new Date(50_000),
    },
  ]);

  await restored.retryDueDeliveries(new Map([[target.id, target]]));

  assert.deepEqual(deliveredKeys, [buildAlertDedupKey(pendingEvent)]);
  assert.equal(restored.getPendingDeliveries().length, 0);
  assert.deepEqual(store.getState(target.id)?.lastAlertAt, new Date(100_000));
});

test("AlertDeliveryService drops pending delivery if target no longer exists in targetsById", async () => {
  const store = new StateStore();
  const target = buildHttpTarget();
  const delivery = new AlertDeliveryService(async () => ({ success: false, permanent: false, error: "503" }), store, {
    maxAttempts: 1,
    maxDelayMs: 100,
    sleep: async () => {},
    now: () => new Date(10_000),
  });

  await delivery.deliver(target, buildDownEvent(new Date(1000)));
  assert.equal(delivery.getPendingDeliveries().length, 1);

  await delivery.retryDueDeliveries(new Map());
  assert.equal(delivery.getPendingDeliveries().length, 1);

  const laterDelivery = new AlertDeliveryService(async () => ({ success: true }), store, {
    now: () => new Date(20_000),
  });
  laterDelivery.restorePendingDeliveries(delivery.getPendingDeliveries());
  await laterDelivery.retryDueDeliveries(new Map());
  assert.equal(laterDelivery.getPendingDeliveries().length, 0);
});

test("processCheckResult accumulates log matches during cooldown and sends a summary once cooldown expires", async () => {
  const store = new StateStore();
  const target = buildLogTarget({ cooldownSeconds: 900 });
  const targetsById = new Map([[target.id, target]]);
  const sentEvents: AlertEvent[] = [];
  let currentNow = new Date(0);

  const delivery = new AlertDeliveryService(
    async (_t, event): Promise<NotifierResult> => {
      sentEvents.push(event);
      return { success: true };
    },
    store,
    { now: () => currentNow }
  );

  const makeLogResult = (
    checkedAt: Date,
    matchCount: number,
    matchedPattern?: string,
    matchedLine?: string,
    patternCounts?: Record<string, number>
  ): CheckResult<LogCheckMetadata> => ({
    targetId: target.id,
    success: matchCount === 0,
    checkedAt,
    durationMs: 5,
    metadata: { matchCount, matchedPattern, matchedLine, patternCounts },
  });

  currentNow = new Date(0);
  processCheckResult(
    store,
    delivery,
    targetsById,
    target,
    makeLogResult(currentNow, 1, "ERROR", "ERROR initial", { ERROR: 1 }),
    currentNow
  );
  await delivery.whenIdle();
  assert.equal(sentEvents.length, 1);
  assert.equal(sentEvents[0].type, "LOG_MATCH");

  currentNow = new Date(60_000);
  processCheckResult(
    store,
    delivery,
    targetsById,
    target,
    makeLogResult(currentNow, 2, "ERROR", "ERROR during cooldown 1", { ERROR: 1, FATAL: 1 }),
    currentNow
  );

  currentNow = new Date(120_000);
  processCheckResult(
    store,
    delivery,
    targetsById,
    target,
    makeLogResult(currentNow, 3, "ERROR", "ERROR during cooldown 2", { ERROR: 3 }),
    currentNow
  );
  await delivery.whenIdle();

  assert.equal(sentEvents.length, 1);
  assert.equal(store.getState(target.id)?.pendingLogSummary?.totalMatches, 5);
  assert.deepEqual(store.getState(target.id)?.pendingLogSummary?.patternCounts, { ERROR: 4, FATAL: 1 });

  currentNow = new Date(900_000);
  processCheckResult(store, delivery, targetsById, target, makeLogResult(currentNow, 0), currentNow);
  await delivery.whenIdle();

  assert.equal(sentEvents.length, 2);
  const summaryEvent = sentEvents[1];
  assert.equal(summaryEvent.type, "LOG_MATCH");
  if (summaryEvent.type === "LOG_MATCH") {
    assert.equal(summaryEvent.metadata.isCooldownSummary, true);
    assert.equal(summaryEvent.metadata.matchCount, 5);
    assert.deepEqual(summaryEvent.metadata.patternCounts, { ERROR: 4, FATAL: 1 });
    assert.equal(summaryEvent.metadata.matchedLine, "ERROR during cooldown 1");
  }
  assert.equal(store.getState(target.id)?.pendingLogSummary, undefined);
});

test("processCheckResult preserves all log matches without loss when Discord fails transiently during summary send", async () => {
  const store = new StateStore();
  const target = buildLogTarget({ cooldownSeconds: 900 });
  const targetsById = new Map([[target.id, target]]);
  const sentEvents: AlertEvent[] = [];
  let currentNow = new Date(0);
  let discordHealthy = true;

  const delivery = new AlertDeliveryService(
    async (_t, event): Promise<NotifierResult> => {
      if (!discordHealthy) {
        return { success: false, permanent: false, error: "503" };
      }
      sentEvents.push(event);
      return { success: true };
    },
    store,
    {
      maxAttempts: 1,
      maxDelayMs: 5000,
      sleep: async () => {},
      now: () => currentNow,
    }
  );

  const makeLogResult = (
    checkedAt: Date,
    matchCount: number,
    matchedPattern?: string,
    matchedLine?: string,
    patternCounts?: Record<string, number>
  ): CheckResult<LogCheckMetadata> => ({
    targetId: target.id,
    success: matchCount === 0,
    checkedAt,
    durationMs: 5,
    metadata: { matchCount, matchedPattern, matchedLine, patternCounts },
  });

  currentNow = new Date(0);
  processCheckResult(store, delivery, targetsById, target, makeLogResult(currentNow, 1, "ERROR", "ERROR 0", { ERROR: 1 }), currentNow);
  await delivery.whenIdle();

  currentNow = new Date(60_000);
  processCheckResult(store, delivery, targetsById, target, makeLogResult(currentNow, 2, "ERROR", "ERROR 1", { ERROR: 2 }), currentNow);

  discordHealthy = false;
  currentNow = new Date(900_000);
  processCheckResult(store, delivery, targetsById, target, makeLogResult(currentNow, 3, "FATAL", "FATAL 2", { FATAL: 3 }), currentNow);
  await delivery.whenIdle();

  assert.equal(sentEvents.length, 1);
  assert.equal(delivery.getPendingDeliveries().length, 1);

  currentNow = new Date(902_000);
  processCheckResult(store, delivery, targetsById, target, makeLogResult(currentNow, 4, "ERROR", "ERROR 3", { ERROR: 4 }), currentNow);
  await delivery.whenIdle();

  assert.equal(store.getState(target.id)?.pendingLogSummary?.totalMatches, 4);

  discordHealthy = true;
  currentNow = new Date(910_000);
  await delivery.retryDueDeliveries(targetsById);

  assert.equal(sentEvents.length, 2);
  const firstSummary = sentEvents[1];
  assert.equal(firstSummary.type, "LOG_MATCH");
  if (firstSummary.type === "LOG_MATCH") {
    assert.equal(firstSummary.metadata.matchCount, 5);
    assert.deepEqual(firstSummary.metadata.patternCounts, { ERROR: 2, FATAL: 3 });
  }
  assert.equal(store.getState(target.id)?.pendingLogSummary?.totalMatches, 4);
});

test("processCheckResult does not loop infinitely on permanent failure of CHECK_RECOVERED or cooldown summary", async () => {
  const store = new StateStore();
  const target = buildLogTarget({ cooldownSeconds: 60 });
  const targetsById = new Map([[target.id, target]]);
  let failPermanently = false;
  let attempts = 0;

  const delivery = new AlertDeliveryService(
    async () => {
      attempts++;
      if (failPermanently) {
        return { success: false, permanent: true, error: "404 Unknown Webhook" };
      }
      return { success: true };
    },
    store,
    { maxAttempts: 3, sleep: async () => {} }
  );

  processCheckResult(
    store,
    delivery,
    targetsById,
    target,
    {
      targetId: target.id,
      success: false,
      isCheckError: true,
      error: "log file not found",
      checkedAt: new Date(0),
      durationMs: 1,
      metadata: { matchCount: 0 },
    },
    new Date(0)
  );
  await delivery.whenIdle();
  assert.equal(attempts, 1);

  failPermanently = true;
  processCheckResult(
    store,
    delivery,
    targetsById,
    target,
    {
      targetId: target.id,
      success: true,
      checkedAt: new Date(10_000),
      durationMs: 1,
      metadata: { matchCount: 0 },
    },
    new Date(10_000)
  );
  await delivery.whenIdle();
  assert.equal(attempts, 2);

  processCheckResult(
    store,
    delivery,
    targetsById,
    target,
    {
      targetId: target.id,
      success: true,
      checkedAt: new Date(20_000),
      durationMs: 1,
      metadata: { matchCount: 0 },
    },
    new Date(20_000)
  );
  await delivery.whenIdle();
  assert.equal(attempts, 2);
});
