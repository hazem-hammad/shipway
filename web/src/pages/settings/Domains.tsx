/**
 * Settings > Domains: the base domains projects can be under. The main one is set in General; others
 * are added here, each with its own wildcard certificate, and optionally its own Cloudflare token.
 */
import { type FormEvent, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Globe, Plus } from 'lucide-react';
import { addBaseDomain, removeBaseDomain, retryBaseDomain, setDefaultBaseDomain, type BaseDomain, type BaseDomains } from '../../api';
import { useBaseDomains, useIsAdmin } from '../../hooks';
import { certNote, DomainStatusBadge } from '../../components/DomainStatus';
import { Badge, Button, Card, CardHeader, Field, ICON_STROKE, Input, ReadOnlyNotice, Skeleton } from '../../components/ui';
import { errorMessage } from '../project/form';

export default function DomainsSection() {
  const query = useBaseDomains();
  const canEdit = useIsAdmin();

  return (
    <div className="flex flex-col gap-5">
      <Card>
        <CardHeader
          icon={<Globe size={20} strokeWidth={ICON_STROKE} />}
          title="Domains"
          description="Projects get an address under one of these. A project can also have domains of its own, on its Domains tab."
        />
        <div className="mt-4">
          {query.isPending ? (
            <div className="flex flex-col gap-4">
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
            </div>
          ) : query.isError || !query.data ? (
            <p role="alert" className="text-sm text-danger">
              Could not load the domains. Reload the page to try again.
            </p>
          ) : (
            <DomainList data={query.data} canEdit={canEdit} />
          )}
        </div>
      </Card>
      {canEdit ? <AddCard /> : <ReadOnlyNotice can="add or change domains" />}
    </div>
  );
}

function DomainList({ data, canEdit }: { data: BaseDomains; canEdit: boolean }) {
  if (data.main === null) return <p className="text-sm text-soft">Set the main domain in Settings &gt; General first.</p>;
  const note = certNote(data.main.certExpiresAt);
  return (
    <div className="divide-y divide-line">
      <div className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1.5 py-3">
        <NameAndUse name={data.main.name} projects={data.main.projects} note={note} />
        <Badge>Main</Badge>
        {data.defaultId === null ? <Badge>New projects</Badge> : canEdit && <MakeDefault id={null} name={data.main.name} />}
      </div>
      {data.others.map((domain) => (
        <DomainRow key={domain.id} domain={domain} isDefault={data.defaultId === domain.id} canEdit={canEdit} />
      ))}
    </div>
  );
}

function NameAndUse({ name, projects, note }: { name: string; projects: number; note: string | null }) {
  return (
    <div className="min-w-0 flex-1 basis-48">
      <div className="font-mono text-sm font-medium break-all text-ink">{name}</div>
      <div className="text-xs text-soft">{projects === 0 ? 'No projects yet' : `${String(projects)} project${projects === 1 ? '' : 's'}`}</div>
      {note && <div className="mt-1 text-xs text-danger">{note}</div>}
    </div>
  );
}

const LINK_BUTTON =
  'rounded px-1 text-sm font-medium transition-colors duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-45';

function MakeDefault({ id, name }: { id: number | null; name: string }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      disabled={busy}
      aria-label={`Use ${name} for new projects`}
      className={`${LINK_BUTTON} text-soft hover:bg-surface-2 hover:text-ink`}
      onClick={() => {
        setBusy(true);
        void setDefaultBaseDomain(id)
          .then(() => queryClient.invalidateQueries({ queryKey: ['domains'] }))
          .finally(() => setBusy(false));
      }}
    >
      Use for new projects
    </button>
  );
}

function DomainRow({ domain, isDefault, canEdit }: { domain: BaseDomain; isDefault: boolean; canEdit: boolean }) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(action: () => Promise<unknown>, fallback: string) {
    setBusy(true);
    setError(null);
    try {
      await action();
      setToken('');
      setConfirming(false);
      await queryClient.invalidateQueries({ queryKey: ['domains'] });
    } catch (err) {
      setError(errorMessage(err, fallback));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="py-1">
      <div className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1.5 py-2">
        <NameAndUse name={domain.name} projects={domain.projects} note={certNote(domain.certExpiresAt)} />
        <DomainStatusBadge status={domain.status} />
        {isDefault ? <Badge>New projects</Badge> : canEdit && domain.status === 'active' && <MakeDefault id={domain.id} name={domain.name} />}
        {canEdit && domain.status !== 'pending' && domain.projects === 0 && (
          <button
            type="button"
            aria-label={`Remove ${domain.name}`}
            className={`${LINK_BUTTON} text-danger hover:bg-danger/10`}
            onClick={() => setConfirming((open) => !open)}
          >
            Remove
          </button>
        )}
      </div>

      {domain.status === 'pending' && <p className="mb-3 text-[13px] text-soft">Getting a certificate. This takes about a minute.</p>}

      {domain.status === 'failed' && (
        <form
          className="mb-3 flex flex-col gap-3 rounded-xl bg-surface-2 px-4 py-3"
          onSubmit={(event) => {
            event.preventDefault();
            void run(() => retryBaseDomain(domain.id, token.trim() || undefined), 'Could not retry. Try again.');
          }}
        >
          <p role="alert" className="text-sm break-words text-danger">
            {domain.error ?? 'The certificate could not be made.'}
          </p>
          {canEdit && (
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-0 flex-1 basis-56">
                <Field label="Another Cloudflare token (optional)">
                  <Input mono type="password" autoComplete="off" value={token} onChange={(event) => setToken(event.target.value)} />
                </Field>
              </div>
              <Button type="submit" variant="secondary" loading={busy}>
                Retry
              </Button>
            </div>
          )}
        </form>
      )}

      {error && (
        <p role="alert" className="mb-3 text-sm text-danger">
          {error}
        </p>
      )}

      {confirming && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-surface-2 px-4 py-3">
          <p className="text-sm text-ink">Remove this domain and its certificate? Nothing changes at Cloudflare.</p>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button variant="danger" size="sm" loading={busy} onClick={() => void run(() => removeBaseDomain(domain.id), 'Could not remove the domain. Try again.')}>
              Remove
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function AddCard() {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [token, setToken] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await addBaseDomain({ name: name.trim(), ...(token.trim() === '' ? {} : { token: token.trim() }) });
      setName('');
      setToken('');
      await queryClient.invalidateQueries({ queryKey: ['domains'] });
    } catch (err) {
      setError(errorMessage(err, 'Could not add the domain. Try again.'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader
        icon={<Plus size={20} strokeWidth={ICON_STROKE} />}
        title="Add a domain"
        description="It must be on Cloudflare. Shipway gets one certificate for it and everything under it."
      />
      <form onSubmit={(event) => void handleSubmit(event)} className="mt-5 flex max-w-[560px] flex-col gap-4" noValidate>
        <Field label="Domain" hint="Projects will be at <name>.<this domain>.">
          <Input mono required placeholder="example.com" value={name} onChange={(event) => setName(event.target.value)} />
        </Field>
        <Field label="Cloudflare token" hint="Only when the domain is in another Cloudflare account. It needs Zone:Read and DNS:Edit.">
          <Input mono type="password" autoComplete="off" value={token} onChange={(event) => setToken(event.target.value)} />
        </Field>
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        <div>
          <Button type="submit" loading={saving} disabled={name.trim() === ''}>
            Add domain
          </Button>
        </div>
      </form>
    </Card>
  );
}
