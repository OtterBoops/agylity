// One title for the dashboard row, the branch slug, the commit subject and the PR title: four
// surfaces that must never disagree, so they all resolve it here.

import { headWindow, tailWindow } from './text.js';

const ELLIPSIS = '…';

// Exported so a caller can tell the shared default from a task that genuinely carries this title.
export const UNTITLED_TASK_TITLE = 'Untitled task';

// Markdown decoration a prompt usually opens with: headings, bullets, blockquotes and ordered
// list numbering. Stripped repeatedly so `> ## - item` still yields `item`.
const LEADING_MARKERS = /^(?:\s*(?:#{1,6}(?:\s+|$)|[-*+>](?:\s+|$)|\d+[.)](?:\s+|$)))+/;
// A fenced code block is body, not a heading: its info string would otherwise title the task.
const CODE_FENCE = /^\s*```[\w+#.-]*\s*$/;
const LEADING_BOLD_SPAN = /^\*\*([^*]+)\*\*\s*/;
const TRAILING_MARKERS = /[\s*_`]+$/;
const ANSI_ESCAPE = /\u001B\[[0-9;]*[A-Za-z]/g;
// Progress and deliverable lines the runner writes into the captured output, never the agent's words.
const RUNNER_MARKER_LINE = /^\[(?:tool\]|truncated \d+ characters?\]|Deliverable\]|Policy:)/;
const RULE_LINE = /^[-=_*~#|]+$/;
const SUMMARY_WINDOW = 4000;
const WORD_CHAR = /\p{L}|\p{N}/u;

const collapseWhitespace = (value: string): string => value.replace(/\s+/g, ' ').trim();

// Clips at a word boundary, reserving one character for the ellipsis so the result never exceeds
// `maxLen`.
const clipToLength = (value: string, maxLen: number): string => {
  if (value.length <= maxLen) return value;
  const budget = Math.max(1, maxLen - ELLIPSIS.length);
  const head = value.slice(0, budget + 1);
  const boundary = head.lastIndexOf(' ');
  const cut = boundary > 0 ? head.slice(0, boundary) : value.slice(0, budget);
  // A cut between the halves of a surrogate pair leaves a code unit that renders as U+FFFD.
  const last = cut.charCodeAt(cut.length - 1);
  const body = last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
  return `${body.replace(/[\s.,;:!?–—-]+$/, '')}${ELLIPSIS}`;
};

const firstMeaningfulLine = (prompt: string): string => {
  let inFence = false;
  for (const rawLine of prompt.split(/\r?\n/)) {
    if (CODE_FENCE.test(rawLine)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const line = collapseWhitespace(
      rawLine
        .replace(LEADING_MARKERS, '')
        .replace(LEADING_BOLD_SPAN, '$1 ')
        .replace(TRAILING_MARKERS, '')
    );
    if (line) return line;
  }
  return '';
};

/**
 * The single source of a task's human title.
 *
 * An explicit title wins; otherwise the prompt's first meaningful line stands in, with its Markdown
 * markers stripped so a dispatch prompt written as `# Fix the parser` titles as `Fix the parser`.
 * `'Untitled task'` is reserved for a task that carries neither.
 */
export const resolveTaskTitle = (
  title: string | null | undefined,
  prompt: string | null | undefined,
  maxLen = 72
): string => {
  const explicit = collapseWhitespace(title ?? '');
  if (explicit) return clipToLength(explicit, maxLen);

  const derived = firstMeaningfulLine(prompt ?? '');
  if (derived) return clipToLength(derived, maxLen);

  return UNTITLED_TASK_TITLE;
};

const meaningfulOutputLine = (rawLine: string): string => {
  if (RUNNER_MARKER_LINE.test(rawLine.trim())) return '';
  const line = collapseWhitespace(
    rawLine
      .replace(LEADING_MARKERS, '')
      .replace(LEADING_BOLD_SPAN, '$1 ')
      .replace(TRAILING_MARKERS, '')
  );
  return !line || RULE_LINE.test(line) ? '' : line;
};

const outputLines = (text: string, startInFence: boolean): string[] => {
  const lines: string[] = [];
  let inFence = startInFence;
  for (const rawLine of text.split(/\r?\n/)) {
    if (CODE_FENCE.test(rawLine)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const line = meaningfulOutputLine(rawLine);
    if (line) lines.push(line);
  }
  return lines;
};

// An odd number of fences in the dropped text means the window opens inside a block, so the first
// closing fence it keeps ends that block instead of starting one.
const opensInsideFence = (dropped: string): boolean =>
  dropped.split(/\r?\n/).filter((rawLine) => CODE_FENCE.test(rawLine)).length % 2 === 1;

const tailWindowLines = (tail: string): string[] => {
  const window = tailWindow(tail, SUMMARY_WINDOW);
  const cut = tail.length - window.length;
  if (cut === 0) return outputLines(window, false);

  const dropped = tail.slice(0, cut);
  const continuesLine = window[0] !== '\n' && window[0] !== '\r';
  const breakAt = window.search(/\r?\n/);
  // Both halves of the line the cut split are unusable: a fragment is neither a fence nor a
  // sentence, so it is dropped instead of being read as either.
  const complete = continuesLine ? dropped.slice(0, dropped.lastIndexOf('\n') + 1) : dropped;
  const kept = continuesLine ? (breakAt === -1 ? '' : window.slice(breakAt + 1)) : window;
  return outputLines(kept, opensInsideFence(complete));
};

/**
 * One line of what a finished run actually did, for a row that has no PR or issue to point at.
 *
 * Reads the stored output from the end: the last sentence of three words or more wins, and a run
 * that only closed with a fragment still yields its last line rather than nothing.
 */
export const summarizeRunOutput = (
  output: string | null | undefined,
  maxLen = 96
): string | undefined => {
  if (!output) return undefined;

  const tail = output.replace(ANSI_ESCAPE, '');
  let lines = tailWindowLines(tail);
  if (lines.length === 0) lines = outputLines(headWindow(tail, SUMMARY_WINDOW), false);

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const words = lines[index]!.split(' ').filter((token) => WORD_CHAR.test(token)).length;
    if (words >= 3) return clipToLength(lines[index]!, maxLen);
  }

  const last = lines.at(-1);
  return last ? clipToLength(last, maxLen) : undefined;
};
