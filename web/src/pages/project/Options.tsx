/**
 * The optional settings of a project (`server/src/lib/projectoptions.ts`), as cards for the Settings
 * tab. Each saves only its own options; the rest keep their values on the server.
 */
import { type FormEvent, type ReactNode, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { FolderTree, Gauge, Globe, ShieldCheck, Webhook, Wrench } from 'lucide-react';
import { createDeployHook, removeDeployHook, type Project, type ProjectOptions } from '../../api';
import { useIsAdmin } from '../../hooks';
import { Badge, Button, Card, CardHeader, CopyRow, Field, ICON_STROKE, Input, ReadOnlyNotice, Textarea } from '../../components/ui';
import { lines, parseRedirects, redirectsToText, wholeNumber } from '../../lib/options';
import { errorMessage, SaveRow, ToggleRow, useCardSave } from './form';

const text = (value: number | null): string => (value === null ? '' : String(value));

function OptionsCard({
  project,
  icon,
  title,
  description,
  collect,
  children,
}: {
  project: Project;
  icon: ReactNode;
  title: string;
  description: string;
  /** The options to save, or a sentence saying what is wrong. */
  collect: () => Partial<ProjectOptions> | string;
  children: (touch: () => void) => ReactNode;
}) {
  const card = useCardSave(project.id);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const options = collect();
    if (typeof options === 'string') card.fail(options);
    else void card.save({ options });
  }

  return (
    <Card>
      <CardHeader icon={icon} title={title} description={description} />
      <form onSubmit={handleSubmit} className="mt-5 flex max-w-[560px] flex-col gap-4" noValidate>
        {children(card.touch)}
        <SaveRow saving={card.saving} dirty={card.dirty} error={card.error} provisionError={card.provisionError} />
      </form>
    </Card>
  );
}

