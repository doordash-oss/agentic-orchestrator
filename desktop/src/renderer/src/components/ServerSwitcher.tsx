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
 * The live server switcher: the sidebar footer's current server acting as a
 * button that opens a popover of every known server (the live registry scan
 * union the persisted known-servers list, health-probed only while open).
 * Choosing a healthy other server switches immediately; a stopped bundled
 * runtime offers one distinct Start action. The same popover is the
 * recovery chooser on the connection view ("Choose another server") and on
 * a failed readiness read, where the connected server stays marked current.
 *
 * Rows are tracked by server identity, so keyboard focus follows a server
 * when health results reorder the list. A row that vanishes or whose action
 * changes from attach to Start is announced and focus moves to the list
 * itself; a press or Enter begun on the old action never launches the new
 * one. Add Server opens Settings, which needs a connection.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import type { ServerListRow, ServerListSnapshot } from '../../../shared/ipc';
import { ServersIcon } from './icons';
import { serverLabels, type ServerLabel } from './serverLabels';
import { ToolbarPopover, ToolbarPopoverAnchor } from './ToolbarPopover';

const HEALTH_LABEL: Record<ServerListRow['health'], string> = {
  healthy: 'Available',
  unreachable: 'Unreachable',
  probing: 'Checking…',
};

/** The bundled runtime's fixed display name across the switcher and Settings. */
export const BUNDLED_RUNTIME_LABEL = 'This machine';

/**
 * A popover row: a listed server, or the bundled runtime when it is not
 * running (a persisted list row may still exist for it). Choosing the
 * latter starts the bundled runtime instead of switching to a live server.
 */
type SwitcherItem =
  | { kind: 'server'; key: string; row: ServerListRow }
  | { kind: 'bundled-stopped'; key: string; runtimeDir: string };

type ListLoad =
  { phase: 'loading' } | { phase: 'failed' } | { phase: 'loaded'; snapshot: ServerListSnapshot };

function switcherItems(snapshot: ServerListSnapshot): SwitcherItem[] {
  const bundled = snapshot.bundled;
  const items: SwitcherItem[] = snapshot.rows.map((row) =>
    bundled !== undefined && !bundled.running && !row.current && row.serverKey === bundled.serverKey
      ? { kind: 'bundled-stopped', key: row.serverKey, runtimeDir: bundled.runtimeDir }
      : { kind: 'server', key: row.serverKey, row },
  );
  if (bundled !== undefined && !snapshot.rows.some((row) => row.serverKey === bundled.serverKey)) {
    items.push({ kind: 'bundled-stopped', key: bundled.serverKey, runtimeDir: bundled.runtimeDir });
  }
  return items;
}

function itemLabel(item: SwitcherItem, labels: Map<string, ServerLabel>): string {
  return item.kind === 'bundled-stopped'
    ? BUNDLED_RUNTIME_LABEL
    : (labels.get(item.key)?.display ?? item.key);
}

interface ServerSwitcherProps {
  /** Footer text: the connected server's display name (or generic label). */
  currentLabel: string;
  /** The existing footer tone contract: ready | progress | error. */
  tone: string;
  /** Whether server selection is available on the hosting surface. */
  enabled: boolean;
  /**
   * `footer` is the connected workspace's control. `recovery` is the
   * disconnected connection view's "Choose another server": nothing is
   * current there until `connectedKey` reports a restored connection.
   * `readiness` is the same chooser on a connected server whose readiness
   * read failed, so the connected row stays marked current.
   */
  variant?: 'footer' | 'recovery' | 'readiness';
  /** Recovery only: the server a connection was restored to while open. */
  connectedKey?: string | null;
  /** Route-and-focus signal from the global "Switch Server…" command. */
  openRequest?: { id: number } | null;
  /**
   * Fires once an openRequest has been consumed, so the owner can clear the
   * signal: this same control is re-homed across a breakpoint, and a stale
   * id would otherwise reopen the popover on the remount.
   */
  onRouteHandled?(): void;
  /** Reports the chooser opening and closing to the hosting surface. */
  onOpenChange?(open: boolean): void;
}

