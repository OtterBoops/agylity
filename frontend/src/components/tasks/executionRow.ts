import type { SwarmTask } from '../../types';
import { resolveTaskTitle } from '../../../../src/shared/titles.ts';
import type { TimeFormat } from '../../utils/time';

const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

const pad = (value: number): string => String(value).padStart(2, '0');

export const formatCompactDateTime = (
  value: Date | string | number | null | undefined,
  timeFormat: TimeFormat
): string => {
  if (!value) return '\u2014';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '\u2014';
  const datePart = `${date.getDate()} ${SHORT_MONTHS[date.getMonth()]}`;
  const hours = date.getHours();
  const minutes = pad(date.getMinutes());
  if (timeFormat === '24h') return `${datePart} ${pad(hours)}:${minutes}`;
  const suffix = hours >= 12 ? 'PM' : 'AM';
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  return `${datePart} ${pad(hour12)}:${minutes} ${suffix}`;
};

interface IssueLink {
  url: string;
  label: string;
}

interface IssueLinkSummary {
  links: IssueLink[];
  overflow: number;
}

const MAX_VISIBLE_ISSUE_LINKS = 3;

// Issue URLs end in the issue number, so the short label is just the last path segment.
export const githubIssueLabel = (url: string): string => {
  const path = url.split(/[?#]/)[0];
  const segment = path
    .split('/')
    .filter((part) => part !== '')
    .pop();
  return segment ? `IS #${segment}` : url;
};

// A PR URL carries its number after `/pull/`; a browser may append a tab path such as `/files`.
export const githubPrLabel = (url: string): string => {
  const path = url.split(/[?#]/)[0];
  const match = /\/pull\/(\d+)/.exec(path);
  if (match?.[1]) return `PR #${match[1]}`;
  const segment = path
    .split('/')
    .filter((part) => part !== '')
    .pop();
  return segment ? `PR #${segment}` : url;
};

// Rows and cards stay one line tall: three links plus a count for the rest.
export const summarizeIssueLinks = (urls: readonly string[] | undefined): IssueLinkSummary => {
  const list = urls ?? [];
  return {
    links: list
      .slice(0, MAX_VISIBLE_ISSUE_LINKS)
      .map((url) => ({ url, label: githubIssueLabel(url) })),
    overflow: Math.max(0, list.length - MAX_VISIBLE_ISSUE_LINKS),
  };
};

const GH_TITLE_PREFIX_RE = /^\[GH #(\d+)\]\s*/i;

export const stripGhTitlePrefix = (text: string): string => text.replace(GH_TITLE_PREFIX_RE, '');

const extractIssueNumber = (task: SwarmTask): number | undefined => {
  if (typeof task.originIssueNumber === 'number' && task.originIssueNumber > 0) {
    return task.originIssueNumber;
  }
  const match = GH_TITLE_PREFIX_RE.exec(task.title ?? '');
  return match?.[1] ? Number(match[1]) : undefined;
};

const githubRepoWebBase = (task: SwarmTask): string | undefined => {
  const clone = (task.cloneUrl ?? '').trim();
  const httpsMatch = /^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(clone);
  if (httpsMatch?.[1]) return `https://github.com/${httpsMatch[1]}`;
  const sshMatch = /^git@github\.com:([^/\s]+\/[^/\s]+?)(?:\.git)?$/i.exec(clone);
  if (sshMatch?.[1]) return `https://github.com/${sshMatch[1]}`;
  const repoName = (task.repositoryName ?? '').trim();
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoName)) {
    return `https://github.com/${repoName}`;
  }
  return undefined;
};

export const taskSourceIssue = (
  task: SwarmTask
): { number: number; label: string; url?: string } | undefined => {
  const number = extractIssueNumber(task);
  if (!number) return undefined;
  const base = githubRepoWebBase(task);
  return {
    number,
    label: `IS #${number}`,
    url: base ? `${base}/issues/${number}` : undefined,
  };
};

export const taskOriginChip = (task: SwarmTask): { label: string; title: string } => {
  if (task.tier === 'routine') {
    return {
      label: 'Routine',
      title: task.originTitle ? `Routine: ${task.originTitle}` : 'Routine',
    };
  }
  if (task.tier === 'backlog') {
    const issueNum = extractIssueNumber(task);
    const prefix = issueNum ? `Backlog #${issueNum}` : 'Backlog';
    return {
      label: 'Backlog',
      title: task.originTitle ? `${prefix}: ${stripGhTitlePrefix(task.originTitle)}` : prefix,
    };
  }
  const requester = (task.requestedBy ?? '').toLowerCase();
  if (requester.includes('discord')) {
    return { label: 'Discord', title: task.requestedBy || 'Discord' };
  }
  if (requester.includes('webhook')) {
    return { label: 'Webhook', title: task.requestedBy || 'Webhook' };
  }
  return { label: 'Manual', title: task.requestedBy || 'Manual dispatch' };
};

export const executionRowDisplayTitle = (task: SwarmTask): { text: string; muted: boolean } => {
  const summary = task.summary?.trim();
  if (task.status === 'no_changes' && summary) {
    return { text: summary, muted: true };
  }
  return { text: stripGhTitlePrefix(resolveTaskTitle(task.title, task.prompt)), muted: false };
};
