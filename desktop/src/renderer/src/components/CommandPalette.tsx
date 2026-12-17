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

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  COMMAND_CATALOGUE,
  FEATURE_COMMANDS,
  NO_ACTIVE_FEATURE_REASON,
  commandAccelerator,
  commandById,
  displayAccelerator,
  featureCommandViews,
  isMacPlatform,
  type CommandDescriptor,
  type CommandGroup,
  type CommandId,
  type FeatureCommandId,
  type FeatureCommandView,
} from '../../../shared/commands';
import {
  activeFeatureCommandTarget,
  featureCommandOwnerOf,
  registerFeaturePaletteOpener,
  runFeatureCommand,
  subscribeFeatureCommandTarget,
} from '../features/featureCommands';
import { displayPhaseLabel, displayStatusLabel } from '../features/featureView';
import { DEFAULT_RUNTIME_ID } from '../../../shared/ipc';
import type { AppRouteEvent, FeatureSummaryView, RoutedRequest } from '../../../shared/ipc';
import { useConnectionState } from '../hooks';
import { defined } from '../../../shared/defined';
import {
  blockingModalOpen,
  useSessionNavigation,
  useSessionNavigationVersion,
} from '../navigation/sessionNavigation';
import { HISTORY_BLOCKED_REASON } from '../navigation/blockingModal';
import { openDismissLayer, ownsEscape } from './dismissLayers';
import { closeTransientPopover } from './transientPopover';

/**
 * The palette lists two kinds of row: the command catalogue, grouped by its own
 * groups, and the live feature list under a group of its own — so ⌘K is one
 * search box for "what can I do" and "where do I go".
 */
type PaletteGroup = CommandGroup | 'feature-nav';

interface PaletteEntry {
  id: CommandId | `feature-nav.${string}`;
  label: string;
  group: PaletteGroup;
  /** Secondary matchable text: a feature's status and phase. */
  detail?: string;
  accelerator?: string;
  disabled?: boolean;
  disabledReason?: string;
  run(): Promise<void> | void;
}

const GROUP_LABELS: Record<PaletteGroup, string> = {
  'feature-nav': 'Features',
  window: 'Window',
  file: 'File',
  navigation: 'Navigation',
  view: 'View',
  attention: 'Attention',
  assistant: 'Assistant',
  feature: 'Feature',
  bulk: 'Bulk',
};

