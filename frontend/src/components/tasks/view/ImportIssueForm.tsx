import { useEffect, useState } from 'preact/hooks';

interface ImportIssueFormProps {
  repositories: Array<{ id: string; name: string }>;
  importing: boolean;
  onImport: (repositoryId: string, issueNumber: number) => Promise<boolean>;
}

export const parseIssueNumberInput = (raw: string): number | null => {
  const cleaned = raw.trim().replace(/^#/, '');
  if (!/^\d+$/.test(cleaned)) return null;
  const parsed = Number(cleaned);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

export const ImportIssueForm = ({ repositories, importing, onImport }: ImportIssueFormProps) => {
  const [repositoryId, setRepositoryId] = useState(repositories[0]?.id ?? '');
  const [rawNumber, setRawNumber] = useState('');

  useEffect(() => {
    if (repositories.length === 0) {
      if (repositoryId !== '') setRepositoryId('');
      return;
    }
    if (!repositories.some((repo) => repo.id === repositoryId)) {
      setRepositoryId(repositories[0]?.id ?? '');
    }
  }, [repositories, repositoryId]);

  if (repositories.length === 0) return null;

  const issueNumber = parseIssueNumberInput(rawNumber);
  const canSubmit = !importing && Boolean(repositoryId) && issueNumber !== null;

  const handleSubmit = async (event: Event) => {
    event.preventDefault();
    if (!canSubmit || issueNumber === null) return;
    const clearInput = await onImport(repositoryId, issueNumber);
    if (clearInput) setRawNumber('');
  };

  return (
    <form
      onSubmit={(event) => void handleSubmit(event)}
      aria-label="Import GitHub issue"
      class="flex flex-wrap items-center gap-1.5"
    >
      {repositories.length > 1 && (
        <select
          aria-label="Repository for issue import"
          value={repositoryId}
          disabled={importing}
          onChange={(event) => setRepositoryId(event.currentTarget.value)}
          class="min-h-11 max-w-44 rounded-lg border border-pine-highlight bg-pine-base px-2.5 text-xs text-pine-text focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden disabled:opacity-50 sm:min-h-8"
        >
          {repositories.map((repo) => (
            <option key={repo.id} value={repo.id}>
              {repo.name || repo.id}
            </option>
          ))}
        </select>
      )}
      <div class="flex min-h-11 items-center rounded-lg border border-pine-highlight bg-pine-base px-2 focus-within:ring-2 focus-within:ring-pine-iris sm:min-h-8">
        <span aria-hidden="true" class="text-xs font-medium text-pine-muted select-none">
          #
        </span>
        <input
          type="text"
          inputMode="numeric"
          value={rawNumber}
          disabled={importing}
          onInput={(event) => setRawNumber(event.currentTarget.value)}
          placeholder="issue"
          aria-label="GitHub issue number"
          class="w-16 bg-transparent pl-1 text-xs text-pine-text placeholder:text-pine-muted focus:outline-hidden disabled:opacity-50"
        />
      </div>
      <button
        type="submit"
        disabled={!canSubmit}
        class="min-h-11 cursor-pointer rounded-lg border border-pine-highlight bg-pine-overlay px-2.5 text-xs font-semibold whitespace-nowrap text-pine-text transition-colors hover:bg-pine-highlight focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8"
      >
        {importing ? 'Importing...' : 'Import'}
      </button>
    </form>
  );
};
