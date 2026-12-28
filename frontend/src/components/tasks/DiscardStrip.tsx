import { Button } from '../Button';

interface DiscardStripProps {
  onConfirm: () => void;
  onCancel: () => void;
}

export const DiscardStrip = ({ onConfirm, onCancel }: DiscardStripProps) => (
  <div
    role="alert"
    class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-pine-gold/40 bg-pine-gold/10 px-3 py-2"
  >
    <span class="text-xs font-semibold text-pine-gold">Discard unsaved changes?</span>
    <div class="flex items-center gap-2">
      <Button tone="neutral" variant="soft" size="sm" onClick={onCancel}>
        Keep editing
      </Button>
      <Button tone="danger" variant="soft" size="sm" onClick={onConfirm}>
        Discard
      </Button>
    </div>
  </div>
);
