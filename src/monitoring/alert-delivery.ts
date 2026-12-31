import { setTimeout as delay } from "node:timers/promises";

import type { Target } from "../config/schema.js";
import type { NotifierResult } from "../discord/notifier.js";
import type { AlertEvent, AlertEventType } from "../types/index.js";
import { isAbortError } from "../utils/format.js";
import type { StateStore } from "./state-store.js";

export type AlertSender = (target: Target, event: AlertEvent) => Promise<NotifierResult>;

export interface PendingDelivery {
  dedupKey: string;
  targetId: string;
  event: AlertEvent;
  attempts: number;
  nextRetryAt: Date;
  lastError?: string;
}

export type DeliveryOutcome = "delivered" | "queued_for_retry" | "permanent_failure" | "deduplicated" | "aborted";

export interface AlertDeliveryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxRetryAfterMs?: number;
  maxPendingRetryDelayMs?: number;
  maxDeliveredHistory?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => Date;
  onError?: (targetId: string, message: string) => void;
  onPendingChange?: (lockKey: string, delivery: PendingDelivery) => void;
  onPendingDelete?: (lockKey: string) => void;
  onDelivered?: (dedupKey: string, targetId: string, event: AlertEvent, deliveredAt: Date) => void;
}

const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_BASE_DELAY_MS = 1000;
const DEFAULT_MAX_DELAY_MS = 30_000;
const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;
const DEFAULT_MAX_PENDING_RETRY_DELAY_MS = 300_000;
const DEFAULT_MAX_DELIVERED_HISTORY = 500;

const SUPERSEDED_EVENT_TYPES: Partial<Record<AlertEventType, AlertEventType[]>> = {
  RECOVERED: ["DOWN", "HOST_THRESHOLD"],
  DOWN: ["RECOVERED"],
  HOST_THRESHOLD: ["RECOVERED"],
  CHECK_RECOVERED: ["CHECK_ERROR"],
  CHECK_ERROR: ["CHECK_RECOVERED"],
  SSL_RECOVERED: ["SSL_ALERT"],
  SSL_ALERT: ["SSL_RECOVERED"],
};

async function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal });
}

export function buildAlertDedupKey(event: AlertEvent): string {
  return `${event.targetId}:${event.type}:${event.occurredAt.getTime()}`;
}

function buildActiveLockKey(targetId: string, eventType: AlertEventType, sslCondition?: string): string {
  if (eventType === "SSL_ALERT" && sslCondition) {
    return `${targetId}:${eventType}:${sslCondition}`;
  }
  return `${targetId}:${eventType}`;
}

function buildEventLockKey(event: AlertEvent): string {
  return buildActiveLockKey(
    event.targetId,
    event.type,
    event.type === "SSL_ALERT" ? event.metadata.condition : undefined
  );
}

export class AlertDeliveryService {
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly maxPendingRetryDelayMs: number;
  private readonly maxDeliveredHistory: number;
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly nowFn: () => Date;
  private readonly onError?: (targetId: string, message: string) => void;
  private readonly onPendingChange?: (lockKey: string, delivery: PendingDelivery) => void;
  private readonly onPendingDelete?: (lockKey: string) => void;
  private readonly onDelivered?: (
    dedupKey: string,
    targetId: string,
    event: AlertEvent,
    deliveredAt: Date
  ) => void;

  private readonly activeLockKeys = new Set<string>();
  private readonly deliveredKeys = new Set<string>();
  private readonly pendingDeliveries = new Map<string, PendingDelivery>();
  private readonly inFlightPromises = new Set<Promise<DeliveryOutcome>>();
  private abortController = new AbortController();
  private stopped = false;

  constructor(
    private readonly sendAlert: AlertSender,
    private readonly stateStore: StateStore,
    options: AlertDeliveryOptions = {}
  ) {
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS;
    this.maxPendingRetryDelayMs = options.maxPendingRetryDelayMs ?? DEFAULT_MAX_PENDING_RETRY_DELAY_MS;
    this.maxDeliveredHistory = options.maxDeliveredHistory ?? DEFAULT_MAX_DELIVERED_HISTORY;
    this.sleepFn = options.sleep ?? defaultSleep;
    this.nowFn = options.now ?? (() => new Date());
    this.onError = options.onError;
    this.onPendingChange = options.onPendingChange;
    this.onPendingDelete = options.onPendingDelete;
    this.onDelivered = options.onDelivered;
  }

