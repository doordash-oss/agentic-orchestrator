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
 * A feature's remembered run view: which run, stage, inspector, cohort
 * session and preview state the reader last had, and where they were reading,
 * kept per server and feature in the session navigation store (slot
 * `featureRun`). The cockpit reads it once per mount and revalidates it
 * against fresh feature and run data before applying any of it.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FeatureRunViewSchema,
  MAX_REMEMBERED_RUN_PLACES,
  type FeatureRunView,
  type RunPlace,
} from '../../../shared/ipc';
import { useSessionNavigation, type Destination } from '../navigation/sessionNavigation';

export const FEATURE_RUN_VIEW_SLOT = 'featureRun';

export type RunReadingPosition = NonNullable<FeatureRunView['reading']>[number];
export type ReadingRegion = RunReadingPosition['region'];

/** What the remembered view asks of the freshly loaded feature. */
export type RunRestore =
  | { kind: 'current' }
  /** Reopen the sealed run the reader had deliberately selected. */
  | { kind: 'sealed'; runNumber: number }
  /** The run the reader was watching live has since been sealed. */
  | { kind: 'sealedWhileAway'; runNumber: number };

/**
 * Decides which run a return lands on. An explicit jump (an attention jump or
 * a routed request) always wins and lands on the current run; otherwise a
 * remembered sealed run is reopened, and a remembered live run that is no
 * longer the active one is reopened read-only rather than silently swapped
 * for the run that replaced it.
 */
export function resolveRunRestore(
  view: FeatureRunView | undefined,
  activeRun: number,
  explicitJump: boolean,
): RunRestore {
  if (explicitJump || view === undefined) return { kind: 'current' };
  if (view.run !== null) {
    return view.run === activeRun ? { kind: 'current' } : { kind: 'sealed', runNumber: view.run };
  }
  if (view.liveRun !== undefined && view.liveRun > 0 && view.liveRun < activeRun) {
    return { kind: 'sealedWhileAway', runNumber: view.liveRun };
  }
  return { kind: 'current' };
}

/** One sealed run's remembered place, if any. */
export function runPlaceOf(view: FeatureRunView | undefined, run: number): RunPlace | undefined {
  return view?.runPlaces?.find((place) => place.run === run);
}

/** Records one run's place first, keeping each run's own and the list bounded. */
export function withRunPlace(places: readonly RunPlace[] | undefined, place: RunPlace): RunPlace[] {
  return [place, ...(places ?? []).filter((entry) => entry.run !== place.run)].slice(
    0,
    MAX_REMEMBERED_RUN_PLACES,
  );
}

/** The remembered value when it is still a valid run view, else undefined. */
export function parseFeatureRunView(value: unknown): FeatureRunView | undefined {
  const parsed = FeatureRunViewSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The remembered run view of one feature on one server: `initial` is read once
 * per mount; `remember` merges a patch into the latest remembered value, so
 * each part of the cockpit records only what it owns.
 */
export function useFeatureRunMemory(
  serverKey: string,
  featureId: string,
): {
  initial: FeatureRunView | undefined;
  remember(patch: Partial<FeatureRunView>): void;
  rememberRunPlace(place: RunPlace): void;
  recallRunPlace(run: number): RunPlace | undefined;
} {
  const navigation = useSessionNavigation();
  const destination = useMemo<Destination>(() => ({ kind: 'feature', featureId }), [featureId]);
  const [initial] = useState(() =>
    parseFeatureRunView(navigation.recallView(serverKey, destination, FEATURE_RUN_VIEW_SLOT)),
  );
  const remember = useCallback(
    (patch: Partial<FeatureRunView>) => {
      const latest = parseFeatureRunView(
        navigation.recallView(serverKey, destination, FEATURE_RUN_VIEW_SLOT),
      ) ?? { run: null };
      const next: Record<string, unknown> = { ...latest };
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete next[key];
        else next[key] = value;
      }
      const parsed = parseFeatureRunView(next);
      if (parsed !== undefined) {
        navigation.rememberView(serverKey, destination, FEATURE_RUN_VIEW_SLOT, parsed);
      }
    },
    [destination, navigation, serverKey],
  );
  /** Records one sealed run's place without touching any other run's. */
  const rememberRunPlace = useCallback(
    (place: RunPlace) => {
      const latest = parseFeatureRunView(
        navigation.recallView(serverKey, destination, FEATURE_RUN_VIEW_SLOT),
      ) ?? { run: null };
      remember({ runPlaces: withRunPlace(latest.runPlaces, place) });
    },
    [destination, navigation, remember, serverKey],
  );
  /** The latest remembered place of one run (read fresh, not from mount). */
  const recallRunPlace = useCallback(
    (run: number) =>
      runPlaceOf(
        parseFeatureRunView(navigation.recallView(serverKey, destination, FEATURE_RUN_VIEW_SLOT)),
        run,
      ),
    [destination, navigation, serverKey],
  );
  return { initial, remember, rememberRunPlace, recallRunPlace };
}

