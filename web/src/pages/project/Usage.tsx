/** Usage, on the Overview: what is down now, and CPU, memory and disk over the last day or week. */
import { type PointerEvent, useId, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import type { Project, ProjectUsage, UsageSample } from '../../api';
import { useProjectUsage } from '../../hooks';
import { Card, ICON_STROKE, Skeleton } from '../../components/ui';
import { formatBytes, formatSince, formatTimestamp } from '../../lib/format';
import { alertText, segments } from '../../lib/usage';

const RANGES = [
  { hours: 24, label: '24 hours' },
  { hours: 168, label: '7 days' },
];

const percent = (value: number) => `${value < 10 ? value.toFixed(1) : String(Math.round(value))}%`;

export default function UsagePanel({ project }: { project: Project }) {
  const [hours, setHours] = useState(24);
  const query = useProjectUsage(project.id, hours);

  if (project.runtime?.state === 'not_here') return null;

  return (
    <Card className="pt-3! sm:pt-3!">
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
        <h2 className="text-xl font-semibold text-ink">Usage</h2>
        <div role="group" aria-label="Period" className="flex gap-1">
          {RANGES.map((range) => (
            <button
              key={range.hours}
              type="button"
              aria-pressed={hours === range.hours}
              onClick={() => setHours(range.hours)}
              className={`h-8 rounded-lg px-2.5 text-sm font-medium transition-colors duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus ${
                hours === range.hours ? 'bg-accent-soft text-accent-text' : 'text-soft hover:bg-surface-2 hover:text-ink'
              }`}
            >
              {range.label}
            </button>
          ))}
        </div>
      </div>

      {query.isPending ? (
        <Skeleton className="mt-3 h-28 w-full" />
      ) : query.isError ? (
        <p role="alert" className="mt-2 text-sm text-danger">
          Could not load the usage. Reload the page to try again.
        </p>
      ) : (
        <UsageView usage={query.data} hours={hours} />
      )}
    </Card>
  );
}

function UsageView({ usage, hours }: { usage: ProjectUsage; hours: number }) {
  // A PHP project with no workers has neither: two empty charts would only take up room.
  const hasProcess = [usage.now, ...usage.history].some((sample) => sample !== null && (sample.cpuPct !== null || sample.memBytes !== null));
  return (
    <div className="mt-2 flex flex-col gap-4">
      {usage.alerts.length > 0 && (
        <ul className="flex flex-col gap-1">
          {usage.alerts.map((alert) => (
            <li key={alert.part} className="flex items-start gap-1.5 text-sm text-danger">
              <TriangleAlert size={15} strokeWidth={ICON_STROKE} aria-hidden className="mt-0.5 shrink-0" />
              {alertText(alert)} since {formatSince(alert.since)}
            </li>
          ))}
        </ul>
      )}

      {usage.now === null ? (
        <p className="text-sm text-soft">Nothing measured yet. The first numbers come a few minutes after the project is deployed.</p>
      ) : (
        <>
          <div className="grid gap-x-6 gap-y-5 sm:grid-cols-3">
            {hasProcess && (
              <>
                <Metric label="CPU" note="of one core" samples={usage.history} hours={hours} now={usage.now.cpuPct} of={(sample) => sample.cpuPct} format={percent} />
                <Metric
                  label="Memory"
                  note={usage.memLimitBytes === null ? undefined : `of ${formatBytes(usage.memLimitBytes)}`}
                  samples={usage.history}
                  hours={hours}
                  now={usage.now.memBytes}
                  of={(sample) => sample.memBytes}
                  format={formatBytes}
                />
              </>
            )}
            <Metric label="Disk" samples={usage.history} hours={hours} now={usage.now.diskBytes} of={(sample) => sample.diskBytes} format={formatBytes} />
          </div>
          {usage.measured !== 'app' && (
            <p className="text-sm text-soft">
              {usage.measured === 'none'
                ? 'This project has no process of its own, so only its disk is measured.'
                : hasProcess
                  ? 'CPU and memory are those of the workers. PHP pages run in a service all PHP projects share, so they cannot be told apart.'
                  : 'PHP pages run in a service all PHP projects share, so CPU and memory are measured for workers only.'}
            </p>
          )}
        </>
      )}
    </div>
  );
}

const WIDTH = 240;
const HEIGHT = 56;

interface MetricProps {
  label: string;
  note?: string;
  samples: UsageSample[];
  hours: number;
  now: number | null;
  of: (sample: UsageSample) => number | null;
  format: (value: number) => string;
}

/** The value now, over its line. Pointing at the line says what it was then. */
function Metric({ label, note, samples, hours, now, of, format }: MetricProps) {
  const titleId = useId();
  const [picked, setPicked] = useState<number | null>(null);

  const points = samples.map((sample) => ({ at: sample.at, value: of(sample) }));
  const values = points.flatMap((point) => (point.value === null ? [] : [point.value]));
  const top = Math.max(...values, 0) * 1.1 || 1;
  const end = samples.at(-1)?.at ?? 0;
  const start = end - hours * 3_600_000;
  const x = (at: number) => ((at - start) / (end - start || 1)) * WIDTH;
  const y = (value: number) => HEIGHT - 1 - (value / top) * (HEIGHT - 4);
  const lines = segments(points);
  const point = picked === null ? undefined : points[picked];

  function pick(event: PointerEvent<SVGSVGElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    const at = start + ((event.clientX - box.left) / box.width) * (end - start);
    let best = 0;
    points.forEach((candidate, index) => {
      if (Math.abs(candidate.at - at) < Math.abs(points[best]!.at - at)) best = index;
    });
    setPicked(best);
  }

  const shown = point ? point.value : now;

  return (
    <div className="min-w-0">
      <div className="text-sm text-soft">{label}</div>
      <div className="flex items-baseline gap-1.5">
        <span className="text-2xl font-semibold tabular-nums text-ink">{shown === null ? 'Not measured' : format(shown)}</span>
        {note && shown !== null && <span className="text-sm text-soft">{note}</span>}
      </div>
      <svg
        viewBox={`0 0 ${String(WIDTH)} ${String(HEIGHT)}`}
        preserveAspectRatio="none"
        role="img"
        aria-labelledby={titleId}
        className="mt-1.5 h-14 w-full touch-pan-y"
        onPointerMove={pick}
        onPointerDown={pick}
        onPointerLeave={() => setPicked(null)}
      >
        <title id={titleId}>
          {values.length === 0 ? `${label}: not measured` : `${label} over the last ${hours === 24 ? '24 hours' : '7 days'}: from ${format(Math.min(...values))} to ${format(Math.max(...values))}`}
        </title>
        <line x1={0} x2={WIDTH} y1={HEIGHT - 0.5} y2={HEIGHT - 0.5} stroke="var(--color-line)" vectorEffect="non-scaling-stroke" />
        {lines.map((line) => {
          const path = line.map((item, index) => `${index === 0 ? 'M' : 'L'}${x(item.at).toFixed(1)} ${y(item.value).toFixed(1)}`).join('');
          return (
            <g key={line[0]!.at}>
              <path d={`${path}L${x(line.at(-1)!.at).toFixed(1)} ${String(HEIGHT)}L${x(line[0]!.at).toFixed(1)} ${String(HEIGHT)}Z`} fill="var(--color-primary)" opacity={0.1} />
              {/* One sample alone has no length: the round cap makes it a dot. */}
              <path d={line.length === 1 ? `${path}h0.01` : path} fill="none" stroke="var(--color-primary)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
            </g>
          );
        })}
        {point && <line x1={x(point.at)} x2={x(point.at)} y1={0} y2={HEIGHT} stroke="var(--color-icon)" vectorEffect="non-scaling-stroke" />}
      </svg>
      <div className="mt-1 text-xs text-faint tabular-nums">
        {point ? formatTimestamp(point.at) : values.length === 0 ? 'No history' : `Highest ${format(Math.max(...values))}`}
      </div>
    </div>
  );
}
