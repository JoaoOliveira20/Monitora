import type { Target } from "../config/schema.js";
import { LogMonitor } from "../logs/log-monitor.js";
import type { HostLookupFunction, SsrfPolicy } from "../security/ssrf.js";
import { HostMonitor } from "../system/host-metrics.js";
import type { CheckResult } from "../types/index.js";
import { checkHttpTarget } from "./http-monitor.js";
import { checkSslTarget } from "./ssl-monitor.js";

export type TargetChecker = (target: Target, signal?: AbortSignal) => Promise<CheckResult>;

export interface DispatcherOptions {
  logMonitor?: LogMonitor;
  hostMonitor?: HostMonitor;
  ssrfPolicy?: SsrfPolicy;
  lookupFn?: HostLookupFunction;
}

export function createDispatcher(options: DispatcherOptions = {}): TargetChecker {
  const logMonitor = options.logMonitor ?? new LogMonitor();
  const hostMonitor =
    options.hostMonitor ??
    new HostMonitor({
      ssrfPolicy: options.ssrfPolicy,
      lookupFn: options.lookupFn,
    });

  return async function checkTarget(target: Target, signal?: AbortSignal): Promise<CheckResult> {
    switch (target.type) {
      case "http":
        return checkHttpTarget(target, signal, {
          ssrfPolicy: options.ssrfPolicy,
          lookupFn: options.lookupFn,
        });
      case "log":
        return logMonitor.checkTarget(target);
      case "host":
        return hostMonitor.checkTarget(target, signal);
      case "ssl":
        return checkSslTarget(target, {
          signal,
          ssrfPolicy: options.ssrfPolicy,
          lookupFn: options.lookupFn,
        });
    }
  };
}
