import { faCopy, faTimes } from '@fortawesome/free-solid-svg-icons';
import { useState } from 'preact/hooks';
import type { RunnerRegistrationTokenResult } from '../types';
import { createRegistrationToken } from '../api';
import { pushErrorToast } from '../state/toastStore';
import { Button } from './Button';
import { Icon } from './Icon';
import { ModalDialog } from './ModalDialog';

interface RunnerRegistrationPanelProps {
  coordinatorOrigin: string;
}

export const RunnerRegistrationPanel = ({ coordinatorOrigin }: RunnerRegistrationPanelProps) => {
  const [runnerNameHint, setRunnerNameHint] = useState('');
  const [runnerLabelsInput, setRunnerLabelsInput] = useState('');
  const [isGeneratingToken, setIsGeneratingToken] = useState(false);
  const [generatedReg, setGeneratedReg] = useState<RunnerRegistrationTokenResult | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const inputClass =
    'rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-2 text-sm text-pine-text placeholder-pine-subtle transition-colors outline-none focus:border-pine-iris';

  const canGenerate = Boolean(runnerNameHint.trim() && runnerLabelsInput.trim());

  const handleGenerateRegistrationToken = async (e: Event) => {
    e.preventDefault();
    if (!canGenerate) return;
    setIsGeneratingToken(true);
    try {
      const labels = runnerLabelsInput
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await createRegistrationToken({
        nameHint: runnerNameHint.trim() || undefined,
        labels,
      });
      setGeneratedReg(res);
    } catch (err: any) {
      pushErrorToast(
        'Could not generate registration token',
        err?.message || 'Failed to generate runner registration token'
      );
    } finally {
      setIsGeneratingToken(false);
    }
  };

  const copyToClipboard = (key: string, text: string) => {
    if (navigator?.clipboard?.writeText) {
      navigator.clipboard.writeText(text).catch(() => {
        // Clipboard access can be blocked; the copy just does not happen.
      });
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 2000);
    }
  };

  const dockerCoordinatorUrl = coordinatorOrigin.replace(
    /\/\/(127\.0\.0\.1|localhost)(:\d+)?$/,
    '//host.docker.internal$2'
  );

  const labelsArg =
    generatedReg?.labels && generatedReg.labels.length > 0 ? generatedReg.labels.join(', ') : '';

  const dockerCommand = generatedReg
    ? [
        `docker run -d --name ${generatedReg.nameHint || 'agylity-runner-1'} \\`,
        `  --restart unless-stopped \\`,
        `  -e COORDINATOR_URL=${dockerCoordinatorUrl} \\`,
        `  -e REGISTRATION_TOKEN=${generatedReg.registrationToken} \\`,
        `  -e RUNNER_STATE_PATH=/data/runner.json \\`,
        labelsArg ? `  -e RUNNER_LABELS="${labelsArg}" \\` : null,
        `  -v agylity-runner-data:/data \\`,
        `  -v agylity-gemini:/home/node/.gemini \\`,
        `  ghcr.io/otterboops/agylity-runner:latest`,
      ]
        .filter(Boolean)
        .join('\n')
    : '';

  const cliCommand = generatedReg
    ? [
        `node dist/runner-cli.js \\`,
        `  --url ${coordinatorOrigin} \\`,
        `  --token ${generatedReg.registrationToken} \\`,
        `  --name ${generatedReg.nameHint || 'desktop-runner'}${labelsArg ? ' \\' : ''}`,
        labelsArg ? `  --labels "${labelsArg}"` : null,
      ]
        .filter(Boolean)
        .join('\n')
    : '';

  return (
    <div class="flex flex-col gap-3">
      <form onSubmit={handleGenerateRegistrationToken} class="flex flex-col gap-2 sm:flex-row">
        <input
          id="runner-name-hint"
          aria-label="Runner name"
          type="text"
          placeholder="Runner name (e.g. runner-1)"
          autoComplete="off"
          data-1p-ignore="true"
          data-lpignore="true"
          class={`min-w-0 flex-1 ${inputClass}`}
          value={runnerNameHint}
          onInput={(e) => setRunnerNameHint((e.target as HTMLInputElement).value)}
        />
        <input
          id="runner-labels-input"
          aria-label="Labels (comma-separated)"
          type="text"
          placeholder="Labels (e.g. docker, linux)"
          autoComplete="off"
          data-1p-ignore="true"
          data-lpignore="true"
          class={`min-w-0 flex-1 ${inputClass}`}
          value={runnerLabelsInput}
          onInput={(e) => setRunnerLabelsInput((e.target as HTMLInputElement).value)}
        />
        <Button
          type="submit"
          tone="iris"
          variant="solid"
          size="md"
          disabled={isGeneratingToken || !canGenerate}
        >
          {isGeneratingToken ? 'Generating...' : 'Generate Token'}
        </Button>
      </form>

      <ModalDialog
        isOpen={generatedReg !== null}
        onClose={() => setGeneratedReg(null)}
        ariaLabel="Runner registration token"
        class="m-auto w-[calc(100%-2rem)] max-w-3xl p-0"
      >
        {generatedReg && (
          <div class="flex flex-col gap-4 p-5 text-xs sm:p-6">
            <div class="flex items-center justify-between gap-3 border-b border-pine-highlight/60 pb-3">
              <div class="flex flex-col gap-0.5">
                <h3 class="text-base font-semibold text-pine-text">Runner Registration Token</h3>
                <p class="text-xs text-pine-subtle">
                  One-time token valid for 1 hour (expires{' '}
                  {new Date(generatedReg.expiresAt).toLocaleTimeString()}). Exchanges on first boot
                  for <code class="font-mono text-pine-foam">runner.json</code>.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close registration token dialog"
                onClick={() => setGeneratedReg(null)}
                class="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-pine-highlight bg-pine-overlay text-pine-subtle transition-colors hover:text-pine-text"
              >
                <Icon icon={faTimes} class="size-3.5" />
              </button>
            </div>

            <div class="flex items-center justify-between gap-2 rounded-lg border border-pine-highlight bg-pine-base px-3 py-2">
              <code class="min-w-0 font-mono text-xs break-all text-pine-text">
                {generatedReg.registrationToken}
              </code>
              <Button
                tone="neutral"
                variant="surface"
                size="xs"
                icon={faCopy}
                class="shrink-0 font-mono"
                onClick={() => copyToClipboard('token', generatedReg.registrationToken)}
              >
                {copiedKey === 'token' ? 'Copied' : 'Copy Token'}
              </Button>
            </div>

            <div class="flex flex-col gap-3">
              <div class="overflow-hidden rounded-lg border border-pine-highlight bg-pine-base">
                <div class="flex items-center justify-between gap-2 border-b border-pine-highlight/70 bg-pine-overlay/60 px-3 py-2">
                  <span class="font-mono text-[11px] font-semibold text-pine-subtle">
                    Option A: Container Runner (agylity-runner)
                  </span>
                  <Button
                    tone="neutral"
                    variant="surface"
                    size="xs"
                    icon={faCopy}
                    class="font-mono"
                    onClick={() => copyToClipboard('docker', dockerCommand)}
                  >
                    {copiedKey === 'docker' ? 'Copied' : 'Copy'}
                  </Button>
                </div>
                <pre class="overflow-x-auto px-3.5 py-3 font-mono text-xs/relaxed whitespace-pre text-pine-text">
                  <code>{dockerCommand}</code>
                </pre>
              </div>

              <div class="overflow-hidden rounded-lg border border-pine-highlight bg-pine-base">
                <div class="flex items-center justify-between gap-2 border-b border-pine-highlight/70 bg-pine-overlay/60 px-3 py-2">
                  <span class="font-mono text-[11px] font-semibold text-pine-subtle">
                    Option B: Host / Desktop CLI Runner
                  </span>
                  <Button
                    tone="neutral"
                    variant="surface"
                    size="xs"
                    icon={faCopy}
                    class="font-mono"
                    onClick={() => copyToClipboard('cli', cliCommand)}
                  >
                    {copiedKey === 'cli' ? 'Copied' : 'Copy'}
                  </Button>
                </div>
                <pre class="overflow-x-auto px-3.5 py-3 font-mono text-xs/relaxed whitespace-pre text-pine-text">
                  <code>{cliCommand}</code>
                </pre>
              </div>
            </div>

            <div class="flex justify-end">
              <Button tone="neutral" variant="soft" size="sm" onClick={() => setGeneratedReg(null)}>
                Done
              </Button>
            </div>
          </div>
        )}
      </ModalDialog>
    </div>
  );
};
