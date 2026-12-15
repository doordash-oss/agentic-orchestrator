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

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionSummary, TranscriptMessage } from '../../../shared/ipc';
import { reconcileMessages } from './transcript/conversation';
import { readLiveTail, readSavedTail } from './liveBackfill';
import {
  EMPTY_COHORT,
  computeCohort,
  isTerminalSessionStatus,
  resolveCohortSelection,
} from './liveCohort';

interface CohortTranscripts {
  /** Ordered cohort sessions to render as tabs. */
  cohort: SessionSummary[];
  /** Live, per-session transcript rows keyed by session id. */
  transcripts: Record<string, TranscriptMessage[]>;
  selectedId: string | null;
  selectSession(id: string): void;
  /** Force a re-discovery of the run's sessions. */
  refresh(): void;
  /**
   * How each finished member's rows are verified: `saved` once the run's
   * saved transcript replaced the live rows, `incomplete` while that read
   * failed and the rows shown are the session's last live lines.
   */
  recordStates: Record<string, 'saved' | 'incomplete'>;
  /** Retries the saved-transcript read for one finished member. */
  retrySaved(id: string): void;
  /**
   * The deliberately chosen agent after it left the group (its phase or
   * iteration moved on): the reader stays on its recorded passage, outside
   * the roster, until they follow the live group.
   */
  departed: SessionSummary | null;
  /** Leaves a departed agent's passage for the current group. */
  followLiveGroup(): void;
}

/** Whether the document is visible; hidden panes neither poll nor stream. */
function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const onChange = (): void => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);
  return visible;
}

function membershipKey(sessionIds: readonly string[]): string {
  return sessionIds.join(',');
}

// The server only pushes session.updated when a session finishes, so a live
// run polls to pick up new sessions and late-bound fields (model, status).
const SESSION_DISCOVERY_REFRESH_MS = 3000;

