/** Previews: a copy of the project for each open pull request, with settings of its own. */
import { type FormEvent, useState } from 'react';
import { Link } from 'wouter';
import { useQueryClient } from '@tanstack/react-query';
import { ExternalLink, GitPullRequest, KeyRound, Trash2 } from 'lucide-react';
import { putPreviewEnv, putProjectPreviews, removePreview, type ProjectPreview, type ProjectPreviews } from '../../api';
import { useIsAdmin, usePreviewEnv, useProjectPreviews } from '../../hooks';
import { EnvDraftEditor, useEnvDraft } from '../../components/EnvDraft';
import { DeployStatus, RuntimeStatus } from '../../components/status';
import { Badge, Button, Card, CardHeader, Chip, EmptyState, Field, ICON_STROKE, Input, Skeleton, TableCard, Toggle } from '../../components/ui';
import { formatRelativeTime } from '../../lib/format';
import { errorMessage } from './form';

const LINK = 'rounded font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';

export default function PreviewsTab({ projectId }: { projectId: number }) {
  const query = useProjectPreviews(projectId);

  if (query.isPending) return <Skeleton className="h-72 w-full rounded-2xl" />;
  if (query.isError) {
    return (
      <p role="alert" className="text-sm text-danger">
        Could not load the previews. Reload the page to try again.
      </p>
    );
  }
  const { data } = query;
  if (data.refusal !== null) {
    return <EmptyState icon={<GitPullRequest size={28} strokeWidth={ICON_STROKE} aria-hidden />} title="No previews for this project" message={data.refusal} />;
  }
  return (
    <div className="flex flex-col gap-4">
      <SettingsCard projectId={projectId} data={data} />
      {(data.enabled || data.previews.length > 0) && (
        <>
          <PreviewTable projectId={projectId} previews={data.previews} />
          <EnvCard projectId={projectId} projectKeys={data.projectEnvKeys} />
        </>
      )}
    </div>
  );
}

function SettingsCard({ projectId, data }: { projectId: number; data: ProjectPreviews }) {
  const canEdit = useIsAdmin();
  const queryClient = useQueryClient();
  const [limit, setLimit] = useState(data.limit);
  const [saving, setSaving] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(enabled: boolean) {
    if (!Number.isInteger(limit) || limit < 1 || limit > data.maxLimit) {
      setError(`Allow between 1 and ${String(data.maxLimit)} previews.`);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await putProjectPreviews(projectId, { enabled, limit });
      setAsking(false);
      await queryClient.invalidateQueries({ queryKey: ['project-previews', projectId] });
    } catch (err) {
      setError(errorMessage(err, 'Could not save. Try again.'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader
        icon={<GitPullRequest size={20} strokeWidth={ICON_STROKE} />}
        title="Previews of pull requests"
        description="Each pull request into this project's branch gets a copy at an address of its own, deployed on every push and removed when it closes. Pull requests from forks get none."
        action={
          <Toggle
            checked={data.enabled}
            disabled={!canEdit || saving}
            onChange={(next) => {
              if (!next && data.previews.length > 0) setAsking(true);
              else void save(next);
            }}
            aria-label="Previews of pull requests"
          />
        }
      />
      {asking && (
        <div className="mt-4 flex flex-wrap items-center gap-2 rounded-xl bg-surface-2 px-4 py-3">
          <p className="min-w-0 flex-1 basis-60 text-sm text-ink">Turning previews off removes the ones listed below.</p>
          <Button variant="danger" size="sm" loading={saving} onClick={() => void save(false)}>
            Turn off and remove
          </Button>
          <Button variant="outline" size="sm" onClick={() => setAsking(false)}>
            Cancel
          </Button>
        </div>
      )}
      {data.enabled && (
        <form
          noValidate
          className="mt-4 flex flex-wrap items-end gap-3"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            void save(true);
          }}
        >
          <Field label="At most, at once">
            <Input type="number" min={1} max={data.maxLimit} disabled={!canEdit} value={Number.isNaN(limit) ? '' : limit} onChange={(event) => setLimit(event.target.valueAsNumber)} className="max-w-28" />
          </Field>
          {canEdit && (
            <Button type="submit" variant="outline" loading={saving} disabled={limit === data.limit}>
              Save
            </Button>
          )}
        </form>
      )}
      {error && (
        <p role="alert" className="mt-3 text-sm text-danger">
          {error}
        </p>
      )}
      {!canEdit && <p className="mt-3 text-sm text-soft">Only an admin can change this.</p>}
    </Card>
  );
}

function PreviewTable({ projectId, previews }: { projectId: number; previews: ProjectPreview[] }) {
  if (previews.length === 0) {
    return (
      <EmptyState
        title="No open previews"
        message="Open a pull request into this project's branch, or push to one that is open, and its preview shows here. It needs the GitHub App to be allowed to read pull requests."
      />
    );
  }
  return (
    <TableCard>
      <table className="data-table">
        <thead>
          <tr>
            <th>Pull request</th>
            <th className="hidden md:table-cell">State</th>
            <th className="hidden md:table-cell">Last deployment</th>
            <th>
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {previews.map((preview) => (
            <PreviewRow key={preview.prNumber} projectId={projectId} preview={preview} />
          ))}
        </tbody>
      </table>
    </TableCard>
  );
}

function PreviewRow({ projectId, preview }: { projectId: number; preview: ProjectPreview }) {
  const queryClient = useQueryClient();
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    setRemoving(true);
    setError(null);
    try {
      await removePreview(projectId, preview.prNumber);
      await queryClient.invalidateQueries({ queryKey: ['project-previews', projectId] });
    } catch (err) {
      setError(errorMessage(err, 'Could not remove the preview. Try again.'));
    } finally {
      setRemoving(false);
    }
  }

  const state =
    preview.status === 'active' ? (
      <RuntimeStatus runtime={preview.runtime ?? undefined} />
    ) : (
      <Badge tone={preview.status === 'failed' ? 'danger' : 'neutral'}>{preview.status === 'failed' ? 'Not made' : preview.status === 'waiting' ? 'Waiting' : 'Being removed'}</Badge>
    );
  const deployment = preview.lastDeployment && preview.projectId !== null && (
    <span className="inline-flex flex-wrap items-center gap-x-2">
      <DeployStatus status={preview.lastDeployment.status} />
      <Link href={`~/projects/${String(preview.projectId)}/deployments/${String(preview.lastDeployment.id)}`} className={`${LINK} text-sm`}>
        Log
      </Link>
    </span>
  );

  return (
    <tr>
      <td>
        <a href={preview.pullRequestUrl} target="_blank" rel="noreferrer noopener" className="rounded font-medium break-words text-ink hover:text-link focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
          #{preview.prNumber} {preview.title}
        </a>
        <span className="block text-xs text-soft">
          <span className="font-mono break-all">{preview.branch}</span>, opened {formatRelativeTime(preview.createdAt)}
        </span>
        {preview.reason && <span className={`block text-xs break-words first-letter:uppercase ${preview.status === 'failed' ? 'text-danger' : 'text-soft'}`}>{preview.reason}</span>}
        {error && (
          <span role="alert" className="block text-xs text-danger">
            {error}
          </span>
        )}
        <span className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 md:hidden">
          {state}
          {deployment}
        </span>
      </td>
      <td className="hidden md:table-cell">{state}</td>
      <td className="hidden md:table-cell">{deployment}</td>
      <td>
        <div className="flex justify-end gap-2">
          {preview.url && (
            <a
              href={preview.url}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line-strong px-2.5 text-sm font-semibold text-ink hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
            >
              Open
              <ExternalLink size={14} strokeWidth={ICON_STROKE} aria-hidden />
            </a>
          )}
          <Button variant="danger" size="sm" loading={removing} disabled={preview.status === 'removing'} aria-label={`Remove the preview of #${String(preview.prNumber)}`} title="Remove" onClick={() => void remove()}>
            <Trash2 size={15} strokeWidth={ICON_STROKE} aria-hidden />
          </Button>
        </div>
      </td>
    </tr>
  );
}