export function CommandPalette({
  ready,
  setupIncomplete = false,
  routeRequest,
  onRoute,
}: {
  ready: boolean;
  /** True while the shell is in partial-readiness mode: the only time Setup… is listed. */
  setupIncomplete?: boolean;
  routeRequest: RoutedRequest | null;
  onRoute(event: AppRouteEvent): void;
}) {
  const [open, setOpen] = useState(false);
  const connection = useConnectionState();
  const navigation = useSessionNavigation();
  // Subscribing re-renders the palette whenever a history position changes.
  useSessionNavigationVersion(navigation);
  const historyServerKey = connection.serverKey ?? DEFAULT_RUNTIME_ID;
  const canGoBack = navigation.backTarget(historyServerKey) !== null;
  const canGoForward = navigation.forwardTarget(historyServerKey) !== null;
  // Whether a modal was already open beneath the palette when it opened:
  // nothing navigates under that one, so Back and Forward say why.
  const [modalBeneath, setModalBeneath] = useState(false);
  const history = useMemo(
    () => ({ back: canGoBack, forward: canGoForward, blocked: modalBeneath }),
    [canGoBack, canGoForward, modalBeneath],
  );
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [activeFeatureId, setActiveFeatureId] = useState<string | null>(null);
  // The selected feature's verbs as its visible owner presents them, or null
  // while they are unknown.
  const [activeCommands, setActiveCommands] = useState<readonly FeatureCommandView[] | null>(null);
  // The owner those verbs were read from; a row hands it back on activation.
  const [activeContext, setActiveContext] = useState<string | null>(null);
  // “Why unavailable?” opens at the Feature group, its first row highlighted.
  const [openAtFeature, setOpenAtFeature] = useState(false);
  const [features, setFeatures] = useState<readonly FeatureSummaryView[]>([]);
  const [activeId, setActiveId] = useState<PaletteEntry['id'] | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const selectedRef = useRef<HTMLButtonElement | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);

  const close = useCallback((options: { restoreFocus?: boolean } = {}) => {
    setOpen(false);
    setOpenAtFeature(false);
    setQuery('');
    // A successful route to a feature hands focus to that destination; the
    // closing palette must not pull it back to the opener.
    if (options.restoreFocus === false) return;
    // Return focus to the opener only if nothing claimed it meanwhile: a
    // routed command that focuses its own control (Switch Server…) keeps it.
    requestAnimationFrame(() => {
      const active = document.activeElement;
      const unclaimed =
        active === null ||
        active === document.body ||
        (dialogRef.current?.contains(active) ?? false);
      if (unclaimed) returnFocus.current?.focus();
    });
  }, []);

  /** Only the latest list read may land; an older one never replaces it. */
  const featureReadRef = useRef(0);
  const refreshFeatures = useCallback(() => {
    const read = ++featureReadRef.current;
    window.agentico
      .listFeatures()
      .then((list) => {
        if (read === featureReadRef.current) setFeatures(list.features);
      })
      .catch(() => {
        // A failed refresh keeps the results already showing.
      });
  }, []);

  const openPalette = useCallback(() => {
    returnFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setModalBeneath(blockingModalOpen());
    setOpen(true);
  }, []);

  useEffect(() => {
    // Opened last, the palette is the innermost layer while it is open.
    const layer = open ? openDismissLayer(() => dialogRef.current) : null;
    // The palette is modal: the inbox, a switcher or a row's details close.
    if (open) closeTransientPopover();
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        if (isEditingShortcutTarget(event.target)) {
          return;
        }
        event.preventDefault();
        openPalette();
      }
      if (event.key === 'Escape' && layer !== null && ownsEscape(layer.token, event)) {
        event.preventDefault();
        close();
      }
    };
    // The feature list follows the runtime while the palette is open, so a
    // result that moves keeps its identity under the highlight.
    const unsubscribe = open
      ? window.agentico.onAppEvent((event) => {
          if (event.type !== 'invalidated') return;
          if (event.kind === 'resync' || event.kind.startsWith('feature')) refreshFeatures();
        })
      : () => {};
    window.addEventListener('keydown', onKeyDown);
    return () => {
      unsubscribe();
      window.removeEventListener('keydown', onKeyDown);
      layer?.close();
    };
  }, [close, open, openPalette, refreshFeatures]);

  useEffect(() => {
    if (routeRequest?.event.target === 'palette') {
      setOpenAtFeature(routeRequest.event.paletteGroup === 'feature');
      openPalette();
    }
  }, [openPalette, routeRequest]);

  useEffect(
    () =>
      registerFeaturePaletteOpener(() => {
        setOpenAtFeature(true);
        openPalette();
      }),
    [openPalette],
  );

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => inputRef.current?.focus());
    let alive = true;
    const selectedFeatureId = selectedFeatureIdFromDom();
    // The mounted cockpit already holds the authoritative catalogue for what is
    // selected, and holds it synchronously — so the Feature group is correct on
    // the very frame the palette opens instead of after a settings-plus-snapshot
    // round trip. The async read below still runs, both to resolve a selection
    // the DOM cannot see and to cover a selection with no cockpit mounted.
    const mounted = activeFeatureCommandTarget();
    const seededId = selectedFeatureId ?? mounted?.featureId ?? null;
    setActiveFeatureId(seededId);
    // The visible owner is authoritative: while it is mounted for the
    // selection, its verbs follow every change it announces, and neither the
    // saved selection nor a late independent read can replace them.
    const ownerShown = (): boolean => {
      const current = activeFeatureCommandTarget();
      return current !== null && current.featureId === seededId;
    };
    const followOwner = (): void => {
      const current = activeFeatureCommandTarget();
      if (current !== null && current.featureId === seededId) {
        setActiveCommands(current.commands);
        setActiveContext(current.context);
      }
    };
    setActiveCommands(ownerShown() ? (mounted?.commands ?? null) : null);
    setActiveContext(ownerShown() ? (mounted?.context ?? null) : null);
    const unsubscribeOwner = subscribeFeatureCommandTarget(() => {
      if (alive) followOwner();
    });
    if (seededId === null || !ownerShown()) {
      window.agentico
        .getSettings()
        .then((settings) => {
          // The selection is scoped to the connected server's identity key.
          const scoped = settings.shell.featureByServer[connection.serverKey ?? DEFAULT_RUNTIME_ID];
          const activeId = selectedFeatureId ?? scoped ?? null;
          if (alive && !ownerShown()) setActiveFeatureId(activeId);
          if (activeId === null) return null;
          return window.agentico.getFeature(activeId);
        })
        .then((feature) => {
          if (!alive || ownerShown()) return;
          setActiveContext(null);
          setActiveCommands(
            feature === null
              ? null
              : featureCommandViews(feature.actions, featureCommandOwnerOf(feature), {
                  hasSelection: true,
                }),
          );
        })
        .catch(() => {
          if (alive && !ownerShown()) setActiveCommands(null);
        });
    }
    // Navigating to a feature by name needs the whole list, not just the
    // selection; the runtime owns it, so it is fetched per open.
    setFeatures([]);
    refreshFeatures();
    return () => {
      alive = false;
      unsubscribeOwner();
      featureReadRef.current += 1;
    };
  }, [open, connection.serverKey, refreshFeatures]);

  const entries = useMemo(
    () =>
      buildEntries({
        ready,
        setupIncomplete,
        history,
        activeFeatureId,
        activeCommands,
        activeContext,
        openAtFeature,
        onRoute,
        close,
      }),
    [
      activeFeatureId,
      activeCommands,
      activeContext,
      close,
      history,
      onRoute,
      openAtFeature,
      ready,
      setupIncomplete,
    ],
  );

  const featureEntries = useMemo(
    () => featureNavEntries(features, onRoute, close),
    [close, features, onRoute],
  );

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    // Feature rows are a search result, not a browsable list: with no query the
    // palette stays the command catalogue it has always been, and the sidebar
    // remains the place to browse features.
    if (needle === '') return entries;
    return [
      ...rankedFeatureMatches(featureEntries, needle),
      ...entries.filter((entry) => matches(entry, needle)),
    ];
  }, [entries, featureEntries, query]);

  // The highlight follows an identity, so a result list that reorders or
  // refreshes underneath keeps the same row active; a new query starts over.
  useEffect(() => {
    setActiveId(null);
  }, [query, open]);

  // Arrow keys walk every row, disabled ones included, so a disabled verb's
  // reason is read where it stands; the default highlight is the first row
  // that can run (or, opened at Feature, the first feature verb).
  const selectable = filtered;
  const defaultEntry = openAtFeature
    ? (filtered.find((entry) => entry.group === 'feature') ?? filtered[0])
    : (filtered.find((entry) => entry.disabled !== true) ?? filtered[0]);
  const activeEntry = selectable.find((entry) => entry.id === activeId) ?? defaultEntry;
  const activeIndex = activeEntry === undefined ? 0 : selectable.indexOf(activeEntry);
  const setActiveIndex = (update: (current: number) => number): void => {
    const next = selectable[update(activeIndex)];
    if (next !== undefined) setActiveId(next.id);
  };

  // The highlighted row is the only keyboard-focus signifier the palette has —
  // focus itself stays in the search input — so it has to follow the arrow keys
  // into view. The list overflows well before the catalogue ends.
  useEffect(() => {
    selectedRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [activeEntry?.id]);

  if (!open) return null;

  const runEntry = async (entry: PaletteEntry): Promise<void> => {
    if (entry.disabled === true || busy) return;
    setBusy(true);
    try {
      await entry.run();
    } finally {
      setBusy(false);
    }
  };

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((current) =>
        selectable.length === 0 ? 0 : (current + 1) % selectable.length,
      );
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((current) =>
        selectable.length === 0 ? 0 : (current - 1 + selectable.length) % selectable.length,
      );
    } else if (event.key === 'Enter' && activeEntry !== undefined) {
      event.preventDefault();
      void runEntry(activeEntry);
    }
  };

  return (
    <div className="command-palette__backdrop" role="presentation" onMouseDown={() => close()}>
      <div
        ref={dialogRef}
        className="command-palette"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <input
          ref={inputRef}
          className="command-palette__input"
          role="combobox"
          aria-expanded="true"
          aria-controls="command-palette-list"
          aria-autocomplete="list"
          {...defined(
            'aria-activedescendant',
            activeEntry === undefined ? undefined : paletteOptionId(activeEntry.id),
          )}
          aria-label="Search features and commands"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onInputKeyDown}
          placeholder="Search features and commands"
        />
        <div
          id="command-palette-list"
          className="command-palette__list"
          role="listbox"
          aria-label="Commands"
        >
          {filtered.length === 0 ? (
            <p className="command-palette__empty">No features or commands match.</p>
          ) : (
            grouped(filtered).map(([group, groupEntries]) => (
              <section
                key={group}
                className="command-palette__group"
                aria-label={GROUP_LABELS[group]}
              >
                <h2>{GROUP_LABELS[group]}</h2>
                {groupEntries.map((entry) => {
                  const selected = activeEntry?.id === entry.id;
                  return (
                    <button
                      key={entry.id}
                      id={paletteOptionId(entry.id)}
                      ref={selected ? selectedRef : undefined}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className="command-palette__item"
                      disabled={entry.disabled === true || busy}
                      data-selected={selected}
                      onMouseEnter={() => {
                        setActiveId(entry.id);
                      }}
                      onClick={() => void runEntry(entry)}
                    >
                      <span className="command-palette__item-label">{entry.label}</span>
                      {entry.detail !== undefined ? (
                        <span className="command-palette__item-reason">{entry.detail}</span>
                      ) : null}
                      {entry.disabledReason !== undefined ? (
                        <span className="command-palette__item-reason">{entry.disabledReason}</span>
                      ) : null}
                      {entry.accelerator !== undefined ? (
                        <kbd>{displayAccelerator(entry.accelerator)}</kbd>
                      ) : null}
                    </button>
                  );
                })}
              </section>
            ))
          )}
        </div>
        <footer className="command-palette__footer" aria-hidden="true">
          <span>
            <kbd>↑</kbd> <kbd>↓</kbd> Navigate
          </span>
          <span>
            <kbd>Enter</kbd> Select
          </span>
          <span>
            <kbd>Esc</kbd> Close
          </span>
        </footer>
      </div>
    </div>
  );
}

