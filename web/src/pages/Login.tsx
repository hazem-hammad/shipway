/** Sign-in: email and password. */
import { type FormEvent, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, login } from '../api';
import { Eye, EyeOff } from 'lucide-react';
import AuthShell from '../components/AuthShell';
import { Button, Field, ICON_STROKE, Input } from '../components/ui';

export default function Login() {
  const queryClient = useQueryClient();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [shown, setShown] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const me = await login({ email, password });
      queryClient.setQueryData(['me'], me);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401) {
          setError('Wrong email or password.');
        } else if (err.status === 429) {
          setError('Too many attempts. Try again in a few minutes.');
        } else {
          setError(err.message);
        }
      } else {
        setError('Something went wrong. Try again.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthShell title="Welcome back" subtitle="Sign in to see how your projects are doing.">
      <form onSubmit={(event) => void handleSubmit(event)} className="flex flex-col gap-4" noValidate>
        <Field label="Email">
          <Input
            type="email"
            name="email"
            autoComplete="email"
            placeholder="you@intcore.com"
            required
            autoFocus
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            className="h-12!"
          />
        </Field>
        <Field label="Password">
          <span className="relative block">
            <Input
              type={shown ? 'text' : 'password'}
              name="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              className="h-12! pr-11"
            />
            <button
              type="button"
              aria-label={shown ? 'Hide the password' : 'Show the password'}
              onClick={() => setShown(!shown)}
              className="absolute inset-y-0 right-1 my-auto grid h-9 w-9 place-items-center rounded-lg text-icon hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
            >
              {shown ? <EyeOff size={18} strokeWidth={ICON_STROKE} aria-hidden /> : <Eye size={18} strokeWidth={ICON_STROKE} aria-hidden />}
            </button>
          </span>
        </Field>

        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}

        <Button type="submit" variant="dark" loading={submitting} className="mt-2 h-12! w-full">
          Sign in
        </Button>
      </form>
    </AuthShell>
  );
}