const ANCHOR_SELECTOR = '[data-anchor-key]';
const REGION_ATTRIBUTE = 'data-scroll-region';
const READING_REGIONS: readonly ReadingRegion[] = ['archive', 'surface', 'timeline'];
const ANCHOR_KEY = /^[\w:.-]{1,80}$/;

function isReadingRegion(value: string | null): value is ReadingRegion {
  return value !== null && (READING_REGIONS as readonly string[]).includes(value);
}

/** The first row of `container` that is at least partly below its top edge. */
function firstVisibleAnchor(container: HTMLElement): RunReadingPosition['anchor'] {
  const top = container.getBoundingClientRect().top;
  for (const element of container.querySelectorAll<HTMLElement>(ANCHOR_SELECTOR)) {
    const key = element.dataset.anchorKey ?? '';
    if (!ANCHOR_KEY.test(key)) continue;
    const rect = element.getBoundingClientRect();
    if (rect.bottom > top) return { key, offset: Math.round(rect.top - top) };
  }
  return undefined;
}

/** Every scrolled reading region under `root`, with its first visible row. */
export function captureReading(root: HTMLElement): RunReadingPosition[] {
  const positions: RunReadingPosition[] = [];
  for (const element of root.querySelectorAll<HTMLElement>(`[${REGION_ATTRIBUTE}]`)) {
    const region = element.getAttribute(REGION_ATTRIBUTE);
    if (!isReadingRegion(region) || positions.some((entry) => entry.region === region)) continue;
    if (element.scrollTop <= 0) continue;
    const anchor = firstVisibleAnchor(element);
    positions.push({
      region,
      top: Math.round(element.scrollTop),
      ...(anchor === undefined ? {} : { anchor }),
    });
  }
  return positions.slice(0, READING_REGIONS.length);
}

/**
 * Applies one remembered position. The anchor row wins when it is rendered;
 * otherwise the raw offset applies once the content is tall enough to reach
 * it. Returns false while neither is possible yet (content still loading);
 * `final` clamps to the nearest reachable offset instead.
 */
export function applyReading(
  container: HTMLElement,
  position: RunReadingPosition,
  final = false,
): boolean {
  if (position.anchor !== undefined) {
    const anchor = Array.from(container.querySelectorAll<HTMLElement>(ANCHOR_SELECTOR)).find(
      (element) => element.dataset.anchorKey === position.anchor!.key,
    );
    if (anchor !== undefined) {
      const delta =
        anchor.getBoundingClientRect().top -
        container.getBoundingClientRect().top -
        position.anchor.offset;
      container.scrollTop = Math.max(0, container.scrollTop + delta);
      return true;
    }
  }
  const reachable = Math.max(0, container.scrollHeight - container.clientHeight);
  if (reachable >= position.top) {
    container.scrollTop = position.top;
    return true;
  }
  if (final) {
    container.scrollTop = reachable;
    return true;
  }
  return false;
}

/** Keys of the anchored rows under `root` whose details are open. */
export function captureOpenDetails(root: HTMLElement): string[] {
  const keys: string[] = [];
  for (const details of root.querySelectorAll<HTMLDetailsElement>('details[open]')) {
    const key = details.closest<HTMLElement>(ANCHOR_SELECTOR)?.dataset.anchorKey ?? '';
    if (ANCHOR_KEY.test(key) && !keys.includes(key)) keys.push(key);
  }
  return keys.slice(0, 50);
}

