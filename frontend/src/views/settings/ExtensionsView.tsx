import { useCallback, useEffect, useState } from 'preact/hooks';
import {
  faArrowRight,
  faBook,
  faChevronDown,
  faChevronUp,
  faMinus,
  faPlus,
  faTrash,
} from '@fortawesome/free-solid-svg-icons';
import { Link } from 'preact-router/match';
import { RUNNER_EXTENSION_NAME_RE } from '../../../../src/shared/contracts.ts';
import { createExtension, deleteExtension, getExtensions, updateExtension } from '../../api';
import type { ConfigData, RunnerExtensionKind, RunnerExtensionRecord } from '../../types';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { Checkbox } from '../../components/Checkbox';
import { Icon } from '../../components/Icon';
import { ModalDialog } from '../../components/ModalDialog';
import { SettingsLayout } from '../../components/SettingsLayout';
import { pushErrorToast, pushSuccessToast } from '../../state/toastStore';

interface ExtensionsViewProps {
  config: ConfigData;
}

interface ExtensionDraft {
  kind: RunnerExtensionKind;
  name: string;
  description: string;
  content: string;
  enabled: boolean;
}

const EMPTY_DRAFT: ExtensionDraft = {
  kind: 'rule',
  name: '',
  description: '',
  content: '',
  enabled: true,
};

const inputClass =
  'w-full rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-2 text-sm text-pine-text placeholder-pine-subtle outline-none transition-colors focus:border-pine-iris';

const draftFromExtension = (ext: RunnerExtensionRecord): ExtensionDraft => ({
  kind: ext.kind,
  name: ext.name,
  description: ext.description,
  content: ext.content,
  enabled: ext.enabled,
});

const validateDraft = (draft: ExtensionDraft): string | null => {
  const name = draft.name.trim();
  if (!name || !RUNNER_EXTENSION_NAME_RE.test(name)) {
    return 'Name must be a lowercase slug matching [a-z0-9][a-z0-9-_]*.';
  }
  if (!draft.content.trim()) {
    return 'Content cannot be empty.';
  }
  return null;
};

