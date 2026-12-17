/*
Copyright 2026 DoorDash, Inc.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

/**
 * The connection view: the two-stroke emblem, one concise current step and
 * the server being reached, with who manages it. The six-stage sequence
 * and a failure's diagnostics each open on demand, so a fast launch is
 * never slowed by them. A failure keeps its step, canonical error, remedy
 * and recovery actions in view.
 *
 * Main owns the connection. A live transition always wins over the reply
 * to an older read or action, so a slow initial read, Retry or IPC failure
 * can never overwrite newer truth. While the recovery chooser is open the
 * view reports it, so the app keeps it mounted through a reconnection.
 */
import { AgenticoMonogram } from './icons';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
} from 'react';
import {
  isConnectionErrorState,
  type ConnectionState,
  type ServerChoiceCandidate,
} from '../../../shared/ipc';
import { parseIpcError } from '../wizard/ipcError';
import { AgenticoActivityMark } from './AgenticoActivityMark';
import {
  EMPTY_HISTORY,
  failurePlan,
  headline,
  intendedServer,
  localityText,
  nextHistory,
  ownershipText,
  STAGE_STATE_META,
  stageRows,
  type AttemptHistory,
  type RecoveryAction,
} from './connectionModel';
import { ErrorSurface } from './ErrorSurface';
import { serverLabels, type ServerIdentity } from './serverLabels';
import { ServerSwitcher } from './ServerSwitcher';

/** Every status pairs a text label with a shape cue — never color alone. */
const STATUS_META: Record<ConnectionState['status'], { label: string; icon: string }> = {
  idle: { label: 'Idle', icon: '○' },
  'resolving-runtime': { label: 'Resolving', icon: '◌' },
  discovering: { label: 'Discovering', icon: '◌' },
  attaching: { label: 'Attaching', icon: '◐' },
  launching: { label: 'Launching', icon: '◐' },
  'waiting-health': { label: 'Waiting for health', icon: '◐' },
  connecting: { label: 'Authenticating', icon: '◐' },
  // User-decision state (not progress, not failure): the attempt pauses on
  // a choice the app cannot make for you.
  'awaiting-server-choice': { label: 'Choose a server', icon: '◉' },
  ready: { label: 'Connected', icon: '●' },
  incompatible: { label: 'Incompatible', icon: '⊘' },
  'resources-missing': { label: 'Resources missing', icon: '✕' },
  'launch-failed': { label: 'Launch failed', icon: '✕' },
  crashed: { label: 'Crashed', icon: '✕' },
  error: { label: 'Error', icon: '✕' },
};

const INITIAL_STATE: ConnectionState = {
  status: 'idle',
  stage: 'resolve-runtime',
  detail: 'Starting…',
  ownership: 'none',
};

function ipcFailureState(err: unknown): ConnectionState {
  // An unparseable rejection degrades to the catalog's IPC-unreachable
  // canonical; a recovered canonical payload (preload sentinel message) wins.
  return {
    status: 'error',
    stage: 'resolve-runtime',
    detail: 'Could not reach the application core.',
    ownership: 'none',
    error: parseIpcError(err),
  };
}

type Tone = 'progress' | 'paused' | 'error' | 'ready';

function toneOf(state: ConnectionState): Tone {
  if (isConnectionErrorState(state)) return 'error';
  if (state.status === 'awaiting-server-choice') return 'paused';
  if (state.status === 'ready') return 'ready';
  return 'progress';
}

/**
 * The connection state as main reports it. Live transitions are counted;
 * a reply is applied only when no transition arrived after its request was
 * sent, so it can never replace newer truth. Repeated activation of a
 * recovery action while one is in flight is ignored.
 */
