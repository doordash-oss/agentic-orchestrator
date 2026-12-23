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

import React from 'react';
import { createRoot } from 'react-dom/client';

import '../../../src/renderer/src/styles/tokens.css';
import '../../../src/renderer/src/styles/app.css';
import '../../../src/renderer/src/styles/settings.css';
import '../../../src/renderer/src/styles/sidebar.css';
import '../../../src/renderer/src/styles/controls.css';
import '../../../src/renderer/src/styles/connection.css';
import '../../../src/renderer/src/styles/supervisor-welcome.css';
import '../../../src/renderer/src/styles/supervisor-margin.css';
import '../../../src/renderer/src/styles/conversation-reading.css';
import '../../../src/renderer/src/styles/phase-handoff.css';
import '../../../src/renderer/src/styles/supervisor-direct.css';
import '../../../src/renderer/src/styles/repository-preparation.css';
import '../../../src/renderer/src/styles/run-evidence.css';
import '../../../src/renderer/src/styles/evidence-viewer.css';
import '../../../src/renderer/src/styles/recorded-session.css';
import '../../../src/renderer/src/styles/review-document.css';
import '../../../src/renderer/src/styles/look.css';
import '../../../src/renderer/src/styles/changes.css';
import '../../../src/renderer/src/styles/review-feedback.css';
import '../../../src/renderer/src/styles/operations.css';
import '../../../src/renderer/src/styles/delivery.css';
import '../../../src/renderer/src/styles/delivery-summary.css';
import '../../../src/renderer/src/styles/delivery-publish.css';
import '../../../src/renderer/src/styles/delivery-sheets.css';
import '../../../src/renderer/src/styles/passes.css';
import '../../../src/renderer/src/styles/recovery.css';
import '../../../src/renderer/src/styles/config-editor.css';

import {
  installMockApi,
  captureSessionHandoff,
  CYCLES_FEATURE_SNAPSHOT,
  FEATURE_QUESTION_ITEM,
} from './mock-api';
import SettingsWindow from '../../../src/renderer/src/SettingsWindow';
import {
  SupervisorDraftsContext,
  SupervisorDraftsStore,
} from '../../../src/renderer/src/features/supervisor/supervisorDrafts';
import { CurrentRunInspection } from '../../../src/renderer/src/features/CurrentRunInspection';
import { WorkspaceShell } from '../../../src/renderer/src/features/WorkspaceShell';
import { SidebarChromeControls } from '../../../src/renderer/src/features/SidebarChromeControls';
import { FeatureCockpit } from '../../../src/renderer/src/features/FeatureCockpit';
import { ArchiveMode } from '../../../src/renderer/src/features/ArchiveMode';
import { RunSwitcher } from '../../../src/renderer/src/features/RunSwitcher';
import { DRAWER_MEDIA_QUERY } from '../../../src/renderer/src/features/sidebar/sidebarWidth';
import { MonacoBuffer } from '../../../src/renderer/src/components/monaco';
import { emptyAttentionDrafts } from '../../../src/renderer/src/features/AttentionInbox';
import { classifyHold, railSegments, railTrio } from '../../../src/renderer/src/features/phaseRail';
import { PhaseRail } from '../../../src/renderer/src/features/PhaseRailRow';
import type { AttentionItem } from '../../../src/shared/ipc';
import { currentResult } from '../../../src/renderer/src/features/attention/attentionRead';
import { ChangesScene, FeedbackScene, installFeedbackFixture } from './changes-feedback-scenes';
import { installOperationsFixture, OperationsScene } from './operations-scenes';
import { installPassesFixture, PassesScene } from './passes-scenes';
import { ConnectionScene, installConnectionFixture } from './connection-scenes';
import { installSetupFixture, SetupScene } from './setup-scenes';
import { installLookFixture, LookScene } from './look-scenes';
import { installReviewDocumentFixture, ReviewDocumentScene } from './review-document-scenes';

function getScene(): string {
  const params = new URLSearchParams(window.location.search);
  return params.get('scene') ?? 'overview-lanes';
}

/**
 * Minimal Monaco mount for the first-monaco-lazy-load performance workload:
 * the editor chunk loads only after the click, so the measurement isolates the
 * dynamic import plus first editor attach.
 */
