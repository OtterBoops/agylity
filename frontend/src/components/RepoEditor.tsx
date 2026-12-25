import { useState } from 'preact/hooks';
import { faArrowUpRightFromSquare, faCodeBranch } from '@fortawesome/free-solid-svg-icons';
import type { CascadeHop, ConfigData } from '../types';
import { writeConfigEnvelope } from '../api';
import { pushErrorToast, pushSuccessToast } from '../state/toastStore';
import { Card } from './Card';
import { Icon } from './Icon';
import { ProvenanceBadge } from './settings/ProvenanceBadge';
import { ModelCascadeField, modelChainLabel } from './tasks/ModelCascadeField';
import { DEFAULT_DISPATCH_MODEL } from '../../../src/shared/models.ts';
import { parseGithubSlugFromUrl } from '../../../src/shared/github.ts';

interface Repo {
  id: string;
  name: string;
  path: string;
  cloneUrl?: string;
  defaultBranch?: string;
  backlogCascade?: CascadeHop[];
}

interface RepoEditorProps {
  config: ConfigData;
  onSaved: () => void;
}

const inputClass =
  'bg-pine-overlay border border-pine-highlight text-pine-text placeholder-pine-subtle rounded-lg px-3 py-2 text-sm outline-none focus:border-pine-iris transition-colors';

const hasCustomPath = (repo: Repo): boolean =>
  repo.path !== '' && repo.path !== `/repos/${repo.id}`;

const githubWebUrl = (cloneUrl: string): string | null => {
  const slug = parseGithubSlugFromUrl(cloneUrl);
  return slug ? `https://github.com/${slug}` : null;
};

const notifyRepoWrite = (
  successTitle: string,
  successMessage: string | undefined,
  warnings: string[] | undefined
) => {
  if (warnings && warnings.length > 0) {
    pushErrorToast(`${successTitle} with warnings`, warnings.join(' · '));
    return;
  }
  pushSuccessToast(successTitle, successMessage);
};

// SSH clone URLs are not browsable, so only the mapped GitHub web page becomes a link.
const CloneUrl = ({ cloneUrl }: { cloneUrl: string }) => {
  const webUrl = githubWebUrl(cloneUrl);

  if (!webUrl) {
    return (
      <span class="min-w-0 truncate font-mono text-xs text-pine-subtle" title={cloneUrl}>
        {cloneUrl}
      </span>
    );
  }

  return (
    <a
      href={webUrl}
      target="_blank"
      rel="noreferrer"
      title={cloneUrl}
      class="flex min-w-0 items-center gap-1 font-mono text-xs text-pine-subtle transition-colors hover:text-pine-iris hover:underline"
    >
      <span class="min-w-0 truncate">{cloneUrl}</span>
      <Icon icon={faArrowUpRightFromSquare} class="size-2.5 shrink-0" />
    </a>
  );
};

