import { defaultExecFileAsync, type ExecFileAsyncFn } from '../sentry/discovery.js';
import { isCliAuthFailure } from '../sentry/client.js';
import type { Logger } from '../logs/logger.js';
import { scrubCredentialEnv } from '../shared/childEnv.js';

export interface RemoteAuthGateOptions {
  agyBinPath?: string;
  execFileFn?: ExecFileAsyncFn;
  logger: Logger;
}

export class RemoteAuthGate {
  private readonly options: RemoteAuthGateOptions;
  private readonly log: Logger;
  private authOkUntil = 0;
  private authProbeFailedUntil = 0;
  private authBlockedUntil = 0;
  private warnedAuthRequired = false;

  constructor(options: RemoteAuthGateOptions) {
    this.options = options;
    this.log = options.logger;
  }

  public async check(): Promise<boolean> {
    const now = Date.now();
    if (now < this.authBlockedUntil) {
      return false;
    }
    if (now < this.authOkUntil) {
      return true;
    }
    if (now < this.authProbeFailedUntil) {
      return true;
    }

    try {
      const execFile = this.options.execFileFn ?? defaultExecFileAsync;
      const agyBin = this.options.agyBinPath || 'agy';
      await execFile(agyBin, ['--output-format', 'json', 'models'], {
        timeout: 10000,
        windowsHide: true,
        // The probe reads the agy session, never GitHub; do not let a runner env token ride along.
        env: { ...scrubCredentialEnv(process.env), GITHUB_TOKEN: '' },
      });
      this.authOkUntil = now + 5 * 60 * 1000;
      this.authBlockedUntil = 0;
      this.authProbeFailedUntil = 0;
      if (this.warnedAuthRequired) {
        this.log.info('Antigravity CLI authenticated; resuming swarm task polling');
        this.warnedAuthRequired = false;
      }
      return true;
    } catch (err: unknown) {
      if (isCliAuthFailure(err)) {
        this.authBlockedUntil = now + 30 * 1000;
        this.authOkUntil = 0;
        if (!this.warnedAuthRequired) {
          this.warnedAuthRequired = true;
          this.log.warn(
            '[Blocked] Antigravity CLI is unauthenticated. Pausing swarm task polling until signed in (run: docker exec -it agylity agy)'
          );
        }
        return false;
      }
      // A probe that failed for any other reason (missing binary, timeout, upstream 500) would
      // otherwise respawn on every idle poll; the poll still proceeds, just without probing.
      this.authProbeFailedUntil = now + 30 * 1000;
      return true;
    }
  }
}
