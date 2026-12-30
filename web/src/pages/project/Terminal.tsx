/**
 * Terminal: one command at a time in the project's live release, over a socket. The server closes each
 * command off from the other projects and decides who may do this (`server/src/services/console.ts`).
 * What to suggest, what to ask about first and how output is read is in `lib/terminal.ts`.
 */
import { type ClipboardEvent, type FormEvent, type KeyboardEvent, type ReactNode, type Ref, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Copy, CornerDownLeft, RotateCw, Square, SquareTerminal } from 'lucide-react';
import { type ConsoleMessage, type Project, putSettings } from '../../api';
import { useConsole, useConsoleCommands } from '../../hooks';
import { Button, Card, CardHeader, EmptyState, ICON_STROKE, Skeleton, useCopyAction } from '../../components/ui';
import {
  type ReadyCommand,
  type TermColor,
  addToHistory,
  appendOutput,
  cleanOutput,
  coloredOutput,
  dangerOf,
  elapsed,
  joinLines,
  readHistory,
  readyCommands,
  suggest,
} from '../../lib/terminal';
import { errorMessage } from './form';

interface Entry {
  id: number;
  command: string;
  output: string;
  startedAt: number;
  /** How it ended, once it did. */
  end?: { text: string; ok: boolean };
}

type State = 'connecting' | 'ready' | 'running' | 'closed';

const MAX_ENTRIES = 100;

const COLORS: Record<TermColor, string> = {
  red: 'text-term-err',
  green: 'text-term-green',
  yellow: 'text-term-yellow',
  blue: 'text-term-blue',
  magenta: 'text-term-magenta',
  cyan: 'text-term-cyan',
  gray: 'text-term-text/70',
};

export default function TerminalTab({ project }: { project: Project }) {
  const query = useConsole(project.id);

  if (query.isPending) return <Skeleton className="h-96 w-full rounded-2xl" />;
  if (!query.data) {
    return (
      <p role="alert" className="text-sm text-danger">
        Could not check the terminal. Reload the page to try again.
      </p>
    );
  }
  // Only an admin is told that it is off: anyone else is refused for their role first.
  if (query.data.code === 'off') return <TurnOn />;
  if (query.data.refusal !== null) {
    return <EmptyState icon={<SquareTerminal size={28} strokeWidth={ICON_STROKE} aria-hidden />} title="The terminal is not available" message={query.data.refusal} />;
  }
  return <Console key={project.id} project={project} />;
}

