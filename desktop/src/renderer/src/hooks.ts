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

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type DependencyList,
} from 'react';
import type { ConnectionState, ThemeInfo, ThemePreference } from '../../shared/ipc';
import type { CanonicalError } from '../../shared/ipc';
import type { ErrorSurfaceLocalAction } from './components/ErrorSurface';
import { parseIpcError } from './wizard/ipcError';
import { readableAccent } from './styles/accentContrast';

/** Shared asynchronous load phases; callers choose the successful payload shape. */
export type LoadState<T> = { phase: 'loading' } | { phase: 'error'; error: CanonicalError } | T;

/**
 * Loads IPC-backed data with stale-result protection and a stable reload
 * affordance. The dependency list deliberately defines the load identity;
 * the latest callback is read from a ref so inline closures are safe.
 */
export function useIpcLoad<T>(
  load: () => Promise<T>,
  dependencies: DependencyList,
): {
  state: LoadState<{ phase: 'loaded'; data: T }>;
  reload: () => void;
  replace: (data: T) => void;
} {
  const loadRef = useRef(load);
  loadRef.current = load;
  const requestRef = useRef(0);
  const [reloadToken, setReloadToken] = useState(0);
  const [state, setState] = useState<LoadState<{ phase: 'loaded'; data: T }>>({
    phase: 'loading',
  });

  const reload = useCallback(() => setReloadToken((token) => token + 1), []);
  const replace = useCallback((data: T) => {
    requestRef.current += 1;
    setState({ phase: 'loaded', data });
  }, []);

  useEffect(() => {
    const request = ++requestRef.current;
    setState({ phase: 'loading' });
    void loadRef.current().then(
      (data) => {
        if (request === requestRef.current) setState({ phase: 'loaded', data });
      },
      (error: unknown) => {
        if (request === requestRef.current) {
          setState({ phase: 'error', error: parseIpcError(error) });
        }
      },
    );
    return () => {
      requestRef.current += 1;
    };
    // The caller owns the semantic load dependencies; reloadToken is the local retry edge.
  }, [...dependencies, reloadToken]);

  return { state, reload, replace };
}

/** The standard local Retry adapter for compact IPC load failures. */
export function retryAction(reload: () => void): ErrorSurfaceLocalAction {
  return { label: 'Retry', onAction: reload };
}

/** Subscribes to a media query reactively. */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const onChange = (event: MediaQueryListEvent): void => {
      setMatches(event.matches);
    };
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

/** Tracks the user's reduced-motion preference reactively. */
export function usePrefersReducedMotion(): boolean {
  return useMediaQuery('(prefers-reduced-motion: reduce)');
}

/** True in narrow windows (≤ 480px) so dense layouts can stack. */
export function useNarrowViewport(): boolean {
  return useMediaQuery('(max-width: 480px)');
}

const INITIAL_CONNECTION: ConnectionState = {
  status: 'idle',
  stage: 'resolve-runtime',
  detail: 'Starting…',
  ownership: 'none',
};

/**
 * Follows the main process's connection state: initial fetch plus pushed
 * updates. Failures leave the last known state; the connection shell owns
 * its own richer error presentation.
 */