function NumberField({
  label,
  hint,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  hint?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  return (
    <Field label={label} hint={hint}>
      <Input mono inputMode="numeric" value={value} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />
    </Field>
  );
}

/** Reads every number box at once: the values, or the first problem in words. */
function numbers<K extends string>(boxes: Record<K, { label: string; text: string; min: number; max: number; optional?: boolean }>): Record<K, number | null> | string {
  const result = {} as Record<K, number | null>;
  for (const [key, box] of Object.entries(boxes) as [K, { label: string; text: string; min: number; max: number; optional?: boolean }][]) {
    const value = wholeNumber(box.text, box.min, box.max);
    if (value === undefined || (value === null && !box.optional)) {
      return `${box.label} must be a whole number from ${String(box.min)} to ${String(box.max)}${box.optional ? ', or empty' : ''}.`;
    }
    result[key] = value;
  }
  return result;
}

/** Which part of the repository is deployed, and which pushes count. */
export function SourceCard({ project }: { project: Project }) {
  const [rootDir, setRootDir] = useState(project.options.rootDir);
  const [watchPaths, setWatchPaths] = useState(project.options.watchPaths.join('\n'));

  return (
    <OptionsCard
      project={project}
      icon={<FolderTree size={20} strokeWidth={ICON_STROKE} />}
      title="Repository folder"
      description="For a repository that holds more than one app."
      collect={() => ({ rootDir: rootDir.trim().replace(/^\.?\/+|\/+$/g, ''), watchPaths: lines(watchPaths) })}
    >
      {(touch) => (
        <>
          <Field label="Folder to deploy" hint="Only this folder is built and served. Empty deploys the whole repository.">
            <Input
              mono
              placeholder="apps/web"
              value={rootDir}
              onChange={(event) => {
                setRootDir(event.target.value);
                touch();
              }}
            />
          </Field>
          <Field
            label="Deploy only when these change"
            hint="One path per line, from the top of the repository. ** is any folder, and ! at the start leaves files out. Empty deploys on every push."
          >
            <Textarea
              mono
              rows={3}
              placeholder={'apps/web/**\n!**/*.md'}
              value={watchPaths}
              onChange={(event) => {
                setWatchPaths(event.target.value);
                touch();
              }}
            />
          </Field>
        </>
      )}
    </OptionsCard>
  );
}

/** Request limits, redirects and headers. */
export function WebCard({ project }: { project: Project }) {
  const { options } = project;
  // PHP has limits of its own, one set for every PHP project on the server (`configure_php_limits`).
  const php = project.type === 'php';
  const [maxUploadMb, setMaxUploadMb] = useState(text(options.maxUploadMb));
  const [requestTimeoutSec, setRequestTimeoutSec] = useState(text(options.requestTimeoutSec));
  const [redirects, setRedirects] = useState(redirectsToText(options.redirects));
  const [noindex, setNoindex] = useState(options.noindex);
  const [securityHeaders, setSecurityHeaders] = useState(options.securityHeaders);
  const [spaFallback, setSpaFallback] = useState(options.spaFallback);

  function collect(): Partial<ProjectOptions> | string {
    const limits = numbers({
      maxUploadMb: { label: 'Largest upload', text: maxUploadMb, min: 1, max: php ? 200 : 10_240 },
      requestTimeoutSec: { label: 'Longest request', text: requestTimeoutSec, min: 5, max: php ? 300 : 3600, optional: true },
    });
    if (typeof limits === 'string') return limits;
    const parsed = parseRedirects(redirects);
    if (typeof parsed === 'string') return parsed;
    return {
      maxUploadMb: limits.maxUploadMb ?? undefined,
      requestTimeoutSec: limits.requestTimeoutSec,
      redirects: parsed,
      noindex,
      securityHeaders,
      ...(project.type === 'static' ? { spaFallback } : {}),
    };
  }

  return (
    <OptionsCard
      project={project}
      icon={<Globe size={20} strokeWidth={ICON_STROKE} />}
      title="Web server"
      description="Limits, redirects and headers for every address of this project."
      collect={collect}
    >
      {(touch) => {
        const change = <T,>(setter: (value: T) => void) => (value: T) => {
          setter(value);
          touch();
        };
        return (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <NumberField label="Largest upload (MB)" hint={php ? 'PHP takes 200 at most.' : undefined} value={maxUploadMb} onChange={change(setMaxUploadMb)} />
              <NumberField
                label="Longest request (seconds)"
                hint={php ? 'PHP takes 300 at most.' : undefined}
                placeholder={php ? '60' : '120'}
                value={requestTimeoutSec}
                onChange={change(setRequestTimeoutSec)}
              />
            </div>
            <Field label="Redirects" hint="One per line: the old path, then the new path or address. Add 302 at the end for a temporary one.">
              <Textarea mono rows={3} placeholder="/old-page /new-page" value={redirects} onChange={(event) => change(setRedirects)(event.target.value)} />
            </Field>
            {project.type === 'static' && (
              <ToggleRow
                label="Single-page app"
                description="Unknown paths open index.html. Turn off to answer them with a 404."
                checked={spaFallback}
                onChange={change(setSpaFallback)}
              />
            )}
            <ToggleRow label="Hide from search engines" description="Asks Google and others not to list this site." checked={noindex} onChange={change(setNoindex)} />
            <ToggleRow
              label="Security headers"
              description="Stops other sites from framing this one, and browsers from guessing file types."
              checked={securityHeaders}
              onChange={change(setSecurityHeaders)}
            />
          </>
        );
      }}
    </OptionsCard>
  );
}

/** Who can open the site, and the page shown while it is closed. */
export function AccessCard({ project }: { project: Project }) {
  const [allowedIps, setAllowedIps] = useState(project.options.allowedIps.join('\n'));
  const [maintenance, setMaintenance] = useState(project.options.maintenance);
  const [maintenanceMessage, setMaintenanceMessage] = useState(project.options.maintenanceMessage);

  return (
    <OptionsCard
      project={project}
      icon={<ShieldCheck size={20} strokeWidth={ICON_STROKE} />}
      title="Access"
      description="Close the site for a while, or to everyone but some addresses."
      collect={() => ({ allowedIps: lines(allowedIps), maintenance, maintenanceMessage: maintenanceMessage.trim() })}
    >
      {(touch) => (
        <>
          <ToggleRow
            label="Maintenance page"
            description="Visitors see a short notice instead of the site. Deploys still run."
            checked={maintenance}
            onChange={(value) => {
              setMaintenance(value);
              touch();
            }}
          />
          {maintenance && (
            <Field label="Message" hint="Empty shows a standard message.">
              <Input
                maxLength={300}
                value={maintenanceMessage}
                onChange={(event) => {
                  setMaintenanceMessage(event.target.value);
                  touch();
                }}
              />
            </Field>
          )}
          <Field label="Allowed IP addresses" hint="One address or range per line, such as 203.0.113.0/24. Empty lets everyone in.">
            <Textarea
              mono
              rows={3}
              value={allowedIps}
              onChange={(event) => {
                setAllowedIps(event.target.value);
                touch();
              }}
            />
          </Field>
        </>
      )}
    </OptionsCard>
  );
}

/** How a release is checked, how many are kept, and what the process may use. */
export function LimitsCard({ project }: { project: Project }) {
  const { options } = project;
  const hasProcess = project.type === 'node' || project.type === 'nextjs';
  const [releasesToKeep, setReleasesToKeep] = useState(text(options.releasesToKeep));
  const [healthTries, setHealthTries] = useState(text(options.healthTries));
  const [healthIntervalSec, setHealthIntervalSec] = useState(text(options.healthIntervalSec));
  const [startTimeoutSec, setStartTimeoutSec] = useState(text(options.startTimeoutSec));
  const [memoryMaxMb, setMemoryMaxMb] = useState(text(options.memoryMaxMb));
  const [cpuQuotaPct, setCpuQuotaPct] = useState(text(options.cpuQuotaPct));
  const [stopTimeoutSec, setStopTimeoutSec] = useState(text(options.stopTimeoutSec));

  function collect(): Partial<ProjectOptions> | string {
    const deploy = numbers({
      releasesToKeep: { label: 'Releases to keep', text: releasesToKeep, min: 1, max: 30 },
      healthTries: { label: 'Health check tries', text: healthTries, min: 1, max: 60 },
      healthIntervalSec: { label: 'Seconds between tries', text: healthIntervalSec, min: 1, max: 60 },
    });
    if (typeof deploy === 'string') return deploy;
    if (!hasProcess) return deploy as Partial<ProjectOptions>;
    const process = numbers({
      startTimeoutSec: { label: 'Time to start', text: startTimeoutSec, min: 5, max: 600 },
      memoryMaxMb: { label: 'Memory limit', text: memoryMaxMb, min: 64, max: 1_048_576, optional: true },
      cpuQuotaPct: { label: 'CPU limit', text: cpuQuotaPct, min: 5, max: 6400, optional: true },
      stopTimeoutSec: { label: 'Time to stop', text: stopTimeoutSec, min: 1, max: 3600, optional: true },
    });
    return typeof process === 'string' ? process : ({ ...deploy, ...process } as Partial<ProjectOptions>);
  }

  return (
    <OptionsCard
      project={project}
      icon={<Gauge size={20} strokeWidth={ICON_STROKE} />}
      title={hasProcess ? 'Deploy checks & limits' : 'Deploy checks'}
      description="How a new release is checked, and how much is kept."
      collect={collect}
    >
      {(touch) => {
        const change = (setter: (value: string) => void) => (value: string) => {
          setter(value);
          touch();
        };
        return (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <NumberField
                label="Health check tries"
                hint={hasProcess ? 'The fewest tries when a health check path is set.' : 'Used when a health check path is set.'}
                value={healthTries}
                onChange={change(setHealthTries)}
              />
              <NumberField label="Seconds between tries" value={healthIntervalSec} onChange={change(setHealthIntervalSec)} />
              <NumberField label="Releases to keep" hint="Older ones cannot be rolled back to." value={releasesToKeep} onChange={change(setReleasesToKeep)} />
              {hasProcess && (
                <NumberField
                  label="Time to start (seconds)"
                  hint="The longest wait for a new release. The deploy goes on as soon as the app is up."
                  value={startTimeoutSec}
                  onChange={change(setStartTimeoutSec)}
                />
              )}
            </div>
            {hasProcess && (
              <div className="grid gap-4 sm:grid-cols-2">
                <NumberField
                  label="Memory limit (MB)"
                  hint="The app is restarted when it goes over."
                  placeholder="No limit"
                  value={memoryMaxMb}
                  onChange={change(setMemoryMaxMb)}
                />
                <NumberField label="CPU limit (%)" hint="100 is one full core." placeholder="No limit" value={cpuQuotaPct} onChange={change(setCpuQuotaPct)} />
                <NumberField
                  label="Time to stop (seconds)"
                  hint="For finishing open requests before it is ended."
                  placeholder="90"
                  value={stopTimeoutSec}
                  onChange={change(setStopTimeoutSec)}
                />
              </div>
            )}
          </>
        );
      }}
    </OptionsCard>
  );
}

/** A secret address that deploys the project when anything calls it. */
export function DeployHookCard({ project }: { project: Project }) {
  const canEdit = useIsAdmin();
  const queryClient = useQueryClient();
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(action: () => Promise<string | null>) {
    setBusy(true);
    setError(null);
    try {
      setUrl(await action());
      await queryClient.invalidateQueries({ queryKey: ['project', project.id] });
    } catch (err) {
      setError(errorMessage(err, 'Could not change the deploy hook. Try again.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader
        icon={<Webhook size={20} strokeWidth={ICON_STROKE} />}
        title="Deploy hook"
        description="A secret address that deploys this project when it is called: for GitLab, Bitbucket, a CI job or a script."
        action={project.hasDeployHook ? <Badge tone="ok">On</Badge> : undefined}
      />
      <div className="mt-5 flex max-w-[560px] flex-col gap-4">
        {url && (
          <div className="rounded-xl bg-surface-2 p-2">
            <CopyRow label="Send a POST request here. Copy it now, it is not shown again." value={url} />
          </div>
        )}
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        {canEdit ? (
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="secondary"
              loading={busy}
              onClick={() => void run(async () => `${window.location.origin}${(await createDeployHook(project.id)).path}`)}
            >
              {project.hasDeployHook ? 'Replace address' : 'Create address'}
            </Button>
            {project.hasDeployHook && (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await removeDeployHook(project.id);
                    return null;
                  })
                }
              >
                Turn off
              </Button>
            )}
            {project.hasDeployHook && <p className="text-[13px] text-soft">Replacing or turning it off stops the old address at once.</p>}
          </div>
        ) : (
          <ReadOnlyNotice can="create a deploy hook" />
        )}
      </div>
    </Card>
  );
}

/** Marks the maintenance page being on, wherever the project is looked at. */
export function MaintenanceBadge({ project }: { project: Project }) {
  if (!project.options.maintenance) return null;
  return (
    <Badge>
      <Wrench size={12} strokeWidth={ICON_STROKE} aria-hidden className="mr-1" />
      Maintenance page on
    </Badge>
  );
}
