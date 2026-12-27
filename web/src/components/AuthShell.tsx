import type { ReactNode } from 'react';

/** The pages for someone not signed in: one white card, with a soft blue light rising behind it. */
export default function AuthShell({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  return (
    <main className="relative isolate grid min-h-screen place-items-center overflow-hidden bg-page px-4 py-10 text-ink">
      <div aria-hidden className="absolute -bottom-[62vh] left-1/2 -z-10 h-[100vh] w-[max(105vw,700px)] -translate-x-1/2 rounded-[50%] bg-(--glow) blur-[110px]" />
      <div className="w-full max-w-[440px] rounded-[30px] bg-surface px-6 py-9 shadow-lg sm:px-11 sm:py-11">
        <img src="/logo.png" alt="Shipway" className="mx-auto h-14 w-14" />
        <h1 className="mt-5 text-center text-[30px] leading-tight font-semibold tracking-[-0.02em]">{title}</h1>
        {subtitle && <p className="mt-1.5 text-center text-lg text-balance text-soft">{subtitle}</p>}
        <div className="mt-7">{children}</div>
      </div>
    </main>
  );
}
