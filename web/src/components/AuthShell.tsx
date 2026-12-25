import type { ReactNode } from 'react';

/** The pages for someone not signed in: one white card on the side menu's blue. */
export default function AuthShell({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="side-surface flex min-h-screen items-center justify-center px-4 py-10">
      <div className="w-full max-w-[380px] rounded-2xl bg-surface p-6 text-ink shadow-lg sm:p-8">
        <div className="mb-6">
          <span className="flex items-center gap-2 text-xl font-semibold">
            <img src="/logo.png" alt="" className="h-8 w-8" />
            Shipway
          </span>
          <h1 className="mt-5 text-3xl font-semibold">{title}</h1>
        </div>
        {children}
      </div>
    </main>
  );
}