interface ExtensionFormProps {
  draft: ExtensionDraft;
  busy: boolean;
  submitLabel: string;
  onChange: (next: ExtensionDraft) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

const ExtensionForm = ({
  draft,
  busy,
  submitLabel,
  onChange,
  onSubmit,
  onCancel,
}: ExtensionFormProps) => (
  <form
    class="flex flex-col gap-3"
    onSubmit={(event) => {
      event.preventDefault();
      onSubmit();
    }}
  >
    <div class="grid grid-cols-1 gap-3 md:grid-cols-3">
      <label class="flex flex-col gap-1">
        <span class="text-xs font-semibold text-pine-subtle">Kind</span>
        <select
          value={draft.kind}
          disabled={busy}
          onChange={(event) =>
            onChange({
              ...draft,
              kind: event.currentTarget.value === 'skill' ? 'skill' : 'rule',
            })
          }
          class={inputClass}
        >
          <option value="rule">Rule</option>
          <option value="skill">Skill</option>
        </select>
      </label>

      <label class="flex flex-col gap-1 md:col-span-2">
        <span class="text-xs font-semibold text-pine-subtle">Slug Name</span>
        <input
          type="text"
          value={draft.name}
          disabled={busy}
          placeholder={draft.kind === 'skill' ? 'release-checks' : 'commit-style'}
          onInput={(event) => onChange({ ...draft, name: event.currentTarget.value })}
          class={`${inputClass} font-mono`}
        />
      </label>
    </div>

    <label class="flex flex-col gap-1">
      <span class="text-xs font-semibold text-pine-subtle">Description</span>
      <input
        type="text"
        value={draft.description}
        disabled={busy}
        placeholder="Short summary shown to agents and operators"
        onInput={(event) => onChange({ ...draft, description: event.currentTarget.value })}
        class={inputClass}
      />
    </label>

    <label class="flex flex-col gap-1">
      <span class="text-xs font-semibold text-pine-subtle">
        {draft.kind === 'skill' ? 'SKILL.md Content' : 'Rule Markdown Content'}
      </span>
      <textarea
        rows={8}
        value={draft.content}
        disabled={busy}
        placeholder={
          draft.kind === 'skill'
            ? '# Skill instructions\n\nDescribe when to apply this skill and its exact steps.'
            : 'Follow these rules on every task executed by swarm runners.'
        }
        onInput={(event) => onChange({ ...draft, content: event.currentTarget.value })}
        class={`${inputClass} resize-y font-mono text-xs/relaxed`}
      />
    </label>

    <div class="flex flex-wrap items-center justify-between gap-3 pt-1">
      <label class="inline-flex cursor-pointer items-center gap-2 text-xs text-pine-subtle">
        <Checkbox
          checked={draft.enabled}
          ariaLabel="Enable extension"
          onChange={() => onChange({ ...draft, enabled: !draft.enabled })}
        />
        <span>Enabled for runners</span>
      </label>

      <div class="flex items-center gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          class="cursor-pointer rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-1.5 text-xs font-semibold text-pine-subtle transition-colors hover:text-pine-text disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={busy}
          class="cursor-pointer rounded-lg border border-pine-iris/40 bg-pine-iris/15 px-3.5 py-1.5 text-xs font-semibold text-pine-iris transition-colors hover:bg-pine-iris hover:text-pine-base disabled:opacity-50"
        >
          {busy ? 'Saving...' : submitLabel}
        </button>
      </div>
    </div>
  </form>
);

export const ExtensionsView = ({ config }: ExtensionsViewProps) => {
  const isCoordinatorEnabled = Boolean(config.resolved?.coordinatorEnabled);
  const [extensions, setExtensions] = useState<RunnerExtensionRecord[]>([]);
  const [bundleHash, setBundleHash] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [createDraft, setCreateDraft] = useState<ExtensionDraft>(EMPTY_DRAFT);
  const [createBusy, setCreateBusy] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<ExtensionDraft | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<RunnerExtensionRecord | null>(null);
  const [deleting, setDeleting] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const data = await getExtensions();
      setExtensions(data.extensions);
      setBundleHash(data.hash);
      setLoadError(null);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load extensions';
      console.error('[agylity] Failed to load runner extensions:', err);
      setLoadError(message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isCoordinatorEnabled) return;
    void refresh();
  }, [isCoordinatorEnabled, refresh]);

  const handleCreate = async () => {
    const validationError = validateDraft(createDraft);
    if (validationError) {
      pushErrorToast('Invalid extension', validationError);
      return;
    }
    setCreateBusy(true);
    try {
      const created = await createExtension({
        kind: createDraft.kind,
        name: createDraft.name.trim(),
        description: createDraft.description.trim(),
        content: createDraft.content,
        enabled: createDraft.enabled,
      });
      pushSuccessToast('Extension created', `${created.kind}:${created.name}`);
      setCreateDraft(EMPTY_DRAFT);
      setShowCreateForm(false);
      await refresh();
    } catch (err) {
      pushErrorToast(
        'Could not create extension',
        err instanceof Error ? err.message : 'The control plane refused the request.'
      );
    } finally {
      setCreateBusy(false);
    }
  };

  const handleToggleEnabled = async (ext: RunnerExtensionRecord) => {
    setSavingId(ext.id);
    try {
      await updateExtension(ext.id, { enabled: !ext.enabled });
      if (expandedId === ext.id && editDraft) {
        setEditDraft({ ...editDraft, enabled: !ext.enabled });
      }
      await refresh();
    } catch (err) {
      pushErrorToast(
        ext.enabled ? 'Could not disable extension' : 'Could not enable extension',
        err instanceof Error ? err.message : 'The control plane refused the request.'
      );
    } finally {
      setSavingId(null);
    }
  };

  const handleSaveEdit = async (ext: RunnerExtensionRecord) => {
    if (!editDraft) return;
    const validationError = validateDraft(editDraft);
    if (validationError) {
      pushErrorToast('Invalid extension', validationError);
      return;
    }
    setSavingId(ext.id);
    try {
      const updated = await updateExtension(ext.id, {
        kind: editDraft.kind,
        name: editDraft.name.trim(),
        description: editDraft.description.trim(),
        content: editDraft.content,
        enabled: editDraft.enabled,
      });
      pushSuccessToast('Extension saved', `${updated.kind}:${updated.name}`);
      setExpandedId(null);
      setEditDraft(null);
      await refresh();
    } catch (err) {
      pushErrorToast(
        'Could not save extension',
        err instanceof Error ? err.message : 'The control plane refused the request.'
      );
    } finally {
      setSavingId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await deleteExtension(pendingDelete.id);
      pushSuccessToast('Extension deleted', `${pendingDelete.kind}:${pendingDelete.name}`);
      if (expandedId === pendingDelete.id) {
        setExpandedId(null);
        setEditDraft(null);
      }
      setPendingDelete(null);
      await refresh();
    } catch (err) {
      pushErrorToast(
        'Could not delete extension',
        err instanceof Error ? err.message : 'The control plane refused the request.'
      );
    } finally {
      setDeleting(false);
    }
  };

  const toggleExpand = (ext: RunnerExtensionRecord) => {
    if (expandedId === ext.id) {
      setExpandedId(null);
      setEditDraft(null);
      return;
    }
    setExpandedId(ext.id);
    setEditDraft(draftFromExtension(ext));
  };

  if (!isCoordinatorEnabled) {
    return (
      <SettingsLayout>
        <Card class="p-6">
          <div class="mb-1 flex flex-wrap items-center gap-2">
            <Icon icon={faBook} class="size-5 text-pine-subtle" />
            <h2 class="text-lg font-semibold text-pine-text">Skills &amp; Rules</h2>
            <span class="rounded-full border border-pine-gold/40 bg-pine-gold/15 px-2.5 py-0.5 text-xs font-bold tracking-wider whitespace-nowrap text-pine-gold uppercase">
              Beta
            </span>
            <span class="rounded-full border border-pine-highlight bg-pine-overlay px-2.5 py-0.5 text-xs font-bold tracking-wider whitespace-nowrap text-pine-subtle uppercase">
              Coordinator Off
            </span>
          </div>
          <p class="mt-1 text-sm text-pine-subtle">
            Enable the Task Coordinator first to manage external runner skills and rules.
          </p>
          <p class="mt-2 text-sm text-pine-subtle">
            Enable it from{' '}
            <Link
              href="/settings/general"
              class="inline-flex items-center gap-1 font-semibold text-pine-iris transition-colors hover:text-pine-foam"
            >
              <span>General Settings</span>
              <Icon icon={faArrowRight} class="size-3" />
            </Link>{' '}
            to sync skills and rules to runners.
          </p>
        </Card>
      </SettingsLayout>
    );
  }

  return (
    <SettingsLayout>
      <Card class="flex flex-col gap-4 p-4">
        <div class="flex flex-wrap items-center justify-between gap-4">
          <div class="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <Icon icon={faBook} class="size-5 shrink-0 text-pine-iris" />
            <h2 class="text-lg font-semibold text-pine-text">Skills &amp; Rules</h2>
            <span class="rounded-full border border-pine-gold/40 bg-pine-gold/15 px-2.5 py-0.5 text-xs font-bold tracking-wider whitespace-nowrap text-pine-gold uppercase">
              Beta
            </span>
            {bundleHash && (
              <span
                title={`Bundle SHA-256: ${bundleHash}`}
                class="rounded-full border border-pine-highlight bg-pine-overlay px-2.5 py-0.5 font-mono text-xs whitespace-nowrap text-pine-subtle"
              >
                {bundleHash.slice(0, 10)}
              </span>
            )}
          </div>

          <Button
            tone="iris"
            variant="soft"
            size="md"
            icon={showCreateForm ? faMinus : faPlus}
            onClick={() => setShowCreateForm((prev) => !prev)}
          >
            <span>{showCreateForm ? 'Hide Form' : 'New Skill or Rule'}</span>
          </Button>
        </div>

        <div class="rounded-lg border border-pine-gold/30 bg-pine-gold/10 px-3 py-2 text-xs text-pine-gold">
          [Beta] This screen is hidden from navigation while the skills and rules workflow is still
          settling. Format, sync behavior, and layout may change.
        </div>

        <p class="text-xs text-pine-subtle">
          Runners sync enabled rules and skills into an isolated directory outside target git
          checkouts whenever the bundle hash changes.
        </p>

        {showCreateForm && (
          <div class="border-t border-pine-highlight pt-4">
            <ExtensionForm
              draft={createDraft}
              busy={createBusy}
              submitLabel="Create"
              onChange={setCreateDraft}
              onSubmit={() => void handleCreate()}
              onCancel={() => {
                setShowCreateForm(false);
                setCreateDraft(EMPTY_DRAFT);
              }}
            />
          </div>
        )}
      </Card>

      {loadError && (
        <Card class="flex flex-wrap items-center justify-between gap-3 border-pine-love/40 bg-pine-love/10 p-4 text-pine-love">
          <span class="text-sm font-medium">[Error] {loadError}</span>
          <button
            type="button"
            onClick={() => void refresh()}
            class="cursor-pointer rounded-lg border border-pine-love/40 bg-pine-love/20 px-3 py-1 text-xs font-semibold hover:bg-pine-love hover:text-pine-base"
          >
            Retry
          </button>
        </Card>
      )}

      {!loading && extensions.length === 0 && !loadError && (
        <Card class="p-6 text-sm text-pine-subtle">
          No skills or rules defined yet. Create a skill or rule above to distribute it to your
          swarm runners.
        </Card>
      )}

      <div class="flex flex-col gap-3">
        {extensions.map((ext) => {
          const isExpanded = expandedId === ext.id;
          const isBusy = savingId === ext.id;
          return (
            <Card key={ext.id} class="flex flex-col gap-3 p-4">
              <div class="flex flex-wrap items-center justify-between gap-3">
                <div class="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <Checkbox
                    checked={ext.enabled}
                    ariaLabel={`Toggle ${ext.kind} ${ext.name}`}
                    onChange={() => {
                      if (!isBusy) void handleToggleEnabled(ext);
                    }}
                  />
                  <span
                    class={`rounded-full border px-2 py-0.5 text-[11px] font-bold tracking-wider whitespace-nowrap uppercase ${
                      ext.kind === 'skill'
                        ? 'border-pine-foam/40 bg-pine-foam/15 text-pine-foam'
                        : 'border-pine-iris/40 bg-pine-iris/15 text-pine-iris'
                    }`}
                  >
                    {ext.kind}
                  </span>
                  <span
                    class={`font-mono text-sm font-semibold wrap-break-word ${
                      ext.enabled ? 'text-pine-text' : 'text-pine-muted'
                    }`}
                  >
                    {ext.name}
                  </span>
                  {!ext.enabled && (
                    <span class="rounded-full border border-pine-highlight bg-pine-overlay px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap text-pine-muted">
                      Disabled
                    </span>
                  )}
                </div>

                <div class="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => toggleExpand(ext)}
                    class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-pine-highlight bg-pine-overlay px-2.5 py-1 text-xs font-semibold whitespace-nowrap text-pine-subtle transition-colors hover:text-pine-text"
                  >
                    <span>{isExpanded ? 'Collapse' : 'Edit'}</span>
                    <Icon icon={isExpanded ? faChevronUp : faChevronDown} class="size-2.5" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete ${ext.kind} ${ext.name}`}
                    onClick={() => setPendingDelete(ext)}
                    class="inline-flex cursor-pointer items-center justify-center rounded-lg border border-pine-love/30 bg-pine-love/10 p-1.5 text-pine-love transition-colors hover:bg-pine-love hover:text-pine-base"
                  >
                    <Icon icon={faTrash} class="size-3" />
                  </button>
                </div>
              </div>

              {ext.description && !isExpanded && (
                <p class="text-xs wrap-break-word text-pine-subtle">{ext.description}</p>
              )}

              {isExpanded && editDraft && (
                <div class="border-t border-pine-highlight pt-3">
                  <ExtensionForm
                    draft={editDraft}
                    busy={isBusy}
                    submitLabel="Save Changes"
                    onChange={setEditDraft}
                    onSubmit={() => void handleSaveEdit(ext)}
                    onCancel={() => {
                      setExpandedId(null);
                      setEditDraft(null);
                    }}
                  />
                </div>
              )}
            </Card>
          );
        })}
      </div>

      <ModalDialog
        isOpen={pendingDelete !== null}
        onClose={() => {
          if (!deleting) setPendingDelete(null);
        }}
        ariaLabel="Delete extension"
        class="m-auto w-full max-w-md rounded-xl border border-pine-highlight bg-pine-surface p-5 text-pine-text backdrop:bg-black/60"
      >
        <div class="flex flex-col gap-4">
          <div class="flex flex-col gap-1">
            <h3 class="text-base font-semibold text-pine-text">Delete extension?</h3>
            {pendingDelete && (
              <p class="text-sm text-pine-subtle">
                Remove{' '}
                <span class="font-mono text-pine-text">
                  {pendingDelete.kind}:{pendingDelete.name}
                </span>
                . Runners will prune it on their next sync.
              </p>
            )}
          </div>
          <div class="flex justify-end gap-2">
            <button
              type="button"
              disabled={deleting}
              onClick={() => setPendingDelete(null)}
              class="cursor-pointer rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-1.5 text-xs font-semibold text-pine-subtle transition-colors hover:text-pine-text disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
              class="cursor-pointer rounded-lg border border-pine-love/40 bg-pine-love/20 px-3.5 py-1.5 text-xs font-semibold text-pine-love transition-colors hover:bg-pine-love hover:text-pine-base disabled:opacity-50"
            >
              {deleting ? 'Deleting...' : 'Delete'}
            </button>
          </div>
        </div>
      </ModalDialog>
    </SettingsLayout>
  );
};