function matches(entry: PaletteEntry, needle: string): boolean {
  return `${entry.label} ${GROUP_LABELS[entry.group]} ${entry.detail ?? ''} ${entry.disabledReason ?? ''}`
    .toLocaleLowerCase()
    .includes(needle);
}

/**
 * Feature matches on name, with the rows whose name starts with the needle
 * ahead of the rest — typing the first letters of a feature puts it under the
 * cursor, so Enter opens it without an arrow key.
 */
function rankedFeatureMatches(entries: PaletteEntry[], needle: string): PaletteEntry[] {
  const scored = entries.flatMap((entry) => {
    const name = entry.label.toLocaleLowerCase();
    if (name.startsWith(needle)) return [{ entry, rank: 0 }];
    if (name.includes(needle)) return [{ entry, rank: 1 }];
    return matches(entry, needle) ? [{ entry, rank: 2 }] : [];
  });
  return scored.sort((a, b) => a.rank - b.rank).map((match) => match.entry);
}

/** The first repository and how many more, e.g. "web-app +2". */
function repositoryLabel(feature: FeatureSummaryView): string | undefined {
  const [first, ...rest] = feature.repos;
  if (first === undefined) return undefined;
  return rest.length > 0 ? `${first} +${rest.length}` : first;
}

/**
 * Rows that select a feature through the navigation owner, the same as
 * clicking it in the list. Features that share a name also show their
 * first repository and extra count, plus a short identifier when even that
 * is shared, so the intended one can be told apart before opening it.
 */
