import { performance } from "node:perf_hooks";

import type { HttpTarget } from "../config/schema.js";
import {
  resolveAndValidateHostname,
  validateTargetUrlPolicy,
  type HostLookupFunction,
  type SsrfPolicy,
} from "../security/ssrf.js";
import type { CheckResult } from "../types/index.js";
import { pinnedHttpRequest } from "./http-pinned.js";
import { describeFetchFailure } from "./network-errors.js";

export interface HttpCheckMetadata {
  statusCode?: number;
}

export type HttpCheckResult = CheckResult<HttpCheckMetadata>;

export interface HttpMonitorOptions {
  ssrfPolicy?: SsrfPolicy;
  lookupFn?: HostLookupFunction;
  fetchFn?: typeof fetch;
}

const HARD_BLOCK_ONLY_POLICY: SsrfPolicy = {
  allowPrivateTargets: true,
  allowedPrivateHosts: new Set<string>(),
};

function resolveTargetUrl(target: HttpTarget): string {
  if (target.url) {
    return target.url;
  }

  const envValue = target.urlEnv ? process.env[target.urlEnv] : undefined;
  if (!envValue) {
    throw new Error(`target "${target.id}" has no resolvable url`);
  }

  return envValue;
}

function isHealthyStatusCode(statusCode: number | undefined): boolean {
  return typeof statusCode === "number" && statusCode >= 200 && statusCode < 400;
}

function isDnsResolutionError(message: string): boolean {
  return message.startsWith("Failed to resolve hostname") || message.includes("did not resolve to any IP");
}

async function performFetchRequest(
  target: HttpTarget,
  url: string,
  fetchFn: typeof fetch,
  externalSignal?: AbortSignal
): Promise<{ statusCode?: number; failureReason?: string }> {
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), target.timeoutMs);
  const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;

  try {
    const response = await fetchFn(url, {
      method: target.method,
      redirect: "manual",
      signal,
    });
    const statusCode = response.status;
    await response.body?.cancel();
    return { statusCode };
  } catch (error) {
    return { failureReason: describeFetchFailure(error, target.timeoutMs) };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

async function performPinnedRequest(
  target: HttpTarget,
  url: URL,
  pinnedIp: string,
  externalSignal?: AbortSignal
): Promise<{ statusCode?: number; failureReason?: string }> {
  try {
    const response = await pinnedHttpRequest({
      url,
      method: target.method,
      pinnedIp,
      timeoutMs: target.timeoutMs,
      signal: externalSignal,
      readBody: false,
    });
    return { statusCode: response.statusCode };
  } catch (error) {
    return { failureReason: describeFetchFailure(error, target.timeoutMs) };
  }
}

export async function checkHttpTarget(
  target: HttpTarget,
  signal?: AbortSignal,
  options: HttpMonitorOptions = {}
): Promise<HttpCheckResult> {
  const checkedAt = new Date();
  const startedAt = performance.now();

  let url: string;
  try {
    url = resolveTargetUrl(target);
  } catch (error) {
    return {
      targetId: target.id,
      success: false,
      isCheckError: true,
      checkedAt,
      durationMs: Math.round(performance.now() - startedAt),
      error: error instanceof Error ? error.message : String(error),
      metadata: {},
    };
  }

  const effectivePolicy = options.ssrfPolicy ?? HARD_BLOCK_ONLY_POLICY;
  const policyCheck = validateTargetUrlPolicy(url, { policy: effectivePolicy });
  if (!policyCheck.ok) {
    return {
      targetId: target.id,
      success: false,
      isCheckError: true,
      checkedAt,
      durationMs: Math.round(performance.now() - startedAt),
      error: policyCheck.error,
      metadata: {},
    };
  }

  const dnsCheck = await resolveAndValidateHostname(
    policyCheck.url.hostname,
    effectivePolicy,
    options.lookupFn
  );
  if (!dnsCheck.ok) {
    const dnsFailure = isDnsResolutionError(dnsCheck.error);
    return {
      targetId: target.id,
      success: false,
      isCheckError: dnsFailure ? undefined : true,
      checkedAt,
      durationMs: Math.round(performance.now() - startedAt),
      error: dnsFailure ? "DNS resolution failed" : dnsCheck.error,
      metadata: {},
    };
  }

  const { statusCode, failureReason } = options.fetchFn
    ? await performFetchRequest(target, url, options.fetchFn, signal)
    : await performPinnedRequest(target, policyCheck.url, dnsCheck.addresses[0], signal);
  const durationMs = Math.round(performance.now() - startedAt);

  if (failureReason) {
    return {
      targetId: target.id,
      success: false,
      checkedAt,
      durationMs,
      error: failureReason,
      metadata: {},
    };
  }

  const success = isHealthyStatusCode(statusCode);

  return {
    targetId: target.id,
    success,
    checkedAt,
    durationMs,
    error: success ? undefined : `unexpected HTTP status ${statusCode}`,
    metadata: { statusCode },
  };
}
