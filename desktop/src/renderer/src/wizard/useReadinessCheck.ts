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
 * One "Check again" for whichever setup view is showing. The readiness gate
 * owns it, so the full page, the setup sheet and the partial-readiness banner
 * share the same request: closing the sheet lets a check finish, reopening it
 * shows the same pending check, and a repeated activation never starts a
 * second request. The owner unmounting (a reconnect or a server switch)
 * drops a late reply instead of applying it to another server's view.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanonicalError, RuntimeReadinessSnapshot } from '../../../shared/ipc';
import { parseIpcError } from './ipcError';

export interface ReadinessCheck {
  /** True while the one fresh runtime check is in flight. */
  pending: boolean;
  /** The last check's failure, kept until the next check starts. */
  error: CanonicalError | null;
  /** Bumped once per fresh snapshot, so a view can move focus once per result. */
  resultCount: number;
  /** Starts a fresh runtime check unless one is already in flight. */
  run(): void;
}

export function useReadinessCheck(
  onSnapshot: (snapshot: RuntimeReadinessSnapshot) => void,
): ReadinessCheck {
  const onSnapshotRef = useRef(onSnapshot);
  onSnapshotRef.current = onSnapshot;
  const inFlight = useRef(false);
  const alive = useRef(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<CanonicalError | null>(null);
  const [resultCount, setResultCount] = useState(0);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const run = useCallback(() => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError(null);
    void window.agentico
      .refreshRuntimeReadiness()
      .then(
        (snapshot) => {
          if (!alive.current) return;
          onSnapshotRef.current(snapshot);
          setResultCount((count) => count + 1);
        },
        (err: unknown) => {
          if (alive.current) setError(parseIpcError(err));
        },
      )
      .finally(() => {
        inFlight.current = false;
        if (alive.current) setPending(false);
      });
  }, []);

  return { pending, error, resultCount, run };
}