export function useCohortTranscripts(
  featureId: string,
  runNumber: number,
  currentPhase: string,
  shouldStream: boolean,
  currentIteration?: number,
  currentReviewAxes?: readonly string[],
  active = true,
  onSessionSettled?: () => void,
  preferredSessionId?: string,
): CohortTranscripts {
  const [runSessions, setRunSessions] = useState<SessionSummary[]>([]);
  const [membership, setMembership] = useState(EMPTY_COHORT);
  const [transcripts, setTranscripts] = useState<Record<string, TranscriptMessage[]>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  const [recordStates, setRecordStates] = useState<Record<string, 'saved' | 'incomplete'>>({});
  const transcriptsRef = useRef(transcripts);
  transcriptsRef.current = transcripts;
  const visible = useDocumentVisible();
  // Streaming pauses while hidden; returning re-discovers and catches up.
  const streaming = shouldStream && visible;

  const refresh = useCallback(() => setGeneration((value) => value + 1), []);

  // Discover the run's sessions, then re-discover on relevant invalidations
  // and, while streaming, on a foreground polling interval.
  useEffect(() => {
    if (!active || !visible) return;
    let disposed = false;
    const discover = (): void => {
      void window.agentico
        .listRunSessions({ featureId, runNumber })
        .then((result) => {
          if (!disposed) setRunSessions(result.sessions);
        })
        .catch(() => undefined);
    };
    discover();
    const interval = streaming
      ? setInterval(() => {
          if (!document.hidden) discover();
        }, SESSION_DISCOVERY_REFRESH_MS)
      : undefined;
    return () => {
      disposed = true;
      if (interval !== undefined) clearInterval(interval);
    };
  }, [active, visible, featureId, runNumber, generation, streaming]);

  useEffect(() => {
    if (!active) return;
    return window.agentico.onAppEvent((event) => {
      if (event.type !== 'invalidated') return;
      if (
        event.kind === 'resync' ||
        (event.kind === 'session.updated' &&
          (event.featureId === undefined || event.featureId === featureId))
      ) {
        refresh();
      }
    });
  }, [active, featureId, refresh]);

  // Fold the discovered sessions into a stable, retention-aware cohort.
  useEffect(() => {
    setMembership((previous) => {
      const next = computeCohort(
        previous,
        runSessions,
        currentPhase,
        currentIteration,
        currentReviewAxes,
      );
      if (
        membershipKey(next.sessionIds) === membershipKey(previous.sessionIds) &&
        next.phase === previous.phase &&
        next.iteration === previous.iteration
      ) {
        return previous;
      }
      return next;
    });
  }, [runSessions, currentPhase, currentIteration, currentReviewAxes]);

  const cohort = useMemo(
    () =>
      membership.sessionIds
        .map((id) => runSessions.find((session) => session.id === id))
        .filter((session): session is SessionSummary => session !== undefined),
    [membership, runSessions],
  );
  const cohortKey = membershipKey(membership.sessionIds);

  // A remembered session is selected once it joins the cohort (sessions are
  // discovered late), unless the reader picks another first.
  const preferredRef = useRef(preferredSessionId);

  // The reader's own choice; late discovery and regrouping never override it.
  const deliberateRef = useRef<string | null>(null);
  const [departedId, setDepartedId] = useState<string | null>(null);

  // Keep a valid selection as the cohort evolves.
  useEffect(() => {
    const preferred = preferredRef.current;
    if (preferred !== undefined && cohort.some((session) => session.id === preferred)) {
      preferredRef.current = undefined;
      setSelectedId(preferred);
      return;
    }
    const chosen = deliberateRef.current;
    if (
      chosen !== null &&
      cohort.length > 0 &&
      !cohort.some((session) => session.id === chosen) &&
      runSessions.some((session) => session.id === chosen)
    ) {
      setDepartedId(chosen);
      return;
    }
    setSelectedId((previous) => resolveCohortSelection(cohort, previous));
    // runSessions is read for membership only; the cohort key drives this.
  }, [cohort, cohortKey]);

  const departed =
    departedId === null ? null : (runSessions.find((session) => session.id === departedId) ?? null);

  // Subscribe to output for every active cohort member; backfill terminal ones once.
  const activeKey = useMemo(
    () =>
      cohort
        .filter((session) => !isTerminalSessionStatus(session.status))
        .map((session) => session.id)
        .sort()
        .join(','),
    [cohort],
  );

  useEffect(() => {
    if (!active || !visible) return;
    let disposed = false;
    const subscriptions: string[] = [];
    const members =
      departedId === null ? membership.sessionIds : [...membership.sessionIds, departedId];

    const unsubscribe = window.agentico.onSessionOutput((event) => {
      if (disposed || !members.includes(event.sessionId)) return;
      if (event.type === 'done') {
        onSessionSettled?.();
        return;
      }
      if (event.type !== 'record') return;
      setTranscripts((current) => ({
        ...current,
        [event.sessionId]: reconcileMessages(current[event.sessionId] ?? [], event.message),
      }));
    });

    const attach = async (session: SessionSummary): Promise<void> => {
      if (isTerminalSessionStatus(session.status)) {
        // Finished sessions read the run's saved record, which keeps earlier
        // segments and survives restarts; its rows replace the live ones
        // whole because the two index spaces differ. Until that read is
        // verified the last live lines stay, labelled incomplete.
        try {
          const saved = await readSavedTail(
            (request) => window.agentico.getSessionTranscript(request),
            {
              sessionId: session.id,
              featureId,
              runNumber,
            },
          );
          if (disposed) return;
          setTranscripts((current) => ({ ...current, [session.id]: saved }));
          setRecordStates((current) => ({ ...current, [session.id]: 'saved' }));
        } catch {
          if (disposed) return;
          setRecordStates((current) => ({ ...current, [session.id]: 'incomplete' }));
        }
        return;
      }
      try {
        const tail = await readLiveTail(
          (request) => window.agentico.getSessionTranscript(request),
          session.id,
          transcriptsRef.current[session.id] ?? [],
        );
        if (disposed) return;
        setTranscripts((current) => ({
          ...current,
          [session.id]: reconcileMessages(current[session.id] ?? [], tail.messages),
        }));
        if (!streaming) return;
        const opened = await window.agentico.openSessionOutput({
          sessionId: session.id,
          from: tail.end,
        });
        if (disposed) {
          void window.agentico.cancelSessionOutput(opened.subscriptionId);
          return;
        }
        subscriptions.push(opened.subscriptionId);
      } catch {
        // A session may deregister between discovery and attach; refresh handles it.
      }
    };

    void Promise.all(
      (departed === null ? cohort : [...cohort, departed]).map((session) => attach(session)),
    );

    return () => {
      disposed = true;
      unsubscribe();
      for (const id of subscriptions) void window.agentico.cancelSessionOutput(id);
    };
  }, [
    active,
    visible,
    featureId,
    runNumber,
    cohortKey,
    activeKey,
    departedId,
    departed?.status,
    streaming,
    generation,
    onSessionSettled,
  ]);

  const selectSession = useCallback((id: string) => {
    preferredRef.current = undefined;
    deliberateRef.current = id;
    setDepartedId(null);
    setSelectedId(id);
  }, []);

  const followLiveGroup = useCallback(() => {
    deliberateRef.current = null;
    setDepartedId(null);
    setSelectedId(resolveCohortSelection(cohort, null));
  }, [cohort]);

  const retrySaved = useCallback(
    (id: string) => {
      setRecordStates((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
      refresh();
    },
    [refresh],
  );

  return {
    cohort,
    transcripts,
    selectedId,
    selectSession,
    refresh,
    recordStates,
    retrySaved,
    departed,
    followLiveGroup,
  };
}
