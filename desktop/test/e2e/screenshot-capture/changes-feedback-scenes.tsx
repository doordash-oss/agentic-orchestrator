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
 * Deterministic Phase 13 scenes: the Changes comparison (in-run snapshot,
 * Unified/Split, file drawer, content exceptions, newer work) and the
 * review-feedback workspace (rail, drawer, file scope, detail, selection
 * review, save recovery, unknown gate). `variant` picks the fixture.
 */
import React from 'react';
import { ChangesSurface } from '../../../src/renderer/src/features/completion/ChangesSurface';
import { ReviewFeedbackWorkspace } from '../../../src/renderer/src/features/reviewFeedback/ReviewFeedbackWorkspace';
import type {
  CompletionPreflightResult,
  FeatureSnapshot,
  RepositoryDiffResult,
} from '../../../src/shared/ipc';

const FEATURE_ID = 'abcd1234ef567890';

function variant(): string {
  return new URLSearchParams(window.location.search).get('variant') ?? 'patch';
}

const LONG_DIR = 'packages/desktop-shell/src/renderer/features/completion/review-space';

const PREFLIGHT: CompletionPreflightResult = {
  featureId: FEATURE_ID,
  sourceRevision: 'rev-1',
  canMarkDone: false,
  repos: [
    { repo: 'agentic-orchestrator', publishable: true, touched: true, status: 'eligible' },
    {
      repo: 'publish-web',
      publishable: true,
      touched: true,
      status: 'already_published',
      prUrl: 'https://github.example/agentico/publish-web/pull/17',
    },
  ],
};

/** 120 files: equal basenames in different folders, a rename and long paths. */
function fileList(): RepositoryDiffResult['files'] {
  const files: RepositoryDiffResult['files'] = [
    {
      path: `${LONG_DIR}/ChangesSurface.tsx`,
      operation: 'modify',
      addedLines: 1234,
      removedLines: 567,
    },
    { path: 'src/server/index.ts', operation: 'modify', addedLines: 12, removedLines: 3 },
    { path: 'src/client/index.ts', operation: 'add', addedLines: 48, removedLines: 0 },
    {
      path: 'docs/guides/changes-review.md',
      oldPath: 'docs/changes.md',
      operation: 'rename',
      addedLines: 4,
      removedLines: 2,
    },
    { path: 'assets/logo.png', operation: 'modify', binary: true },
  ];
  for (let index = 0; index < 115; index += 1) {
    files.push({
      path: `src/generated/module-${String(index).padStart(3, '0')}.ts`,
      operation: index % 7 === 0 ? 'delete' : 'modify',
      addedLines: index * 3,
      removedLines: index,
    });
  }
  return files;
}

function patchText(): string {
  const lines = ['@@ -10,7 +10,9 @@ export function ChangesSurface() {'];
  lines.push('   const [selectedRepo, setSelectedRepo] = useState<string | null>(null);');
  lines.push('-  const constrainedLayout = useMediaQuery("(max-width: 900px)");');
  lines.push('-  const diffLayout = override ?? (constrainedLayout ? "unified" : "side-by-side");');
  lines.push('+  const workspace = useElementWidth();');
  lines.push(
    '+  const decision = decideChangesLayout({ width: workspace.width, preference, listPreferred: true, previous });',
  );
  lines.push('+  const mode = decision.mode;');
  lines.push('   const remote = connection.status === "ready" && connection.kind === "remote";');
  lines.push('\t\tindented with tabs and    trailing spaces   ');
  lines.push('@@ -120,6 +122,4 @@ function DiffSkeleton() {');
  lines.push('   return (');
  lines.push('-    <div className="changes-manifest__diff-skeleton">');
  lines.push('-      <span />');
  lines.push(
    '+    <div className="changes__diff-skeleton" aria-label="Loading repository changes">',
  );
  lines.push('     </div>');
  for (let block = 0; block < 6; block += 1) {
    const start = 200 + block * 40;
    lines.push(`@@ -${start},5 +${start + 2},6 @@ section ${block}`);
    lines.push(`   context line ${block}.a`);
    lines.push(`-  removed line ${block} with a longer explanation of what used to be here`);
    lines.push(`+  added line ${block} replacing it`);
    lines.push(`+  another added line ${block}`);
    lines.push(`   context line ${block}.b`);
  }
  return lines.join('\n');
}

