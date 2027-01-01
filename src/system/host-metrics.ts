import { performance } from "node:perf_hooks";

import type { HostTarget } from "../config/schema.js";
import { pinnedHttpRequest } from "../monitoring/http-pinned.js";
import { describeFetchFailure } from "../monitoring/network-errors.js";
import { findSample, findSamples, parsePrometheusText, type PrometheusSample } from "../monitoring/prometheus-parser.js";
import {
  resolveAndValidateHostname,
  validateTargetUrlPolicy,
  type HostLookupFunction,
  type SsrfPolicy,
} from "../security/ssrf.js";
import type { CheckResult, HostCheckMetadata } from "../types/index.js";

export type HostCheckResult = CheckResult<HostCheckMetadata>;

export interface CpuSnapshot {
  totalSeconds: number;
  idleSeconds: number;
}

export interface HostMonitorOptions {
  initialSnapshots?: Map<string, CpuSnapshot>;
  onSnapshotChange?: (targetId: string, snapshot: CpuSnapshot) => void;
  ssrfPolicy?: SsrfPolicy;
  lookupFn?: HostLookupFunction;
  fetchFn?: typeof fetch;
}

const HARD_BLOCK_ONLY_POLICY: SsrfPolicy = {
  allowPrivateTargets: true,
  allowedPrivateHosts: new Set<string>(),
};

function isDnsResolutionError(message: string): boolean {
  return message.startsWith("Failed to resolve hostname") || message.includes("did not resolve to any IP");
}

function summarizeCpuSeconds(samples: PrometheusSample[]): CpuSnapshot | undefined {
  const cpuSamples = findSamples(samples, "node_cpu_seconds_total");
  if (cpuSamples.length === 0) {
    return undefined;
  }

  let totalSeconds = 0;
  let idleSeconds = 0;

  for (const sample of cpuSamples) {
    totalSeconds += sample.value;
    if (sample.labels.mode === "idle") {
      idleSeconds += sample.value;
    }
  }

  return { totalSeconds, idleSeconds };
}

function calculateCpuPercent(current: CpuSnapshot, previous: CpuSnapshot): number | undefined {
  const totalDelta = current.totalSeconds - previous.totalSeconds;
  if (totalDelta <= 0) {
    return undefined;
  }

  const idleDelta = current.idleSeconds - previous.idleSeconds;
  const usage = (1 - idleDelta / totalDelta) * 100;

  return Math.max(0, Math.min(100, usage));
}

function calculateMemoryPercent(samples: PrometheusSample[]): number | undefined {
  const total = findSample(samples, "node_memory_MemTotal_bytes")?.value;
  const available = findSample(samples, "node_memory_MemAvailable_bytes")?.value;

  if (total === undefined || available === undefined || total <= 0) {
    return undefined;
  }

  return Math.max(0, Math.min(100, ((total - available) / total) * 100));
}

const MAX_METRICS_BYTES = 5 * 1024 * 1024;
const VIRTUAL_FILESYSTEM_TYPES = new Set(["rootfs", "tmpfs", "devtmpfs", "squashfs", "overlay", "proc", "sysfs"]);

function calculateDiskPercent(samples: PrometheusSample[], mountpoint: string): number | undefined {
  const sizeSamples = findSamples(samples, "node_filesystem_size_bytes").filter(
    (sample) => sample.labels.mountpoint === mountpoint && sample.value > 0
  );
  if (sizeSamples.length === 0) {
    return undefined;
  }

  const preferredSize =
    sizeSamples.find((sample) => !sample.labels.fstype || !VIRTUAL_FILESYSTEM_TYPES.has(sample.labels.fstype)) ??
    sizeSamples[0];

  const availFilter: Record<string, string> = { mountpoint };
  if (preferredSize.labels.device) {
    availFilter.device = preferredSize.labels.device;
  }
  const avail =
    findSample(samples, "node_filesystem_avail_bytes", availFilter)?.value ??
    findSample(samples, "node_filesystem_avail_bytes", { mountpoint })?.value;

  if (avail === undefined) {
    return undefined;
  }

  return Math.max(0, Math.min(100, ((preferredSize.value - avail) / preferredSize.value) * 100));
}