function featureNavEntries(
  features: readonly FeatureSummaryView[],
  onRoute: (event: AppRouteEvent) => void,
  close: (options?: { restoreFocus?: boolean }) => void,
): PaletteEntry[] {
  const byName = new Map<string, FeatureSummaryView[]>();
  for (const feature of features) {
    const key = feature.name.trim().toLocaleLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), feature]);
  }
  return features.map((feature) => {
    const phase = displayPhaseLabel(feature.currentPhase);
    const parts = [
      phase === ''
        ? displayStatusLabel(feature.status)
        : `${displayStatusLabel(feature.status)} · ${phase}`,
    ];
    const namesakes = byName.get(feature.name.trim().toLocaleLowerCase()) ?? [];
    if (namesakes.length > 1) {
      const repos = repositoryLabel(feature);
      if (repos !== undefined) parts.push(repos);
      const sameRepos = namesakes.filter((other) => repositoryLabel(other) === repos);
      if (sameRepos.length > 1) parts.push(`#${feature.id.slice(0, 6)}`);
    }
    return {
      id: `feature-nav.${feature.id}` as const,
      label: feature.name,
      group: 'feature-nav' as const,
      detail: parts.join(' · '),
      run: () => {
        onRoute({ target: 'select-feature', featureId: feature.id });
        close({ restoreFocus: false });
      },
    };
  });
}

