import { setTimeout as delay } from "node:timers/promises";

import type { Target } from "../config/schema.js";
import type { IntegrationRegistry } from "../integrations/registry.js";
import {
  resolveDynamicNotificationChannel,
  resolveNotificationChannelsForTarget,
  type NotificationChannel,
} from "../notifications/channels.js";
import { redactSensitiveText, type NotifierResult } from "../notifications/types.js";
import type { AlertEvent, AlertEventType } from "../types/index.js";
import { isAbortError } from "../utils/format.js";
import type { StateStore } from "./state-store.js";

export type AlertSender = (target: Target, event: AlertEvent) => Promise<NotifierResult>;

export interface PendingDelivery {
  dedupKey: string;
  targetId: string;
  channelName?: string;
  event: AlertEvent;
  attempts: number;
  nextRetryAt: Date;
  lastError?: string;
}

export type DeliveryOutcome = "delivered" | "queued_for_retry" | "permanent_failure" | "deduplicated" | "aborted";

export interface AlertDeliveryRecord {
  targetId: string;
  integrationId?: string;
  channelName: string;
  event: AlertEvent;
  status: "delivered" | "queued_for_retry" | "permanent_failure";
  error?: string;
  attempts: number;
  occurredAt: Date;
}

export interface AlertDeliveryDiagnostics {
  pendingRetriesCount: number;
  permanentFailureCooldownsCount: number;
  pendingDeliveries: PendingDelivery[];
}

export interface AlertDeliveryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxRetryAfterMs?: number;
  maxPendingRetryDelayMs?: number;
  maxDeliveredHistory?: number;
  permanentFailureCooldownMs?: number;
  getPermanentFailureCooldownMs?: () => number;
  integrationRegistry?: IntegrationRegistry;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => Date;
  onError?: (targetId: string, message: string) => void;
  onPendingChange?: (lockKey: string, delivery: PendingDelivery) => void;
  onPendingDelete?: (lockKey: string) => void;
  onDelivered?: (
    dedupKey: string,
    targetId: string,
    event: AlertEvent,
    deliveredAt: Date,
    isFirstChannelDelivery: boolean
  ) => void;
  onDeliveryRecorded?: (record: AlertDeliveryRecord) => void;
}

const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_BASE_DELAY_MS = 1000;
const DEFAULT_MAX_DELAY_MS = 30_000;
const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;
const DEFAULT_MAX_PENDING_RETRY_DELAY_MS = 300_000;
const DEFAULT_MAX_DELIVERED_HISTORY = 500;
const DEFAULT_PERMANENT_FAILURE_COOLDOWN_MS = 15 * 60_000;
const DEFAULT_CHANNEL_NAME = "default";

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

export function buildAlertDedupKey(event: AlertEvent, channelName?: string): string {
  const base = `${event.targetId}:${event.type}:${event.occurredAt.getTime()}`;
  return channelName && channelName !== DEFAULT_CHANNEL_NAME ? `${channelName}:${base}` : base;
}

function buildActiveLockKey(
  targetId: string,
  eventType: AlertEventType,
  sslCondition?: string,
  channelName?: string
): string {
  const base =
    eventType === "SSL_ALERT" && sslCondition ? `${targetId}:${eventType}:${sslCondition}` : `${targetId}:${eventType}`;
  return channelName && channelName !== DEFAULT_CHANNEL_NAME ? `${channelName}:${base}` : base;
}

function buildEventLockKey(event: AlertEvent, channelName?: string): string {
  return buildActiveLockKey(
    event.targetId,
    event.type,
    event.type === "SSL_ALERT" ? event.metadata.condition : undefined,
    channelName
  );
}

const KNOWN_ALERT_EVENT_TYPES = new Set<string>([
  "DOWN",
  "RECOVERED",
  "LOG_MATCH",
  "HOST_THRESHOLD",
  "CHECK_ERROR",
  "CHECK_RECOVERED",
  "SSL_ALERT",
  "SSL_RECOVERED",
]);