async function readResponseTextWithLimit(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel();
          throw new Error("METRICS_PAYLOAD_TOO_LARGE");
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes).toString("utf-8");
}

function exceedsThreshold(value: number | undefined, threshold: number | undefined): boolean {
  return value !== undefined && threshold !== undefined && value > threshold;
}

function describeExceededThresholds(metadata: HostCheckMetadata, target: HostTarget): string {
  const reasons: string[] = [];

  if (exceedsThreshold(metadata.cpuPercent, target.cpuThresholdPercent)) {
    reasons.push(`CPU ${metadata.cpuPercent?.toFixed(1)}% > ${target.cpuThresholdPercent}%`);
  }
  if (exceedsThreshold(metadata.memoryPercent, target.memoryThresholdPercent)) {
    reasons.push(`memory ${metadata.memoryPercent?.toFixed(1)}% > ${target.memoryThresholdPercent}%`);
  }
  if (exceedsThreshold(metadata.diskPercent, target.diskThresholdPercent)) {
    reasons.push(`disk ${metadata.diskPercent?.toFixed(1)}% > ${target.diskThresholdPercent}%`);
  }

  return `host threshold exceeded: ${reasons.join(", ")}`;
}

export class HostMonitor {
  private readonly previousCpuSnapshots: Map<string, CpuSnapshot>;
  private readonly onSnapshotChange?: (targetId: string, snapshot: CpuSnapshot) => void;
  private readonly ssrfPolicy?: SsrfPolicy;
  private readonly lookupFn?: HostLookupFunction;
  private readonly fetchFn?: typeof fetch;

  constructor(options: HostMonitorOptions = {}) {
    this.previousCpuSnapshots = new Map(options.initialSnapshots);
    this.onSnapshotChange = options.onSnapshotChange;
    this.ssrfPolicy = options.ssrfPolicy;
    this.lookupFn = options.lookupFn;
    this.fetchFn = options.fetchFn;
  }

  pruneTargets(activeIds: ReadonlySet<string>): void {
    for (const targetId of this.previousCpuSnapshots.keys()) {
      if (!activeIds.has(targetId)) {
        this.previousCpuSnapshots.delete(targetId);
      }
    }
  }

  async checkTarget(target: HostTarget, signal?: AbortSignal): Promise<HostCheckResult> {
    const checkedAt = new Date();
    const startedAt = performance.now();

    const buildResult = (
      success: boolean,
      error: string | undefined,
      metadata: HostCheckMetadata,
      isCheckError?: boolean
    ): HostCheckResult => ({
      targetId: target.id,
      success,
      isCheckError,
      checkedAt,
      durationMs: Math.round(performance.now() - startedAt),
      error,
      metadata,
    });

    const effectivePolicy = this.ssrfPolicy ?? HARD_BLOCK_ONLY_POLICY;
    const policyCheck = validateTargetUrlPolicy(target.metricsUrl, { policy: effectivePolicy });
    if (!policyCheck.ok) {
      return buildResult(false, policyCheck.error, {}, true);
    }

    const dnsCheck = await resolveAndValidateHostname(
      policyCheck.url.hostname,
      effectivePolicy,
      this.lookupFn
    );
    if (!dnsCheck.ok) {
      const errorMessage = isDnsResolutionError(dnsCheck.error) ? "DNS resolution failed" : dnsCheck.error;
      return buildResult(false, errorMessage, {}, true);
    }

    const fetchResult = this.fetchFn
      ? await this.fetchMetricsWithFetch(target, this.fetchFn, signal)
      : await this.fetchMetricsPinned(target, policyCheck.url, dnsCheck.addresses[0], signal);
    if (fetchResult.failureReason !== undefined) {
      return buildResult(false, fetchResult.failureReason, {}, true);
    }

    const samples = parsePrometheusText(fetchResult.text);
    const metadata = this.buildMetadata(target, samples);

    const exceeded =
      exceedsThreshold(metadata.cpuPercent, target.cpuThresholdPercent) ||
      exceedsThreshold(metadata.memoryPercent, target.memoryThresholdPercent) ||
      exceedsThreshold(metadata.diskPercent, target.diskThresholdPercent);

    if (exceeded) {
      return buildResult(false, describeExceededThresholds(metadata, target), metadata);
    }

    return buildResult(true, undefined, metadata);
  }