export function ServerSwitcher({
  currentLabel,
  tone,
  enabled,
  variant = 'footer',
  connectedKey = null,
  openRequest = null,
  onRouteHandled,
  onOpenChange,
}: ServerSwitcherProps) {
  const [open, setOpen] = useState(false);
  const [load, setLoad] = useState<ListLoad>({ phase: 'loading' });
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [highlightKey, setHighlightKey] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const handledRoute = useRef<number | null>(null);
  const addNoteId = useId();
  const connected = variant !== 'recovery' || connectedKey !== null;

  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  useEffect(() => {
    onOpenChangeRef.current?.(open);
  }, [open]);
  useEffect(() => () => onOpenChangeRef.current?.(false), []);

  const items = useMemo(() => {
    if (load.phase !== 'loaded') return null;
    const snapshot = load.snapshot;
    // The recovery chooser has no current server until one is restored:
    // a failure can retain the last identity, which must not disable a
    // retry or Start.
    const rows =
      variant === 'recovery'
        ? snapshot.rows.map((row) => ({ ...row, current: row.serverKey === connectedKey }))
        : snapshot.rows;
    return switcherItems({ ...snapshot, rows });
  }, [connectedKey, load, variant]);

  const labels = useMemo(
    () => serverLabels(items?.flatMap((item) => (item.kind === 'server' ? [item.row] : [])) ?? []),
    [items],
  );

  // The latest rows for event handlers, so an activation is judged against
  // what the row offers now rather than when the handler was created.
  const itemsRef = useRef<SwitcherItem[] | null>(items);
  itemsRef.current = items;

  // The global command focuses and opens this control; a repeated route for
  // the same id is a no-op exactly like the shell's own routed requests.
  useEffect(() => {
    if (openRequest === null || !enabled) return;
    if (handledRoute.current === openRequest.id) return;
    handledRoute.current = openRequest.id;
    anchorRef.current?.focus();
    setOpen(true);
    onRouteHandled?.();
  }, [enabled, openRequest, onRouteHandled]);

  // All health probing is bounded by the popover's open lifetime: opening
  // kicks an immediate round, closing stops every poll.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoad((current) => (current.phase === 'failed' ? { phase: 'loading' } : current));
    void window.agentico
      .listServers()
      .then((next) => {
        if (alive) setLoad({ phase: 'loaded', snapshot: next });
      })
      .catch(() => {
        if (alive) {
          setLoad((current) => (current.phase === 'loaded' ? current : { phase: 'failed' }));
        }
      });
    void window.agentico
      .probeServers({ open: true })
      .then((next) => {
        if (alive) setLoad({ phase: 'loaded', snapshot: next });
      })
      .catch(() => {
        // Rows keep their last verdict; the list read above owns failure.
      });
    const unsubscribe = window.agentico.onServersChanged((next) => {
      if (alive) setLoad({ phase: 'loaded', snapshot: next });
    });
    return () => {
      alive = false;
      unsubscribe();
      void window.agentico.probeServers({ open: false }).catch(() => {});
    };
  }, [open, loadAttempt]);

  // Follow the highlighted server through list changes. A vanished row, or
  // one whose action turned from attach into Start, is announced and focus
  // falls back to the list itself instead of landing on a neighbour.
  const previousItems = useRef<Map<string, SwitcherItem['kind']> | null>(null);
  useEffect(() => {
    if (items === null) return;
    const previous = previousItems.current;
    previousItems.current = new Map(items.map((item) => [item.key, item.kind]));
    if (previous === null || highlightKey === null) return;
    const before = previous.get(highlightKey);
    if (before === undefined) return;
    const now = items.find((item) => item.key === highlightKey);
    if (now === undefined) {
      setAnnouncement('The highlighted server is no longer listed.');
    } else if (before !== now.kind && now.kind === 'bundled-stopped') {
      setAnnouncement(`${BUNDLED_RUNTIME_LABEL} stopped. Its action is now Start.`);
    } else {
      return;
    }
    const hadFocus = listRef.current?.contains(document.activeElement) === true;
    setHighlightKey(null);
    if (hadFocus) listRef.current?.focus();
  }, [highlightKey, items]);

  // A connection restored while the recovery chooser is open is announced
  // once; the list, the highlight and focus stay exactly where they were.
  const announcedConnected = useRef<string | null>(null);
  useEffect(() => {
    if (!open || variant !== 'recovery' || connectedKey === null) return;
    if (announcedConnected.current === connectedKey) return;
    announcedConnected.current = connectedKey;
    const row = items?.find((item) => item.key === connectedKey);
    const name = row === undefined ? 'the server' : itemLabel(row, labels);
    setAnnouncement(`Connected to ${name} again. Press Escape to return to it.`);
  }, [connectedKey, items, labels, open, variant]);

  // Keyboard navigation moves real focus with the highlight.
  const focusKey = useRef<string | null>(null);
  useEffect(() => {
    if (focusKey.current === null) return;
    const key = focusKey.current;
    focusKey.current = null;
    listRef.current
      ?.querySelector<HTMLButtonElement>(`[data-server-key="${CSS.escape(key)}"]`)
      ?.focus();
  });

  /** What a press or key began on: a change before activation cancels it. */
  const armed = useRef<{ key: string; kind: SwitcherItem['kind'] } | null>(null);
  const arm = (key: string): void => {
    const item = itemsRef.current?.find((entry) => entry.key === key);
    armed.current = item === undefined ? null : { key, kind: item.kind };
  };

  const choose = useCallback(
    (key: string) => {
      const item = itemsRef.current?.find((entry) => entry.key === key);
      const began = armed.current;
      armed.current = null;
      if (item === undefined) return;
      if (began !== null && began.key === key && began.kind !== item.kind) {
        // The row changed under a pending press: never run the new action.
        return;
      }
      if (item.kind === 'bundled-stopped') {
        // Start (and attach to) the bundled runtime; a plain switch would
        // only re-check the registry and never spawn.
        setOpen(false);
        anchorRef.current?.focus();
        void window.agentico.startLocalRuntime().catch(() => {
          // The connection view owns the failure surface.
        });
        return;
      }
      const row = item.row;
      const current = variant === 'recovery' ? row.serverKey === connectedKey : row.current;
      if (current || row.health !== 'healthy') return;
      setOpen(false);
      anchorRef.current?.focus();
      void window.agentico.switchConnectionServer({ serverKey: row.serverKey }).catch(() => {
        // The connection view owns the failure surface; the popover is
        // closed either way.
      });
    },
    [connectedKey, variant],
  );

  // The only way to teach the app a new server from the switcher: close and
  // deep-link to Settings → Servers with the paste field focused.
  const addServer = useCallback(() => {
    if (!connected) return;
    setOpen(false);
    anchorRef.current?.focus();
    void window.agentico
      .openSettingsWindow({ section: 'servers', focus: 'add-server' })
      .catch(() => {
        // Opening settings is best-effort; the popover is closed either way.
      });
  }, [connected]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const list = items ?? [];
    if (list.length === 0) return;
    if (event.key === 'Enter' || event.key === ' ') {
      const key = (event.target as HTMLElement).dataset.serverKey;
      if (key !== undefined) arm(key);
      return;
    }
    const index = list.findIndex((item) => item.key === highlightKey);
    let next: number | null = null;
    if (event.key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % list.length;
    else if (event.key === 'ArrowUp') {
      next = index < 0 ? list.length - 1 : (index + list.length - 1) % list.length;
    } else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = list.length - 1;
    if (next === null) return;
    event.preventDefault();
    const key = list[next]!.key;
    focusKey.current = key;
    setHighlightKey(key);
  };

  const tabStop = items?.some((item) => item.key === highlightKey)
    ? highlightKey
    : (items?.[0]?.key ?? null);

  return (
    <ToolbarPopoverAnchor
      className={variant === 'footer' ? 'sidebar__server' : 'shell-card__server-switcher'}
    >
      <button
        ref={anchorRef}
        type="button"
        className={
          variant === 'footer'
            ? 'sidebar__server-control'
            : 'setup-wizard__action connection-action'
        }
        title={variant === 'footer' ? currentLabel + ' — switch server' : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={
          variant === 'footer' ? `${currentLabel} — switch server` : 'Choose another server'
        }
        disabled={!enabled}
        onClick={() => setOpen((value) => !value)}
      >
        {variant === 'footer' ? (
          <>
            <ServersIcon width={16} height={16} className="sidebar__server-icon" />
            <span className="sidebar__server-dot" aria-hidden="true" data-tone={tone}>
              ●
            </span>
            <span className="sidebar__server-name">{currentLabel}</span>
          </>
        ) : (
          'Choose another server'
        )}
      </button>
      <ToolbarPopover
        open={open}
        label="Switch server"
        className="server-switcher"
        anchorRef={anchorRef}
        onDismiss={() => setOpen(false)}
      >
        <p className="server-switcher__announcement" role="status" aria-live="polite">
          {announcement}
        </p>
        {load.phase === 'loading' ? (
          <p className="server-switcher__state" data-state="loading">
            <span aria-hidden="true">◌ </span>Checking servers…
          </p>
        ) : load.phase === 'failed' ? (
          <div className="server-switcher__state" data-state="failed">
            <p>
              <span aria-hidden="true">✕ </span>The server list could not be read.
            </p>
            <button
              type="button"
              className="setup-wizard__action server-switcher__retry"
              onClick={() => setLoadAttempt((value) => value + 1)}
            >
              Retry
            </button>
          </div>
        ) : items === null || items.length === 0 ? (
          <p className="server-switcher__state" data-state="empty">
            No servers are known yet.
          </p>
        ) : (
          <div
            className="server-switcher__list"
            role="listbox"
            aria-label="Servers"
            tabIndex={-1}
            onKeyDown={onKeyDown}
            ref={listRef}
          >
            {items.map((item) => (
              <SwitcherRow
                key={item.key}
                item={item}
                label={labels.get(item.key) ?? null}
                current={
                  item.kind === 'server' &&
                  (variant === 'recovery' ? item.key === connectedKey : item.row.current)
                }
                selected={item.key === highlightKey}
                tabStop={item.key === tabStop}
                onHighlight={() => setHighlightKey(item.key)}
                onArm={() => arm(item.key)}
                onChoose={() => choose(item.key)}
              />
            ))}
          </div>
        )}
        <div className="server-switcher__footer">
          <button
            type="button"
            className="server-switcher__row server-switcher__add"
            aria-disabled={!connected}
            {...(connected ? {} : { 'aria-describedby': addNoteId })}
            onClick={addServer}
          >
            <span className="server-switcher__primary">Add Server…</span>
          </button>
          {connected ? null : (
            <p id={addNoteId} className="server-switcher__note">
              Adding a server happens in Settings, which opens once Agentico is connected.
            </p>
          )}
        </div>
      </ToolbarPopover>
    </ToolbarPopoverAnchor>
  );
}

function SwitcherRow({
  item,
  label,
  current,
  selected,
  tabStop,
  onHighlight,
  onArm,
  onChoose,
}: {
  item: SwitcherItem;
  label: ServerLabel | null;
  current: boolean;
  selected: boolean;
  tabStop: boolean;
  onHighlight(): void;
  onArm(): void;
  onChoose(): void;
}) {
  const common = {
    type: 'button' as const,
    role: 'option',
    'aria-selected': selected,
    tabIndex: tabStop ? 0 : -1,
    className: 'server-switcher__row',
    'data-server-key': item.key,
    'data-selected': selected,
    onMouseEnter: onHighlight,
    onFocus: onHighlight,
    onPointerDown: onArm,
    onClick: onChoose,
  };
  if (item.kind === 'bundled-stopped') {
    // The bundled runtime is not running: the row's action is Start, so it
    // is never disabled.
    return (
      <button
        {...common}
        aria-disabled={false}
        aria-label={`${BUNDLED_RUNTIME_LABEL} at ${item.runtimeDir} — Not running`}
        data-health="stopped"
        data-current={false}
        data-bundled="true"
      >
        <span className="server-switcher__check" aria-hidden="true"></span>
        <span className="server-switcher__primary" aria-hidden="true">
          <span className="server-switcher__name">{BUNDLED_RUNTIME_LABEL}</span>
        </span>
        <span className="server-switcher__runtime" aria-hidden="true">
          {item.runtimeDir}
        </span>
        <span className="server-switcher__status" data-health="stopped" aria-hidden="true">
          Start
        </span>
      </button>
    );
  }
  const row = item.row;
  const reachable = !current && row.health === 'healthy';
  const name = label?.name ?? row.serverKey;
  const display = label?.display ?? name;
  const status = current ? 'Connected' : HEALTH_LABEL[row.health];
  // Remote rows have no local runtime dir to disambiguate by.
  const where = label?.location ?? null;
  return (
    <button
      {...common}
      aria-disabled={!reachable}
      aria-label={`${display}${where === null ? '' : ` at ${where}`} — ${status}`}
      data-health={row.health}
      data-current={current}
    >
      <span className="server-switcher__check" aria-hidden="true">
        {current ? '✓' : ''}
      </span>
      <span className="server-switcher__primary" aria-hidden="true">
        <span className="server-switcher__name">{name}</span>
        {label?.shortId != null ? (
          <span className="server-switcher__short-id">{label.shortId}</span>
        ) : null}
        {row.kind === 'remote' ? (
          <span className="settings-panel__server-kind" data-kind="remote">
            Remote
          </span>
        ) : null}
        {row.serverUpdate?.available === true ? (
          <span className="settings-panel__server-kind" data-kind="update">
            v{row.serverUpdate.latest} available
          </span>
        ) : null}
      </span>
      <span className="server-switcher__runtime" aria-hidden="true">
        {where ?? ''}
      </span>
      <span
        className="server-switcher__status"
        data-health={current ? 'current' : row.health}
        aria-hidden="true"
      >
        {status}
      </span>
    </button>
  );
}
