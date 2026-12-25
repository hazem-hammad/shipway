/**
 * Terminal: one command at a time in the project's live release, over a socket. The server closes each
 * command off from the other projects and decides who may do this (`server/src/services/console.ts`).
 */
import { type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { Play, Square, SquareTerminal } from 'lucide-react';
import type { ConsoleMessage } from '../../api';
import { useConsole } from '../../hooks';
import { Button, Card, CardHeader, EmptyState, ICON_STROKE, Skeleton } from '../../components/ui';
import { appendOutput, cleanOutput } from '../../lib/terminal';

interface Entry {
  command: string;
  output: string;
  /** How it ended, once it did. */
  end?: { text: string; ok: boolean };
}

type State = 'closed' | 'connecting' | 'ready' | 'running';

export default function TerminalTab({ projectId }: { projectId: number }) {
  const query = useConsole(projectId);

  if (query.isPending) return <Skeleton className="h-96 w-full rounded-2xl" />;
  if (query.isError) {
    return (
      <p role="alert" className="text-sm text-danger">
        Could not check the terminal. Reload the page to try again.
      </p>
    );
  }
  if (query.data.refusal !== null) {
    return <EmptyState icon={<SquareTerminal size={28} strokeWidth={ICON_STROKE} aria-hidden />} title="The terminal is not available" message={query.data.refusal} />;
  }
  return <Console key={projectId} projectId={projectId} />;
}

function Console({ projectId }: { projectId: number }) {
  const [state, setState] = useState<State>('closed');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [closedReason, setClosedReason] = useState<string | null>(null);
  const [command, setCommand] = useState('');
  /** How far back in the commands the arrow keys went; 0 is the one being typed. */
  const [back, setBack] = useState(0);
  const socket = useRef<WebSocket | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const screen = useRef<HTMLDivElement>(null);

  useEffect(() => () => socket.current?.close(), []);
  useEffect(() => {
    if (state === 'ready') input.current?.focus({ preventScroll: true });
  }, [state]);
  useEffect(() => {
    if (screen.current) screen.current.scrollTop = screen.current.scrollHeight;
  }, [entries, closedReason]);

  const change = (update: (last: Entry) => Entry) => {
    setEntries((all) => (all.length === 0 ? all : [...all.slice(0, -1), update(all.at(-1)!)]));
  };

  function open() {
    setState('connecting');
    setClosedReason(null);
    const ws = new WebSocket(`${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/api/projects/${String(projectId)}/console`);
    socket.current = ws;
    ws.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as ConsoleMessage;
      if (message.type === 'ready') {
        setState('ready');
      } else if (message.type === 'output') {
        change((last) => ({ ...last, output: appendOutput(last.output, message.text) }));
      } else if (message.type === 'closed') {
        setClosedReason(message.reason);
      } else {
        const end =
          message.type === 'error'
            ? { text: message.error, ok: false }
            : { text: message.note ?? (message.code === 0 ? 'Done' : `Ended with code ${String(message.code)}`), ok: message.code === 0 };
        change((last) => ({ ...last, end }));
        setState('ready');
      }
    };
    ws.onclose = () => {
      setState('closed');
      setClosedReason((reason) => reason ?? 'The connection was lost.');
      change((last) => (last.end ? last : { ...last, end: { text: 'The connection ended', ok: false } }));
    };
  }

  function run(event: FormEvent) {
    event.preventDefault();
    const text = command.trim();
    if (text === '' || state !== 'ready') return;
    socket.current?.send(JSON.stringify({ type: 'run', command: text }));
    setEntries((all) => [...all, { command: text, output: '' }]);
    setCommand('');
    setBack(0);
    setState('running');
  }

  function recall(event: KeyboardEvent<HTMLInputElement>) {
    const step = event.key === 'ArrowUp' ? 1 : event.key === 'ArrowDown' ? -1 : 0;
    const next = back + step;
    if (step === 0 || next < 0 || next > entries.length) return;
    event.preventDefault();
    setBack(next);
    setCommand(next === 0 ? '' : entries.at(-next)!.command);
  }

  const isOpen = state === 'ready' || state === 'running';

  return (
    <Card>
      <CardHeader
        icon={<SquareTerminal size={20} strokeWidth={ICON_STROKE} />}
        title="Terminal"
        description="Runs one command at a time in the live release, as the app user. Every command is kept in the audit log."
        action={
          isOpen ? (
            <Button variant="outline" size="sm" onClick={() => socket.current?.close()}>
              Close
            </Button>
          ) : (
            <Button size="sm" loading={state === 'connecting'} onClick={open}>
              {closedReason === null ? 'Open terminal' : 'Open again'}
            </Button>
          )
        }
      />

      <div className="mt-4 overflow-hidden rounded-xl bg-term font-mono text-[13px] leading-[1.6] text-term-text">
        <div ref={screen} role="log" aria-label="Terminal output" tabIndex={0} className="h-[max(320px,50vh)] overflow-y-auto px-4 py-3">
          {entries.length === 0 && closedReason === null && (
            <p className="text-term-text/70">{isOpen ? 'Type a command below, for example: ls' : 'Open the terminal to run a command.'}</p>
          )}
          {entries.map((entry, index) => (
            <div key={index} className="mb-3">
              <div className="break-all whitespace-pre-wrap">
                <span className="text-term-stage">$ </span>
                {entry.command}
              </div>
              {entry.output !== '' && <div className="break-all whitespace-pre-wrap">{cleanOutput(entry.output)}</div>}
              {entry.end && <div className={entry.end.ok ? 'text-term-text/70' : 'text-term-err'}>{entry.end.text}</div>}
            </div>
          ))}
          {closedReason !== null && <p className="text-term-text/70">{closedReason}</p>}
        </div>

        <form onSubmit={run} className="flex items-center gap-2 border-t border-white/10 px-4 py-2">
          <span aria-hidden className="text-term-stage">
            $
          </span>
          <input
            ref={input}
            value={command}
            onChange={(event) => setCommand(event.target.value)}
            onKeyDown={recall}
            disabled={!isOpen}
            maxLength={4000}
            aria-label="Command"
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            className="h-9 min-w-0 flex-1 rounded-md bg-transparent px-1 text-term-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 disabled:cursor-not-allowed"
          />
          {state === 'running' ? (
            <Button variant="outline" size="sm" onClick={() => socket.current?.send(JSON.stringify({ type: 'stop' }))}>
              <Square size={14} strokeWidth={ICON_STROKE} aria-hidden />
              Stop
            </Button>
          ) : (
            <Button type="submit" variant="outline" size="sm" disabled={!isOpen || command.trim() === ''}>
              <Play size={14} strokeWidth={ICON_STROKE} aria-hidden />
              Run
            </Button>
          )}
        </form>
      </div>
      <p className="mt-3 text-sm text-soft">
        Each command starts again in the release folder, so join steps that belong together with &amp;&amp;. A command cannot ask questions, and what it changes in the release is gone with the
        next deploy.
      </p>
    </Card>
  );
}
