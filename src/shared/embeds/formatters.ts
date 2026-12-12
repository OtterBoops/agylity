import type { DispatchStatusUpdate } from '../notificationPayloads.js';
import { resetTimeMs } from '../resetTime.js';

const TERMINAL_STEPS = ['completed', 'no_changes', 'failed', 'aborted'];

export const normalizeStep = (status: DispatchStatusUpdate): string =>
  String(status.status ?? status.step ?? 'executing').toLowerCase();

export const isTerminalStep = (step: string): boolean => TERMINAL_STEPS.includes(step);

export const renderSquareProgressBar = (fraction: number, totalBars = 10): string => {
  const safeFraction = Number.isFinite(fraction) ? fraction : 0;
  const clamped = Math.max(0, Math.min(1, safeFraction));
  const safeTotalBars = Number.isFinite(totalBars) && totalBars > 0 ? Math.floor(totalBars) : 10;
  const filled = Math.round(clamped * safeTotalBars);
  const empty = Math.max(0, safeTotalBars - filled);
  const bar = '▰'.repeat(filled) + '▱'.repeat(empty);
  const percent = Math.round(clamped * 100);
  return `\`${bar}\` **${percent}%**`;
};

export const formatResetWindow = (rawResetTime?: string): string => {
  const ms = resetTimeMs(rawResetTime);
  if (ms === null) return 'Unknown';
  const unixSec = Math.floor(ms / 1000);
  return `<t:${unixSec}:R> (<t:${unixSec}:t>)`;
};

export const formatModelPills = (models?: string[]): string => {
  if (!models || models.length === 0) return '';
  return models.map((m) => `\`${m}\``).join(' • ');
};

/**
 * The same pills with the leading word every model shares lifted out in front, so a pool of five
 * `Gemini 4 ...` entries fits on one line: `Gemini` then `` `4 Hydrogen` • `4 Neon` ``.
 */
export const formatCompactModelPills = (models?: string[]): string => {
  if (!models || models.length === 0) return '';
  const leading = models.map((model) => model.trim().split(/\s+/)[0] ?? '');
  const shared = leading[0] ?? '';
  const liftable =
    shared !== '' &&
    models.length > 1 &&
    models.every(
      (model, index) =>
        leading[index]?.toLowerCase() === shared.toLowerCase() &&
        model.trim().length > shared.length
    );
  if (!liftable) return formatModelPills(models);
  const rest = models.map((model) => model.trim().slice(shared.length).trim());
  return `${shared} ${formatModelPills(rest)}`;
};

const PROMPT_LINE_PREFIX = /^(?:\s*(?:#{1,6}|[-*+>]|\d+[.)])\s*)+/;

/** Strips Markdown syntax and collapses newlines so Discord's `*...*` prompt preview never breaks mid-token. */
export const formatPromptPreview = (prompt: string, maxLen = 300): string => {
  const normalized = prompt
    .replace(/```[^\r\n]*\r?\n?/g, ' ')
    .split(/\r?\n/)
    .map((line) => line.replace(PROMPT_LINE_PREFIX, '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[`*_~|]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized) return '';
  if (normalized.length <= maxLen) return normalized;

  const budget = Math.max(1, maxLen - 1);
  const head = normalized.slice(0, budget + 1);
  const boundary = head.lastIndexOf(' ');
  const body = boundary > 0 ? head.slice(0, boundary) : normalized.slice(0, budget);
  return `${body.replace(/[\s.,;:!?–—-]+$/, '')}…`;
};