  getPendingDeliveries(): PendingDelivery[] {
    return [...this.pendingDeliveries.values()];
  }

  hasDelivered(dedupKey: string): boolean {
    return this.deliveredKeys.has(dedupKey);
  }

  hasActiveOrPending(targetId: string, eventType: AlertEventType): boolean {
    const lockKey = buildActiveLockKey(targetId, eventType);
    return this.activeLockKeys.has(lockKey) || this.pendingDeliveries.has(lockKey);
  }

  async whenIdle(): Promise<void> {
    while (this.inFlightPromises.size > 0) {
      await Promise.allSettled([...this.inFlightPromises]);
    }
  }

  restorePendingDeliveries(deliveries: PendingDelivery[]): void {
    for (const delivery of deliveries) {
      if (!this.deliveredKeys.has(delivery.dedupKey)) {
        const lockKey = buildEventLockKey(delivery.event);
        this.pendingDeliveries.set(lockKey, delivery);
      }
    }
  }

  restoreDeliveredKeys(keys: string[]): void {
    for (const key of keys) {
      this.rememberDeliveredKey(key);
    }
    for (const [lockKey, pending] of this.pendingDeliveries.entries()) {
      if (this.deliveredKeys.has(pending.dedupKey)) {
        this.pendingDeliveries.delete(lockKey);
      }
    }
  }

  deliver(target: Target, event: AlertEvent): Promise<DeliveryOutcome> {
    if (this.stopped) {
      return Promise.resolve("aborted");
    }

    this.cancelSupersededPending(target.id, event);

    const dedupKey = buildAlertDedupKey(event);
    const lockKey = buildEventLockKey(event);

    if (this.deliveredKeys.has(dedupKey) || this.activeLockKeys.has(lockKey) || this.pendingDeliveries.has(lockKey)) {
      return Promise.resolve("deduplicated");
    }

    const deliveryPromise = this.executeDelivery(target, event, dedupKey, lockKey, 0);
    return this.trackPromise(deliveryPromise);
  }

  async retryDueDeliveries(targetsById: Map<string, Target>): Promise<void> {
    if (this.stopped) {
      return;
    }

    const now = this.nowFn();
    const dueEntries: Array<{ lockKey: string; pending: PendingDelivery; target: Target }> = [];

    for (const [lockKey, pending] of this.pendingDeliveries.entries()) {
      if (this.activeLockKeys.has(lockKey)) {
        continue;
      }
      if (pending.nextRetryAt.getTime() > now.getTime()) {
        continue;
      }
      const target = targetsById.get(pending.targetId);
      if (!target) {
        this.removePending(lockKey);
        continue;
      }
      dueEntries.push({ lockKey, pending, target });
    }

    await Promise.allSettled(
      dueEntries.map(({ lockKey, pending, target }) =>
        this.trackPromise(
          this.executeDelivery(target, pending.event, pending.dedupKey, lockKey, pending.attempts)
        )
      )
    );
  }

  async stop(timeoutMs: number = 5000): Promise<void> {
    this.stopped = true;
    this.abortController.abort();

    if (this.inFlightPromises.size === 0) {
      return;
    }

    const drainTimeout = new AbortController();
    const waitAll = Promise.allSettled([...this.inFlightPromises]).finally(() => drainTimeout.abort());
    const timeout = delay(timeoutMs, undefined, { signal: drainTimeout.signal }).catch(() => {});

    await Promise.race([waitAll, timeout]);
  }

  private cancelSupersededPending(targetId: string, event: AlertEvent): void {
    if (event.type === "SSL_RECOVERED") {
      const prefix = `${targetId}:SSL_ALERT`;
      for (const lockKey of [...this.pendingDeliveries.keys()]) {
        if (lockKey === prefix || lockKey.startsWith(`${prefix}:`)) {
          this.removePending(lockKey);
        }
      }
      return;
    }

    if (event.type === "SSL_ALERT" && (event.metadata.condition === "expired" || event.metadata.condition === "invalid")) {
      this.removePending(buildActiveLockKey(targetId, "SSL_ALERT", "expiring_soon"));
    }

    const supersededTypes = SUPERSEDED_EVENT_TYPES[event.type];
    if (!supersededTypes) {
      return;
    }
    for (const oldType of supersededTypes) {
      this.removePending(buildActiveLockKey(targetId, oldType));
    }
  }

