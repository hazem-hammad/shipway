import type { ReactNode } from 'react';

/** Lines of traffic behind the mark: a dash pattern, its length, and the seconds it takes to pass. */
const PATTERNS = [
  { dash: '0 30 90 30', loop: 150, time: 1.5 },
  { dash: '44 34 0 34', loop: 112, time: 1.1 },
  { dash: '0 28 0 28 130 28', loop: 214, time: 1.9 },
  { dash: '76 32 0 32', loop: 140, time: 1.3 },
  { dash: '0 34 52 34 0 34', loop: 154, time: 1.7 },
];
const LANES = [45, 126, 207, 288, 369, 531, 612, 693, 774, 855];

/**
 * The pages for someone not signed in: the form on one side, and Shipway's mark, a release on its way,
 * filling the other. It moves while the form is being sent (`busy`). On a phone it is a band on top.
 */
export default function AuthShell({ title, busy = false, children }: { title: string; busy?: boolean; children: ReactNode }) {
  return (
    <main className="flex min-h-screen flex-col-reverse justify-end bg-surface text-ink min-[900px]:grid min-[900px]:grid-cols-[minmax(420px,5fr)_7fr]">
      <div className="flex flex-col px-6 py-8 sm:px-10 min-[900px]:px-14 min-[900px]:py-10">
        <span className="flex items-center gap-2.5 text-[19px] font-semibold tracking-[-0.02em]">
          <img src="/logo.png" alt="" className="h-9 w-9" />
          Shipway
        </span>
        <div className="mt-10 w-full max-w-[360px] min-[900px]:my-auto min-[900px]:pb-16">
          <h1 className="mb-7 text-[34px] leading-[1.1] font-semibold tracking-[-0.03em]">{title}</h1>
          {children}
        </div>
      </div>
      <Mark busy={busy} />
    </main>
  );
}

function Mark({ busy }: { busy: boolean }) {
  return (
    <div className="relative h-36 overflow-hidden bg-brand text-white min-[900px]:m-3 min-[900px]:h-auto min-[900px]:rounded-[14px]">
      <svg viewBox="0 0 900 900" preserveAspectRatio="xMidYMid slice" className="absolute inset-0 h-full w-full" fill="none" stroke="currentColor" strokeLinecap="round" aria-hidden>
        <g strokeWidth="5" opacity="0.3">
          {LANES.map((y, index) => {
            const { dash, loop, time } = PATTERNS[index % PATTERNS.length]!;
            return (
              <line
                key={y}
                x1="-400"
                x2="1300"
                y1={y}
                y2={y}
                strokeDasharray={dash}
                strokeDashoffset={index * 37}
                className={busy ? 'lane-run' : ''}
                style={{ ['--lane-loop' as string]: String(index * 37 - loop), ['--lane-time' as string]: `${String(time)}s` }}
              />
            );
          })}
        </g>
        <g strokeWidth="14" strokeLinejoin="round" fill="currentColor">
          <path d="M424 196h150l186 236H610z" className="text-brand-tint" />
          <path d="M424 704h150l186-236H610z" />
        </g>
        <g className="lane-in">
          <circle cx="188" cy="450" r="27" fill="currentColor" stroke="none" />
          <path d="M272 450h196" strokeWidth="26" />
        </g>
      </svg>
    </div>
  );
}