function extractChannelFromDedupKey(dedupKey: string, knownChannelNames: Set<string>): string | undefined {
  const colonIdx = dedupKey.indexOf(":");
  if (colonIdx <= 0) {
    return undefined;
  }
  const firstSegment = dedupKey.slice(0, colonIdx);
  if (knownChannelNames.has(firstSegment)) {
    const remainder = dedupKey.slice(colonIdx + 1);
    const parts = remainder.split(":");
    if (parts.length >= 3 && KNOWN_ALERT_EVENT_TYPES.has(parts[parts.length - 2])) {
      if (parts.length >= 4 && (firstSegment === "discord" || firstSegment === "telegram")) {
        const dynamicPrefix = `${firstSegment}:${parts[0]}`;
        if (parts[0] === "env" && parts.length >= 5) {
          return `${firstSegment}:env:${parts[1]}`;
        }
        return dynamicPrefix;
      }
      return firstSegment;
    }
    return firstSegment;
  }
  return undefined;
}

function extractBaseEventKey(dedupKey: string, knownChannelNames: Set<string>): string {
  const channelPrefix = extractChannelFromDedupKey(dedupKey, knownChannelNames);
  if (channelPrefix && dedupKey.startsWith(`${channelPrefix}:`)) {
    return dedupKey.slice(channelPrefix.length + 1);
  }
  return dedupKey;
}

export class AlertDeliveryService {
  private readonly channels: NotificationChannel[];
  private readonly channelByName: Map<string, NotificationChannel>;
  private readonly isMultiChannel: boolean;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly maxPendingRetryDelayMs: number;
  private readonly maxDeliveredHistory: number;
  private readonly permanentFailureCooldownMs: number;
  private readonly getPermanentFailureCooldownMs?: () => number;
  private readonly integrationRegistry?: IntegrationRegistry;
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly nowFn: () => Date;
  private readonly onError?: (targetId: string, message: string) => void;
  private readonly onPendingChange?: (lockKey: string, delivery: PendingDelivery) => void;
  private readonly onPendingDelete?: (lockKey: string) => void;
  private readonly onDelivered?: (
    dedupKey: string,
    targetId: string,
    event: AlertEvent,
    deliveredAt: Date,
    isFirstChannelDelivery: boolean
  ) => void;
  private readonly onDeliveryRecorded?: (record: AlertDeliveryRecord) => void;

  private readonly activeLockKeys = new Set<string>();
  private readonly deliveredKeys = new Set<string>();
  private readonly recordedBaseEventKeys = new Set<string>();
  private readonly pendingDeliveries = new Map<string, PendingDelivery>();
  private readonly permanentFailureUntil = new Map<string, number>();
  private readonly inFlightPromises = new Set<Promise<DeliveryOutcome>>();
  private abortController = new AbortController();
  private stopped = false;

  constructor(
    senderOrChannels: AlertSender | NotificationChannel[],
    private readonly stateStore: StateStore,
    options: AlertDeliveryOptions = {}
  ) {
    if (Array.isArray(senderOrChannels)) {
      this.channels = [...senderOrChannels];
      this.isMultiChannel = true;
    } else {
      this.channels = [
        {
          name: DEFAULT_CHANNEL_NAME,
          isConfiguredFor: () => true,
          send: senderOrChannels,
        },
      ];
      this.isMultiChannel = false;
    }
    this.channelByName = new Map(this.channels.map((channel) => [channel.name, channel]));

    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS;
    this.maxPendingRetryDelayMs = options.maxPendingRetryDelayMs ?? DEFAULT_MAX_PENDING_RETRY_DELAY_MS;
    this.maxDeliveredHistory = options.maxDeliveredHistory ?? DEFAULT_MAX_DELIVERED_HISTORY;
    this.permanentFailureCooldownMs = options.permanentFailureCooldownMs ?? DEFAULT_PERMANENT_FAILURE_COOLDOWN_MS;
    this.getPermanentFailureCooldownMs = options.getPermanentFailureCooldownMs;
    this.integrationRegistry = options.integrationRegistry;
    this.sleepFn = options.sleep ?? defaultSleep;
    this.nowFn = options.now ?? (() => new Date());
    this.onError = options.onError;
    this.onPendingChange = options.onPendingChange;
    this.onPendingDelete = options.onPendingDelete;
    this.onDelivered = options.onDelivered;
    this.onDeliveryRecorded = options.onDeliveryRecorded;
  }

  getPendingDeliveries(): PendingDelivery[] {
    return [...this.pendingDeliveries.values()];
  }