function buildEntries({
  ready,
  setupIncomplete,
  history,
  activeCommands,
  activeContext,
  activeFeatureId,
  openAtFeature,
  onRoute,
  close,
}: {
  ready: boolean;
  setupIncomplete: boolean;
  history: { back: boolean; forward: boolean; blocked: boolean };
  activeCommands: readonly FeatureCommandView[] | null;
  activeContext: string | null;
  activeFeatureId: string | null;
  openAtFeature: boolean;
  onRoute(event: AppRouteEvent): void;
  close(): void;
}): PaletteEntry[] {
  const globalEntries = COMMAND_CATALOGUE.filter(
    (command) =>
      command.group !== 'feature' &&
      command.paletteVisible === true &&
      // Setup… exists only while there is setup left to do.
      (command.id !== 'global.setup' || setupIncomplete),
  ).map((command) => globalEntry(command, { ready, activeFeatureId, history }, onRoute, close));

  const featureEntries = FEATURE_COMMANDS.map((command) =>
    featureEntry(command, activeFeatureId, activeCommands, activeContext, close),
  );

  // Opened to explain unavailable verbs, the Feature group comes first.
  return openAtFeature
    ? [...featureEntries, globalPaletteEntry(close), ...globalEntries]
    : [globalPaletteEntry(close), ...globalEntries, ...featureEntries];
}

function globalPaletteEntry(close: () => void): PaletteEntry {
  const command = commandById('global.palette');
  return {
    ...command,
    run: close,
  };
}

