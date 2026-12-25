// Relationships are a fact about the work, not metadata a runner agent can discover: the prompt is
// the only channel it reads, so a blocker, a sibling patch or a parent issue has to travel with it
// or an autonomous fix quietly implements the wrong ticket's change in the wrong branch.

export interface IssueRelationRef {
  number: number;
  title: string;
  state: string;
}

export interface IssueRelations {
  blockedBy: IssueRelationRef[];
  blocking: IssueRelationRef[];
  parent?: IssueRelationRef;
  subIssues: IssueRelationRef[];
}

export const RELATIONSHIP_DIRECTIVE_MARKER = '[Relationships:';
const CONTEXT_ONLY_CLAUSE = 'Treat this as context only:';

const RELATION_TITLE_CHARS = 80;
const MAX_LISTED_RELATIONS = 5;

const isClosed = (ref: IssueRelationRef): boolean => ref.state.trim().toLowerCase() === 'closed';

const shorten = (title: string): string => {
  const flat = title.trim().replace(/\s+/g, ' ');
  if (flat.length <= RELATION_TITLE_CHARS) return flat;
  return `${flat.slice(0, RELATION_TITLE_CHARS - 1).trimEnd()}…`;
};

const describeRef = (ref: IssueRelationRef): string =>
  ref.title.trim()
    ? `#${ref.number} ("${shorten(ref.title)}", ${isClosed(ref) ? 'closed' : 'open'})`
    : `#${ref.number} (${isClosed(ref) ? 'closed' : 'open'})`;

const describeList = (refs: readonly IssueRelationRef[]): string => {
  const listed = refs.slice(0, MAX_LISTED_RELATIONS).map(describeRef);
  const omitted = refs.length - listed.length;
  return omitted > 0 ? `${listed.join(', ')} and ${omitted} more` : listed.join(', ');
};

export const hasRelations = (relations: IssueRelations | undefined): boolean =>
  relations !== undefined &&
  (relations.blockedBy.length > 0 ||
    relations.blocking.length > 0 ||
    relations.subIssues.length > 0 ||
    relations.parent !== undefined);

export const buildRelationshipDirective = (
  relations: IssueRelations | undefined,
  issueNumber: number
): string => {
  if (!hasRelations(relations)) return '';
  const subject = relations as IssueRelations;

  const parts: string[] = [];
  if (subject.blockedBy.length > 0) parts.push(`blocked by ${describeList(subject.blockedBy)}`);
  if (subject.blocking.length > 0) parts.push(`blocking ${describeList(subject.blocking)}`);
  if (subject.parent) parts.push(`a sub-issue of ${describeRef(subject.parent)}`);
  if (subject.subIssues.length > 0) {
    parts.push(`the parent of ${describeList(subject.subIssues)}`);
  }

  return `\n\n${RELATIONSHIP_DIRECTIVE_MARKER} #${issueNumber} is ${parts.join(', ')}. ${CONTEXT_ONLY_CLAUSE} implement what #${issueNumber} describes, do not fix or duplicate a related issue's change in this branch, and do not close or edit any of them.]`;
};

/** Drops a previously rendered directive so re-syncing replaces it instead of stacking copies. */
export const stripRelationshipDirective = (prompt: string): string => {
  const start = prompt.lastIndexOf(RELATIONSHIP_DIRECTIVE_MARKER);
  if (start < 0) return prompt;
  // A body that merely mentions the marker keeps it: only our own rendered tail carries this line.
  if (!prompt.slice(start).includes(CONTEXT_ONLY_CLAUSE)) return prompt;
  return prompt.slice(0, start).trimEnd();
};

export const openBlockerNumbers = (relations: IssueRelations | undefined): number[] => {
  if (!relations) return [];
  const numbers = new Set<number>();
  for (const ref of relations.blockedBy) {
    if (!isClosed(ref) && Number.isInteger(ref.number) && ref.number > 0) {
      numbers.add(ref.number);
    }
  }
  return Array.from(numbers).sort((a, b) => a - b);
};

export const withRelationshipDirective = (
  prompt: string,
  relations: IssueRelations | undefined,
  issueNumber: number
): string =>
  `${stripRelationshipDirective(prompt)}${buildRelationshipDirective(relations, issueNumber)}`;
