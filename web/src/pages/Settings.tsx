/**
 * Settings (route `/settings/:section?`): the list of sections beside the open one. Without a
 * `:section` it is General, with no redirect.
 */
import { Link, useParams } from 'wouter';
import { Cloud, GitBranch, Globe, KeyRound, Mail, Server, Settings as SettingsIcon, Users } from 'lucide-react';
import { EmptyState, ICON_STROKE, PageHeader } from '../components/ui';
import GeneralSection from './settings/General';
import DomainsSection from './settings/Domains';
import GithubSection from './settings/GitHub';
import CloudflareSection from './settings/Cloudflare';
import MailSection from './settings/Mail';
import TokensSection from './settings/Tokens';
import TeamSection from './settings/Team';
import InstanceSection from './settings/Instance';

interface SectionDef {
  key: string;
  href: string;
  label: string;
  icon: typeof SettingsIcon;
}

const SECTIONS: SectionDef[] = [
  { key: 'general', href: '/settings/general', label: 'General', icon: SettingsIcon },
  { key: 'domains', href: '/settings/domains', label: 'Domains', icon: Globe },
  { key: 'github', href: '/settings/github', label: 'GitHub', icon: GitBranch },
  { key: 'cloudflare', href: '/settings/cloudflare', label: 'Cloudflare', icon: Cloud },
  { key: 'mail', href: '/settings/mail', label: 'Mail', icon: Mail },
  { key: 'team', href: '/settings/team', label: 'Team', icon: Users },
  { key: 'tokens', href: '/settings/tokens', label: 'API tokens', icon: KeyRound },
  { key: 'instance', href: '/settings/instance', label: 'Instance', icon: Server },
];

export default function SettingsPage() {
  const { section } = useParams<{ section?: string }>();
  const active = section ?? 'general';

  return (
    <div>
      <PageHeader title="Settings" subtitle="The server, its connections and the people who use it" />

      <div className="grid grid-cols-1 items-start gap-4 min-[1000px]:grid-cols-[200px_minmax(0,1fr)] min-[1000px]:gap-6">
        <nav
          aria-label="Settings sections"
          className="flex flex-wrap gap-1 min-[1000px]:sticky min-[1000px]:top-6 min-[1000px]:flex-col min-[1000px]:flex-nowrap min-[1000px]:gap-0.5"
        >
          {SECTIONS.map((item) => {
            const isActive = item.key === active;
            const Icon = item.icon;
            return (
              <Link
                key={item.key}
                href={item.href}
                aria-current={isActive ? 'page' : undefined}
                className={`flex h-9 shrink-0 items-center gap-2.5 rounded-lg px-2.5 text-base font-medium whitespace-nowrap transition-colors duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus ${
                  isActive ? 'bg-accent-soft text-accent-text' : 'text-soft hover:bg-surface-3 hover:text-ink'
                }`}
              >
                <Icon size={17} strokeWidth={ICON_STROKE} aria-hidden />
                {item.label}
              </Link>
            );
          })}
        </nav>

        <div className="flex max-w-[960px] min-w-0 flex-col gap-4">
          <SectionContent active={active} />
        </div>
      </div>
    </div>
  );
}

function SectionContent({ active }: { active: string }) {
  switch (active) {
    case 'general':
      return <GeneralSection />;
    case 'domains':
      return <DomainsSection />;
    case 'github':
      return <GithubSection />;
    case 'cloudflare':
      return <CloudflareSection />;
    case 'mail':
      return <MailSection />;
    case 'team':
      return <TeamSection />;
    case 'tokens':
      return <TokensSection />;
    case 'instance':
      return <InstanceSection />;
    default:
      return <EmptyState message="This section isn't set up yet." />;
  }
}
