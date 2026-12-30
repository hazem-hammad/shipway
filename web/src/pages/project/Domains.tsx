/**
 * Domains: every address the project answers on. Its built-in one is under a base domain; the
 * others are its own, each with a DNS record and a certificate that Shipway sets up.
 */
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Plus } from 'lucide-react';
import {
  addProjectDomain,
  cancelPendingMove,
  changeBuiltInDomain,
  changeProjectDomain,
  removeProjectDomain,
  retryPendingMove,
  retryProjectDomain,
  updateProjectSubdomain,
  type DomainMode,
  type PendingMove,
  type Project,
  type ProjectDomain,
  type ProjectDomains,
  type SubdomainUpdateResponse,
} from '../../api';
import { useBaseDomains, useIsAdmin, useProject, useProjectDomains } from '../../hooks';
import { certNote, DomainStatusBadge } from '../../components/DomainStatus';
import { Badge, Button, Card, CardHeader, Checkbox, Chip, CopyRow, Field, ICON_STROKE, Input, ReadOnlyNotice, Select, Skeleton } from '../../components/ui';
import { addressProblem, projectHost, splitAddress } from '../../../../server/src/lib/domain.js';
import { errorMessage, provisionErrorOf, type ProvisionError } from './form';

/** Every query that shows a project's address, for after one has changed. */
export function refreshDomains(queryClient: QueryClient, projectId: number): void {
  for (const queryKey of [['project', projectId], ['project-domains', projectId], ['projects'], ['domains'], ['project-env', projectId]]) {
    void queryClient.invalidateQueries({ queryKey });
  }
}

export default function DomainsTab({ projectId }: { projectId: number }) {
  const projectQuery = useProject(projectId);
  const domainsQuery = useProjectDomains(projectId);
  const canEdit = useIsAdmin();
  const queryClient = useQueryClient();

  if (projectQuery.isPending || domainsQuery.isPending) {
    return (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-52 w-full rounded-2xl" />
        <Skeleton className="h-52 w-full rounded-2xl" />
      </div>
    );
  }
  if (!projectQuery.data || !domainsQuery.data) {
    return (
      <p role="alert" className="text-sm text-danger">
        Could not load the domains. Reload the page to try again.
      </p>
    );
  }

  const project = projectQuery.data;
  const refresh = () => refreshDomains(queryClient, project.id);

  return (
    <div className="flex flex-col gap-4">
      {canEdit && (
        <Card>
          <AddDomainForm projectId={project.id} onAdded={refresh} />
        </Card>
      )}
      <AddressesCard project={project} data={domainsQuery.data} onChanged={refresh} />
      <BuiltInCard key={`built-in-${String(project.id)}`} project={project} host={domainsQuery.data.builtIn.host} pending={domainsQuery.data.builtIn.pending} onSaved={refresh} />
    </div>
  );
}

const LINK_BUTTON =
  'rounded px-1 text-sm font-medium transition-colors duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-45';

function AddressesCard({ project, data, onChanged }: { project: Project; data: ProjectDomains; onChanged: () => void }) {
  const canEdit = useIsAdmin();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function run(action: () => Promise<{ envRewritten?: boolean }>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await action();
      if (result.envRewritten) setNotice('The environment variables now use the new main address.');
      onChanged();
    } catch (err) {
      setError(errorMessage(err, 'Could not change the domains. Try again.'));
    } finally {
      setBusy(false);
    }
  }

  const builtInIsMain = data.main === data.builtIn.host;

  return (
    <Card>
      <CardHeader
        title="Addresses"
        description="Where this project can be opened. The main one is used for links and in the environment variables."
      />

      <div className="mt-4 divide-y divide-line">
        {data.builtIn.host && (
          <AddressRow
            host={data.builtIn.host}
            note="Built-in address"
            badges={builtInIsMain ? <Badge tone="accent">Main</Badge> : data.builtIn.mode === 'redirect' && <Badge>Redirects to main</Badge>}
            actions={
              canEdit &&
              !builtInIsMain && (
                <>
                  <RowButton disabled={busy} label={`Make ${data.builtIn.host} the main address`} onClick={() => void run(() => changeBuiltInDomain(project.id, { main: true }))}>
                    Make main
                  </RowButton>
                  <ModeButton host={data.builtIn.host} mode={data.builtIn.mode} disabled={busy} onChange={(mode) => void run(() => changeBuiltInDomain(project.id, { mode }))} />
                </>
              )
            }
          />
        )}
        {data.domains.map((domain) => (
          <DomainRow key={domain.id} projectId={project.id} domain={domain} serverIp={data.serverIp} canEdit={canEdit} busy={busy} run={run} />
        ))}
      </div>

      {notice && (
        <p role="status" className="mt-3 text-sm text-soft">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 text-sm text-danger">
          {error}
        </p>
      )}

      {!canEdit && (
        <div className="mt-4">
          <ReadOnlyNotice can="add or change domains" />
        </div>
      )}
    </Card>
  );
}

