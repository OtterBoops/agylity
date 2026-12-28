import { faArrowUpRightFromSquare, faRotateRight } from '@fortawesome/free-solid-svg-icons';
import type { TrackedPrRecord } from '../../../types';
import { Card } from '../../Card';
import { Icon } from '../../Icon';
import { PrStatusBadge } from '../PrStatusBadge';
import { SECTION } from './constants';
import { SectionHeader } from './Section';

interface OpenPrsPanelProps {
  prs: TrackedPrRecord[];
  refreshing: boolean;
  repositoryLabel: (repositoryId: string) => string;
  onRefresh: () => void;
}

const branchUrlFor = (pr: TrackedPrRecord): string | null => {
  if (!pr.branchName) return null;
  const repoBase = pr.prUrl.replace(/\/pull\/\d+.*$/, '');
  if (!repoBase || repoBase === pr.prUrl) return null;
  const encodedBranch = pr.branchName
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  return `${repoBase}/tree/${encodedBranch}`;
};

export const OpenPrsPanel = ({
  prs,
  refreshing,
  repositoryLabel,
  onRefresh,
}: OpenPrsPanelProps) => {
  if (prs.length === 0) return null;

  const groups = new Map<string, TrackedPrRecord[]>();
  for (const pr of prs) {
    const existing = groups.get(pr.repositoryId);
    if (existing) {
      existing.push(pr);
    } else {
      groups.set(pr.repositoryId, [pr]);
    }
  }

  return (
    <section aria-labelledby="open-prs-heading" class={SECTION}>
      <SectionHeader id="open-prs-heading" title="Open PRs" count={prs.length}>
        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing}
          class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-pine-highlight bg-pine-surface px-2.5 py-1 text-xs font-medium whitespace-nowrap text-pine-subtle transition-colors hover:border-pine-iris/50 hover:text-pine-text disabled:cursor-default disabled:opacity-60"
        >
          <Icon icon={faRotateRight} class={`size-3 ${refreshing ? 'animate-spin' : ''}`} />
          <span>{refreshing ? 'Refreshing...' : 'Refresh'}</span>
        </button>
      </SectionHeader>

      <Card class="divide-y divide-pine-highlight/40">
        {Array.from(groups.entries()).map(([repositoryId, items]) => (
          <div key={repositoryId} class="px-4 py-2.5">
            <div class="mb-2 flex items-center justify-between gap-2">
              <span class="text-xs font-semibold text-pine-text">
                {repositoryLabel(repositoryId)}
              </span>
              <span class="font-mono text-[11px] whitespace-nowrap text-pine-muted">
                {items.length} open
              </span>
            </div>
            <ul class="divide-y divide-pine-highlight/25">
              {items.map((pr) => {
                const branchHref = branchUrlFor(pr);
                return (
                  <li
                    key={`${pr.repositoryId}#${pr.prNumber}`}
                    class="flex flex-wrap items-center justify-between gap-2 py-1.5 first:pt-0 last:pb-0"
                  >
                    <div class="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                      <a
                        href={pr.prUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        class="inline-flex items-center gap-1 font-mono text-xs font-semibold whitespace-nowrap text-pine-iris transition-colors hover:text-pine-foam"
                      >
                        <span>PR #{pr.prNumber}</span>
                        <Icon icon={faArrowUpRightFromSquare} class="size-2.5" />
                      </a>
                      {pr.isDraft && (
                        <span class="inline-flex shrink-0 items-center rounded-sm border border-pine-muted/40 bg-pine-overlay px-1.5 py-0.5 font-mono text-[10px] leading-none font-semibold whitespace-nowrap text-pine-subtle">
                          Draft
                        </span>
                      )}
                      <PrStatusBadge pr={pr} />
                      {pr.branchName &&
                        (branchHref ? (
                          <a
                            href={branchHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            class="min-w-0 font-mono text-[11px] break-all text-pine-subtle transition-colors hover:text-pine-text"
                          >
                            {pr.branchName}
                          </a>
                        ) : (
                          <span class="min-w-0 font-mono text-[11px] break-all text-pine-subtle">
                            {pr.branchName}
                          </span>
                        ))}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </Card>
    </section>
  );
};
