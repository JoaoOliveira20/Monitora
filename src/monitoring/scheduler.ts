import { setTimeout as delay } from "node:timers/promises";

import type { Target } from "../config/schema.js";
import type { CheckResult } from "../types/index.js";
import { isAbortError } from "../utils/format.js";
import type { TargetChecker } from "./dispatch.js";

export type { TargetChecker } from "./dispatch.js";

export interface SchedulerCallbacks {
  onResult?: (target: Target, result: CheckResult) => void;
  onCheckError?: (target: Target, error: unknown) => void;
}

interface TargetRunner {
  target: Target;
  signature: string;
  sleepController: AbortController;
  checkController: AbortController;
  configChanged: boolean;
  stopped: boolean;
  promise: Promise<void>;
}

function targetRunSignature(target: Target): string {
  return JSON.stringify(target);
}

export class Scheduler {
  private running = false;
  private targets: Target[];
  private readonly runners = new Map<string, TargetRunner>();
  private readonly inFlightByTarget = new Map<string, Promise<void>>();
  private readonly allLoopPromises = new Set<Promise<void>>();
  private readonly pausedTargetIds = new Set<string>();
  private allPaused: boolean;

  constructor(
    initialTargets: Target[],
    private readonly checkTarget: TargetChecker,
    private readonly callbacks: SchedulerCallbacks = {},
    initialPausedTargetIds: Iterable<string> = [],
    initialAllPaused: boolean = false
  ) {
    this.targets = [...initialTargets];
    for (const id of initialPausedTargetIds) {
      this.pausedTargetIds.add(id);
    }
    this.allPaused = initialAllPaused;
  }

  getTargets(): Target[] {
    return [...this.targets];
  }

  isAllPaused(): boolean {
    return this.allPaused;
  }

  isTargetPaused(targetId: string): boolean {
    return this.allPaused || this.pausedTargetIds.has(targetId);
  }

  getPausedTargetIds(): Set<string> {
    return new Set(this.pausedTargetIds);
  }

  start(): void {
    if (this.running) {
      throw new Error("scheduler is already running");
    }

    this.running = true;
    this.reconcileRunners();
  }

  updateTargets(newTargets: Target[]): void {
    this.targets = [...newTargets];
    const activeIds = new Set(newTargets.map((target) => target.id));
    for (const pausedId of this.pausedTargetIds) {
      if (!activeIds.has(pausedId)) {
        this.pausedTargetIds.delete(pausedId);
      }
    }
    if (!this.running) {
      return;
    }
    this.reconcileRunners();
  }

  pauseAll(): boolean {
    if (this.allPaused) {
      return false;
    }
    this.allPaused = true;
    this.reconcileRunners();
    return true;
  }

  resumeAll(): boolean {
    if (!this.allPaused && this.pausedTargetIds.size === 0) {
      return false;
    }
    this.allPaused = false;
    this.pausedTargetIds.clear();
    this.reconcileRunners();
    return true;
  }

  pauseTarget(targetId: string): boolean {
    if (this.pausedTargetIds.has(targetId)) {
      return false;
    }
    this.pausedTargetIds.add(targetId);
    this.reconcileRunners();
    return true;
  }

  resumeTarget(targetId: string): boolean {
    if (!this.pausedTargetIds.has(targetId)) {
      return false;
    }
    this.pausedTargetIds.delete(targetId);
    this.reconcileRunners();
    return true;
  }

  async stop(timeoutMs?: number): Promise<void> {
    this.running = false;
    for (const runner of this.runners.values()) {
      runner.stopped = true;
      runner.sleepController.abort();
      runner.checkController.abort();
    }
    this.runners.clear();

    if (this.allLoopPromises.size === 0) {
      return;
    }

    const allDone = Promise.allSettled([...this.allLoopPromises]);
    if (timeoutMs === undefined) {
      await allDone;
      return;
    }

    const drainTimeout = new AbortController();
    const waitAll = allDone.finally(() => drainTimeout.abort());
    const timeout = delay(timeoutMs, undefined, { signal: drainTimeout.signal }).catch(() => {});
    await Promise.race([waitAll, timeout]);
  }

  private reconcileRunners(): void {
    if (!this.running) {
      return;
    }

    const activeTargets = new Map<string, Target>();
    for (const target of this.targets) {
      if (target.enabled && !this.isTargetPaused(target.id)) {
        activeTargets.set(target.id, target);
      }
    }

    for (const [targetId, runner] of this.runners.entries()) {
      const nextTarget = activeTargets.get(targetId);
      if (!nextTarget) {
        runner.stopped = true;
        runner.sleepController.abort();
        runner.checkController.abort();
        this.runners.delete(targetId);
        continue;
      }

      const nextSignature = targetRunSignature(nextTarget);
      if (runner.signature !== nextSignature) {
        runner.target = nextTarget;
        runner.signature = nextSignature;
        runner.configChanged = true;
        runner.sleepController.abort();
        runner.checkController.abort();
      }
    }

    for (const [targetId, target] of activeTargets.entries()) {
      if (this.runners.has(targetId)) {
        continue;
      }
      const runner: TargetRunner = {
        target,
        signature: targetRunSignature(target),
        sleepController: new AbortController(),
        checkController: new AbortController(),
        configChanged: false,
        stopped: false,
        promise: Promise.resolve(),
      };
      const loopPromise = this.runTargetLoop(runner);
      this.allLoopPromises.add(loopPromise);
      void loopPromise.finally(() => {
        this.allLoopPromises.delete(loopPromise);
      });
      runner.promise = loopPromise;
      this.runners.set(targetId, runner);
    }
  }

  private async runTargetLoop(runner: TargetRunner): Promise<void> {
    const previousInFlight = this.inFlightByTarget.get(runner.target.id);
    if (previousInFlight) {
      await previousInFlight.catch(() => {});
    }

    while (this.running && !runner.stopped) {
      runner.configChanged = false;
      runner.checkController = new AbortController();
      const currentTarget = runner.target;
      const currentSignature = runner.signature;
      await this.runSingleCheck(runner, currentTarget, currentSignature);

      if (!this.running || runner.stopped) {
        return;
      }

      if (runner.configChanged) {
        continue;
      }

      runner.sleepController = new AbortController();
      await this.waitForNextRun(runner.target.intervalSeconds, runner.sleepController.signal);
    }
  }

  private async runSingleCheck(runner: TargetRunner, target: Target, signature: string): Promise<void> {
    const checkPromise = (async () => {
      try {
        const result = await this.checkTarget(target, runner.checkController.signal);
        if (
          !runner.stopped &&
          this.running &&
          !this.isTargetPaused(target.id) &&
          runner.signature === signature
        ) {
          this.callbacks.onResult?.(target, result);
        }
      } catch (error) {
        if (!runner.stopped && this.running && runner.signature === signature && !isAbortError(error)) {
          this.callbacks.onCheckError?.(target, error);
        }
      }
    })();

    this.inFlightByTarget.set(target.id, checkPromise);
    try {
      await checkPromise;
    } finally {
      if (this.inFlightByTarget.get(target.id) === checkPromise) {
        this.inFlightByTarget.delete(target.id);
      }
    }
  }

  private async waitForNextRun(intervalSeconds: number, signal: AbortSignal): Promise<void> {
    try {
      await delay(intervalSeconds * 1000, undefined, { signal });
    } catch (error) {
      if (!isAbortError(error)) {
        throw error;
      }
    }
  }
}
