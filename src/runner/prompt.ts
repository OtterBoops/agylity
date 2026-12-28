import type { CascadeHop } from '../coordinator/models.js';
import type { SwarmTask } from '../coordinator/queue.js';
import { type PrPolicy } from '../shared/contracts.js';
import { tailWindow } from '../shared/text.js';
import { buildExtensionsPromptSuffix, type MaterializedExtensions } from './extensions.js';

// Every policy states its own directive: an empty suffix would let the model choose a default that
// no gate then enforces.
const PR_POLICY_DIRECTIVES: Record<PrPolicy, string> = {
  all: '\n\n[Policy: Implement the requested changes on this branch, run the checks the repository defines (its formatter, linter, dead-code check, typecheck and test suite, as AGENTS.md or the project manifest describes), fix any failures, and commit your changes with a concise, descriptive commit message (referencing #<issue> if fixing an issue). Write the commit subject as a plain, natural imperative sentence such as "Add swarm poller unit tests", never prefixed with a conventional-commit type (fix:, feat:, docs(scope):, chore:, refactor:, or any type(scope): form). Do NOT add Co-authored-by trailers, override git author/committer identity, push, or open a pull request yourself.]',
  docs_only:
    '\n\n[Policy: Documentation only: modify documentation files only (do NOT modify source code or other non-documentation files), run the checks the repository defines (its formatter, linter, dead-code check, typecheck and test suite, as AGENTS.md or the project manifest describes), fix any failures, and commit your changes with a concise, descriptive commit message. Write the commit subject as a plain, natural imperative sentence, never prefixed with a conventional-commit type (fix:, feat:, docs(scope):, chore:, refactor:, or any type(scope): form). Do NOT add Co-authored-by trailers, override git author/committer identity, push, or open a pull request yourself.]',
  issues_only:
    '\n\n[Policy: Issues Only — Do NOT modify repository files, push branches, or open pull requests. Report findings and proposed fixes as GitHub Issues only.]',
  none: '\n\n[Policy: Read-only analysis — do NOT modify repository files, push branches, or open pull requests; report findings in your final response.]',
};

export const AGYLITY_FOOTER_URL = 'https://github.com/OtterBoops/agylity';
// Substring markers that identify an issue filed by this fleet as a deliverable.
export const AGYLITY_FOOTER_MARKER = 'Automated by [Agylity](';
export const AGYLITY_HIDDEN_MARKER = '<!-- agylity -->';
const AGYLITY_LEGACY_FOOTER_MARKER = 'Dispatched via Agylity';
export const hasAgylityFooter = (body: string): boolean =>
  body.includes(AGYLITY_FOOTER_MARKER) ||
  body.includes(AGYLITY_HIDDEN_MARKER) ||
  body.includes(AGYLITY_LEGACY_FOOTER_MARKER);
// A prompt or agent summary that already ends with an Agylity footer must not get a second one on its PR.
export const AGYLITY_FOOTER_TAIL_RE =
  /(?:(?:---\s*\n)?<sub>Automated by \[Agylity\]\([^\n]*<\/sub>|---\s*\n\*Dispatched via Agylity[^\n]*\*)\s*$/i;
/** The Agylity footer, written once because `AGYLITY_FOOTER_TAIL_RE` recognises it in a PR body. */
export const agylityFooter = (model: string, effort?: string): string => {
  const effortPart = effort ? ` (${effort})` : '';
  return `<sub>Automated by [Agylity](${AGYLITY_FOOTER_URL}) · \`${model}\`${effortPart}<br>Independent review recommended.</sub>`;
};

const ROUTINE_PR_BODY_CAP = 4000;

/**
 * Routine prompts are multi-branch meta-instructions rather than a description of the diff, so a
 * routine PR opens with the agent's own summary instead of dumping its instructions.
 */
export const buildPullRequestBody = (
  task: Pick<SwarmTask, 'tier' | 'prompt'>,
  title: string,
  capturedOutput: string
): string => {
  if (task.tier !== 'routine') return task.prompt;
  const trimmed = capturedOutput.trim();
  if (!trimmed) return title;
  if (trimmed.length <= ROUTINE_PR_BODY_CAP) return trimmed;
  return `…\n${tailWindow(trimmed, ROUTINE_PR_BODY_CAP).trimStart()}`;
};

export const buildPrompt = (
  task: SwarmTask,
  prPolicy: PrPolicy,
  effort: CascadeHop['effort'] | undefined,
  githubFooterEnabled = true,
  extensions?: MaterializedExtensions
): {
  prompt: string;
  policySuffix: string;
  attributionSuffix: string;
  extensionsSuffix: string;
} => {
  const policySuffix = PR_POLICY_DIRECTIVES[prPolicy];
  const attributionSuffix = githubFooterEnabled
    ? `\n\n[Instruction: If you create or edit any GitHub PR, Issue, or comment directly, append this footer on a new line at the end: "${agylityFooter(task.model, effort)}". Never mention runner hostnames, internal server paths, or worker IDs.]`
    : `\n\n[Instruction: Do not append any visible Agylity footer to GitHub PRs, Issues, or comments. If you create a GitHub Issue, append only the hidden marker "${AGYLITY_HIDDEN_MARKER}" on a new line at the end so Agylity can track it. Never mention runner hostnames, internal server paths, or worker IDs.]`;
  const extensionsSuffix = buildExtensionsPromptSuffix(extensions);
  return {
    prompt: `${task.prompt}${policySuffix}${attributionSuffix}${extensionsSuffix}`,
    policySuffix,
    attributionSuffix,
    extensionsSuffix,
  };
};