function MonacoLazyLoadScene() {
  const [open, setOpen] = React.useState(false);
  return (
    <div style={{ height: '100vh', display: 'flex', flexDirection: 'column', padding: 16 }}>
      <style>{'.perf-monaco__editor { flex: 1; min-height: 400px; }'}</style>
      <h1>Monaco lazy load</h1>
      <button type="button" onClick={() => setOpen(true)}>
        Open editor
      </button>
      {open ? (
        <MonacoBuffer
          defaultValue={'# Phase plan\n\n- step one\n- step two\n'}
          language="markdown"
          theme="dark"
          ariaLabel="Performance editor"
          className="perf-monaco__editor"
          exposeForE2E
          onChange={() => undefined}
        />
      ) : null}
    </div>
  );
}

type RunGaugeMode = 'active' | 'reviewing';

function RunGaugeScene({
  mode = 'active',
  filesView = false,
}: {
  mode?: RunGaugeMode;
  /** Renders the promoted top-level Files segment instead of the conversation column. */
  filesView?: boolean;
}) {
  const reviewing = mode === 'reviewing';
  const currentPhase = 'Implement';
  const railSnapshot = {
    ...CYCLES_FEATURE_SNAPSHOT,
    currentPhase,
    status: 'Implementing',
    currentRoadmapPhase: 2,
    totalRoadmapPhases: 5,
    currentIteration: 3,
    phaseStatus: reviewing ? 'reviewing' : 'implementing',
    reviewGate: {
      reviewingGate: reviewing,
      reviewFixing: false,
      validatingPlan: false,
      validatorStatuses: (reviewing
        ? {
            Craft: 'APPROVED',
            'Functionality/Evidence': 'running',
            Cleanliness: 'APPROVED',
            Design: 'running',
          }
        : {}) as Record<string, string>,
    },
  };
  const railHold = classifyHold(railSnapshot.status, []);
  return (
    <div className="app-frame">
      <div className="workspace">
        <div className="sidebar" aria-hidden="true" />
        <div className="content-column">
          <header className="toolbar" aria-hidden="true" />
          <div className="cockpit" aria-label="Feature cockpit">
            <div className="cockpit__status-row" role="group" aria-label="Feature actions">
              <p
                className="cockpit__phase-status"
                role="status"
                aria-label="Current feature status"
              >
                <code data-status="Implementing">Implementing</code>
              </p>
              <div className="cockpit__status-commands">
                <button type="button" className="cockpit__stop">
                  Stop
                </button>
              </div>
              <div className="cockpit__status-view">
                <details className="cockpit__overflow">
                  <summary className="cockpit__overflow-summary" aria-label="More actions">
                    <span aria-hidden="true">⋯</span>
                  </summary>
                </details>
              </div>
            </div>
            <PhaseRail
              segments={railSegments(railSnapshot, railHold)}
              trio={railTrio({
                totalSeconds: 8880,
                totalUsd: 12.4,
                contextPercentage: 42,
                hold: railHold,
              })}
              hold={railHold}
            />
            <div className="cockpit__content">
              <main className="cockpit__stage">
                <div className="cockpit__surface cockpit__surface--live">
                  <CurrentRunInspection
                    featureId="abcd1234ef567890"
                    runNumber={8}
                    currentPhase={currentPhase}
                    currentRoadmapPhase={2}
                    currentIteration={3}
                    reviewGate={railSnapshot.reviewGate}
                    shouldStream={false}
                    mode={filesView ? 'files' : 'live'}
                  />
                </div>
                <div className="cockpit__stage-status" />
              </main>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * The redesigned cockpit's stage bar, cohort strip, and reading column:
 * hand-assembled with the real classes from app.css (the same pattern
 * RunGaugeScene uses), so the performance workload gets a deterministic
 * Live/Changes tablist without a full IPC-mocked FeatureCockpit mount. Every
 * class below is the actual class the redesigned components render.
 */
function CockpitRedesignScene() {
  const railSnapshot = {
    ...CYCLES_FEATURE_SNAPSHOT,
    currentPhase: 'Implement',
    status: 'Implementing',
    currentRoadmapPhase: 5,
    currentIteration: 3,
    phaseStatus: 'implementing',
    reviewGate: {
      reviewingGate: false,
      reviewFixing: false,
      validatingPlan: false,
      validatorStatuses: {},
    },
  };
  const railHold = classifyHold(railSnapshot.status, []);
  const members = [
    { name: 'agentic-orchestrator', status: 'running' as const },
    { name: 'taulu', status: 'running' as const },
    { name: 'dev-console', status: 'completed' as const },
    { name: 'Plan', status: 'completed' as const },
    { name: 'skills-marketplace', status: 'running' as const },
    { name: 'devcontainer-images', status: 'completed' as const },
    { name: 'agent-gateway', status: 'completed' as const },
  ];
  const running = members.filter((m) => m.status === 'running').length;
  const done = members.filter((m) => m.status === 'completed').length;
  const selectedName = 'agentic-orchestrator';

  const stageBar = (
    <div className="cockpit__stage-bar">
      <div className="cockpit__segmented" role="tablist" aria-label="Stage view">
        <button
          type="button"
          role="tab"
          aria-selected="true"
          className="cockpit__segment"
          data-active="true"
        >
          Live
        </button>
        <button type="button" role="tab" aria-selected="false" className="cockpit__segment">
          Changes
        </button>
        <button
          type="button"
          role="tab"
          aria-selected="false"
          className="cockpit__segment"
          disabled
        >
          Review doc
        </button>
        <button type="button" role="tab" aria-selected="false" className="cockpit__segment">
          Files
        </button>
      </div>
      <div className="cockpit__stage-bar-trailing">
        <div className="run-switcher">
          <button
            type="button"
            className="run-switcher__trigger"
            aria-haspopup="menu"
            aria-expanded="false"
            aria-label="Switch run. Showing current Run 3"
          >
            <span className="run-switcher__trigger-text">Run 3 · Implement · Iteration 3</span>
            <span aria-hidden="true" className="run-switcher__chevron">
              ▾
            </span>
          </button>
        </div>
        {/* The Live transcript is frameless, so its view toggle and refresh
         * ride the stage bar exactly as the shell portals them. */}
        <div className="cockpit__stage-bar-controls">
          <div className="live-preview__views" role="group" aria-label="Preview view">
            <button type="button" className="live-preview__view" aria-pressed="true">
              Conversation
            </button>
            <button type="button" className="live-preview__view" aria-pressed="false">
              Signal trace
            </button>
          </div>
          <button
            type="button"
            className="live-preview__icon-button"
            aria-label="Refresh current run inspection"
            title="Refresh"
          >
            <span aria-hidden="true">↻</span>
          </button>
        </div>
      </div>
    </div>
  );

  const cohortStrip = (
    <div className="live-preview__strip-row">
      <div
        className="live-preview__strip"
        role="tablist"
        aria-label="Live agents"
        aria-orientation="horizontal"
      >
        <div className="live-preview__strip-group" role="presentation">
          {members.map((m) => (
            <button
              key={m.name}
              type="button"
              role="tab"
              aria-selected={m.name === selectedName}
              className="live-preview__agent"
              data-status={m.status}
              title={`${m.name} — ${m.status}`}
            >
              <span className="live-preview__agent-state" aria-hidden="true">
                {m.status === 'running' ? <span className="live-preview__agent-pip" /> : '✓'}
              </span>
              <span className="live-preview__agent-name">{m.name}</span>
            </button>
          ))}
        </div>
      </div>
      <p className="live-preview__strip-tally">
        {running} running · {done} done
      </p>
    </div>
  );

  const readingColumn = (
    <section
      className="conversation__scroll live-preview__transcript"
      aria-label="Live agent transcript"
    >
      <article className="conversation__message" data-role="assistant">
        <span className="conversation__message-role">agentic-orchestrator</span>
        <p>
          Wiring the streamed preview into the cockpit so file changes surface as diffs instead of
          arriving on a poll.
        </p>
      </article>
      <article className="conversation__file-change" aria-label="Updated src/renderer/app.tsx">
        <header className="conversation__file-change-header">
          <span className="conversation__file-change-path">src/renderer/app.tsx</span>
          <span className="conversation__file-change-status">updated</span>
          <span
            className="conversation__file-change-stats"
            aria-label="2 lines added, 1 line removed"
          >
            <span data-kind="added">+2</span>
            <span data-kind="removed">−1</span>
          </span>
        </header>
        <div
          className="conversation__diff"
          role="region"
          aria-label="Diff for src/renderer/app.tsx"
        >
          <div className="conversation__diff-line" data-kind="removed">
            <span className="conversation__diff-marker" aria-hidden="true">
              −
            </span>
            <code>const preview = usePolledPreview(featureId);</code>
          </div>
          <div className="conversation__diff-line" data-kind="added">
            <span className="conversation__diff-marker" aria-hidden="true">
              +
            </span>
            <code>const preview = useStreamedPreview(featureId);</code>
          </div>
          <div className="conversation__diff-line" data-kind="added">
            <span className="conversation__diff-marker" aria-hidden="true">
              +
            </span>
            <code>const transcript = preview?.transcript ?? [];</code>
          </div>
        </div>
      </article>
      <article className="conversation__message" data-role="assistant">
        <span className="conversation__message-role">agentic-orchestrator</span>
        <p>Created the stream hook so the preview subscribes once and stops polling.</p>
      </article>
      <p className="conversation__verification-tick" data-tone="running">
        <span aria-hidden="true">⟳</span> Verification: 6 of 8 checks passing
      </p>
    </section>
  );

  return (
    <div className="app-frame" style={{ height: '100vh' }}>
      <div className="workspace">
        <div className="sidebar" aria-hidden="true">
          {/* Matches the shell: the window-chrome cluster (sidebar toggle +
           * palette magnifier) lives in the sidebar header, not the toolbar. */}
          <div className="sidebar__header">
            <SidebarChromeControls
              sidebarCollapsed={false}
              onToggleSidebar={() => undefined}
              onOpenPalette={() => undefined}
            />
          </div>
        </div>
        <div className="content-column">
          <header className="toolbar">
            <div className="toolbar__leading" />
            <div className="toolbar__title">
              <p className="toolbar__title-name">translate README to Italian</p>
              <p className="toolbar__title-subline">
                agentic-orchestrator · feature/translate-readme-it
              </p>
            </div>
            <div className="toolbar__trailing">
              <button type="button" className="toolbar__new-feature">
                New feature
              </button>
            </div>
          </header>
          <div className="content-pane content-pane--flush">
            <div className="cockpit" aria-label="Feature cockpit">
              <div className="cockpit__status-row" role="group" aria-label="Feature actions">
                <p
                  className="cockpit__phase-status"
                  role="status"
                  aria-label="Current feature status"
                >
                  <code data-status="Implementing">Implementing</code>
                </p>
                <div className="cockpit__status-commands">
                  <button type="button" className="cockpit__stop">
                    Stop
                  </button>
                </div>
                <div className="cockpit__status-view">
                  <details className="cockpit__overflow">
                    <summary className="cockpit__overflow-summary" aria-label="More actions">
                      <span aria-hidden="true">⋯</span>
                    </summary>
                    <div className="cockpit__overflow-menu" role="menu">
                      <div className="cockpit__overflow-item" data-variant="default">
                        <button type="button" role="menuitem">
                          Edit configuration…
                        </button>
                      </div>
                      <div className="cockpit__overflow-item" data-variant="danger">
                        <button type="button" role="menuitem">
                          Delete
                        </button>
                      </div>
                    </div>
                  </details>
                  <button
                    type="button"
                    className="toolbar__inspector-toggle"
                    aria-label="Toggle inspector"
                    aria-pressed="false"
                  >
                    <svg
                      aria-hidden="true"
                      width="18"
                      height="16"
                      viewBox="0 0 18 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                    >
                      <rect x="1.75" y="2.75" width="14.5" height="10.5" rx="2.75" />
                      <line x1="11.25" y1="3.25" x2="11.25" y2="12.75" />
                    </svg>
                  </button>
                </div>
              </div>
              <PhaseRail
                segments={railSegments(railSnapshot, railHold)}
                trio={railTrio({
                  totalSeconds: 10500,
                  totalUsd: 3.08,
                  contextPercentage: 42,
                  hold: railHold,
                })}
                hold={railHold}
                tone="progress"
              />
              <div className="cockpit__content">
                <main className="cockpit__stage">
                  {stageBar}
                  {cohortStrip}
                  <div className="cockpit__surface cockpit__surface--live">{readingColumn}</div>
                </main>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Aftercare renders under a real toolbar; the cockpit's own status row
 * carries the state chip, the wrap-up verbs, the ⋯ menu and the inspector
 * toggle.
 */
function AftercareScene() {
  const [drafts, setDrafts] = React.useState(emptyAttentionDrafts);
  const [title, setTitle] = React.useState('Configure per-phase effort level');
  return (
    <div className="app-frame">
      <div className="workspace">
        <div className="sidebar" aria-hidden="true">
          {/* Matches the shell: the window-chrome cluster (sidebar toggle +
           * palette magnifier) lives in the sidebar header, not the toolbar. */}
          <div className="sidebar__header">
            <SidebarChromeControls
              sidebarCollapsed={false}
              onToggleSidebar={() => undefined}
              onOpenPalette={() => undefined}
            />
          </div>
        </div>
        <div className="content-column">
          <header className="toolbar" aria-label="Workspace toolbar">
            <div className="toolbar__leading" />
            <div className="toolbar__title">
              <p className="toolbar__title-name">{title}</p>
              <p className="toolbar__title-subline">
                agentic-orchestrator · feature/configure-per-phase-effort-level
              </p>
            </div>
            <div className="toolbar__trailing">
              <button type="button" className="toolbar__new-feature">
                New feature
              </button>
            </div>
          </header>
          <div className="content-pane content-pane--flush">
            <FeatureCockpit
              featureId="abcd1234ef567890"
              titleHint="Configure per-phase effort level"
              onClose={() => undefined}
              onLoadedName={setTitle}
              attentionItems={[]}
              refreshAttention={() => Promise.resolve(currentResult([]))}
              attentionDrafts={drafts}
              setAttentionDrafts={setDrafts}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

/** The real cockpit over a fixture feature, for the first-view header scenes. */
/**
 * The sealed-run record and the run switcher: the persistent read-only
 * heading, the outcome lead with its three evidence choices and the
 * recorded facts. Specs open the switcher, a file and a session from here.
 */
function RunEvidenceScene(): React.ReactElement {
  const [selected, setSelected] = React.useState<number | null>(7);
  return (
    <div className="app-shell" style={{ height: '100vh', overflow: 'auto' }}>
      <section className="cockpit" aria-label="Feature Search revamp">
        <div className="cockpit__archive" data-scroll-region="archive">
          <div className="cockpit__stage-bar" style={{ justifyContent: 'flex-end' }}>
            <div className="cockpit__stage-bar-trailing">
              <RunSwitcher
                owner={{
                  featureId: 'abcd1234ef567890',
                  label: 'Search revamp',
                  currentRunNumber: 8,
                  currentPhase: 'Implement',
                  currentIteration: 2,
                }}
                selection={{ featureId: 'abcd1234ef567890', runNumber: selected }}
                onSelect={(choice) => setSelected(choice.runNumber)}
              />
            </div>
          </div>
          {selected === null ? (
            <p>Current run</p>
          ) : (
            <ArchiveMode
              key={selected}
              featureId="abcd1234ef567890"
              ownerLabel="Search revamp"
              selectedRunNumber={selected}
              pipeline="medium"
              currentRunBadges={{ changed: true, attention: false }}
              onReturnToCurrent={() => setSelected(null)}
            />
          )}
        </div>
      </section>
    </div>
  );
}

function CockpitFirstViewScene(): React.ReactElement {
  const [drafts, setDrafts] = React.useState(emptyAttentionDrafts);
  return (
    <div className="app-frame">
      <div className="workspace">
        {/* Below the drawer breakpoint the app's sidebar is a drawer, not a column. */}
        {window.matchMedia(DRAWER_MEDIA_QUERY).matches ? null : (
          <div className="sidebar" aria-hidden="true" />
        )}
        <div className="content-column">
          <header className="toolbar" aria-hidden="true" />
          <FeatureCockpit
            featureId="abcd1234ef567890"
            titleHint="History and Rewind"
            onClose={() => undefined}
            onLoadedName={() => undefined}
            attentionItems={[]}
            refreshAttention={() => Promise.resolve(currentResult([]))}
            attentionDrafts={drafts}
            setAttentionDrafts={setDrafts}
          />
        </div>
      </div>
    </div>
  );
}

function FeatureQuestionScene(): React.ReactElement {
  const [drafts, setDrafts] = React.useState(emptyAttentionDrafts);
  const attentionItems: AttentionItem[] = [FEATURE_QUESTION_ITEM];
  return (
    <div className="app-frame">
      <div className="workspace">
        <div className="sidebar" aria-hidden="true" />
        <div className="content-column">
          <header className="toolbar" aria-hidden="true" />
          <FeatureCockpit
            featureId="abcd1234ef567890"
            titleHint="History and Rewind"
            onClose={() => undefined}
            onLoadedName={() => undefined}
            attentionItems={attentionItems}
            refreshAttention={() => Promise.resolve(currentResult(attentionItems))}
            attentionDrafts={drafts}
            setAttentionDrafts={setDrafts}
          />
        </div>
      </div>
    </div>
  );
}

/**
 * The app-session Supervisor drafts store, seeded from the mock's session
 * handoff as App seeds it after a reload, so queue scenes start with rows.
 */
function useCaptureSupervisorDrafts(): SupervisorDraftsStore {
  const store = React.useRef<SupervisorDraftsStore | null>(null);
  if (store.current === null) {
    store.current = new SupervisorDraftsStore();
    const handoff = captureSessionHandoff();
    if (handoff?.drafts !== undefined) store.current.importHandoff(handoff.drafts.supervisor);
  }
  return store.current;
}

function OverviewLanesScene(): React.ReactElement {
  const supervisorDrafts = useCaptureSupervisorDrafts();
  const attentionItems: AttentionItem[] = [
    {
      kind: 'permission',
      id: 'perm-updater',
      featureId: 'updater-auto-1',
      sessionId: 'sess-updater',
      phase: 'Review',
      toolName: 'Bash',
      summary: 'Approve the plan before implementation continues.',
      input: { command: 'apply plan' },
      waitingSince: '2026-07-23T09:05:00Z',
    },
  ];
  return (
    <SupervisorDraftsContext.Provider value={supervisorDrafts}>
      <div className="app-frame" style={{ height: '100vh' }}>
        <header className="toolbar">
          <div className="toolbar__title">
            <p className="toolbar__title-name">Agentico</p>
          </div>
        </header>
        <WorkspaceShell
          attentionItems={attentionItems}
          refreshAttention={async () => currentResult(attentionItems)}
        />
      </div>
    </SupervisorDraftsContext.Provider>
  );
}

function CaptureApp() {
  const scene = getScene();

  if (scene === 'overview-lanes') {
    return <OverviewLanesScene />;
  }
  if (scene === 'monaco-lazy-load') {
    return <MonacoLazyLoadScene />;
  }
  if (scene === 'run-gauge') {
    return <RunGaugeScene />;
  }
  if (scene === 'run-gauge-reviewing') {
    return <RunGaugeScene mode="reviewing" />;
  }
  if (scene === 'run-gauge-files') {
    return <RunGaugeScene filesView />;
  }
  if (scene === 'cockpit-redesign-live') {
    return <CockpitRedesignScene />;
  }
  if (
    scene === 'aftercare' ||
    scene === 'aftercare-rebase-up-to-date' ||
    scene === 'aftercare-unpublished'
  ) {
    return <AftercareScene />;
  }
  if (scene === 'feature-question') {
    return <FeatureQuestionScene />;
  }
  if (scene === 'run-evidence') {
    return <RunEvidenceScene />;
  }
  if (scene === 'cockpit-first-view') {
    return <CockpitFirstViewScene />;
  }
  if (scene === 'changes') {
    return <ChangesScene />;
  }
  if (scene === 'review-feedback') {
    return <FeedbackScene />;
  }
  if (scene === 'settings') {
    return <SettingsWindow />;
  }
  if (scene === 'operations' || scene === 'delivery' || scene === 'recovery') {
    return <OperationsScene scene={scene} />;
  }
  if (scene === 'passes') {
    return <PassesScene />;
  }
  if (scene === 'connection') {
    return <ConnectionScene />;
  }
  if (scene === 'setup') {
    return <SetupScene />;
  }
  if (scene === 'look') {
    return <LookScene />;
  }
  if (scene === 'review-document') {
    return <ReviewDocumentScene />;
  }
  return <div>Unknown scene: {scene}</div>;
}

const themeParam = new URLSearchParams(window.location.search).get('theme');
if (themeParam === 'light' || themeParam === 'dark') {
  document.documentElement.dataset['theme'] = themeParam;
}

// The app marks its platform before first paint (main.tsx); scenes opt in.
const platformParam = new URLSearchParams(window.location.search).get('platform');
if (platformParam !== null) document.documentElement.dataset['platform'] = platformParam;

const container = document.getElementById('root');
if (!container) throw new Error('#root missing');

const mockControls = installMockApi(getScene());
(window as typeof window & { __agenticoMock?: typeof mockControls }).__agenticoMock = mockControls;
if (getScene() === 'review-feedback') installFeedbackFixture();
if (['operations', 'delivery', 'recovery'].includes(getScene()))
  installOperationsFixture(getScene());
if (getScene() === 'passes') installPassesFixture();
if (getScene() === 'connection') installConnectionFixture();
if (getScene() === 'setup') installSetupFixture();
if (getScene() === 'look') installLookFixture();
if (getScene() === 'review-document') installReviewDocumentFixture();

createRoot(container).render(
  <React.StrictMode>
    <CaptureApp />
  </React.StrictMode>,
);