  private buildMetadata(target: HostTarget, samples: PrometheusSample[]): HostCheckMetadata {
    const cpuSnapshot = summarizeCpuSeconds(samples);
    const previousSnapshot = this.previousCpuSnapshots.get(target.id);

    let cpuPercent: number | undefined;
    if (cpuSnapshot) {
      if (previousSnapshot) {
        cpuPercent = calculateCpuPercent(cpuSnapshot, previousSnapshot);
      }
      this.previousCpuSnapshots.set(target.id, cpuSnapshot);
      this.onSnapshotChange?.(target.id, cpuSnapshot);
    }

    return {
      cpuPercent,
      memoryPercent: calculateMemoryPercent(samples),
      diskPercent: calculateDiskPercent(samples, target.diskMountpoint),
    };
  }

  private async fetchMetricsPinned(
    target: HostTarget,
    url: URL,
    pinnedIp: string,
    externalSignal?: AbortSignal
  ): Promise<{ text: string; failureReason?: undefined } | { text?: undefined; failureReason: string }> {
    try {
      const response = await pinnedHttpRequest({
        url,
        method: "GET",
        pinnedIp,
        timeoutMs: target.timeoutMs,
        signal: externalSignal,
        maxResponseBytes: MAX_METRICS_BYTES,
        readBody: true,
      });
      if (response.statusCode < 200 || response.statusCode >= 300) {
        return { failureReason: `unexpected HTTP status ${response.statusCode}` };
      }
      return { text: response.bodyText ?? "" };
    } catch (error) {
      if (error instanceof Error && error.message === "METRICS_PAYLOAD_TOO_LARGE") {
        return { failureReason: `metrics response exceeded ${MAX_METRICS_BYTES} byte limit` };
      }
      return { failureReason: describeFetchFailure(error, target.timeoutMs) };
    }
  }

  private async fetchMetricsWithFetch(
    target: HostTarget,
    fetchFn: typeof fetch,
    externalSignal?: AbortSignal
  ): Promise<{ text: string; failureReason?: undefined } | { text?: undefined; failureReason: string }> {
    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), target.timeoutMs);
    const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;

    try {
      const response = await fetchFn(target.metricsUrl, {
        redirect: "manual",
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        return { failureReason: `unexpected HTTP status ${response.status}` };
      }
      const contentLengthHeader = response.headers.get("content-length");
      if (contentLengthHeader) {
        const declaredBytes = Number(contentLengthHeader);
        if (Number.isFinite(declaredBytes) && declaredBytes > MAX_METRICS_BYTES) {
          await response.body?.cancel();
          return { failureReason: `metrics response exceeded ${MAX_METRICS_BYTES} byte limit` };
        }
      }
      const text = await readResponseTextWithLimit(response, MAX_METRICS_BYTES);
      return { text };
    } catch (error) {
      if (error instanceof Error && error.message === "METRICS_PAYLOAD_TOO_LARGE") {
        return { failureReason: `metrics response exceeded ${MAX_METRICS_BYTES} byte limit` };
      }
      return { failureReason: describeFetchFailure(error, target.timeoutMs) };
    } finally {
      clearTimeout(timeoutHandle);
    }
  }
}