export function ChangesScene(): React.ReactElement {
  const kind = variant();
  const [marker, setMarker] = React.useState('run-1|implement');
  React.useEffect(() => {
    if (kind !== 'newer') return;
    const timer = setTimeout(() => setMarker('run-1|review'), 600);
    return () => clearTimeout(timer);
  }, [kind]);
  const getRepositoryDiff = React.useCallback(
    (featureId: string, repo: string, filePath?: string): Promise<RepositoryDiffResult> => {
      const files = fileList();
      const base: RepositoryDiffResult = {
        featureId,
        repo,
        sourceRevision: 'rev-1',
        files,
        ...(kind === 'truncated' ? { truncated: true } : {}),
      };
      if (filePath === undefined) return Promise.resolve(base);
      if (kind === 'binary') return Promise.resolve({ ...base, fileBinary: true });
      if (kind === 'unavailable') return Promise.resolve({ ...base, fileUnavailable: true });
      return Promise.resolve({
        ...base,
        fileDiff: patchText(),
        ...(kind === 'truncated' ? { fileTruncated: true } : {}),
      });
    },
    [kind],
  );
  return (
    <div className="app-shell" style={{ height: '100vh', overflow: 'hidden' }}>
      <section className="cockpit" aria-label="Feature Search revamp" style={{ height: '100%' }}>
        <div className="cockpit__surface cockpit__surface--live" style={{ height: '100%' }}>
          <ChangesSurface
            featureId={FEATURE_ID}
            preflight={PREFLIGHT}
            loading={false}
            error={null}
            onRetry={() => undefined}
            getRepositoryDiff={getRepositoryDiff}
            openExternal={() => Promise.resolve({ ok: true })}
            revealPath={() => Promise.resolve({ ok: true })}
            copyText={() => Promise.resolve({ ok: true })}
            runNumber={1}
            workMarker={marker}
            inRun
            feedbackForFile={{ available: true, onOpen: () => undefined }}
          />
        </div>
      </section>
    </div>
  );
}

const FEEDBACK_SNAPSHOT = {
  id: FEATURE_ID,
  name: 'Search revamp',
  slug: 'search-revamp',
  status: 'Published',
  currentPhase: 'Complete',
  repos: ['agentic-orchestrator', 'publish-web'],
  createdAt: '2026-07-01T10:00:00Z',
  activeRun: 1,
  warnings: [],
  actions: [{ id: 'review-feedback', enabled: true, disabledReasons: [] }],
} as unknown as FeatureSnapshot;

interface SceneComment {
  stableRef: string;
  selected: boolean;
  repo: string;
  id: number;
  type: 'review' | 'issue' | 'review_body';
  path?: string;
  line?: number;
  author?: string;
  body?: string;
  diffHunk?: string;
  createdAt?: string;
}

