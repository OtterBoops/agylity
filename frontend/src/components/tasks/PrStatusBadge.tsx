import type { TrackedPrRecord } from '../../types';
import { toneBadgeClass } from '../../utils/status';

export const normalizePrUrlKey = (url: string): string => url.trim().replace(/\/+$/, '');

export const buildTrackedPrMap = (
  prs: readonly TrackedPrRecord[]
): Map<string, TrackedPrRecord> => {
  const map = new Map<string, TrackedPrRecord>();
  for (const pr of prs) {
    map.set(normalizePrUrlKey(pr.prUrl), pr);
  }
  return map;
};

export const prStatusBadgeMeta = (
  pr: TrackedPrRecord
): { label: string; className: string; title: string } => {
  if (pr.state === 'merged') {
    return {
      label: 'Merged',
      className: toneBadgeClass('issue'),
      title: `PR #${pr.prNumber} merged`,
    };
  }
  if (pr.state === 'closed') {
    return {
      label: 'Closed',
      className: toneBadgeClass('neutral'),
      title: `PR #${pr.prNumber} closed`,
    };
  }
  if (pr.mergeable === 'CONFLICTING') {
    return {
      label: 'Conflicted',
      className: toneBadgeClass('bad'),
      title: `PR #${pr.prNumber} has merge conflicts`,
    };
  }
  if (pr.ciState === 'failing') {
    const detail = pr.failingChecks.length > 0 ? `: ${pr.failingChecks.join(', ')}` : '';
    return {
      label: 'CI Failed',
      className: toneBadgeClass('bad'),
      title: `PR #${pr.prNumber} CI failed${detail}`,
    };
  }
  if (pr.ciState === 'pending') {
    return {
      label: 'Pending',
      className: toneBadgeClass('busy'),
      title: `PR #${pr.prNumber} checks pending`,
    };
  }
  if (pr.ciState === 'passing') {
    return {
      label: 'Passing',
      className: toneBadgeClass('good'),
      title: `PR #${pr.prNumber} checks passing`,
    };
  }
  return {
    label: 'Open',
    className: toneBadgeClass('neutral'),
    title: `PR #${pr.prNumber} open`,
  };
};

interface PrStatusBadgeProps {
  pr: TrackedPrRecord;
}

export const PrStatusBadge = ({ pr }: PrStatusBadgeProps) => {
  const meta = prStatusBadgeMeta(pr);
  return (
    <span
      title={meta.title}
      class={`inline-flex shrink-0 items-center rounded-sm border px-1.5 py-0.5 font-mono text-[10px] leading-none font-semibold whitespace-nowrap ${meta.className}`}
    >
      {meta.label}
    </span>
  );
};
