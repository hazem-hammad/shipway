/**
 * Logs: what the project is saying right now, from its process, Laravel's own files, nginx and its
 * cron jobs, plus start, stop and restart for a project that runs a process. A deployment's output is
 * on its own page.
 */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Play, RotateCw, ScrollText, Square } from 'lucide-react';
import { projectProcessAction, type ProcessAction } from '../../api';
import { useProjectLogs, useProjectProcess } from '../../hooks';
import { LogTerminal } from '../../components/LogTerminal';
import { Badge, Button, Card, CardHeader, Field, ICON_STROKE, Select, Skeleton } from '../../components/ui';
import { errorMessage } from './form';

const LINE_CHOICES = [200, 500, 1000];

export default function LogsTab({ projectId }: { projectId: number }) {
  const [source, setSource] = useState<string | undefined>(undefined);
  const [lineCount, setLineCount] = useState(200);
  const query = useProjectLogs(projectId, source, lineCount);

  return (
    <div className="flex flex-col gap-4">
      <ProcessCard projectId={projectId} />
      <Card>
        <CardHeader icon={<ScrollText size={20} strokeWidth={ICON_STROKE} />} title="Logs" description="The newest lines, refreshed every few seconds." />
        <div className="mt-5">
          {query.isPending ? (
            <Skeleton className="h-96 w-full" />
          ) : query.isError || !query.data ? (
            <p role="alert" className="text-sm text-danger">
              Could not load the logs. Reload the page to try again.
            </p>
          ) : (
            <>
              <div className="mb-4 grid max-w-[560px] gap-4 sm:grid-cols-[2fr_1fr]">
                <Field label="Log">
                  <Select value={query.data.source} onChange={(event) => setSource(event.target.value)}>
                    {query.data.sources.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.label}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Lines">
                  <Select value={String(lineCount)} onChange={(event) => setLineCount(Number(event.target.value))}>
                    {LINE_CHOICES.map((count) => (
                      <option key={count} value={count}>
                        {count}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
              {query.data.problem ? (
                <p role="alert" className="text-sm text-danger">
                  {query.data.problem}
                </p>
              ) : query.data.content === '' ? (
                <p className="text-sm text-soft">Nothing in this log yet.</p>
              ) : (
                <LogTerminal key={query.data.source} text={query.data.content} className="overflow-hidden rounded-xl" />
              )}
            </>
          )}
        </div>
      </Card>
    </div>
  );
}

const STATUS_TEXT = { active: 'Running', inactive: 'Stopped', failed: 'Crashed', unknown: 'Unknown' } as const;

/** Start, stop and restart. Renders nothing for a project without a process of its own. */
export function ProcessControls({ projectId }: { projectId: number }) {
  const query = useProjectProcess(projectId);
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<ProcessAction | null>(null);
  const [error, setError] = useState<string | null>(null);

  const status = query.data?.status ?? null;
  if (status === null) return null;

  async function run(action: ProcessAction) {
    setBusy(action);
    setError(null);
    try {
      await projectProcessAction(projectId, action);
      await Promise.all(
        [['project-process', projectId], ['project-logs', projectId], ['project', projectId], ['projects']].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      );
    } catch (err) {
      setError(errorMessage(err, `Could not ${action} the app. Try again.`));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      {status === 'active' ? (
        <>
          <Button variant="outline" size="sm" loading={busy === 'restart'} disabled={busy !== null} onClick={() => void run('restart')}>
            <RotateCw size={14} strokeWidth={ICON_STROKE} aria-hidden />
            Restart
          </Button>
          <Button variant="outline" size="sm" loading={busy === 'stop'} disabled={busy !== null} onClick={() => void run('stop')}>
            <Square size={14} strokeWidth={ICON_STROKE} aria-hidden />
            Stop
          </Button>
        </>
      ) : (
        <Button variant="outline" size="sm" loading={busy === 'start'} disabled={busy !== null} onClick={() => void run('start')}>
          <Play size={14} strokeWidth={ICON_STROKE} aria-hidden />
          Start
        </Button>
      )}
      {error && (
        <p role="alert" className="basis-full text-sm text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

function ProcessCard({ projectId }: { projectId: number }) {
  const status = useProjectProcess(projectId).data?.status ?? null;
  // php and static sites have no process of their own: there is nothing to show or restart.
  if (status === null) return null;

  return (
    <Card className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-2.5">
        <h2 className="text-xl font-semibold text-ink">Process</h2>
        <Badge tone={status === 'active' ? 'ok' : status === 'failed' ? 'danger' : 'neutral'}>{STATUS_TEXT[status]}</Badge>
      </div>
      <ProcessControls projectId={projectId} />
    </Card>
  );
}
