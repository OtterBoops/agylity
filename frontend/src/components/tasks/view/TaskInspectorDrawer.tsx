import type { ComponentChildren } from 'preact';
import type { SwarmRunnerRecord, SwarmTask, TrackedPrRecord } from '../../../types';
import { SlideOverDrawer } from '../../SlideOverDrawer';
import { ExecutionInspectorContent } from '../ExecutionInspectorModal';
import { runnerCoversRepo } from '../runners';

interface TaskInspectorDrawerProps {
  task: SwarmTask;
  trackedPr?: TrackedPrRecord;
  requestAbort: (taskId: string) => void;
  handleRetryTask: (taskId: string) => void;
  onFollowUp?: (task: SwarmTask) => void;
  requestDeleteTask: (taskId: string) => void;
  pendingAbortId: string | null;
  pendingDeleteTaskId: string | null;
  actionLoading: Set<string>;
  runners: SwarmRunnerRecord[];
  renderOrigin: (task: SwarmTask) => ComponentChildren;
  onClosed: () => void;
}

export const TaskInspectorDrawer = ({
  task,
  trackedPr,
  requestAbort,
  handleRetryTask,
  onFollowUp,
  requestDeleteTask,
  pendingAbortId,
  pendingDeleteTaskId,
  actionLoading,
  runners,
  renderOrigin,
  onClosed,
}: TaskInspectorDrawerProps) => (
  <SlideOverDrawer
    token={task.id}
    label="Execution"
    ariaLabel={task.title || `Task #${task.taskNumber ?? 0} execution details`}
    width="inspector"
    onClosed={onClosed}
  >
    <ExecutionInspectorContent
      task={task}
      trackedPr={trackedPr}
      onAbort={requestAbort}
      abortArmed={pendingAbortId === task.id}
      onRetry={handleRetryTask}
      onFollowUp={onFollowUp}
      onDelete={requestDeleteTask}
      deleteArmed={pendingDeleteTaskId === task.id}
      actionLoading={actionLoading.has(task.id)}
      noRunnerOnline={!runnerCoversRepo(runners, task.repositoryId)}
      renderOrigin={renderOrigin}
    />
  </SlideOverDrawer>
);
