/**
 * Settings > API tokens (server/src/routes/tokens.ts): each person's own tokens for letting another
 * tool deploy or read deployments as them. The token itself is shown once, right after it is made;
 * a lost one is replaced, not looked up.
 */
import { type FormEvent, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Copy, KeyRound, Plus } from 'lucide-react';
import { ApiError, createApiToken, revokeApiToken, type ApiToken, type CreatedApiToken, type TokenScope } from '../../api';
import { useApiTokens } from '../../hooks';
import { Badge, Button, Card, CardHeader, Field, ICON_STROKE, Input, Select, Skeleton } from '../../components/ui';
import { formatRelativeTime } from '../../lib/format';

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

export default function TokensSection() {
  const tokensQuery = useApiTokens();
  const tokens = tokensQuery.data ?? [];

  return (
    <div className="flex flex-col gap-4">
      <CreateCard />
      <Card>
        <CardHeader icon={<KeyRound size={20} strokeWidth={ICON_STROKE} />} title="Your tokens" description="Only you can see and revoke these." />
        <div className="mt-4">
          {tokensQuery.isPending ? (
            <div className="flex flex-col gap-4">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : tokensQuery.isError ? (
            <p role="alert" className="text-sm text-danger">
              Could not load your tokens. Reload the page to try again.
            </p>
          ) : tokens.length === 0 ? (
            <p className="text-sm text-soft">You have no tokens yet. Create one above to connect a tool.</p>
          ) : (
            <div className="divide-y divide-line">
              {tokens.map((token) => (
                <TokenRow key={token.id} token={token} />
              ))}
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}

function CreateCard() {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [scope, setScope] = useState<TokenScope>('deploy');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedApiToken | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      setCreated(await createApiToken({ name: name.trim(), scope }));
      setName('');
      await queryClient.invalidateQueries({ queryKey: ['api-tokens'] });
    } catch (err) {
      setError(errorMessage(err, 'Could not create the token. Try again.'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Card>
      <CardHeader
        icon={<Plus size={20} strokeWidth={ICON_STROKE} />}
        title="New API token"
        description="Lets another tool deploy your projects without your password."
      />
      <div className="mt-5 max-w-[560px]">
        {created ? (
          <div>
            <p className="text-sm text-ink">
              Copy the token for <span className="font-medium">{created.name}</span> now. You will not see it again.
            </p>
            <div className="mt-2">
              <CopyRow value={created.token} />
            </div>
            <div className="mt-4">
              <Button variant="outline" onClick={() => setCreated(null)}>
                Done
              </Button>
            </div>
          </div>
        ) : (
          <form onSubmit={(event) => void handleSubmit(event)} className="flex flex-col gap-4" noValidate>
            <Field label="Name" hint="The tool that will use it, so you know which one to revoke.">
              <Input required maxLength={60} value={name} onChange={(event) => setName(event.target.value)} />
            </Field>
            <Field
              label="Access"
              hint={
                scope === 'deploy'
                  ? 'Deploys, rolls back and cancels, and reads projects, deployments and logs.'
                  : 'Reads projects, deployments and logs. Changes nothing.'
              }
            >
              <Select value={scope} onChange={(event) => setScope(event.target.value as TokenScope)}>
                <option value="deploy">Deploy</option>
                <option value="read">Read only</option>
              </Select>
            </Field>
            {error && (
              <p role="alert" className="text-sm text-danger">
                {error}
              </p>
            )}
            <div>
              <Button type="submit" loading={submitting} disabled={name.trim() === ''}>
                Create token
              </Button>
            </div>
          </form>
        )}
      </div>
    </Card>
  );
}

function CopyRow({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard API unavailable or denied: the token is still visible to copy by hand.
    }
  }

  return (
    <div className="flex items-center justify-between gap-3 rounded-xl bg-surface-2 px-4 py-3">
      <span className="min-w-0 font-mono text-sm break-all text-ink">{value}</span>
      <button
        type="button"
        onClick={() => void handleCopy()}
        className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-soft transition-colors duration-150 ease-out hover:bg-surface-3 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
      >
        {copied ? <Check size={14} strokeWidth={ICON_STROKE} aria-hidden /> : <Copy size={14} strokeWidth={ICON_STROKE} aria-hidden />}
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

function TokenRow({ token }: { token: ApiToken }) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleRevoke() {
    setError(null);
    setRevoking(true);
    try {
      await revokeApiToken(token.id);
      await queryClient.invalidateQueries({ queryKey: ['api-tokens'] });
    } catch (err) {
      setError(errorMessage(err, 'Could not revoke the token. Try again.'));
      setRevoking(false);
    }
  }

  return (
    <div className="flex flex-col py-1">
      <div className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1.5 py-2">
        <div className="min-w-0 flex-1 basis-40">
          <div className="text-sm font-medium break-words text-ink">{token.name}</div>
          <div className="text-xs text-soft">
            Ends in <span className="font-mono">{token.hint}</span>, {token.lastUsedAt === null ? 'never used' : `used ${formatRelativeTime(token.lastUsedAt)}`}
          </div>
        </div>
        <Badge>{token.scope === 'deploy' ? 'Deploy' : 'Read only'}</Badge>
        <button
          type="button"
          aria-label={`Revoke ${token.name}`}
          onClick={() => setConfirming((open) => !open)}
          className="rounded px-1 text-sm font-medium text-danger transition-colors duration-150 ease-out hover:bg-danger-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        >
          Revoke
        </button>
      </div>

      {error && (
        <p role="alert" className="mb-2 text-sm text-danger">
          {error}
        </p>
      )}

      {confirming && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-surface-2 px-4 py-3">
          <p className="text-sm text-ink">Revoke this token? The tool using it stops working at once.</p>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => setConfirming(false)} disabled={revoking}>
              Cancel
            </Button>
            <Button variant="danger" size="sm" loading={revoking} onClick={() => void handleRevoke()}>
              Confirm
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