function useConnectionFeed() {
  const [state, setState] = useState<ConnectionState>(INITIAL_STATE);
  const [history, setHistory] = useState<AttemptHistory>(EMPTY_HISTORY);
  const [pending, setPending] = useState(false);
  const live = useRef(0);
  const previous = useRef<ConnectionState | null>(null);
  const inflight = useRef(false);

  const apply = useCallback((next: ConnectionState) => {
    // Captured now: under batching the updater runs after later states.
    const before = previous.current;
    previous.current = next;
    setHistory((current) => nextHistory(current, before, next));
    setState(next);
  }, []);

  const request = useCallback(
    (run: () => Promise<ConnectionState>, options: { action?: boolean } = {}) => {
      if (options.action === true) {
        if (inflight.current) return;
        inflight.current = true;
        setPending(true);
      }
      const issuedAt = live.current;
      run()
        .then((next) => {
          if (live.current === issuedAt) apply(next);
        })
        .catch((err: unknown) => {
          if (live.current === issuedAt) apply(ipcFailureState(err));
        })
        .finally(() => {
          if (options.action === true) {
            inflight.current = false;
            setPending(false);
          }
        });
    },
    [apply],
  );

  useEffect(() => {
    const unsubscribe = window.agentico.onConnectionChanged((next) => {
      live.current += 1;
      apply(next);
    });
    request(() => window.agentico.getConnectionStatus());
    return unsubscribe;
  }, [apply, request]);

  return { state, history, pending, request };
}

/**
 * Peers for labelling: the known servers, read once per failure so a
 * duplicate or unnamed remote carries the same short ID as in the lists.
 */
function useServerPeers(failureKey: string | null): ServerIdentity[] {
  const [peers, setPeers] = useState<ServerIdentity[]>([]);
  useEffect(() => {
    if (failureKey === null) return;
    let alive = true;
    void window.agentico
      .listServers()
      .then((snapshot) => {
        if (alive) setPeers(snapshot.rows);
      })
      .catch(() => {
        // Labels fall back to names alone.
      });
    return () => {
      alive = false;
    };
  }, [failureKey]);
  return peers;
}

/**
 * Picker rows for registry-located locals just proved liveness in the scan,
 * so they omit a health verdict and read "Running"; remote candidates carry
 * the verdict of the one probe run while the snapshot was assembled.
 */
function candidateStateLabel(candidate: ServerChoiceCandidate): string {
  if (candidate.health === undefined || candidate.health === 'healthy') return 'Running';
  return candidate.health === 'unreachable' ? 'Unreachable' : 'Checking…';
}

/**
 * The startup chooser: an attach-only snapshot of the servers that were
 * running when discovery found more than one. It never selects on its own,
 * polls, adds or starts anything; choosing rechecks the server in main and
 * Retry rescans. Arrow keys, Home and End move a roving focus.
 */