function EnvCard({ projectId, projectKeys }: { projectId: number; projectKeys: string[] }) {
  const query = usePreviewEnv(projectId);
  if (query.isPending) return <Skeleton className="h-64 w-full rounded-2xl" />;
  if (query.isError) {
    return (
      <p role="alert" className="text-sm text-danger">
        Could not load the preview variables. Reload the page to try again.
      </p>
    );
  }
  return <EnvForm key={projectId} projectId={projectId} initial={query.data.envText} projectKeys={projectKeys} />;
}

function EnvForm({ projectId, initial, projectKeys }: { projectId: number; initial: string; projectKeys: string[] }) {
  const queryClient = useQueryClient();
  const draft = useEnvDraft(initial);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const text = draft.text();
  const missing = projectKeys.filter((key) => !new RegExp(`^\\s*${key}=`, 'm').test(text));

  async function save() {
    setSaving(true);
    draft.setError(null);
    try {
      await putPreviewEnv(projectId, text);
      draft.setDirty(false);
      setSaved(true);
      queryClient.setQueryData(['preview-env', projectId], { envText: text });
      await queryClient.invalidateQueries({ queryKey: ['project-previews', projectId] });
    } catch (err) {
      draft.setError(errorMessage(err, 'Could not save the variables. Try again.'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader
        icon={<KeyRound size={20} strokeWidth={ICON_STROKE} />}
        title="Preview variables"
        description="All that previews are given. Anyone who can push a branch can read these, so use test accounts and a test database, never the live ones."
      />
      <div className="mt-4 flex flex-col gap-4">
        <EnvDraftEditor draft={draft} />
        <p className="text-sm text-soft">
          <Chip>{'{{PREVIEW_URL}}'}</Chip> in a value becomes the address of each preview.
        </p>
        {missing.length > 0 && (
          <div className="rounded-xl bg-surface-2 px-4 py-3">
            <p className="text-sm text-soft">The project has these and previews do not:</p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {missing.map((key) => (
                <Chip key={key}>{key}</Chip>
              ))}
            </div>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="outline" loading={saving} disabled={!draft.dirty} onClick={() => void save()}>
            Save variables
          </Button>
          {draft.error ? (
            <span role="alert" className="text-sm text-danger">
              {draft.error}
            </span>
          ) : (
            saved && !draft.dirty && <span className="text-sm text-soft">Saved. Previews get them on their next deployment.</span>
          )}
        </div>
      </div>
    </Card>
  );
}