export function useConnectionState(): ConnectionState {
  const [state, setState] = useState<ConnectionState>(INITIAL_CONNECTION);
  useEffect(() => {
    let alive = true;
    let receivedLiveUpdate = false;
    const unsubscribe = window.agentico.onConnectionChanged((next) => {
      receivedLiveUpdate = true;
      setState(next);
    });
    void window.agentico
      .getConnectionStatus()
      .then((loaded) => {
        if (alive && !receivedLiveUpdate) setState(loaded);
      })
      .catch(() => {
        // The shell surfaces IPC failures; the gate simply stays non-ready.
      });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);
  return state;
}

/** A theme write main refused; the preference shown is the stored one again. */
export interface ThemeWriteError {
  attempted: ThemePreference;
}

interface ThemeState {
  preference: ThemePreference;
  resolved: 'light' | 'dark';
  /** The stored preference has been read from main (or a broadcast arrived). */
  loaded: boolean;
  /** The choice still on its way to main, if any. */
  pending: ThemePreference | null;
  writeError: ThemeWriteError | null;
  setPreference: (preference: ThemePreference) => void;
  dismissWriteError: () => void;
}

const DARK_SCHEME_QUERY = '(prefers-color-scheme: dark)';

/**
 * The appearance this window was created in. Chromium's prefers-color-scheme
 * follows `nativeTheme.themeSource`, so it already reflects a forced Light or
 * Dark preference — the same value main painted the native background with.
 */
function bootResolvedTheme(): 'light' | 'dark' {
  return window.matchMedia(DARK_SCHEME_QUERY).matches ? 'dark' : 'light';
}

/**
 * Marks <html> with the window's appearance before React renders, so the
 * document's first paint agrees with the native background (the HTML's
 * static `data-theme` is only a no-script default).
 */
export function applyBootTheme(): void {
  document.documentElement.dataset['theme'] = bootResolvedTheme();
}

interface ThemeSnapshot {
  /** What this window shows: the confirmed info, or the pending choice. */
  info: ThemeInfo;
  loaded: boolean;
  pending: ThemePreference | null;
  writeError: ThemeWriteError | null;
}

/**
 * One theme state per document, shared by every `useTheme()` instance (the
 * window shell and the Appearance pane), so a write in flight governs them
 * all. Only the latest write's outcome is applied; broadcasts arriving while
 * it is in flight update the confirmed value underneath and never pull the
 * window back to an older choice.
 */
const themeStore = (() => {
  let confirmed: ThemeInfo = { preference: 'system', resolved: 'light' };
  // Built from the boot appearance on first read after the last instance left,
  // so the very first render already carries it.
  let current: ThemeSnapshot | null = null;
  const get = (): ThemeSnapshot => {
    if (current === null) {
      confirmed = { preference: 'system', resolved: bootResolvedTheme() };
      current = { info: confirmed, loaded: false, pending: null, writeError: null };
    }
    return current;
  };
  let writeSeq = 0;
  const listeners = new Set<() => void>();
  let detach: (() => void) | null = null;

  const publish = (next: Partial<ThemeSnapshot>): void => {
    current = { ...get(), ...next };
    for (const listener of listeners) listener();
  };

  /** A value main stands behind: a read, an ack or a broadcast. */
  const confirm = (info: ThemeInfo): void => {
    confirmed = info;
    if (get().pending === null) publish({ info, loaded: true });
  };

  const attach = (): (() => void) => {
    let alive = true;
    void window.agentico
      .getThemePreference()
      .then((loaded) => {
        if (alive) confirm(loaded);
      })
      .catch(() => {
        // Keep the OS-derived fallback; theming must never block the shell.
      });

    const query = window.matchMedia(DARK_SCHEME_QUERY);
    const onChange = (event: MediaQueryListEvent): void => {
      const next: 'light' | 'dark' = event.matches ? 'dark' : 'light';
      if (confirmed.preference === 'system') confirmed = { ...confirmed, resolved: next };
      // Only System follows the OS; a forced Light or Dark ignores it.
      const shown = get().info;
      if (shown.preference === 'system') publish({ info: { ...shown, resolved: next } });
    };
    query.addEventListener('change', onChange);

    const unsubscribe = window.agentico.onAppEvent((event) => {
      if (event.type === 'theme') {
        confirm({ preference: event.preference, resolved: event.resolved });
      }
    });

    return () => {
      alive = false;
      writeSeq += 1;
      current = null;
      query.removeEventListener('change', onChange);
      unsubscribe();
    };
  };

  return {
    get,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      if (listeners.size === 1) detach = attach();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          detach?.();
          detach = null;
        }
      };
    },
    setPreference(preference: ThemePreference): void {
      const seq = ++writeSeq;
      // Light and Dark resolve to themselves, so they show at once; System
      // keeps the current appearance until main reports the OS's.
      const resolved = preference === 'system' ? get().info.resolved : preference;
      publish({ info: { preference, resolved }, pending: preference, writeError: null });
      void window.agentico.setThemePreference(preference).then(
        (info) => {
          if (seq !== writeSeq) return;
          confirmed = info;
          publish({ info, loaded: true, pending: null });
        },
        () => {
          if (seq !== writeSeq) return;
          const settle = (info: ThemeInfo): void => {
            if (seq !== writeSeq) return;
            confirmed = info;
            publish({ info, loaded: true, pending: null, writeError: { attempted: preference } });
          };
          // Read back what is actually stored instead of assuming it.
          void window.agentico
            .getThemePreference()
            .then(settle)
            .catch(() => settle(confirmed));
        },
      );
    },
    dismissWriteError(): void {
      if (get().writeError !== null) publish({ writeError: null });
    },
  };
})();

/**
 * Owns the light/dark/system theme: loads the persisted preference from main,
 * follows OS appearance while on `system`, and mirrors the resolved theme
 * onto <html data-theme> for the CSS custom properties. Instances in one
 * document share a single store; another window follows the main process's
 * `theme` app-event broadcast, which carries the same resolved ThemeInfo.
 */
export function useTheme(): ThemeState {
  const snapshot = useSyncExternalStore(themeStore.subscribe, themeStore.get);

  // Before paint, so a change never shows a frame in the old appearance.
  useLayoutEffect(() => {
    document.documentElement.dataset['theme'] = snapshot.info.resolved;
  }, [snapshot.info.resolved]);

  return {
    preference: snapshot.info.preference,
    resolved: snapshot.info.resolved,
    loaded: snapshot.loaded,
    pending: snapshot.pending,
    writeError: snapshot.writeError,
    setPreference: themeStore.setPreference,
    dismissWriteError: themeStore.dismissWriteError,
  };
}

/**
 * Mirrors the dynamic macOS system accent onto the root `--accent` custom
 * property, overriding the Bench static fallback the moment a value
 * arrives. Off macOS, and on any main-process read failure, no `accent`
 * event is ever published, so the static per-appearance blue holds —
 * there is nothing to unset here.
 */
export function useSystemAccentMirror(theme: 'light' | 'dark'): void {
  const [color, setColor] = useState<string | null>(null);
  useEffect(
    () =>
      window.agentico.onAppEvent((event) => {
        if (event.type === 'accent') setColor(event.color);
      }),
    [],
  );
  // Re-judged per theme: an accent readable on paper can vanish on ink, and
  // then the theme's own cobalt and ink stay in effect.
  useEffect(() => {
    if (color === null) return;
    const root = document.documentElement.style;
    const readable = readableAccent(color, theme);
    if (readable === null) {
      root.removeProperty('--accent');
      root.removeProperty('--accent-ink');
      return;
    }
    root.setProperty('--accent', readable.accent);
    root.setProperty('--accent-ink', readable.ink);
  }, [color, theme]);
}
