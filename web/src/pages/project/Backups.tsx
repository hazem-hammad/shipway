/** Backups of the databases linked to the project: the plan, the list, and putting one back. */
import { type FormEvent, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ArchiveRestore, DatabaseBackup as BackupIcon, Download, Trash2 } from 'lucide-react';
import { deleteBackup, putBackupSchedule, restoreBackup, startBackup, type BackupSchedule, type DatabaseBackup, type DatabaseBackups, type DatabaseListItem } from '../../api';
import { useDatabaseBackups, useDatabases, useIsAdmin } from '../../hooks';
import { Badge, Button, buttonClasses, Card, CardHeader, Chip, EmptyState, Field, ICON_STROKE, Input, Select, Skeleton, TableCard } from '../../components/ui';
import { ENGINE_LABEL } from '../../lib/database';
import { formatBytes, formatRelativeTime, formatTimestamp } from '../../lib/format';
import { errorMessage } from './form';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const KIND: Record<DatabaseBackup['kind'], string> = { scheduled: 'Planned', manual: 'On request', safety: 'Before a restore' };

export default function BackupsTab({ projectId }: { projectId: number }) {
  const databases = useDatabases();

  if (databases.isPending) return <Skeleton className="h-72 w-full rounded-2xl" />;
  if (databases.isError) {
    return (
      <p role="alert" className="text-sm text-danger">
        Could not load this project&rsquo;s databases. Reload the page to try again.
      </p>
    );
  }
  const linked = databases.data.filter((database) => database.projectId === projectId);
  if (linked.length === 0) {
    return (
      <EmptyState
        icon={<BackupIcon size={28} strokeWidth={ICON_STROKE} aria-hidden />}
        title="No database to back up"
        message="Create a database on the Databases page and link it to this project. Its backups are then planned here."
        action={{ label: 'Databases', href: '~/databases' }}
      />
    );
  }
  return (
    <div className="flex flex-col gap-8">
      {linked.map((database) => (
        <DatabaseSection key={database.id} database={database} />
      ))}
    </div>
  );
}

