import type { ProjectUsage } from '../api';

export interface Point {
  at: number;
  value: number;
}

/**
 * The runs of samples a line may join: it breaks where a sample was not measured, and where samples are
 * missing (three times the usual distance), so time the server was off is never drawn as a value.
 */
export function segments(points: { at: number; value: number | null }[]): Point[][] {
  const gaps = points.slice(1).map((point, index) => point.at - points[index]!.at).sort((a, b) => a - b);
  const longest = (gaps[Math.floor(gaps.length / 2)] ?? 0) * 3;
  const runs: Point[][] = [];
  let open = false;
  let last = 0;
  for (const { at, value } of points) {
    if (value === null) {
      open = false;
      continue;
    }
    if (open && at - last <= longest) runs.at(-1)!.push({ at, value });
    else runs.push([{ at, value }]);
    open = true;
    last = at;
  }
  return runs;
}

export function alertText({ part, kind }: Pick<ProjectUsage['alerts'][number], 'part' | 'kind'>): string {
  const name = part === 'app' ? 'The app' : part === 'site' ? 'The site' : `The worker ${part.replace(/^worker:/, '')}`;
  return `${name} ${kind === 'restarting' ? 'has kept restarting' : 'has been down'}`;
}