function RowButton({ label, disabled, danger = false, onClick, children }: { label: string; disabled: boolean; danger?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={`${LINK_BUTTON} ${danger ? 'text-danger hover:bg-danger-tint' : 'text-soft hover:bg-surface-2 hover:text-ink'}`}
    >
      {children}
    </button>
  );
}

function ModeButton({ host, mode, disabled, onChange }: { host: string; mode: DomainMode; disabled: boolean; onChange: (mode: DomainMode) => void }) {
  return mode === 'serve' ? (
    <RowButton disabled={disabled} label={`Redirect ${host} to the main address`} onClick={() => onChange('redirect')}>
      Redirect to main
    </RowButton>
  ) : (
    <RowButton disabled={disabled} label={`Open the site on ${host}`} onClick={() => onChange('serve')}>
      Stop redirecting
    </RowButton>
  );
}

function AddressRow({ host, note, badges, actions }: { host: string; note?: string; badges?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1.5 py-2">
      <div className="min-w-0 flex-1 basis-56">
        <a
          href={`https://${host}`}
          target="_blank"
          rel="noreferrer noopener"
          className="inline-flex max-w-full items-center gap-1.5 rounded font-mono text-sm font-medium break-all text-ink hover:text-link focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        >
          {host}
          <ExternalLink size={12} strokeWidth={ICON_STROKE} aria-hidden className="shrink-0 text-icon" />
        </a>
        {note && <div className="text-xs text-soft">{note}</div>}
      </div>
      {badges}
      {actions}
    </div>
  );
}