/** Opens the remembered rows' details; returns the keys not rendered yet. */
function openDetails(root: HTMLElement, keys: readonly string[]): string[] {
  return keys.filter((key) => {
    const row = Array.from(root.querySelectorAll<HTMLElement>(ANCHOR_SELECTOR)).find(
      (element) => element.dataset.anchorKey === key,
    );
    const details = row?.querySelector('details');
    if (details === null || details === undefined) return true;
    details.open = true;
    return false;
  });
}

export interface ReadingSnapshot {
  reading: RunReadingPosition[];
  openDetails: string[];
}

/** Frames a restoration keeps waiting for late content (about two seconds). */
const RESTORE_FRAMES = 120;
/** Quiet time after the last scroll before the position is remembered. */
const REMEMBER_DELAY_MS = 200;

/**
 * Restores remembered details and reading positions under `root` once,
 * waiting for late loads (details open before any measuring); stops for good
 * as soon as the reader scrolls, clicks or types, or `restore` becomes null.
 * A new root (the cockpit swapping its layout) resumes what is still pending.
 * Also records the positions as the reader scrolls or toggles details, and
 * once more when the root goes away.
 */
export function useReadingPositions(
  root: HTMLElement | null,
  restore: ReadingSnapshot | null,
  onCapture: (snapshot: ReadingSnapshot) => void,
): void {
  const onCaptureRef = useRef(onCapture);
  onCaptureRef.current = onCapture;
  const pendingRef = useRef<ReadingSnapshot | null>(restore);
  const restoringRef = useRef(false);
  if (restore === null) pendingRef.current = null;

  useEffect(() => {
    const pending = pendingRef.current;
    if (root === null || pending === null) return;
    if (pending.reading.length === 0 && pending.openDetails.length === 0) {
      pendingRef.current = null;
      return;
    }
    let frames = 0;
    let handle = 0;
    restoringRef.current = true;
    const detach = () => {
      restoringRef.current = false;
      cancelAnimationFrame(handle);
      root.removeEventListener('wheel', finish, true);
      root.removeEventListener('pointerdown', finish, true);
      root.removeEventListener('keydown', finish, true);
    };
    function finish() {
      pendingRef.current = null;
      detach();
    }
    const tick = () => {
      const current = pendingRef.current;
      if (current === null) return;
      frames += 1;
      const final = frames >= RESTORE_FRAMES;
      const openDetailsLeft = openDetails(root, current.openDetails);
      const readingLeft = current.reading.filter((position) => {
        const container = root.querySelector<HTMLElement>(
          `[${REGION_ATTRIBUTE}="${position.region}"]`,
        );
        return container === null ? !final : !applyReading(container, position, final);
      });
      pendingRef.current = { reading: readingLeft, openDetails: openDetailsLeft };
      if ((readingLeft.length === 0 && openDetailsLeft.length === 0) || final) finish();
      else handle = requestAnimationFrame(tick);
    };
    root.addEventListener('wheel', finish, true);
    root.addEventListener('pointerdown', finish, true);
    root.addEventListener('keydown', finish, true);
    handle = requestAnimationFrame(tick);
    return detach;
  }, [restore, root]);

  useEffect(() => {
    if (root === null) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let latest: ReadingSnapshot | null = null;
    const flush = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (latest !== null) onCaptureRef.current(latest);
      latest = null;
    };
    const record = (event: Event) => {
      if (restoringRef.current) return;
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (event.type === 'scroll' && !target.hasAttribute(REGION_ATTRIBUTE)) return;
      latest = { reading: captureReading(root), openDetails: captureOpenDetails(root) };
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(flush, REMEMBER_DELAY_MS);
    };
    root.addEventListener('scroll', record, true);
    root.addEventListener('toggle', record, true);
    return () => {
      root.removeEventListener('scroll', record, true);
      root.removeEventListener('toggle', record, true);
      flush();
    };
  }, [root]);
}