function globalEntry(
  command: CommandDescriptor,
  context: {
    ready: boolean;
    activeFeatureId: string | null;
    history: { back: boolean; forward: boolean; blocked: boolean };
  },
  onRoute: (event: AppRouteEvent) => void,
  close: () => void,
): PaletteEntry {
  const target = command.target;
  if (target === undefined) {
    throw new Error(`Global command ${command.id} has no route target.`);
  }
  // Settings is its own window and stays reachable while the runtime is down;
  // Setup… is listed only while setup is incomplete and is exactly the way out
  // of an unready runtime, so it never greys out with the runtime-gated rest;
  // the inspector additionally needs a feature to inspect.
  const needsRuntime = target !== 'settings' && target !== 'setup';
  const needsSelection = command.id === 'global.toggle-inspector';
  // Back and Forward need a stop in their direction on this server.
  const noHistoryStop =
    (target === 'back' && !context.history.back) ||
    (target === 'forward' && !context.history.forward);
  const historyBlocked =
    (target === 'back' || target === 'forward') && !noHistoryStop && context.history.blocked;
  const disabled =
    (needsRuntime && !context.ready) ||
    (needsSelection && context.activeFeatureId === null) ||
    noHistoryStop ||
    historyBlocked;
  const accelerator = commandAccelerator(command, isMacPlatform(navigator.platform));
  return {
    ...command,
    ...defined('accelerator', accelerator),
    disabled,
    disabledReason: !disabled
      ? undefined
      : needsRuntime && !context.ready
        ? 'Runtime is not ready.'
        : noHistoryStop
          ? target === 'back'
            ? 'Nothing to go back to.'
            : 'Nothing to go forward to.'
          : historyBlocked
            ? `${HISTORY_BLOCKED_REASON}.`
            : NO_ACTIVE_FEATURE_REASON,
    run: () => {
      onRoute({ target });
      close();
    },
  };
}

/**
 * A feature entry: the visible owner's own label, eligibility, first reason
 * and effect detail (so the palette, the page and the Feature menu can never
 * disagree), dispatched straight through the shared funnel with the effect it
 * showed, so Stop, Restart and Delete get the cockpit's confirmations and a
 * verb whose effect changed meanwhile is refused.
 */
function featureEntry(
  command: CommandDescriptor,
  activeFeatureId: string | null,
  activeCommands: readonly FeatureCommandView[] | null,
  activeContext: string | null,
  close: () => void,
): PaletteEntry {
  const id = command.id as FeatureCommandId;
  const view =
    activeCommands?.find((entry) => entry.id === id) ??
    featureCommandViews(null, {}, { hasSelection: activeFeatureId !== null }).find(
      (entry) => entry.id === id,
    )!;
  return {
    ...command,
    label: view.label,
    ...defined('detail', view.enabled ? view.detail : undefined),
    disabled: !view.enabled,
    ...defined('disabledReason', view.reason),
    run: () => {
      if (activeFeatureId === null) return;
      runFeatureCommand(id, {
        featureId: activeFeatureId,
        effect: view.effect,
        ...defined('context', activeContext ?? undefined),
      });
      close();
    },
  };
}

/** A stable DOM id for a palette row, for the search box's active descendant. */
function paletteOptionId(id: PaletteEntry['id']): string {
  return `command-palette-option-${id.replace(/[^\w-]/g, '-')}`;
}

function grouped(entries: PaletteEntry[]): Array<[PaletteGroup, PaletteEntry[]]> {
  const groups: Array<[PaletteGroup, PaletteEntry[]]> = [];
  for (const entry of entries) {
    const existing = groups.find(([group]) => group === entry.group);
    if (existing === undefined) {
      groups.push([entry.group, [entry]]);
    } else {
      existing[1].push(entry);
    }
  }
  return groups;
}

/**
 * True when a global shortcut's keydown target is a place the user is
 * actively typing (a native text input, a contenteditable region, Monaco, or
 * any `role="textbox"`) — every renderer-level shortcut that isn't already
 * scoped to a specific focused control (⌘K here; ⌘2-9 and ⌘⌃S in
 * WorkspaceShell) checks this before acting, so typing a digit or letter
 * never gets hijacked mid-sentence.
 */
export function isEditingShortcutTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target.isContentEditable
  ) {
    return true;
  }
  return target.closest('.monaco-editor, [role="textbox"]') !== null;
}

/** Reads the currently selected sidebar row directly from its DOM markup —
 * the fastest read of "what's on screen right now", ahead of any settings
 * round trip. The Supervisor row is not a feature id and reports as none
 * selected. */
function selectedFeatureIdFromDom(): string | null {
  const selected = document.querySelector(
    '[role="option"][aria-selected="true"][id^="sidebar-row-"]',
  );
  if (!(selected instanceof HTMLElement)) {
    return null;
  }
  const id = selected.id.slice('sidebar-row-'.length);
  return id === '' ? null : id;
}
