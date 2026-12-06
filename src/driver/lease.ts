import type { UserStep } from '../shared/types.js';

/**
 * Coordinates manual human interactions in the UI pane with automated agent actions
 * so the two do not fight over touches/gestures, and keeps a compact ring buffer
 * of recent manual steps so the agent stays aware of what the user clicked.
 */
export class InteractionCoordinator {
  private lastHumanActionMs = 0;
  private readonly leaseMs: number;
  private readonly maxSteps: number;
  private readonly steps: UserStep[] = [];

  constructor(options: { leaseMs?: number; maxSteps?: number } = {}) {
    this.leaseMs = options.leaseMs ?? 1500;
    this.maxSteps = options.maxSteps ?? 30;
  }

  recordHumanStep(step: Omit<UserStep, 'ts'>): void {
    this.lastHumanActionMs = Date.now();
    this.steps.push({
      ...step,
      ts: new Date().toISOString(),
    });
    if (this.steps.length > this.maxSteps) {
      this.steps.splice(0, this.steps.length - this.maxSteps);
    }
  }

  humanLeaseRemainingMs(now = Date.now()): number {
    const elapsed = now - this.lastHumanActionMs;
    return elapsed < this.leaseMs ? this.leaseMs - elapsed : 0;
  }

  /**
   * Loops until the human lease has truly expired, re-checking after each sleep
   * in case the user interacted again while waiting.
   */
  async waitForHumanLease(): Promise<void> {
    let remaining = this.humanLeaseRemainingMs();
    while (remaining > 0) {
      await new Promise((resolve) => setTimeout(resolve, remaining));
      remaining = this.humanLeaseRemainingMs();
    }
  }

  getRecentSteps(limit = 15): UserStep[] {
    return this.steps.slice(-limit);
  }

  clear(): void {
    this.steps.length = 0;
    this.lastHumanActionMs = 0;
  }
}
