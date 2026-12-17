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
 * One independently loaded evidence list (sessions, artifacts or logs) for
 * one owner's run. Each list settles on its own: a failure keeps the other
 * lists usable and retries only itself. Results from another owner, run or
 * an earlier load are dropped, and a list that loaded once keeps its items
 * while it refreshes or fails.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanonicalError } from '../../../../shared/ipc';
import { parseIpcError } from '../../wizard/ipcError';

export type EvidenceList<T> =
  | { phase: 'pending'; items: readonly T[] | null }
  | { phase: 'loaded'; items: readonly T[] }
  | { phase: 'failed'; items: readonly T[] | null; error: CanonicalError };

export function useEvidenceList<T>(
  identity: string,
  active: boolean,
  load: () => Promise<readonly T[]>,
): { list: EvidenceList<T>; retry(): void } {
  const [list, setList] = useState<EvidenceList<T>>({ phase: 'pending', items: null });
  const tokenRef = useRef(0);
  const identityRef = useRef(identity);
  const loadRef = useRef(load);
  loadRef.current = load;

  const run = useCallback(() => {
    const token = ++tokenRef.current;
    const forIdentity = identityRef.current;
    setList((current) => ({ phase: 'pending', items: current.items }));
    loadRef.current().then(
      (items) => {
        if (token !== tokenRef.current || forIdentity !== identityRef.current) return;
        setList({ phase: 'loaded', items });
      },
      (err: unknown) => {
        if (token !== tokenRef.current || forIdentity !== identityRef.current) return;
        setList((current) => ({
          phase: 'failed',
          items: current.items,
          error: parseIpcError(err),
        }));
      },
    );
  }, []);

  useEffect(() => {
    if (identityRef.current !== identity) {
      identityRef.current = identity;
      setList({ phase: 'pending', items: null });
    }
    if (!active) {
      tokenRef.current += 1;
      return;
    }
    run();
    return () => {
      tokenRef.current += 1;
    };
  }, [active, identity, run]);

  return { list, retry: run };
}