  private trackPromise(promise: Promise<DeliveryOutcome>): Promise<DeliveryOutcome> {
    this.inFlightPromises.add(promise);
    return promise.finally(() => {
      this.inFlightPromises.delete(promise);
    });
  }

  private rememberDeliveredKey(dedupKey: string): void {
    this.deliveredKeys.add(dedupKey);
    if (this.deliveredKeys.size > this.maxDeliveredHistory) {
      const oldest = this.deliveredKeys.values().next().value;
      if (oldest !== undefined) {
        this.deliveredKeys.delete(oldest);
      }
    }
  }

  private computeBackoffMs(attemptIndex: number, retryAfterMs: number | undefined): number {
    const exponential = Math.min(this.baseDelayMs * Math.pow(2, attemptIndex), this.maxDelayMs);
    if (retryAfterMs !== undefined && retryAfterMs > exponential) {
      return Math.min(retryAfterMs, this.maxRetryAfterMs);
    }
    return exponential;
  }

  private computeNextPendingRetryDelayMs(totalAttempts: number): number {
    const factor = Math.max(0, totalAttempts - this.maxAttempts);
    return Math.min(this.maxDelayMs * Math.pow(2, factor), this.maxPendingRetryDelayMs);
  }

  private async executeDelivery(
    target: Target,
    event: AlertEvent,
    dedupKey: string,
    lockKey: string,
    previousAttempts: number
  ): Promise<DeliveryOutcome> {
    this.activeLockKeys.add(lockKey);

    let lastError = "unknown delivery error";
    let attemptsInBatch = 0;

    try {
      for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
        if (this.stopped || this.abortController.signal.aborted) {
          this.storePending(lockKey, dedupKey, target.id, event, previousAttempts + attemptsInBatch, lastError);
          return "aborted";
        }

        attemptsInBatch++;
        let result: NotifierResult;

        try {
          result = await this.sendAlert(target, event);
        } catch (error) {
          result = {
            success: false,
            permanent: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }

        if (result.success) {
          const deliveredAt = this.nowFn();
          this.removePending(lockKey);
          this.rememberDeliveredKey(dedupKey);
          this.onDelivered?.(dedupKey, target.id, event, deliveredAt);
          const sslCondition = event.type === "SSL_ALERT" ? event.metadata.condition : undefined;
          this.stateStore.recordAlertSent(target.id, deliveredAt, event.type, sslCondition);
          return "delivered";
        }

        lastError = result.error ?? "failed to deliver notification";

        if (result.permanent) {
          this.removePending(lockKey);
          this.onError?.(target.id, `permanent alert delivery failure: ${lastError}`);
          return "permanent_failure";
        }

        const isLastAttempt = attempt === this.maxAttempts - 1;
        if (!isLastAttempt) {
          const waitMs = this.computeBackoffMs(attempt, result.retryAfterMs);
          try {
            await this.sleepFn(waitMs, this.abortController.signal);
          } catch (error) {
            if (isAbortError(error) || this.stopped) {
              this.storePending(lockKey, dedupKey, target.id, event, previousAttempts + attemptsInBatch, lastError);
              return "aborted";
            }
            lastError = error instanceof Error ? error.message : String(error);
            break;
          }
        }
      }

      const totalAttempts = previousAttempts + attemptsInBatch;
      this.storePending(lockKey, dedupKey, target.id, event, totalAttempts, lastError);
      this.onError?.(
        target.id,
        `alert delivery failed after ${attemptsInBatch} attempt(s), queued for retry: ${lastError}`
      );
      return "queued_for_retry";
    } finally {
      this.activeLockKeys.delete(lockKey);
    }
  }

  private removePending(lockKey: string): void {
    if (this.pendingDeliveries.delete(lockKey)) {
      this.onPendingDelete?.(lockKey);
    }
  }

  private storePending(
    lockKey: string,
    dedupKey: string,
    targetId: string,
    event: AlertEvent,
    totalAttempts: number,
    lastError: string
  ): void {
    const nextRetryAt = new Date(this.nowFn().getTime() + this.computeNextPendingRetryDelayMs(totalAttempts));
    const delivery: PendingDelivery = {
      dedupKey,
      targetId,
      event,
      attempts: totalAttempts,
      nextRetryAt,
      lastError,
    };
    this.pendingDeliveries.set(lockKey, delivery);
    this.onPendingChange?.(lockKey, delivery);
  }
}
