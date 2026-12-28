import { useEffect, useState } from 'preact/hooks';
import { faCheck, faCopy, faXmark } from '@fortawesome/free-solid-svg-icons';
import { getRunners } from '../api';
import { configStore, useStore } from '../state';
import type { SentryAlertState } from '../types';
import { Card } from './Card';
import { Icon } from './Icon';

const DISMISS_STORAGE_KEY = 'agylity.setupChecklist.dismissed';
const SIGN_IN_COMMAND = 'docker exec -it agylity agy';

const readDismissed = (): boolean => {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(DISMISS_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
};

interface ChecklistItem {
  id: string;
  label: string;
  detail: string;
  href?: string;
  linkLabel?: string;
  command?: string;
}

interface SetupChecklistProps {
  alerts: SentryAlertState | null;
  coordinatorEnabled: boolean;
}

export const SetupChecklist = ({ alerts, coordinatorEnabled }: SetupChecklistProps) => {
  const { config } = useStore(configStore);
  const [dismissed, setDismissed] = useState(readDismissed);
  const [copied, setCopied] = useState(false);
  const [runnersCount, setRunnersCount] = useState<number | null>(null);

  useEffect(() => {
    if (!coordinatorEnabled) {
      setRunnersCount(null);
      return;
    }
    let cancelled = false;
    getRunners()
      .then((res) => {
        if (!cancelled) setRunnersCount(res.runners.length);
      })
      .catch(() => {
        if (!cancelled) setRunnersCount(null);
      });
    return () => {
      cancelled = true;
    };
  }, [coordinatorEnabled]);

  const configLoaded = Boolean(config.resolved && Object.keys(config.resolved).length > 0);
  const items: ChecklistItem[] = [];

  if (alerts?.authRequired) {
    items.push({
      id: 'auth',
      label: 'Sign in to Antigravity CLI',
      detail: 'Run this once to authenticate the shared session volume.',
      command: SIGN_IN_COMMAND,
    });
  }

  if (coordinatorEnabled && configLoaded) {
    const hasGithubToken = Boolean(config.secretsMeta?.githubToken?.isSet);
    const allowTokenless = Boolean(config.resolved.allowTokenlessRunner);
    if (!hasGithubToken && !allowTokenless) {
      items.push({
        id: 'github-token',
        label: 'Configure GitHub token',
        detail: 'Required to lease credentials for GitHub-hosted repositories.',
        href: '/settings/coordinator',
        linkLabel: 'Open Coordinator settings',
      });
    }

    const repos = Array.isArray(config.resolved.repositories) ? config.resolved.repositories : [];
    if (repos.length === 0) {
      items.push({
        id: 'repositories',
        label: 'Add a repository',
        detail: 'Register at least one repository so tasks and PR tracking have a target.',
        href: '/settings/repositories',
        linkLabel: 'Open Repositories',
      });
    }

    if (runnersCount === 0) {
      items.push({
        id: 'runners',
        label: 'Register a swarm runner',
        detail: 'Mint a registration token and connect a runner to claim queued tasks.',
        href: '/settings/runners',
        linkLabel: 'Open Runners',
      });
    }
  }

  const handleDismiss = () => {
    setDismissed(true);
    try {
      localStorage.setItem(DISMISS_STORAGE_KEY, '1');
    } catch {}
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(SIGN_IN_COMMAND);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {}
  };

  if (dismissed || items.length === 0) return null;

  return (
    <Card as="section" aria-label="Setup checklist" class="border-pine-gold/40 bg-pine-gold/5 p-4">
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-center gap-2">
            <span class="rounded-sm bg-pine-gold/20 px-2 py-0.5 font-mono text-[11px] font-bold tracking-wider whitespace-nowrap text-pine-gold uppercase">
              [SETUP]
            </span>
            <h2 class="text-sm font-semibold text-pine-text">Setup Checklist</h2>
            <span class="font-mono text-xs whitespace-nowrap text-pine-muted">
              {items.length} remaining
            </span>
          </div>

          <ul class="mt-3 divide-y divide-pine-highlight/40">
            {items.map((item) => (
              <li
                key={item.id}
                class="flex flex-wrap items-center justify-between gap-2 py-2.5 first:pt-0 last:pb-0"
              >
                <div class="min-w-0 flex-1">
                  <p class="text-xs font-semibold text-pine-text">{item.label}</p>
                  <p class="mt-0.5 text-xs text-pine-subtle">{item.detail}</p>
                  {item.command && (
                    <div class="mt-2 flex flex-wrap items-center gap-2">
                      <code class="rounded-md border border-pine-highlight bg-pine-base px-2.5 py-1 font-mono text-xs text-pine-foam">
                        {item.command}
                      </code>
                      <button
                        type="button"
                        onClick={() => void handleCopy()}
                        class="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-pine-highlight bg-pine-surface px-2 py-1 text-xs font-medium whitespace-nowrap text-pine-subtle transition-colors hover:border-pine-iris/50 hover:text-pine-text"
                      >
                        <Icon icon={copied ? faCheck : faCopy} class="size-3" />
                        <span>{copied ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                  )}
                </div>
                {item.href && item.linkLabel && (
                  <a
                    href={item.href}
                    class="inline-flex shrink-0 items-center gap-1 rounded-md border border-pine-highlight bg-pine-surface px-2.5 py-1 text-xs font-medium whitespace-nowrap text-pine-iris transition-colors hover:border-pine-iris/50 hover:text-pine-foam"
                  >
                    {item.linkLabel} -&gt;
                  </a>
                )}
              </li>
            ))}
          </ul>
        </div>

        <button
          type="button"
          onClick={handleDismiss}
          aria-label="Dismiss setup checklist"
          class="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-pine-highlight text-pine-muted transition-colors hover:bg-pine-highlight/40 hover:text-pine-text"
        >
          <Icon icon={faXmark} class="size-3.5" />
        </button>
      </div>
    </Card>
  );
};