function ServerChoiceList({
  candidates,
  disabled,
  onChoose,
}: {
  candidates: readonly ServerChoiceCandidate[];
  disabled: boolean;
  onChoose: (serverKey: string) => void;
}): ReactElement {
  const [highlight, setHighlight] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const labels = useMemo(() => serverLabels(candidates), [candidates]);

  // Follow keyboard navigation into focus; hover-only highlight never steals it.
  useEffect(() => {
    const list = listRef.current;
    if (list?.contains(document.activeElement)) {
      list.querySelectorAll('button')[highlight]?.focus();
    }
  }, [highlight]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const count = candidates.length;
    const moves: Record<string, (index: number) => number> = {
      ArrowDown: (index) => (index + 1) % count,
      ArrowUp: (index) => (index + count - 1) % count,
      Home: () => 0,
      End: () => count - 1,
    };
    const move = moves[event.key];
    if (move === undefined) return;
    event.preventDefault();
    setHighlight(move);
  };

  return (
    <div
      className="connection__picker"
      role="listbox"
      aria-label="Running Agentico servers"
      onKeyDown={onKeyDown}
      ref={listRef}
    >
      {candidates.map((candidate, index) => {
        const selected = index === highlight;
        const label = labels.get(candidate.serverKey)!;
        const location = label.location === null ? ' on a remote host' : ` at ${label.location}`;
        const health = candidateStateLabel(candidate);
        return (
          <button
            key={candidate.serverKey}
            type="button"
            role="option"
            aria-selected={selected}
            aria-disabled={disabled}
            tabIndex={selected ? 0 : -1}
            aria-label={`Connect to ${label.display}${location}`}
            className="connection__picker-row"
            data-selected={selected}
            onMouseEnter={() => setHighlight(index)}
            onFocus={() => setHighlight(index)}
            onClick={() => {
              if (!disabled) onChoose(candidate.serverKey);
            }}
          >
            <span className="connection__picker-primary" aria-hidden="true">
              <span className="connection__picker-name">{label.name}</span>
              {label.shortId !== null ? (
                <span className="server-switcher__short-id">{label.shortId}</span>
              ) : null}
              {candidate.kind === 'remote' ? (
                <span className="settings-panel__server-kind" data-kind="remote">
                  Remote
                </span>
              ) : null}
            </span>
            <span className="connection__picker-runtime" aria-hidden="true">
              {label.location ?? ''}
            </span>
            <span
              className="connection__picker-state"
              data-health={candidate.health ?? 'healthy'}
              aria-hidden="true"
            >
              {health}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function ConnectionShell({
  onChooserOpenChange,
}: {
  /** Reports the recovery chooser opening and closing to the app. */
  onChooserOpenChange?(open: boolean): void;
} = {}) {
  const { state, history, pending, request } = useConnectionFeed();
  const [stepsOpen, setStepsOpen] = useState(false);
  const stepsId = useId();
  const failure = isConnectionErrorState(state) ? state : null;
  const peers = useServerPeers(failure === null ? null : `${state.status}:${failure.error.code}`);
  const server = intendedServer(state, peers);
  const plan = failurePlan(state, peers);
  const rows = stageRows(state, history);
  const meta = STATUS_META[state.status];
  const ownership = ownershipText(state);
  const locality = localityText(state);
  const tone = toneOf(state);
  const currentIndex = rows.findIndex((row) => row.id === state.stage);
  const [chooserOpen, setChooserOpen] = useState(false);
  const onChooserOpenChangeRef = useRef(onChooserOpenChange);
  onChooserOpenChangeRef.current = onChooserOpenChange;
  const chooserChanged = useCallback((open: boolean) => {
    setChooserOpen(open);
    onChooserOpenChangeRef.current?.(open);
  }, []);
  // One chooser instance across failure and a connection restored beneath
  // it, so the open list, highlight and focus survive the reconnection.
  const chooser = (
    <ServerSwitcher
      key="choose"
      currentLabel=""
      tone={state.status === 'ready' ? 'ready' : 'error'}
      enabled
      variant="recovery"
      connectedKey={state.status === 'ready' ? (state.serverKey ?? null) : null}
      onOpenChange={chooserChanged}
    />
  );
  const actions =
    plan !== null
      ? plan.actions
      : state.status === 'ready' && chooserOpen
        ? ([{ kind: 'choose' }] as const)
        : null;

  const act = useCallback(
    (action: RecoveryAction) => {
      switch (action.kind) {
        case 'retry':
          request(() => window.agentico.retryConnection(), { action: true });
          return;
        case 'retry-switch':
        case 'back': {
          // Targeted: reattaches the named server only, never discovery.
          const serverKey = action.serverKey;
          request(() => window.agentico.switchConnectionServer({ serverKey }), { action: true });
          return;
        }
        case 'retry-start':
        case 'start-bundled':
          request(() => window.agentico.startLocalRuntime(), { action: true });
          return;
        case 'choose':
          return;
      }
    },
    [request],
  );

  const chooseServer = useCallback(
    (serverKey: string) =>
      request(() => window.agentico.chooseConnectionServer({ serverKey }), { action: true }),
    [request],
  );

  return (
    <section
      className="shell-card connection"
      aria-label="Agentico connection"
      data-tone={tone}
      data-status={state.status}
    >
      <header className="connection__header">
        <span className="connection__emblem" data-tone={tone}>
          <AgenticoActivityMark
            size={30}
            state={tone === 'progress' ? 'working' : tone === 'paused' ? 'waiting' : 'resting'}
          />
        </span>
        <div className="connection__heading">
          <h1 className="connection__title">
            <AgenticoMonogram size={20} />
            Agentico
          </h1>
          <p className="connection__headline">{headline(state, server)}</p>
        </div>
      </header>

      <p className="connection__status" role="status" aria-live="polite">
        <span className="connection__status-icon" data-status-icon aria-hidden="true">
          {meta.icon}
        </span>
        <span className="connection__status-label" data-status={state.status}>
          {meta.label}
        </span>
        <span className="connection__status-detail">{state.detail}</span>
      </p>

      <dl className="connection__identity">
        <div>
          <dt>Desktop</dt>
          <dd className="connection__mono">v{__APP_VERSION__}</dd>
        </div>
        <div>
          <dt>Server</dt>
          <dd>{server ?? 'Not chosen yet'}</dd>
        </div>
        <div>
          <dt>Server version</dt>
          <dd className="connection__mono">{state.serverBuild?.version ?? 'Not known yet'}</dd>
        </div>
        {locality !== null ? (
          <div>
            <dt>Location</dt>
            <dd>{locality}</dd>
          </div>
        ) : null}
        <div>
          <dt>Managed by</dt>
          <dd data-ownership={state.ownership}>
            <span className="connection__ownership">{ownership.label}</span>
            <span className="connection__explanation">{ownership.explanation}</span>
          </dd>
        </div>
      </dl>

      {state.status === 'awaiting-server-choice' ? (
        <ServerChoiceList
          candidates={state.candidates}
          disabled={pending}
          onChoose={chooseServer}
        />
      ) : null}

      {failure !== null && plan !== null ? (
        <div className="connection__failure">
          {/* The canonical error owns code, cause and remedy; its own
           * disclosure folds the bounded, redacted diagnostics. */}
          <ErrorSurface error={failure.error} variant="compact" />
          {plan.recoveryNote !== null ? (
            <p className="connection__note" data-kind="recovery">
              <span aria-hidden="true">
                {failure.recovery?.state === 'scheduled' ? '↻ ' : '■ '}
              </span>
              {plan.recoveryNote}
            </p>
          ) : null}
          {plan.credentialNote !== null ? (
            <p className="connection__note" data-kind="credentials">
              {plan.credentialNote}
            </p>
          ) : null}
          {plan.retryNote !== null ? (
            <p className="connection__note" data-kind="retry">
              {plan.retryNote}
            </p>
          ) : null}
        </div>
      ) : null}

      {actions !== null ? (
        <div className="connection__actions" aria-busy={pending}>
          {actions.map((action, index) =>
            action.kind === 'choose' ? (
              chooser
            ) : (
              <button
                key={`${action.kind}-${action.label}`}
                type="button"
                className={`setup-wizard__action connection-action${index === 0 ? ' setup-wizard__action--primary' : ''}`}
                data-primary={index === 0}
                aria-disabled={pending}
                onClick={() => {
                  if (!pending) act(action);
                }}
              >
                {action.label}
              </button>
            ),
          )}
        </div>
      ) : null}

      <div className="connection__steps">
        <button
          type="button"
          className="connection__steps-toggle"
          aria-expanded={stepsOpen}
          aria-controls={stepsId}
          onClick={() => setStepsOpen((open) => !open)}
        >
          <span aria-hidden="true">{stepsOpen ? '▾ ' : '▸ '}</span>
          Connection steps
        </button>
        <span className="connection__step-count">
          Step {currentIndex + 1} of {rows.length}: {rows[currentIndex]?.name}
        </span>
        {stepsOpen ? (
          <ol id={stepsId} className="connection__stage-list">
            {rows.map((row) => {
              const stateMeta = STAGE_STATE_META[row.state];
              return (
                <li key={row.id} className="connection__stage" data-state={row.state}>
                  <span className="connection__stage-symbol" aria-hidden="true">
                    {stateMeta.symbol}
                  </span>
                  <span className="connection__stage-name">{row.name}</span>
                  <span className="connection__stage-state">{stateMeta.word}</span>
                  <span className="connection__stage-note">{row.note}</span>
                </li>
              );
            })}
          </ol>
        ) : null}
      </div>
    </section>
  );
}