function DomainRow({
  projectId,
  domain,
  serverIp,
  canEdit,
  busy,
  run,
}: {
  projectId: number;
  domain: ProjectDomain;
  serverIp: string | null;
  canEdit: boolean;
  busy: boolean;
  run: (action: () => Promise<{ envRewritten?: boolean }>) => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const active = domain.status === 'active';
  const warning = certNote(domain.certExpiresAt);

  return (
    <div className="py-1">
      <AddressRow
        host={domain.host}
        badges={
          <>
            {!active && <DomainStatusBadge status={domain.status} />}
            {domain.isMain ? <Badge tone="accent">Main</Badge> : domain.mode === 'redirect' && <Badge>Redirects to main</Badge>}
          </>
        }
        actions={
          canEdit &&
          domain.status !== 'pending' && (
            <>
              {active && !domain.isMain && (
                <>
                  <RowButton disabled={busy} label={`Make ${domain.host} the main address`} onClick={() => void run(() => changeProjectDomain(projectId, domain.id, { main: true }))}>
                    Make main
                  </RowButton>
                  <ModeButton host={domain.host} mode={domain.mode} disabled={busy} onChange={(mode) => void run(() => changeProjectDomain(projectId, domain.id, { mode }))} />
                </>
              )}
              <RowButton danger disabled={busy} label={`Remove ${domain.host}`} onClick={() => setConfirming((open) => !open)}>
                Remove
              </RowButton>
            </>
          )
        }
      />

      {warning && <p className="mb-3 text-sm text-danger">{warning}</p>}
      {domain.status === 'pending' && <p className="mb-3 text-sm text-soft">Setting up the DNS record and the certificate. This can take a minute or two.</p>}

      {domain.status === 'failed' && (
        <div className="mb-3 flex flex-col gap-3 rounded-xl bg-surface-2 px-4 py-3">
          <p role="alert" className="text-sm break-words text-danger">
            {domain.error ?? 'This domain could not be set up.'}
          </p>
          {domain.dnsRecord === 'manual' && serverIp && <CopyRow label={`Value of the A record for ${domain.host}`} value={serverIp} />}
          {canEdit && (
            <div>
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => void run(() => retryProjectDomain(projectId, domain.id))}>
                Retry
              </Button>
            </div>
          )}
        </div>
      )}

      {confirming && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-surface-2 px-4 py-3">
          <p className="min-w-0 flex-1 text-sm text-ink">
            Remove {domain.host}? Links to it stop working.
            {domain.isMain && ' The built-in address becomes the main one again.'}
          </p>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button variant="danger" size="sm" loading={busy} onClick={() => void run(() => removeProjectDomain(projectId, domain.id)).then(() => setConfirming(false))}>
              Remove
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** `www.` for a bare domain, the bare domain for a `www.` one: people type both. */
function pairedHost(host: string): string | null {
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host)) return null;
  if (host.startsWith('www.')) return host.slice(4);
  return host.split('.').length <= 3 ? `www.${host}` : null;
}

/** Also opened from the project's Overview. */
export function AddDomainForm({
  projectId,
  autoFocus = false,
  onAdded,
  onCancel,
}: {
  projectId: number;
  autoFocus?: boolean;
  /** `false` when it failed part of the way. */
  onAdded: (added: boolean) => void;
  onCancel?: () => void;
}) {
  const [host, setHost] = useState('');
  const [withPair, setWithPair] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const clean = host.trim().toLowerCase();
  const pair = pairedHost(clean);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await addProjectDomain(projectId, { host: clean, mode: 'serve' });
      setHost('');
      if (withPair && pair) await addProjectDomain(projectId, { host: pair, mode: 'redirect' });
      setWithPair(false);
      onAdded(true);
    } catch (err) {
      setError(errorMessage(err, 'Could not add the domain. Try again.'));
      // The first of the two may have been added.
      onAdded(false);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="flex max-w-[560px] flex-col gap-4" noValidate>
      <Field label="Add a domain" hint="Any domain or subdomain. Shipway makes its DNS record when it is on your Cloudflare, or tells you what to add.">
        <Input mono required autoFocus={autoFocus} placeholder="www.example.com" value={host} onChange={(event) => setHost(event.target.value)} />
      </Field>
      {pair && <Checkbox checked={withPair} onChange={setWithPair} label={<span className="text-sm">Also add {pair}, redirecting to the main address</span>} />}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2">
        <Button type="submit" loading={saving} disabled={clean === ''}>
          <Plus size={16} strokeWidth={ICON_STROKE} aria-hidden />
          Add domain
        </Button>
        {onCancel && (
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// The built-in address, and moving it.
// ---------------------------------------------------------------------------

/**
 * Changes where the project answers: its DNS `A` record, its nginx `server_name`, and the domain
 * wherever it appears in the project's env all move together (`PATCH /api/projects/:id/subdomain`).
 *
 * Its own card rather than a field in General for two reasons. It is admin-only where General is
 * not, and it is the one setting here whose save breaks every existing link to the site — so what
 * is about to happen is spelled out before the button, and what DID happen is reported after it
 * instead of the card silently going clean. The project's slug is deliberately NOT what changes:
 * it stays the internal name of the app directory, the units and the logs.
 */
function BuiltInCard({
  project,
  host,
  pending,
  onSaved,
}: {
  project: Project;
  host: string | null;
  pending: PendingMove | null;
  onSaved: () => void;
}) {
  const basesQuery = useBaseDomains();
  const main = basesQuery.data?.main?.name ?? null;
  const others = (basesQuery.data?.others ?? []).filter((base) => base.status === 'active' || base.id === project.baseDomainId);
  const currentBase = project.builtInDomain?.replace(/^[^.]+\./, '') ?? null;
  /** What was typed, until it is saved. */
  const [draft, setDraft] = useState<{ subdomain: string; baseId: number | null } | null>(null);
  const baseId = draft ? draft.baseId : project.baseDomainId;
  const baseDomain = baseId === project.baseDomainId ? currentBase : baseId === null ? main : (others.find((base) => base.id === baseId)?.name ?? null);
  const canEdit = useIsAdmin();

  const current = projectHost(project);
  const subdomain = draft?.subdomain ?? current;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [provisionError, setProvisionError] = useState<ProvisionError | null>(null);
  const [result, setResult] = useState<SubdomainUpdateResponse | null>(null);

  const trimmed = subdomain.trim();
  const changed = trimmed !== current || baseId !== project.baseDomainId;
  const problem = trimmed === '' ? null : addressProblem(trimmed);
  const valid = trimmed !== '' && problem === null;
  // `klk.staging` needs a certificate of its own kind, for everything under `staging`.
  const parent = valid && baseDomain ? splitAddress(trimmed).parent : null;
  const parentHost = parent === null ? null : `${parent}.${baseDomain ?? ''}`;
  const needsCertificate = parentHost !== null && parentHost !== main && !others.some((base) => base.name === parentHost && base.status === 'active');

  // A move that waits for its certificate happens on the server: notice when it has.
  const waitedFor = useRef<string | null>(null);
  const [arrived, setArrived] = useState<string | null>(null);
  useEffect(() => {
    if (pending) {
      waitedFor.current = pending.host;
      setArrived(null);
    } else if (waitedFor.current !== null) {
      if (host === waitedFor.current) setArrived(host);
      waitedFor.current = null;
      onSaved();
    }
  }, [pending, host, onSaved]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    setProvisionError(null);
    setResult(null);
    setArrived(null);
    try {
      // `null` when it is being moved back to the slug — the server stores the default rather than a
      // redundant copy of the slug, and sends back the row it settled on either way.
      const response = await updateProjectSubdomain(project.id, trimmed === project.slug ? null : trimmed, baseId);
      setResult(response.move ? response : null);
      setDraft(null);
      onSaved();
    } catch (err) {
      const provision = provisionErrorOf(err);
      if (provision) setProvisionError(provision);
      else setError(errorMessage(err, 'Could not move the project. Try again.'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader
        title="Built-in address"
        description="Every project has one. Changing it moves the DNS record and the nginx config."
      />

      <form onSubmit={(event) => void handleSubmit(event)} className="mt-5 flex max-w-[560px] flex-col gap-4" noValidate>
        <Field
          label="Subdomain"
          hint={baseDomain ? (valid ? `${trimmed}.${baseDomain}` : `<subdomain>.${baseDomain}`) : 'Set a base domain in Settings > General first.'}
          error={problem ?? undefined}
        >
          <Input mono required disabled={!canEdit} value={subdomain} onChange={(event) => setDraft({ subdomain: event.target.value, baseId })} />
        </Field>
        {others.length > 0 && main !== null && (
          <Field label="Domain">
            <Select mono disabled={!canEdit} value={String(baseId ?? '')} onChange={(event) => setDraft({ subdomain, baseId: event.target.value === '' ? null : Number(event.target.value) })}>
              <option value="">{main}</option>
              {others.map((base) => (
                <option key={base.id} value={base.id}>
                  {base.name}
                </option>
              ))}
            </Select>
          </Field>
        )}

        {changed && valid && (
          <div className="rounded-xl bg-surface-2 px-4 py-3 text-sm text-soft">
            <p className="text-ink">Saving will:</p>
            <ul className="mt-2 flex flex-col gap-1.5">
              {needsCertificate && (
                <li className="flex gap-2">
                  <span aria-hidden>&bull;</span>
                  <span>
                    Get a certificate for <Chip>{`*.${parentHost}`}</Chip> first, about a minute. The project stays at its old address until it is there. Later addresses under{' '}
                    {parentHost} share it.
                  </span>
                </li>
              )}
              <li className="flex gap-2">
                <span aria-hidden>&bull;</span>
                <span>
                  Point {baseDomain ? <Chip>{`${trimmed}.${baseDomain}`}</Chip> : <span className="text-ink">the new subdomain</span>} at this server and
                  remove the record for {project.builtInDomain ? <Chip>{project.builtInDomain}</Chip> : <span className="text-ink">the old one</span>}
                </span>
              </li>
              <li className="flex gap-2">
                <span aria-hidden>&bull;</span>
                <span>Rewrite the old domain wherever it appears in this project&rsquo;s environment variables, and restart what is running</span>
              </li>
              <li className="flex gap-2">
                <span aria-hidden>&bull;</span>
                <span>
                  Break every existing link to the old address. The project&rsquo;s name on this server &mdash; <Chip>{project.slug}</Chip> &mdash; does
                  not change.
                </span>
              </li>
            </ul>
          </div>
        )}

        {result && <MoveSummary result={result} />}
        {pending && <PendingMoveNotice key={pending.host} project={project} pending={pending} onChanged={onSaved} />}
        {arrived && !pending && (
          <p role="status" className="flex flex-wrap items-center gap-2 rounded-xl bg-surface-2 px-4 py-3 text-sm text-soft">
            <Badge tone="ok">Moved</Badge>
            <span>
              Now serving <Chip>{arrived}</Chip>. DNS can take a few minutes to propagate.
            </span>
          </p>
        )}

        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        {provisionError && (
          <div className="rounded-xl bg-surface-2 px-4 py-3">
            <p className="text-sm font-medium text-danger">Move failed at {provisionError.step}</p>
            <p className="mt-1 text-sm text-soft">{provisionError.detail}</p>
            <p className="mt-1 text-sm text-soft">The project is still at its old address &mdash; nothing was changed.</p>
          </div>
        )}

        {canEdit ? (
          <div>
            <Button type="submit" loading={saving} disabled={!changed || !valid || saving}>
              Move project
            </Button>
          </div>
        ) : (
          <ReadOnlyNotice can="change a project's address" />
        )}
      </form>
    </Card>
  );
}

/** A move that waits for its certificate: what is happening, or why it stopped. */
function PendingMoveNotice({ project, pending, onChanged }: { project: Project; pending: PendingMove; onChanged: () => void }) {
  const canEdit = useIsAdmin();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const failed = pending.status === 'failed';

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await action();
      onChanged();
    } catch (err) {
      setError(errorMessage(err, 'That did not work. Try again.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-3 rounded-xl bg-surface-2 px-4 py-3 text-sm text-soft">
      <div role="status" className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {failed ? <Badge tone="danger">Not moved</Badge> : <Badge>Setting up</Badge>}
          <Chip>{pending.host}</Chip>
        </div>
        {failed ? (
          <p className="break-words text-danger">{pending.error}</p>
        ) : (
          <p>
            {pending.status === 'certificate' ? 'Getting its certificate. This takes about a minute, and the project then moves by itself.' : 'The certificate is ready. Moving the project now.'}
          </p>
        )}
        {project.builtInDomain && (
          <p>
            The project is still at <Chip>{project.builtInDomain}</Chip>.
          </p>
        )}
      </div>
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
      {canEdit && pending.status !== 'moving' && (
        <div className="flex items-center gap-2">
          {failed && (
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => void run(() => retryPendingMove(project.id))}>
              Retry
            </Button>
          )}
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(() => cancelPendingMove(project.id))}>
            Cancel the move
          </Button>
        </div>
      )}
    </div>
  );
}

/** What the move actually did on the host — reported rather than assumed, because two parts of it
 *  are conditional: DNS is skipped entirely when Cloudflare isn't configured, and the env rewrite
 *  only happens when the old domain was in there. */
function MoveSummary({ result }: { result: SubdomainUpdateResponse }) {
  const { move } = result;
  return (
    <div className="flex flex-col gap-2 rounded-xl bg-surface-2 px-4 py-3 text-sm text-soft">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="ok">Moved</Badge>
        <span>
          Now serving <Chip>{move.domain}</Chip>
        </span>
      </div>
      <ul className="flex flex-col gap-1.5">
        <li className="flex gap-2">
          <span aria-hidden>&bull;</span>
          <span>
            {!move.dnsAttempted
              ? 'DNS was skipped — no Cloudflare credentials are configured, so point the record at this server yourself.'
              : move.created
                ? `DNS record created${move.oldRecordRemoved ? `, and the one for ${move.previousDomain} removed` : ''}.`
                : `A DNS record for ${move.domain} already existed${move.oldRecordRemoved ? `, and the one for ${move.previousDomain} was removed` : ''}.`}
          </span>
        </li>
        <li className="flex gap-2">
          <span aria-hidden>&bull;</span>
          <span>
            {result.envRewritten
              ? result.envApplied
                ? 'The domain was updated in the environment variables and pushed to the running release.'
                : 'The domain was updated in the environment variables; it reaches the app on the next deploy.'
              : 'The old domain did not appear in the environment variables, so nothing there changed.'}
          </span>
        </li>
      </ul>
      {move.staleRecordWarning && (
        <p role="alert" className="text-danger">
          {move.staleRecordWarning}
        </p>
      )}
      <p>DNS can take a few minutes to propagate.</p>
    </div>
  );
}
