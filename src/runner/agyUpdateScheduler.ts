import type { Logger } from '../logs/logger.js';
import type { AgyUpdaterLike } from '../agy/updater.js';

const AGY_UPDATE_RETRY_MAX_MS = 30_000;

export type ScheduledAgyUpdateOutcome = 'updated' | 'skipped' | 'failed';

export interface AgyUpdateSchedulerOptions {
  agyUpdater: AgyUpdaterLike;
  logger: Logger;
  intervalHours: number;
}

export class AgyUpdateScheduler {
  private readonly agyUpdater: AgyUpdaterLike;
  private readonly log: Logger;
  private readonly intervalHours: number;
  private timer: NodeJS.Timeout | null = null;
  private updating = false;

  constructor(options: AgyUpdateSchedulerOptions) {
    this.agyUpdater = options.agyUpdater;
    this.log = options.logger;
    this.intervalHours = options.intervalHours;
  }

  public get inFlight(): boolean {
    return this.updating;
  }

  public schedule(isCurrentGeneration: () => boolean, isIdle: () => boolean): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.intervalHours <= 0) return;

    // setTimeout overflows above 2^31-1 ms and fires immediately, so the delay is clamped.
    const intervalMs = Math.min(this.intervalHours * 3600 * 1000, 2_147_483_647);
    const retryMs = Math.max(1, Math.min(intervalMs, AGY_UPDATE_RETRY_MAX_MS));
    const arm = (delayMs: number): void => {
      if (!isCurrentGeneration()) return;
      const timer = setTimeout(() => {
        this.timer = null;
        if (!isCurrentGeneration()) return;
        void this.perform(isIdle).then((outcome) => {
          if (!isCurrentGeneration()) return;
          // A busy poll or task only defers the refresh; retry shortly instead of waiting a full interval.
          arm(outcome === 'skipped' ? retryMs : intervalMs);
        });
      }, delayMs);
      this.timer = timer;
      timer.unref?.();
    };
    arm(intervalMs);
  }

  public async perform(isIdle: () => boolean): Promise<ScheduledAgyUpdateOutcome> {
    if (!isIdle() || this.updating) {
      return 'skipped';
    }
    this.updating = true;
    try {
      await this.agyUpdater.update();
      return 'updated';
    } catch (err: any) {
      this.log.warn('Scheduled agy update failed: %s', err?.message ?? err);
      return 'failed';
    } finally {
      this.updating = false;
    }
  }

  public async runNow(isIdle: () => boolean): Promise<boolean> {
    return (await this.perform(isIdle)) === 'updated';
  }

  public stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
