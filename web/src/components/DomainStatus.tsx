/** The state of a domain's certificate, in the same words on every page that lists domains. */
import type { DomainState } from '../api';
import { Badge } from './ui';

const DAY_MS = 86_400_000;

export function DomainStatusBadge({ status }: { status: DomainState }) {
  if (status === 'active') return <Badge tone="ok">Working</Badge>;
  return status === 'pending' ? <Badge>Setting up</Badge> : <Badge tone="danger">Needs attention</Badge>;
}

/** Certificates renew by themselves a month before they end, so a close end means renewing fails. */
export function certNote(expiresAt: number | null): string | null {
  if (expiresAt === null) return null;
  const days = Math.floor((expiresAt - Date.now()) / DAY_MS);
  if (days < 0) return 'The certificate has expired. Check certbot on the server.';
  if (days < 21) return `The certificate ends in ${String(days)} day${days === 1 ? '' : 's'} and has not renewed. Check certbot on the server.`;
  return null;
}
