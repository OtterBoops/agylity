import { FinishedBacklogDrawer } from '../FinishedBacklogDrawer';

interface TaskFinishedDrawerProps {
  open: boolean;
  initialFocusId: string | null;
  repositoryLabel: (repositoryId: string) => string;
  onClose: () => void;
  onCountChange: (finishedCount: number | null) => void;
}

export const TaskFinishedDrawer = ({
  open,
  initialFocusId,
  repositoryLabel,
  onClose,
  onCountChange,
}: TaskFinishedDrawerProps) =>
  open ? (
    <FinishedBacklogDrawer
      onClose={onClose}
      initialFocusId={initialFocusId}
      repositoryLabel={repositoryLabel}
      onCountChange={onCountChange}
    />
  ) : null;