function feedbackRepos(): { repo: string; prUrl?: string; comments: SceneComment[] }[] {
  const core: SceneComment[] = [
    {
      stableRef: 'ao:review:1',
      selected: true,
      repo: 'agentic-orchestrator',
      id: 1,
      type: 'review',
      path: `${LONG_DIR}/ChangesSurface.tsx`,
      line: 412,
      author: 'reviewer-one',
      body: 'Keep the **passage** when the mode changes. See [the guide](https://github.com/org/repo/blob/main/docs/changes.md).\n\n<img src=x onerror=alert(1)> raw HTML stays inert.',
      diffHunk:
        '@@ -410,3 +410,4 @@\n   const mode = decision.mode;\n-  setLayout(mode);\n+  rememberMode(mode);',
      createdAt: '2026-07-02T10:00:00Z',
    },
    {
      stableRef: 'ao:review:2',
      selected: false,
      repo: 'agentic-orchestrator',
      id: 2,
      type: 'review',
      path: 'src/server/index.ts',
      line: 20,
      author: 'reviewer-two',
      body: 'Consider bounding this read.',
      createdAt: '2026-07-02T11:00:00Z',
    },
    {
      stableRef: 'ao:issue:3',
      selected: true,
      repo: 'agentic-orchestrator',
      id: 3,
      type: 'issue',
      author: 'reviewer-one',
      body: 'Overall looks good; please add tests for the drawer.',
      createdAt: '2026-07-02T12:00:00Z',
    },
    {
      stableRef: 'ao:review:4',
      selected: false,
      repo: 'agentic-orchestrator',
      id: 4,
      type: 'review',
      path: 'docs/guides/changes-review.md',
      line: 8,
      author: 'design-lead',
      body: 'Name the drawer the same way the button does.',
      createdAt: '2026-07-02T13:00:00Z',
    },
    {
      stableRef: 'ao:review:5',
      selected: true,
      repo: 'agentic-orchestrator',
      id: 5,
      type: 'review',
      path: 'docs/changes.md',
      line: 3,
      author: 'reviewer-two',
      body: 'This heading was renamed; check the links.',
      createdAt: '2026-07-02T14:00:00Z',
    },
  ];
  const web: SceneComment[] = [];
  for (let index = 0; index < 24; index += 1) {
    web.push({
      stableRef: `web:review:${index}`,
      selected: index % 3 === 0,
      repo: 'publish-web',
      id: 100 + index,
      type: index % 4 === 0 ? 'review_body' : 'review',
      path: `src/pages/settings/section-${index}.tsx`,
      line: 10 + index,
      author: index % 2 === 0 ? 'design-lead' : 'reviewer-two',
      body: `Spacing on section ${index} should use the shared token.`,
      createdAt: `2026-07-03T10:${String(index).padStart(2, '0')}:00Z`,
    });
  }
  return [
    {
      repo: 'agentic-orchestrator',
      prUrl: 'https://github.com/org/agentic-orchestrator/pull/107',
      comments: core,
    },
    { repo: 'publish-web', prUrl: 'https://github.com/org/publish-web/pull/17', comments: web },
  ];
}

/** Rebinds the review-feedback preload calls for the chosen variant. */
export function installFeedbackFixture(): void {
  const kind = variant();
  const api = window.agentico as unknown as Record<string, unknown>;
  let revision = 4;
  api['getFeature'] = () => Promise.resolve(FEEDBACK_SNAPSHOT);
  api['fetchReviewFeedback'] = () =>
    Promise.resolve({
      featureId: FEATURE_ID,
      revision,
      snapshotId: 'snap-1',
      repos: feedbackRepos(),
    });
  api['updateReviewFeedbackSelection'] = () => {
    if (kind === 'save-failed') {
      return Promise.reject(new Error('Save failed: the server did not answer.'));
    }
    revision += 1;
    return Promise.resolve({ revision, repos: feedbackRepos() });
  };
  if (kind === 'gate-unknown') {
    api['getFeatureConfig'] = () => Promise.reject(new Error('Settings could not be read.'));
  }
}

export function FeedbackScene(): React.ReactElement {
  const kind = variant();
  return (
    <div className="app-shell" style={{ height: '100vh', overflow: 'hidden' }}>
      <ReviewFeedbackWorkspace
        featureId={FEATURE_ID}
        snapshot={FEEDBACK_SNAPSHOT}
        {...(kind === 'file'
          ? {
              fileScope: {
                repo: 'agentic-orchestrator',
                path: 'docs/guides/changes-review.md',
                oldPath: 'docs/changes.md',
              },
              backLabel: 'Back to changes',
            }
          : {})}
        onBack={() => undefined}
        onDispatched={() => undefined}
      />
    </div>
  );
}
