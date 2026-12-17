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
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useId,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

/**
 * Lets a validated-source pane take the docked inspector's place while it is
 * open: the inspector facts are hidden (not unmounted, so their scroll and
 * open details survive) and the source renders into the same column. Only
 * one source may hold the dock; a newer claim displaces the older one.
 */
interface SourceDetailHostValue {
  /** The dock's slot, or null when no dock is visible. */
  target: HTMLElement | null;
  owner: string | null;
  claim(owner: string): void;
  release(owner: string): void;
}

interface SlotValue {
  claimed: boolean;
  setTarget(element: HTMLElement | null): void;
}

const HostContext = createContext<SourceDetailHostValue | null>(null);
const SlotContext = createContext<SlotValue | null>(null);

export function SourceDetailHost({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const [owner, setOwner] = useState<string | null>(null);
  const claim = useCallback((next: string) => setOwner(next), []);
  const release = useCallback(
    (previous: string) => setOwner((current) => (current === previous ? null : current)),
    [],
  );
  const host = useMemo(() => ({ target, owner, claim, release }), [target, owner, claim, release]);
  const slot = useMemo(
    () => ({ claimed: owner !== null && target !== null, setTarget }),
    [owner, target],
  );
  return (
    <HostContext.Provider value={host}>
      <SlotContext.Provider value={slot}>{children}</SlotContext.Provider>
    </HostContext.Provider>
  );
}

/**
 * Cuts the host off for a subtree that sits above the dock (a modal such as
 * expanded preview), so a source opened there uses its own drawer.
 */
export function WithoutSourceDetailHost({ children }: { children: ReactNode }) {
  return <HostContext.Provider value={null}>{children}</HostContext.Provider>;
}

/** Wraps the docked inspector's facts and offers the dock to a source. */
export function SourceDetailSlot({ children }: { children: ReactNode }) {
  const slot = useContext(SlotContext);
  if (slot === null) return <>{children}</>;
  return (
    <>
      <div className="cockpit__inspector-facts" hidden={slot.claimed}>
        {children}
      </div>
      <div ref={slot.setTarget} className="cockpit__source-slot" data-source-slot="" />
    </>
  );
}

/**
 * A timeline's view of the dock. `target` is non-null only while this
 * timeline holds the dock. `displaced` turns true when another source took
 * it, so the caller can close its own selection.
 */
export function useSourceDetailDock(active: boolean): {
  target: HTMLElement | null;
  displaced: boolean;
} {
  const host = useContext(HostContext);
  const id = useId();
  const [claimed, setClaimed] = useState(false);
  const available = host !== null && host.target !== null;

  useLayoutEffect(() => {
    if (host === null || !active || !available) return;
    host.claim(id);
    setClaimed(true);
    return () => {
      host.release(id);
      setClaimed(false);
    };
    // Claim once per activation: `host` changes identity with each owner,
    // and depending on it would re-claim after being displaced.
  }, [active, available, id]);

  if (host === null || !active || !available) return { target: null, displaced: false };
  const displaced = claimed && host.owner !== null && host.owner !== id;
  return { target: host.owner === id ? host.target : null, displaced };
}