/** The terminal is off for the whole server: what it is, and the button that turns it on. */
function TurnOn() {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function turnOn() {
    setSaving(true);
    setError(null);
    try {
      queryClient.setQueryData(['settings'], await putSettings({ terminal_enabled: true }));
      await queryClient.invalidateQueries({ queryKey: ['console'] });
    } catch (err) {
      setError(errorMessage(err, 'Could not turn it on. Try again.'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader
        title="Terminal"
        description="Type a command and it runs at once in the live release. For one-off things that do not belong in the deploy scripts: a migration, a seeder, clearing a cache."
        action={
          !confirming && (
            <Button size="sm" onClick={() => setConfirming(true)}>
              Turn on the terminal
            </Button>
          )
        }
      />
      {confirming ? (
        <div className="mt-4 flex flex-col gap-3 rounded-xl bg-surface-2 px-4 py-3 text-sm text-soft">
          <p className="font-medium text-ink">Turn on the terminal for every project?</p>
          <ul className="flex list-disc flex-col gap-1.5 pl-5">
            <li>Every admin can run any command in the projects they can open, also ones that delete data.</li>
            <li>A command runs as the app user. It sees the files and settings of that project, and nothing else on the server.</li>
            <li>Every command is kept in the audit log with the name of who ran it.</li>
          </ul>
          {error && (
            <p role="alert" className="text-danger">
              {error}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" loading={saving} onClick={() => void turnOn()}>
              Turn it on
            </Button>
            <Button variant="outline" size="sm" disabled={saving} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <p className="mt-4 text-sm text-soft">It is off. You can turn it off again in Settings, under Instance.</p>
      )}
    </Card>
  );
}

/** The commands run before in this project, kept in this browser. */
function useHistory(projectId: number): { history: string[]; remember: (command: string) => void; forget: () => void } {
  const key = `shipway.terminal.${String(projectId)}`;
  const [history, setHistory] = useState<string[]>(() => {
    try {
      return readHistory(localStorage.getItem(key));
    } catch {
      return []; // storage is blocked: the history lasts as long as the page
    }
  });
  const store = (next: string[]) => {
    setHistory(next);
    try {
      if (next.length === 0) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // As above.
    }
  };
  return { history, remember: (command) => store(addToHistory(history, command)), forget: () => store([]) };
}

/** The socket and what came over it. It opens with the page. */
function useSession(projectId: number) {
  const [state, setState] = useState<State>('connecting');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [closedReason, setClosedReason] = useState<string | null>(null);
  const socket = useRef<WebSocket | null>(null);
  const lastId = useRef(0);

  const open = useCallback(() => {
    setState('connecting');
    setClosedReason(null);
    const ws = new WebSocket(`${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/api/projects/${String(projectId)}/console`);
    socket.current = ws;
    const change = (update: (last: Entry) => Entry) => {
      setEntries((all) => (all.length === 0 ? all : [...all.slice(0, -1), update(all.at(-1)!)]));
    };
    const finish = (text: string, ok: boolean) => {
      const at = Date.now();
      change((last) => (last.end ? last : { ...last, end: { text: `${text} ${elapsed(at - last.startedAt)}`, ok } }));
    };
    ws.onmessage = (event) => {
      if (socket.current !== ws) return;
      const message = JSON.parse(String(event.data)) as ConsoleMessage;
      if (message.type === 'ready') {
        setState('ready');
      } else if (message.type === 'output') {
        change((last) => ({ ...last, output: appendOutput(last.output, message.text) }));
      } else if (message.type === 'closed') {
        setClosedReason(message.reason);
      } else {
        if (message.type === 'error') finish(`${message.error} Ended after`, false);
        else if (message.note !== undefined) finish(`${message.note} Ended after`, false);
        else if (message.code === 0) finish('Done in', true);
        else finish(`Ended with code ${String(message.code)} after`, false);
        setState('ready');
      }
    };
    ws.onclose = () => {
      if (socket.current !== ws) return;
      finish('The connection ended after', false);
      setState('closed');
      setClosedReason((reason) => reason ?? 'The connection was lost.');
    };
    return ws;
  }, [projectId]);

  useEffect(() => {
    open();
    return () => {
      const ws = socket.current;
      socket.current = null;
      ws?.close();
    };
  }, [open]);

  return {
    state,
    entries,
    closedReason,
    open,
    run: (command: string) => {
      lastId.current += 1;
      const entry: Entry = { id: lastId.current, command, output: '', startedAt: Date.now() };
      socket.current?.send(JSON.stringify({ type: 'run', command }));
      setEntries((all) => [...all, entry].slice(-MAX_ENTRIES));
      setState('running');
    },
    stop: () => socket.current?.send(JSON.stringify({ type: 'stop' })),
    /** A command that is still running stays on the screen. */
    clear: () => setEntries((all) => all.filter((entry) => !entry.end)),
  };
}

function Console({ project }: { project: Project }) {
  const { state, entries, closedReason, open, run, stop, clear } = useSession(project.id);
  const { history, remember, forget } = useHistory(project.id);
  const found = useConsoleCommands(project.id).data;
  const ready = useMemo(() => (found ? readyCommands(project, found) : []), [project, found]);

  const [line, setLine] = useState('');
  /** How far back in the history the arrow keys went; 0 is the line being typed, kept in `draft`. */
  const [back, setBack] = useState(0);
  const draft = useRef('');
  /** Suggestions show while typing, and not for a line that was just taken from somewhere. */
  const [typing, setTyping] = useState(false);
  const [asking, setAsking] = useState<{ command: string; danger: string } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  const suggestions = typing ? suggest(line, history, ready) : [];
  const ghost = suggestions[0]?.startsWith(line) ? suggestions[0].slice(line.length) : '';

  const focusLine = () => input.current?.focus({ preventScroll: true });
  // Not on a touch screen, where it would cover half the page with the keyboard.
  useEffect(() => {
    if (state === 'ready' && window.matchMedia('(pointer: fine)').matches && (document.activeElement === document.body || document.activeElement === null)) focusLine();
  }, [state]);
  useEffect(() => {
    if (screen.current && pinned.current) screen.current.scrollTop = screen.current.scrollHeight;
  }, [entries, closedReason, asking]);

  function take(command: string) {
    setLine(command);
    setBack(0);
    setTyping(false);
    focusLine();
  }

  function submit(command: string, confirmed = false) {
    if (state !== 'ready' || command === '') return;
    const danger = confirmed ? null : dangerOf(command);
    pinned.current = true;
    if (danger !== null) {
      setAsking({ command, danger });
      return;
    }
    setAsking(null);
    remember(command);
    run(command);
    setLine('');
    setBack(0);
    setTyping(false);
    // The question is gone from the page, and the focus with it.
    if (confirmed) setTimeout(focusLine);
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (state === 'closed') open();
    else submit(line.trim());
  }

  function handleLineKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
    const atEnd = event.currentTarget.selectionStart === line.length;
    if (suggestions.length > 0 && ((event.key === 'Tab' && !event.shiftKey) || (event.key === 'ArrowRight' && atEnd && ghost !== ''))) {
      event.preventDefault();
      take(suggestions[0]!);
    } else if (event.key === 'Escape') {
      setTyping(false);
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const next = back + (event.key === 'ArrowUp' ? 1 : -1);
      if (next < 0 || next > history.length) return;
      if (back === 0) draft.current = line;
      setBack(next);
      setLine(next === 0 ? draft.current : history.at(-next)!);
      setTyping(false);
    }
  }

  /** The keys of a terminal, wherever the focus is in it. */
  function handleScreenKey(event: KeyboardEvent) {
    if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    const key = event.key.toLowerCase();
    if (key === 'l') {
      event.preventDefault();
      clear();
    } else if (key === 'c') {
      const field = input.current;
      const selected = (window.getSelection()?.toString() ?? '') !== '' || (field !== null && document.activeElement === field && field.selectionStart !== field.selectionEnd);
      if (selected) return; // it means copy
      event.preventDefault();
      if (state === 'running') stop();
      else if (asking) cancelQuestion();
      else take('');
    }
  }

  function cancelQuestion() {
    setAsking(null);
    setTimeout(focusLine);
  }

  function handlePaste(event: ClipboardEvent<HTMLInputElement>) {
    const text = event.clipboardData.getData('text');
    if (!/\n/.test(text.trim())) return;
    // A field drops line breaks, which would glue two commands together.
    event.preventDefault();
    const { selectionStart, selectionEnd } = event.currentTarget;
    setLine(line.slice(0, selectionStart ?? line.length) + joinLines(text) + line.slice(selectionEnd ?? line.length));
    setTyping(true);
  }

  const rerun = useRef(submit);
  rerun.current = submit;
  const runAgain = useCallback((command: string) => rerun.current(command), []);

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader title="Terminal" description="Each command runs at once in the live release, as the app user, and is kept in the audit log." />

        {/* The keys and the click are shortcuts: everything they do has a control of its own. */}
        <div onKeyDown={handleScreenKey} className="mt-4 overflow-hidden rounded-xl bg-term font-mono text-[13px] leading-[1.6] text-term-text">
          <div
            ref={screen}
            onScroll={(event) => {
              const el = event.currentTarget;
              pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            }}
            onClick={(event) => {
              const onControl = (event.target as HTMLElement).closest('button, input') !== null;
              if (!onControl && (window.getSelection()?.toString() ?? '') === '') focusLine();
            }}
            className="h-[max(280px,44vh)] overflow-y-auto px-4 py-3"
          >
            <div role="log" aria-label="Terminal output">
              {entries.map((entry) => (
                <EntryView key={entry.id} entry={entry} canRun={state === 'ready'} onRun={runAgain} />
              ))}
              {closedReason !== null && <p className="mb-2 text-term-text/70">{closedReason}</p>}
            </div>

            {asking ? (
              <Question project={project.name} asking={asking} canRun={state === 'ready'} onRun={() => submit(asking.command, true)} onCancel={cancelQuestion} />
            ) : (
              <form onSubmit={handleSubmit} className="flex items-center gap-2">
                <span aria-hidden className="text-term-stage">
                  $
                </span>
                <div className="relative min-w-0 flex-1">
                  {ghost !== '' && (
                    <div aria-hidden className="pointer-events-none absolute inset-0 flex items-center overflow-hidden whitespace-pre max-sm:text-lg">
                      <span className="invisible">{line}</span>
                      <span className="text-term-text/50">{ghost}</span>
                    </div>
                  )}
                  <input
                    ref={input}
                    value={line}
                    onChange={(event) => {
                      setLine(event.target.value);
                      setBack(0);
                      setTyping(true);
                    }}
                    onKeyDown={handleLineKey}
                    onPaste={handlePaste}
                    maxLength={4000}
                    aria-label="Command"
                    aria-describedby="terminal-keys"
                    placeholder={entries.length === 0 && state === 'ready' ? 'Type a command, for example ls' : undefined}
                    autoComplete="off"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    enterKeyHint="go"
                    // 16px on a phone: a smaller field makes the page zoom in.
                    className="relative h-8 w-full scroll-mt-24 bg-transparent text-term-text caret-term-stage outline-none placeholder:text-term-text/60 max-sm:text-lg"
                  />
                </div>
                {state === 'running' ? (
                  <TermButton onClick={stop} label="Stop">
                    <Square size={13} strokeWidth={ICON_STROKE} aria-hidden />
                    Stop
                  </TermButton>
                ) : state === 'closed' ? (
                  <TermButton onClick={open} label="Open again">
                    Open again
                  </TermButton>
                ) : (
                  line.trim() !== '' && (
                    <TermButton type="submit" label="Run" disabled={state !== 'ready'}>
                      <CornerDownLeft size={13} strokeWidth={ICON_STROKE} aria-hidden />
                      Run
                    </TermButton>
                  )
                )}
              </form>
            )}
          </div>

          <div className="flex h-11 items-center gap-2 overflow-x-auto border-t border-white/10 px-4 whitespace-nowrap">
            {suggestions.length > 0 ? (
              suggestions.map((command) => (
                <button
                  key={command}
                  type="button"
                  onClick={() => take(command)}
                  className="max-w-80 shrink-0 truncate rounded-md bg-white/10 px-2 py-1 text-xs text-term-text transition-colors duration-150 ease-out hover:bg-white/20 focus-visible:ring-2 focus-visible:ring-white/60 focus-visible:outline-none"
                >
                  {command}
                </button>
              ))
            ) : (
              <span className="text-xs text-term-text/70 max-sm:hidden">Up and Down: history. Tab: take a suggestion. Ctrl+C: stop. Ctrl+L: clear.</span>
            )}
            {suggestions.length === 0 && (
              <span className="ml-auto flex items-center gap-1 max-sm:ml-0">
                {history.length > 0 && (
                  <TermButton onClick={forget} label="Clear history">
                    Clear history
                  </TermButton>
                )}
                {entries.length > 0 && (
                  <TermButton onClick={clear} label="Clear screen">
                    Clear screen
                  </TermButton>
                )}
              </span>
            )}
          </div>
        </div>

        <p id="terminal-keys" className="sr-only">
          Up and Down go through the commands run before. Tab takes the first suggestion, Escape hides the suggestions. Control C stops a command, Control L clears the screen.
        </p>
        <p role="status" className="sr-only">
          {suggestions.length > 0 ? `Suggestion: ${suggestions[0]!}` : ''}
        </p>
        <p className="mt-3 text-sm text-soft">
          Each command starts again in the release folder, so join steps that belong together with &amp;&amp;. A command cannot ask questions, and what it changes in the release is gone with the
          next deploy.
        </p>
      </Card>

      {ready.length > 0 && <ReadyCommands
          ready={ready}
          onPick={(command) => {
            take(command);
            input.current?.scrollIntoView({ block: 'nearest' });
          }}
        />}
    </div>
  );
}

/** One command, what it printed and how it ended. Memoized: only the last one changes while it prints. */
const EntryView = memo(function EntryView({ entry, canRun, onRun }: { entry: Entry; canRun: boolean; onRun: (command: string) => void }) {
  const spans = useMemo(() => coloredOutput(entry.output), [entry.output]);
  const { copied, copy } = useCopyAction(cleanOutput(entry.output));

  return (
    <div className="mb-3">
      <div className="[overflow-wrap:anywhere] whitespace-pre-wrap">
        <span className="text-term-stage">$ </span>
        {entry.command}
      </div>
      {entry.output !== '' && (
        <div className="[overflow-wrap:anywhere] whitespace-pre-wrap">
          {spans.map((span, index) => (
            <span key={index} className={`${span.color ? COLORS[span.color] : ''} ${span.bold ? 'font-medium' : ''}`}>
              {span.text}
            </span>
          ))}
        </div>
      )}
      {entry.end ? (
        <div className="flex flex-wrap items-center gap-x-2">
          <span className={entry.end.ok ? 'text-term-text/70' : 'text-term-err'}>{entry.end.text}</span>
          <TermButton onClick={() => onRun(entry.command)} disabled={!canRun} label={`Run again: ${entry.command}`}>
            <RotateCw size={13} strokeWidth={ICON_STROKE} aria-hidden />
            Run again
          </TermButton>
          {entry.output !== '' && (
            <TermButton onClick={copy} label={copied ? 'Copied' : 'Copy output'}>
              {copied ? <Check size={13} strokeWidth={ICON_STROKE} aria-hidden /> : <Copy size={13} strokeWidth={ICON_STROKE} aria-hidden />}
              {copied ? 'Copied' : 'Copy'}
            </TermButton>
          )}
        </div>
      ) : (
        <Running since={entry.startedAt} />
      )}
    </div>
  );
});

/** Hidden from screen readers, which would read out every second. */
function Running({ since }: { since: number }) {
  const [now, setNow] = useState(since);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <div aria-hidden className="text-term-text/70">
      Running{now - since >= 1000 ? ` ${String(Math.floor((now - since) / 1000))}s` : ''}
    </div>
  );
}

/** Asked before a command that destroys something. The focus is on Cancel, so a second Enter runs nothing. */
function Question({
  project,
  asking,
  canRun,
  onRun,
  onCancel,
}: {
  project: string;
  asking: { command: string; danger: string };
  canRun: boolean;
  onRun: () => void;
  onCancel: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);

  return (
    <div
      role="alertdialog"
      aria-labelledby="terminal-question"
      aria-describedby="terminal-danger"
      onKeyDown={(event) => {
        if (event.key === 'Escape') onCancel();
      }}
      className="rounded-lg border border-term-err/50 px-3 py-2.5 font-sans text-sm"
    >
      <p id="terminal-question" className="font-medium">
        Run this in {project}?
      </p>
      <p className="mt-1 font-mono text-[13px] [overflow-wrap:anywhere]">{asking.command}</p>
      <p id="terminal-danger" className="mt-1 text-term-err">
        {asking.danger}
      </p>
      <div className="mt-2.5 flex flex-wrap gap-2">
        <TermButton ref={cancel} boxed onClick={onCancel} label="Cancel">
          Cancel
        </TermButton>
        <TermButton boxed danger onClick={onRun} disabled={!canRun} label={`Run it in ${project}`}>
          Run it in {project}
        </TermButton>
      </div>
    </div>
  );
}

function ReadyCommands({ ready, onPick }: { ready: ReadyCommand[]; onPick: (command: string) => void }) {
  return (
    <Card>
      <CardHeader title="Ready-made commands" description="Pick one to put it on the line. It runs when you press Enter." />
      <ul className="mt-4 grid gap-2 sm:grid-cols-2">
        {ready.map(({ command, about }) => (
          <li key={command} className="min-w-0">
            <button
              type="button"
              onClick={() => onPick(command)}
              className="flex w-full flex-col items-start gap-0.5 rounded-xl bg-surface-2 px-3.5 py-2.5 text-left transition-colors duration-150 ease-out hover:bg-surface-3 focus-visible:ring-2 focus-visible:ring-focus focus-visible:outline-none"
            >
              <span className="w-full truncate font-mono text-sm text-ink" title={command}>
                {command}
              </span>
              <span className="text-xs text-soft">{about}</span>
            </button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** A button on the dark screen, which is dark in both themes. */
function TermButton({
  label,
  boxed = false,
  danger = false,
  children,
  ...rest
}: {
  label: string;
  boxed?: boolean;
  danger?: boolean;
  children: ReactNode;
  type?: 'button' | 'submit';
  disabled?: boolean;
  onClick?: () => void;
  ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <button
      type="button"
      {...rest}
      aria-label={label}
      className={`inline-flex h-7 max-w-full shrink-0 items-center gap-1.5 rounded-md px-2 font-sans text-xs font-medium transition-colors duration-150 ease-out focus-visible:ring-2 focus-visible:ring-white/60 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45 ${danger ? 'text-term-err' : 'text-term-text/80 hover:text-term-text'} ${boxed ? 'bg-white/10 hover:bg-white/20' : 'hover:bg-white/10'}`}
    >
      {children}
    </button>
  );
}