  getDiagnostics(): AlertDeliveryDiagnostics {
    const nowMs = this.nowFn().getTime();
    let activeCooldowns = 0;
    for (const [key, untilMs] of this.permanentFailureUntil.entries()) {
      if (untilMs > nowMs) {
        activeCooldowns += 1;
      } else {
        this.permanentFailureUntil.delete(key);
      }
    }

    return {
      pendingRetriesCount: this.pendingDeliveries.size,
      permanentFailureCooldownsCount: activeCooldowns,
      pendingDeliveries: this.getPendingDeliveries(),
    };
  }

  hasDelivered(dedupKey: string): boolean {
    return this.deliveredKeys.has(dedupKey);
  }

  clearPermanentFailureCooldowns(): void {
    this.permanentFailureUntil.clear();
  }

  hasActiveOrPending(targetId: string, eventType: AlertEventType, target?: Target): boolean {
    if (target) {
      const applicable = this.resolveChannelsForTarget(target);
      if (applicable.length === 0) {
        return false;
      }
      return applicable.some((channel) => {
        const channelTag = this.isMultiChannel || channel.integrationId !== undefined ? channel.name : undefined;
        const lockKey = buildActiveLockKey(targetId, eventType, undefined, channelTag);
        return this.activeLockKeys.has(lockKey) || this.pendingDeliveries.has(lockKey);
      });
    }

    const suffix = `${targetId}:${eventType}`;
    for (const lockKey of this.activeLockKeys) {
      if (lockKey === suffix || lockKey.endsWith(`:${suffix}`)) {
        return true;
      }
    }
    for (const lockKey of this.pendingDeliveries.keys()) {
      if (lockKey === suffix || lockKey.endsWith(`:${suffix}`)) {
        return true;
      }
    }
    return false;
  }

  async whenIdle(): Promise<void> {
    while (this.inFlightPromises.size > 0) {
      await Promise.allSettled([...this.inFlightPromises]);
    }
  }

  restorePendingDeliveries(deliveries: PendingDelivery[]): void {
    const channelNames = new Set(this.channels.map((channel) => channel.name));
    for (const delivery of deliveries) {
      if (this.deliveredKeys.has(delivery.dedupKey)) {
        continue;
      }
      const inferredChannel =
        delivery.channelName ??
        (this.isMultiChannel
          ? extractChannelFromDedupKey(delivery.dedupKey, channelNames) ?? this.channels[0]?.name
          : undefined);
      const lockKey = buildEventLockKey(delivery.event, inferredChannel);
      this.pendingDeliveries.set(lockKey, { ...delivery, channelName: inferredChannel });
    }
  }