function DatabaseSection({ database }: { database: DatabaseListItem }) {
  const query = useDatabaseBackups(database.id);
  if (query.isPending) return <Skeleton className="h-72 w-full rounded-2xl" />;
  if (query.isError) {
    return (
      <p role="alert" className="text-sm text-danger">
        Could not load the backups of {database.name}. Reload the page to try again.
      </p>
    );
  }
  return (
    <section aria-label={database.name} className="flex flex-col gap-4">
      <BackupList database={database} data={query.data} />
      <PlanCard database={database} data={query.data} />
    </section>
  );
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

function PlanCard({ database, data }: { database: DatabaseListItem; data: DatabaseBackups }) {
  const queryClient = useQueryClient();
  const [plan, setPlan] = useState<BackupSchedule>(data.schedule);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function set(change: Partial<BackupSchedule>) {
    setPlan((current) => ({ ...current, ...change }));
    setDirty(true);
    setError(null);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!Number.isInteger(plan.keep) || plan.keep < 1 || plan.keep > 90) {
      setError('Keep between 1 and 90 backups.');
      return;
    }
    setSaving(true);
    try {
      await putBackupSchedule(database.id, plan);
      setDirty(false);
      await queryClient.invalidateQueries({ queryKey: ['database-backups', database.id] });
    } catch (err) {
      setError(errorMessage(err, 'Could not save the plan. Try again.'));
    } finally {
      setSaving(false);
    }
  }

  const timed = plan.frequency === 'daily' || plan.frequency === 'weekly';

  return (
    <Card>
      <CardHeader title="Plan" description="Planned backups over the number to keep are deleted, the oldest first. The ones made on request stay until you delete them." />
      <form onSubmit={(event) => void save(event)} noValidate className="mt-4 flex flex-col gap-4">
        <div className="grid max-w-[720px] gap-4 sm:grid-cols-4">
          <Field label="Back up">
            <Select value={plan.frequency} onChange={(event) => set({ frequency: event.target.value as BackupSchedule['frequency'] })}>
              <option value="off">Never</option>
              <option value="hourly">Every hour</option>
              <option value="daily">Every day</option>
              <option value="weekly">Every week</option>
            </Select>
          </Field>
          {plan.frequency === 'weekly' && (
            <Field label="On">
              <Select value={String(plan.weekday)} onChange={(event) => set({ weekday: Number(event.target.value) })}>
                {WEEKDAYS.map((day, index) => (
                  <option key={day} value={index}>
                    {day}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {timed && (
            <Field label="At" hint={`Server time, ${data.timeZone}`}>
              <Select value={String(plan.hour)} onChange={(event) => set({ hour: Number(event.target.value) })}>
                {Array.from({ length: 24 }, (_, hour) => (
                  <option key={hour} value={hour}>
                    {String(hour).padStart(2, '0')}:00
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {plan.frequency !== 'off' && (
            <Field label="Keep">
              <Input type="number" min={1} max={90} value={Number.isNaN(plan.keep) ? '' : plan.keep} onChange={(event) => set({ keep: event.target.valueAsNumber })} />
            </Field>
          )}
        </div>
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        <div>
          <Button type="submit" variant="outline" loading={saving} disabled={!dirty}>
            Save plan
          </Button>
        </div>
      </form>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

function RestoreNote({ restore }: { restore: NonNullable<DatabaseBackups['restore']> }) {
  const when = formatRelativeTime(restore.finishedAt ?? restore.startedAt);
  if (restore.status === 'running') return <p className="text-sm text-warn">Restoring. The database is not complete until this is over.</p>;
  if (restore.status === 'success') return <p className="text-sm text-soft">Last restored {when}.</p>;
  return (
    <p role="alert" className="text-sm break-words text-danger">
      {restore.status === 'put_back'
        ? `The restore ${when} failed, and the database is as it was before it.`
        : `The restore ${when} failed, and the database could not be put back by itself. Restore the backup marked "${KIND.safety}".`}{' '}
      {restore.error}
    </p>
  );
}

function BackupList({ database, data }: { database: DatabaseListItem; data: DatabaseBackups }) {
  const queryClient = useQueryClient();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function backUp() {
    setStarting(true);
    setError(null);
    try {
      await startBackup(database.id);
      await queryClient.invalidateQueries({ queryKey: ['database-backups', database.id] });
    } catch (err) {
      setError(errorMessage(err, 'Could not start the backup. Try again.'));
    } finally {
      setStarting(false);
    }
  }

  return (
    <TableCard>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 sm:px-5">
        <div className="min-w-0">
          <h2 className="text-xl font-semibold break-all text-ink">{database.name}</h2>
          <p className="text-sm text-soft">{ENGINE_LABEL[database.engine]}</p>
        </div>
        <Button size="sm" loading={starting} disabled={data.busy} onClick={() => void backUp()}>
          Back up now
        </Button>
        {(error || data.restore) && (
          <div className="basis-full">
            {error ? (
              <p role="alert" className="text-sm text-danger">
                {error}
              </p>
            ) : (
              data.restore && <RestoreNote restore={data.restore} />
            )}
          </div>
        )}
      </div>
      {data.backups.length === 0 ? (
        <p className="border-t border-line px-4 py-4 text-sm text-soft sm:px-5">No backups yet. Make one now, or plan them below.</p>
      ) : (
        <table className="data-table border-t border-line">
          <thead>
            <tr>
              <th>Made</th>
              <th className="hidden sm:table-cell">Kind</th>
              <th className="hidden sm:table-cell">Size</th>
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {data.backups.map((backup) => (
              <BackupRow key={backup.id} database={database} backup={backup} busy={data.busy} />
            ))}
          </tbody>
        </table>
      )}
    </TableCard>
  );
}

const ICON_BUTTON = buttonClasses('outline', 'sm');

function BackupRow({ database, backup, busy }: { database: DatabaseListItem; backup: DatabaseBackup; busy: boolean }) {
  const isAdmin = useIsAdmin();
  const [asking, setAsking] = useState<'restore' | 'delete' | null>(null);
  const size = backup.bytes === null ? null : formatBytes(backup.bytes);
  const done = backup.status === 'success';
  const toggle = (what: 'restore' | 'delete') => setAsking((current) => (current === what ? null : what));

  return (
    <>
      <tr>
        <td>
          <span className="inline-block font-medium text-ink first-letter:uppercase" title={formatTimestamp(backup.startedAt)}>
            {formatRelativeTime(backup.startedAt)}
          </span>
          <span className="ml-2 inline-flex">
            {backup.status === 'running' && <Badge tone="warn">Running</Badge>}
            {backup.status === 'failed' && <Badge tone="danger">Failed</Badge>}
            {done && !backup.hasFile && <Badge tone="danger">File missing</Badge>}
          </span>
          <span className="block text-xs text-soft sm:hidden">
            {KIND[backup.kind]}
            {size && `, ${size}`}
          </span>
          {backup.error && <span className="block text-xs break-words text-danger first-letter:uppercase">{backup.error}</span>}
        </td>
        <td className="hidden text-soft sm:table-cell">
          {KIND[backup.kind]}
          {backup.kind !== 'scheduled' && <span className="block text-xs">{backup.createdBy}</span>}
        </td>
        <td className="hidden text-soft tabular-nums sm:table-cell">{size}</td>
        <td>
          <div className="flex justify-end gap-2">
            {backup.hasFile && done && (
              <a href={`/api/backups/${String(backup.id)}/download`} download className={ICON_BUTTON} aria-label="Download" title="Download">
                <Download size={15} strokeWidth={ICON_STROKE} aria-hidden />
              </a>
            )}
            {isAdmin && backup.hasFile && done && (
              <Button variant="outline" size="sm" disabled={busy} aria-expanded={asking === 'restore'} onClick={() => toggle('restore')}>
                <ArchiveRestore size={15} strokeWidth={ICON_STROKE} aria-hidden />
                <span className="max-sm:sr-only">Restore</span>
              </Button>
            )}
            {isAdmin && backup.status !== 'running' && (
              <Button variant="danger" size="sm" disabled={busy} aria-label="Delete" title="Delete" aria-expanded={asking === 'delete'} onClick={() => toggle('delete')}>
                <Trash2 size={15} strokeWidth={ICON_STROKE} aria-hidden />
              </Button>
            )}
          </div>
        </td>
      </tr>
      {asking && (
        <tr>
          <td colSpan={4} className="bg-surface-2">
            <Confirm key={asking} what={asking} database={database} backup={backup} onDone={() => setAsking(null)} />
          </td>
        </tr>
      )}
    </>
  );
}

function Confirm({ what, database, backup, onDone }: { what: 'restore' | 'delete'; database: DatabaseListItem; backup: DatabaseBackup; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const restoring = what === 'restore';

  async function go(event: FormEvent) {
    event.preventDefault();
    if (restoring && typed !== database.name) return;
    setBusy(true);
    setError(null);
    try {
      await (restoring ? restoreBackup(backup.id, typed) : deleteBackup(backup.id));
      await queryClient.invalidateQueries({ queryKey: ['database-backups', database.id] });
      onDone();
    } catch (err) {
      setError(errorMessage(err, restoring ? 'Could not start the restore. Try again.' : 'Could not delete the backup. Try again.'));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(event) => void go(event)} className="flex flex-col gap-3 py-2 whitespace-normal">
      {restoring ? (
        <>
          <p className="text-sm text-ink">
            Everything in <Chip>{database.name}</Chip> is replaced with this backup from {formatTimestamp(backup.startedAt)}. A backup of what is there now is made first. Type{' '}
            <Chip>{database.name}</Chip> to confirm.
          </p>
          <Input mono autoFocus value={typed} onChange={(event) => setTyped(event.target.value)} aria-label="Type the database name to confirm the restore" className="max-w-xs" />
        </>
      ) : (
        <p className="text-sm text-ink">Delete this backup from {formatTimestamp(backup.startedAt)}? It cannot be brought back.</p>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" variant="danger" size="sm" loading={busy} disabled={restoring && typed !== database.name}>
          {restoring ? 'Restore this backup' : 'Delete backup'}
        </Button>
        <Button variant="outline" size="sm" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
