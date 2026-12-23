/** What the project's setting cards share: saving to the project row, the save row, a labelled toggle. */
import { type ReactNode, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, patchProject, type PatchProjectBody } from '../../api';
import { Button, Toggle } from '../../components/ui';

export interface ProvisionError {
  step: string;
  detail: string;
}

export function errorMessage(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

/** The step a 502 stopped at, or `null` for any other failure. */
export function provisionErrorOf(err: unknown): ProvisionError | null {
  if (!(err instanceof ApiError) || err.status !== 502) return null;
  const body = err.body as { step?: string; detail?: string } | undefined;
  return { step: body?.step ?? 'unknown', detail: body?.detail ?? err.message };
}

export interface CardSave {
  dirty: boolean;
  saving: boolean;
  error: string | null;
  provisionError: ProvisionError | null;
  /** Call on every edit. */
  touch: () => void;
  save: (body: PatchProjectBody) => Promise<void>;
  fail: (message: string) => void;
}

/** One card's dirty/saving/error state and its PATCH. */
export function useCardSave(projectId: number): CardSave {
  const queryClient = useQueryClient();
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [provisionError, setProvisionError] = useState<ProvisionError | null>(null);

  return {
    dirty,
    saving,
    error,
    provisionError,
    touch: () => {
      setDirty(true);
      setError(null);
      setProvisionError(null);
    },
    fail: setError,
    save: async (body) => {
      setSaving(true);
      setError(null);
      setProvisionError(null);
      try {
        await patchProject(projectId, body);
        setDirty(false);
        await queryClient.invalidateQueries({ queryKey: ['project', projectId] });
        await queryClient.invalidateQueries({ queryKey: ['projects'] });
      } catch (err) {
        const provision = provisionErrorOf(err);
        if (provision) setProvisionError(provision);
        else setError(errorMessage(err, 'Could not save settings. Try again.'));
      } finally {
        setSaving(false);
      }
    },
  };
}

export function SaveRow({
  saving,
  dirty,
  error,
  provisionError,
}: {
  saving: boolean;
  dirty: boolean;
  error: string | null;
  provisionError: ProvisionError | null;
}) {
  return (
    <div className="flex flex-col gap-3">
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      {provisionError && (
        <div role="alert" className="rounded-xl bg-surface-2 px-4 py-3">
          <p className="text-sm font-medium text-danger">Config refresh failed at {provisionError.step}</p>
          <p className="mt-1 text-sm text-soft">{provisionError.detail}</p>
        </div>
      )}
      <div>
        <Button type="submit" loading={saving} disabled={!dirty || saving}>
          Save
        </Button>
      </div>
    </div>
  );
}

export function ToggleRow({
  label,
  description,
  checked,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}): ReactNode {
  return (
    <div className="flex items-center justify-between gap-4 rounded-xl bg-surface-2 px-4 py-3">
      <div className="min-w-0">
        <p className="text-sm font-medium text-ink">{label}</p>
        <p className="mt-0.5 text-[13px] text-soft">{description}</p>
      </div>
      <Toggle checked={checked} onChange={onChange} aria-label={label} />
    </div>
  );
}