export const RepoEditor = ({ config, onSaved }: RepoEditorProps) => {
  const current: Repo[] = config.resolved?.repositories || [];
  const envLocked = config.sources?.repositories === 'env';
  const [newRepoInput, setNewRepoInput] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Repo | null>(null);

  const deriveRepo = (input: string): Repo => {
    const trimmed = input.trim();
    let derivedId = '';
    let derivedName = '';
    let cloneUrl = '';

    if (
      trimmed.startsWith('http://') ||
      trimmed.startsWith('https://') ||
      trimmed.startsWith('git@')
    ) {
      cloneUrl = trimmed;
      const match = trimmed.match(/([^/:]+)\/([^/]+?)(?:\.git)?$/);
      if (match && match[2]) {
        derivedId = match[2];
        derivedName = `${match[1]}/${match[2]}`;
      } else {
        derivedId = trimmed.replace(/[^a-zA-Z0-9_-]/g, '_');
        derivedName = trimmed;
      }
    } else if (trimmed.includes('/')) {
      const parts = trimmed.split('/');
      derivedId = parts[1] || parts[0];
      derivedName = trimmed;
      cloneUrl = `https://github.com/${trimmed}.git`;
    } else {
      derivedId = trimmed;
      derivedName = trimmed;
    }

    return {
      id: derivedId,
      name: derivedName,
      path: `/repos/${derivedId}`,
      cloneUrl: cloneUrl || undefined,
      defaultBranch: 'main',
    };
  };

  const handleAddRepo = async (e: Event) => {
    e.preventDefault();
    if (!newRepoInput.trim()) return;

    const newRepo = deriveRepo(newRepoInput);
    if (current.some((r) => r.id === newRepo.id)) {
      pushErrorToast('Could not add repository', `Repository "${newRepo.id}" already exists.`);
      return;
    }

    setIsSaving(true);

    const updated = [...current, newRepo];
    try {
      const result = await writeConfigEnvelope({ set: { repositories: updated } });
      setNewRepoInput('');
      notifyRepoWrite('Repository added', `Added repository "${newRepo.name}".`, result.warnings);
      onSaved();
    } catch (err: any) {
      pushErrorToast('Could not add repository', err?.message || 'Failed to add repository');
    } finally {
      setIsSaving(false);
    }
  };

  const handleRemoveRepo = async (id: string) => {
    setIsSaving(true);
    const updated = current.filter((r) => r.id !== id);
    try {
      const result = await writeConfigEnvelope({ set: { repositories: updated } });
      notifyRepoWrite('Repository removed', undefined, result.warnings);
      onSaved();
    } catch (err: any) {
      pushErrorToast('Could not remove repository', err?.message || 'Failed to remove repository');
    } finally {
      setIsSaving(false);
    }
  };

  const startEditRepo = (repo: Repo) => {
    setEditingId(repo.id);
    setDraft({
      ...repo,
      cloneUrl: repo.cloneUrl || '',
      defaultBranch: repo.defaultBranch || 'main',
    });
  };

  const cancelEditRepo = () => {
    setEditingId(null);
    setDraft(null);
  };

  const updateDraft = (patch: Partial<Repo>) => {
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  const handleSaveRepo = async (e: Event) => {
    e.preventDefault();
    if (!editingId || !draft) return;

    setIsSaving(true);

    const entry: Repo = {
      ...draft,
      name: draft.name.trim(),
      path: draft.path.trim(),
      cloneUrl: draft.cloneUrl?.trim() || undefined,
      defaultBranch: draft.defaultBranch?.trim() || 'main',
      backlogCascade:
        draft.backlogCascade && draft.backlogCascade.length > 0 ? draft.backlogCascade : undefined,
    };
    const updated = current.map((r) => (r.id === editingId ? entry : r));
    try {
      const result = await writeConfigEnvelope({ set: { repositories: updated } });
      setEditingId(null);
      setDraft(null);
      notifyRepoWrite('Repository updated', `Updated repository "${entry.name}".`, result.warnings);
      onSaved();
    } catch (err: any) {
      pushErrorToast('Could not update repository', err?.message || 'Failed to update repository');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div class="flex flex-col gap-4">
      <Card class="flex flex-col gap-3 p-4">
        <div class="flex flex-wrap items-center gap-2">
          <Icon icon={faCodeBranch} class="size-4.5 text-pine-iris" />
          <h2 class="text-lg font-semibold text-pine-text">Repositories</h2>
          <span class="rounded-full border border-pine-highlight bg-pine-overlay px-2.5 py-0.5 text-xs font-bold tracking-wider whitespace-nowrap text-pine-subtle uppercase">
            {current.length} registered
          </span>
          <ProvenanceBadge source={config.sources?.repositories} />
        </div>

        {envLocked ? (
          <p class="text-xs text-pine-subtle">
            Repositories are controlled by <code>REPOSITORIES_JSON</code> in the server environment
            (read-only in dashboard).
          </p>
        ) : (
          <form onSubmit={handleAddRepo} class="flex flex-col gap-2 sm:flex-row">
            <input
              id="repo-input"
              name="repositoryInput"
              aria-label="Repository name or Git clone URL"
              type="text"
              class={`min-w-0 flex-1 ${inputClass}`}
              placeholder="e.g. OtterBoops/agylity or https://github.com/OtterBoops/agylity.git"
              value={newRepoInput}
              onInput={(e) => setNewRepoInput((e.target as HTMLInputElement).value)}
            />
            <button
              type="submit"
              disabled={isSaving || !newRepoInput.trim()}
              class="cursor-pointer rounded-lg bg-pine-iris px-4 py-2 text-sm font-semibold text-pine-base transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:bg-pine-overlay disabled:text-pine-subtle"
            >
              {isSaving ? 'Adding...' : 'Add Repository'}
            </button>
          </form>
        )}
      </Card>

      {current.length === 0 ? (
        <Card class="p-4">
          <p class="text-sm text-pine-subtle">No repositories configured yet.</p>
        </Card>
      ) : (
        <div class="flex flex-col gap-3">
          {current.map((r) =>
            editingId === r.id && draft ? (
              <Card key={r.id} class="p-4">
                <form
                  onSubmit={handleSaveRepo}
                  aria-label={`Edit repository ${r.name}`}
                  class="flex flex-col gap-3"
                >
                  <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <input
                      id={`repo-edit-${r.id}-name`}
                      name="repositoryName"
                      aria-label="Repository name"
                      type="text"
                      class={`${inputClass} font-mono`}
                      placeholder="Name"
                      value={draft.name}
                      onInput={(e) => updateDraft({ name: (e.target as HTMLInputElement).value })}
                    />
                    <input
                      id={`repo-edit-${r.id}-path`}
                      name="repositoryPath"
                      aria-label="Repository path"
                      type="text"
                      class={`${inputClass} font-mono`}
                      placeholder="Path"
                      value={draft.path}
                      onInput={(e) => updateDraft({ path: (e.target as HTMLInputElement).value })}
                    />
                    <input
                      id={`repo-edit-${r.id}-branch`}
                      name="defaultBranch"
                      aria-label="Default branch"
                      type="text"
                      class={`${inputClass} font-mono`}
                      placeholder="main"
                      value={draft.defaultBranch || ''}
                      onInput={(e) =>
                        updateDraft({ defaultBranch: (e.target as HTMLInputElement).value })
                      }
                    />
                    <input
                      id={`repo-edit-${r.id}-clone-url`}
                      name="cloneUrl"
                      aria-label="Git clone URL"
                      type="text"
                      class={`${inputClass} font-mono`}
                      placeholder="Git clone URL"
                      value={draft.cloneUrl || ''}
                      onInput={(e) =>
                        updateDraft({ cloneUrl: (e.target as HTMLInputElement).value })
                      }
                    />
                  </div>
                  <div class="flex flex-col gap-2 rounded-lg border border-pine-highlight/60 bg-pine-base/40 p-3">
                    {draft.backlogCascade && draft.backlogCascade.length > 0 ? (
                      <>
                        <div class="flex items-center justify-between gap-2">
                          <span class="text-xs font-medium text-pine-text">
                            GitHub backlog model override
                          </span>
                          <button
                            type="button"
                            onClick={() => updateDraft({ backlogCascade: undefined })}
                            class="cursor-pointer text-xs text-pine-subtle transition-colors hover:text-pine-love"
                          >
                            Use global default
                          </button>
                        </div>
                        <ModelCascadeField
                          id={`repo-edit-${r.id}-backlog-cascade`}
                          label="Backlog model cascade"
                          value={draft.backlogCascade}
                          onChange={(next) => updateDraft({ backlogCascade: next })}
                        />
                      </>
                    ) : (
                      <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span class="text-pine-subtle">
                          GitHub backlog model:{' '}
                          <span class="font-mono text-pine-text">Global default</span>
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            updateDraft({
                              backlogCascade: [
                                {
                                  model:
                                    config.resolved?.defaultDispatchModel || DEFAULT_DISPATCH_MODEL,
                                  effort: config.resolved?.defaultDispatchEffort ?? 'medium',
                                },
                              ],
                            })
                          }
                          class="cursor-pointer rounded-sm border border-pine-highlight bg-pine-overlay px-2 py-0.5 text-xs font-medium text-pine-text transition-colors hover:bg-pine-highlight"
                        >
                          Override model
                        </button>
                      </div>
                    )}
                  </div>
                  <div class="flex items-center gap-2">
                    <button
                      type="submit"
                      disabled={isSaving}
                      class="cursor-pointer rounded-lg bg-pine-iris px-3 py-1.5 text-xs font-semibold text-pine-base transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden disabled:cursor-not-allowed disabled:bg-pine-overlay disabled:text-pine-subtle"
                    >
                      {isSaving ? 'Saving...' : 'Save'}
                    </button>
                    <button
                      type="button"
                      onClick={cancelEditRepo}
                      disabled={isSaving}
                      class="cursor-pointer rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-1.5 text-xs font-semibold text-pine-text transition-colors hover:bg-pine-highlight focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden disabled:opacity-50"
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              </Card>
            ) : (
              <Card
                key={r.id}
                class="flex flex-col gap-3 p-4 lg:flex-row lg:items-center lg:justify-between"
              >
                <div class="flex min-w-0 flex-1 flex-col gap-2">
                  <div class="flex min-w-0 flex-wrap items-center gap-2">
                    <span class="font-mono text-sm font-semibold wrap-break-word text-pine-text">
                      {r.name}
                    </span>
                    {r.defaultBranch && (
                      <span class="rounded-sm bg-pine-overlay px-2 py-0.5 font-mono text-xs whitespace-nowrap text-pine-subtle">
                        {r.defaultBranch}
                      </span>
                    )}
                    {r.backlogCascade && r.backlogCascade.length > 0 && (
                      <span
                        title="Backlog issues pulled from GitHub for this repo use this model cascade"
                        class="rounded-sm bg-pine-iris/15 px-2 py-0.5 font-mono text-xs whitespace-nowrap text-pine-iris"
                      >
                        backlog: {modelChainLabel(r.backlogCascade)}
                      </span>
                    )}
                  </div>
                  {(r.cloneUrl || hasCustomPath(r)) && (
                    <div class="flex min-w-0 flex-wrap items-center gap-2">
                      {r.cloneUrl && <CloneUrl cloneUrl={r.cloneUrl} />}
                      {hasCustomPath(r) && (
                        <span class="rounded-sm bg-pine-overlay/60 px-2 py-0.5 font-mono text-xs text-pine-foam">
                          {r.path}
                        </span>
                      )}
                    </div>
                  )}
                </div>
                {!envLocked && (
                  <div class="flex shrink-0 items-center gap-2 self-start lg:self-auto">
                    <button
                      type="button"
                      onClick={() => startEditRepo(r)}
                      disabled={isSaving}
                      aria-label={`Edit repository ${r.name}`}
                      class="cursor-pointer rounded-sm border border-pine-highlight bg-pine-overlay px-2.5 py-1 text-xs font-medium whitespace-nowrap text-pine-text hover:bg-pine-highlight focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden disabled:opacity-50"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRemoveRepo(r.id)}
                      disabled={isSaving}
                      class="cursor-pointer rounded-sm border border-pine-love/30 bg-pine-love/10 px-2.5 py-1 text-xs font-medium whitespace-nowrap text-pine-love hover:bg-pine-love hover:text-pine-base focus-visible:ring-2 focus-visible:ring-pine-love focus-visible:outline-hidden disabled:opacity-50"
                    >
                      Remove
                    </button>
                  </div>
                )}
              </Card>
            )
          )}
        </div>
      )}
    </div>
  );
};