  restoreDeliveredKeys(keys: string[]): void {
    const channelNames = new Set(this.channels.map((channel) => channel.name));
    for (const key of keys) {
      this.rememberDeliveredKey(key);
      this.rememberBaseEventKey(extractBaseEventKey(key, channelNames));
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

    const applicableChannels = this.resolveChannelsForTarget(target);
    if (applicableChannels.length === 0) {
      return Promise.resolve("permanent_failure");
    }

    if (applicableChannels.length === 1 && !this.isMultiChannel && !applicableChannels[0].integrationId) {
      return this.deliverOnChannel(applicableChannels[0], undefined, target, event);
    }

    const outcomesPromise = Promise.all(
      applicableChannels.map((channel) => this.deliverOnChannel(channel, channel.name, target, event))
    ).then((outcomes): DeliveryOutcome => {
      if (outcomes.includes("delivered")) {
        return "delivered";
      }
      if (outcomes.includes("queued_for_retry")) {
        return "queued_for_retry";
      }
      if (outcomes.includes("aborted")) {
        return "aborted";
      }
      if (outcomes.includes("deduplicated")) {
        return "deduplicated";
      }
      return "permanent_failure";
    });

    return outcomesPromise;
  }

  async retryDueDeliveries(
    targetsById: Map<string, Target>,
    isPaused?: (targetId: string) => boolean
  ): Promise<void> {
    if (this.stopped) {
      return;
    }

    const now = this.nowFn();
    const dueEntries: Array<{
      lockKey: string;
      pending: PendingDelivery;
      target: Target;
      channel: NotificationChannel;
    }> = [];

    for (const [lockKey, pending] of this.pendingDeliveries.entries()) {
      if (this.activeLockKeys.has(lockKey)) {
        continue;
      }
      if (isPaused?.(pending.targetId)) {
        continue;
      }
      if (pending.nextRetryAt.getTime() > now.getTime()) {
        continue;
      }
      const target = targetsById.get(pending.targetId);
      if (!target || !target.enabled) {
        this.removePending(lockKey);
        continue;
      }

      const channel = pending.channelName
        ? (this.channelByName.get(pending.channelName) ??
          resolveDynamicNotificationChannel(pending.channelName, this.integrationRegistry))
        : this.channels[0];

      if (!channel || !channel.isConfiguredFor(target)) {
        this.removePending(lockKey);
        continue;
      }

      dueEntries.push({ lockKey, pending, target, channel });
    }

    await Promise.allSettled(
      dueEntries.map(({ lockKey, pending, target, channel }) =>
        this.trackPromise(
          this.executeDelivery(
            channel,
            pending.channelName,
            target,
            pending.event,
            pending.dedupKey,
            lockKey,
            pending.attempts
          )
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

  private deliverOnChannel(
    channel: NotificationChannel,
    channelTag: string | undefined,
    target: Target,
    event: AlertEvent
  ): Promise<DeliveryOutcome> {
    this.cancelSupersededPending(target.id, event, channelTag);

    const dedupKey = buildAlertDedupKey(event, channelTag);
    const lockKey = buildEventLockKey(event, channelTag);

    if (this.deliveredKeys.has(dedupKey) || this.activeLockKeys.has(lockKey) || this.pendingDeliveries.has(lockKey)) {
      return Promise.resolve("deduplicated");
    }

    const suppressedUntil = this.permanentFailureUntil.get(lockKey);
    if (suppressedUntil !== undefined) {
      if (this.nowFn().getTime() < suppressedUntil) {
        return Promise.resolve("permanent_failure");
      }
      this.permanentFailureUntil.delete(lockKey);
    }

    const deliveryPromise = this.executeDelivery(channel, channelTag, target, event, dedupKey, lockKey, 0);
    return this.trackPromise(deliveryPromise);
  }

  private cancelSupersededPending(targetId: string, event: AlertEvent, channelTag: string | undefined): void {
    const channelPrefix = channelTag ? `${channelTag}:` : "";

    if (event.type === "SSL_RECOVERED") {
      const prefix = `${channelPrefix}${targetId}:SSL_ALERT`;
      for (const lockKey of [...this.pendingDeliveries.keys()]) {
        if (lockKey === prefix || lockKey.startsWith(`${prefix}:`)) {
          this.removePending(lockKey);
        }
      }
      return;
    }

    if (event.type === "SSL_ALERT" && (event.metadata.condition === "expired" || event.metadata.condition === "invalid")) {
      this.removePending(buildActiveLockKey(targetId, "SSL_ALERT", "expiring_soon", channelTag));
    }

    const supersededTypes = SUPERSEDED_EVENT_TYPES[event.type];
    if (!supersededTypes) {
      return;
    }
    for (const oldType of supersededTypes) {
      this.removePending(buildActiveLockKey(targetId, oldType, undefined, channelTag));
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

  private rememberBaseEventKey(baseKey: string): void {
    this.recordedBaseEventKeys.add(baseKey);
    if (this.recordedBaseEventKeys.size > this.maxDeliveredHistory) {
      const oldest = this.recordedBaseEventKeys.values().next().value;
      if (oldest !== undefined) {
        this.recordedBaseEventKeys.delete(oldest);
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
    channel: NotificationChannel,
    channelTag: string | undefined,
    target: Target,
    event: AlertEvent,
    dedupKey: string,
    lockKey: string,
    previousAttempts: number
  ): Promise<DeliveryOutcome> {
    this.activeLockKeys.add(lockKey);

    if (previousAttempts === 0) {
      this.storePending(lockKey, dedupKey, target.id, channelTag, event, 0, "delivery in progress", 0);
    }

    let lastError = "unknown delivery error";
    let attemptsInBatch = 0;

    try {
      for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
        if (this.stopped || this.abortController.signal.aborted) {
          this.storePending(lockKey, dedupKey, target.id, channelTag, event, previousAttempts + attemptsInBatch, lastError);
          return "aborted";
        }

        attemptsInBatch++;
        let result: NotifierResult;

        try {
          result = await channel.send(target, event);
        } catch (error) {
          result = {
            success: false,
            permanent: false,
            error: redactSensitiveText(error instanceof Error ? error.message : String(error)),
          };
        }

        if (result.success) {
          const deliveredAt = this.nowFn();
          this.removePending(lockKey);
          this.permanentFailureUntil.delete(lockKey);
          this.rememberDeliveredKey(dedupKey);
          const baseKey = buildAlertDedupKey(event);
          const isFirstChannelDelivery = !this.recordedBaseEventKeys.has(baseKey);
          if (isFirstChannelDelivery) {
            this.rememberBaseEventKey(baseKey);
          }
          this.onDelivered?.(dedupKey, target.id, event, deliveredAt, isFirstChannelDelivery);
          this.onDeliveryRecorded?.({
            targetId: target.id,
            integrationId: channel.integrationId,
            channelName: channel.name,
            event,
            status: "delivered",
            attempts: previousAttempts + attemptsInBatch,
            occurredAt: deliveredAt,
          });
          if (isFirstChannelDelivery) {
            const sslCondition = event.type === "SSL_ALERT" ? event.metadata.condition : undefined;
            this.stateStore.recordAlertSent(target.id, deliveredAt, event.type, sslCondition);
          }
          return "delivered";
        }

        lastError = redactSensitiveText(result.error ?? "failed to deliver notification");

        if (result.permanent) {
          const failedAt = this.nowFn();
          this.removePending(lockKey);
          const effectiveCooldownMs = this.resolvePermanentFailureCooldownMs();
          if (effectiveCooldownMs > 0) {
            this.permanentFailureUntil.set(lockKey, failedAt.getTime() + effectiveCooldownMs);
          }
          this.onError?.(target.id, `[${channel.name}] permanent alert delivery failure: ${lastError}`);
          this.onDeliveryRecorded?.({
            targetId: target.id,
            integrationId: channel.integrationId,
            channelName: channel.name,
            event,
            status: "permanent_failure",
            error: lastError,
            attempts: previousAttempts + attemptsInBatch,
            occurredAt: failedAt,
          });
          return "permanent_failure";
        }

        const isLastAttempt = attempt === this.maxAttempts - 1;
        if (!isLastAttempt) {
          const waitMs = this.computeBackoffMs(attempt, result.retryAfterMs);
          try {
            await this.sleepFn(waitMs, this.abortController.signal);
          } catch (error) {
            if (isAbortError(error) || this.stopped) {
              this.storePending(
                lockKey,
                dedupKey,
                target.id,
                channelTag,
                event,
                previousAttempts + attemptsInBatch,
                lastError
              );
              return "aborted";
            }
            lastError = redactSensitiveText(error instanceof Error ? error.message : String(error));
            break;
          }
        }
      }

      const totalAttempts = previousAttempts + attemptsInBatch;
      const queuedAt = this.nowFn();
      this.storePending(lockKey, dedupKey, target.id, channelTag, event, totalAttempts, lastError);
      this.onError?.(
        target.id,
        `[${channel.name}] alert delivery failed after ${attemptsInBatch} attempt(s), queued for retry: ${lastError}`
      );
      this.onDeliveryRecorded?.({
        targetId: target.id,
        integrationId: channel.integrationId,
        channelName: channel.name,
        event,
        status: "queued_for_retry",
        error: lastError,
        attempts: totalAttempts,
        occurredAt: queuedAt,
      });
      return "queued_for_retry";
    } finally {
      this.activeLockKeys.delete(lockKey);
    }
  }

  private resolveChannelsForTarget(target: Target): NotificationChannel[] {
    if (!this.isMultiChannel && !this.integrationRegistry) {
      return this.channels.filter((channel) => channel.isConfiguredFor(target));
    }
    return resolveNotificationChannelsForTarget(target, this.channels, this.integrationRegistry);
  }

  private resolvePermanentFailureCooldownMs(): number {
    if (this.getPermanentFailureCooldownMs) {
      const configured = this.getPermanentFailureCooldownMs();
      if (Number.isFinite(configured) && configured >= 0) {
        return configured;
      }
    }
    return this.permanentFailureCooldownMs;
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
    channelName: string | undefined,
    event: AlertEvent,
    totalAttempts: number,
    lastError: string,
    delayOverrideMs?: number
  ): void {
    const delayMs = delayOverrideMs ?? this.computeNextPendingRetryDelayMs(totalAttempts);
    const nextRetryAt = new Date(this.nowFn().getTime() + delayMs);
    const delivery: PendingDelivery = {
      dedupKey,
      targetId,
      channelName,
      event,
      attempts: totalAttempts,
      nextRetryAt,
      lastError,
    };
    this.pendingDeliveries.set(lockKey, delivery);
    this.onPendingChange?.(lockKey, delivery);
  }
}
