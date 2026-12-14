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

import { describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { AttentionService } from '../attention';
import type { ServerTransport } from '../serverClient';
import { CanonicalErrorException } from '../../shared/errors';
import {
  AttentionSnapshotSchema,
  attentionOwnerFeatureId,
  isSupervisorAttentionItem,
} from '../../shared/ipc';

/** One canonical catalog-rendered rejection body, as the server now emits. */
function canonicalBody(code: string): Record<string, unknown> {
  const catalog: Record<string, { title: string; summary: string }> = {
    conflict: {
      title: 'Conflict',
      summary: 'The request conflicts with the current state of the feature.',
    },
    not_found: { title: 'Not found', summary: 'The requested resource was not found.' },
    bad_request: { title: 'Bad request', summary: 'The request was not valid.' },
  };
  const { title, summary } = catalog[code] ?? { title: 'Error', summary: 'The request failed.' };
  return { api_version: 'v1', error: { code, class: 'blocking', title, summary } };
}

describe('AttentionService mutations', () => {
  it.each([
    { code: 'conflict', status: 409 },
    { code: 'not_found', status: 404 },
  ])(
    'propagates the canonical $code server error instead of masking it as resolved',
    async ({ code, status }) => {
      const service = new AttentionService({
        apiRequest: () => Promise.resolve({ status, body: canonicalBody(code) }),
      } satisfies ServerTransport);

      const err = await service
        .answerQuestions({ requestId: 'ask-1', answers: { '1': 'answer' } })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CanonicalErrorException);
      expect((err as CanonicalErrorException).canonical.code).toBe(code);
    },
  );

  it('does not classify a plain error message as an already-resolved item', async () => {
    const failure = new Error('conflict while submitting attention response');
    const service = new AttentionService({
      apiRequest: () => Promise.reject(failure),
    } satisfies ServerTransport);

    await expect(
      service.answerQuestions({ requestId: 'ask-1', answers: { '1': 'answer' } }),
    ).rejects.toBe(failure);
  });
});

describe('AttentionService waiting sessions', () => {
  const featuresBody = {
    api_version: 'v1',
    features: [
      {
        id: 'feature-1',
        name: 'Research run',
        slug: 'research-run',
        status: 'Researching',
        current_phase: 'Research',
        repos: ['repo-a'],
        created_at: '2026-07-16T10:00:00Z',
        active_run: 1,
        run_count: 1,
        progress: {},
      },
    ],
  };
  const sessionsBody = {
    api_version: 'v1',
    sessions: [
      {
        id: 'rs1234567890abcdef',
        feature_id: 'feature-1',
        run_number: 1,
        phase: 'Research',
        kind: 'phase',
        status: 'waiting',
        turn_state: 'waiting_input',
        started_at: '2026-07-16T10:05:00Z',
        task_activities: [
          {
            task_id: 'task-1',
            state: 'running',
            description: 'Indexing repository layout',
            started_at: '2026-07-16T10:06:00Z',
            updated_at: '2026-07-16T10:07:00Z',
          },
          {
            task_id: 'task-2',
            state: 'completed',
            description: 'Collecting build commands',
            started_at: '2026-07-16T10:05:30Z',
            updated_at: '2026-07-16T10:06:30Z',
          },
        ],
        running_task_count: 1,
        usage: {},
      },
    ],
  };

  function transport(question: string, sessions: unknown, kind?: string): ServerTransport {
    return {
      apiRequest: (path) => {
        if (path === '/api/v1/sessions' && sessions instanceof Error) {
          return Promise.reject(sessions);
        }
        const body =
          path === '/api/v1/prompts'
            ? {
                api_version: 'v1',
                ask_user_questions: [],
                help_queue: [
                  {
                    feature_id: 'feature-1',
                    question,
                    ...(kind === undefined ? {} : { kind }),
                    pending: true,
                    time: '2026-07-16T10:05:00Z',
                  },
                ],
              }
            : path === '/api/v1/permissions'
              ? { api_version: 'v1', requests: [] }
              : path === '/api/v1/sessions'
                ? sessions
                : featuresBody;
        return Promise.resolve({ status: 200, body });
      },
    };
  }

  it('classifies the synthetic waiting prompt and enriches session provenance', async () => {
    const service = new AttentionService(transport('Agent has a question', sessionsBody));

    const snapshot = await service.getSnapshot();
    expect(snapshot.items).toEqual([
      expect.objectContaining({
        kind: 'help',
        featureId: 'feature-1',
        sessionId: 'rs1234567890abcdef',
        phase: 'Research',
        waitingKind: 'coordinating',
        runningTasks: ['Indexing repository layout'],
      }),
    ]);
  });

  it('trusts the wire kind over prompt text when the server sends one', async () => {
    const synthetic = new AttentionService(
      transport('Coordinating next steps', sessionsBody, 'coordinating'),
    );
    expect((await synthetic.getSnapshot()).items).toEqual([
      expect.objectContaining({ kind: 'help', waitingKind: 'coordinating' }),
    ]);

    // An unrecognized kind (such as the retired chat 'input') falls back to
    // the prompt text.
    const retired = new AttentionService(transport('Agent has a question', sessionsBody, 'input'));
    expect((await retired.getSnapshot()).items).toEqual([
      expect.objectContaining({ kind: 'help', waitingKind: 'coordinating' }),
    ]);

    const question = new AttentionService(
      transport('Agent has a question', sessionsBody, 'question'),
    );
    expect((await question.getSnapshot()).items).toEqual([
      expect.objectContaining({ kind: 'help', waitingKind: 'question' }),
    ]);
  });

  it('keeps real help prompts framed as questions while still naming the session', async () => {
    const service = new AttentionService(transport('Which deploy target?', sessionsBody));

    const snapshot = await service.getSnapshot();
    expect(snapshot.items).toEqual([
      expect.objectContaining({
        kind: 'help',
        prompt: 'Which deploy target?',
        sessionId: 'rs1234567890abcdef',
        phase: 'Research',
        waitingKind: 'question',
      }),
    ]);
  });

  it('still lists waiting help when the sessions endpoint fails', async () => {
    const service = new AttentionService(
      transport('Agent has a question', new Error('sessions unavailable')),
    );

    const snapshot = await service.getSnapshot();
    expect(snapshot.items).toEqual([
      expect.objectContaining({
        kind: 'help',
        featureId: 'feature-1',
        waitingKind: 'coordinating',
      }),
    ]);
    expect(snapshot.items[0]).not.toHaveProperty('sessionId');
  });
});

describe('AttentionService review items', () => {
  it('omits feature-scoped attention whose feature is no longer listed', async () => {
    const service = new AttentionService({
      apiRequest: (path) => {
        const body =
          path === '/api/v1/prompts'
            ? {
                api_version: 'v1',
                ask_user_questions: [
                  {
                    request_id: 'ask-orphan',
                    feature_id: 'missing-feature',
                    tool_name: 'ask-user',
                    status: 'pending',
                    questions: [{ index: 1, question: 'Should not be actionable?' }],
                  },
                  {
                    request_id: 'ask-runtime',
                    tool_name: 'ask-user',
                    status: 'pending',
                    questions: [{ index: 1, question: 'Runtime question remains?' }],
                  },
                ],
                help_queue: [
                  {
                    feature_id: 'missing-feature',
                    session_id: 'session-1',
                    question: 'orphaned help',
                    pending: true,
                  },
                  {
                    feature_id: 'feature-1',
                    session_id: 'session-2',
                    question: 'active help',
                    pending: true,
                  },
                  {
                    // A retired chat idle-wait is as unlisted as any orphan.
                    feature_id: '__chat__',
                    question: 'chat help',
                    pending: true,
                  },
                ],
              }
            : path === '/api/v1/permissions'
              ? {
                  api_version: 'v1',
                  requests: [
                    {
                      request_id: 'perm-orphan',
                      feature_id: 'missing-feature',
                      tool_name: 'Bash',
                      status: 'pending',
                    },
                    {
                      request_id: 'perm-active',
                      feature_id: 'feature-1',
                      tool_name: 'Bash',
                      status: 'pending',
                    },
                    {
                      request_id: 'perm-runtime',
                      tool_name: 'Bash',
                      status: 'pending',
                    },
                  ],
                }
              : {
                  api_version: 'v1',
                  features: [
                    {
                      id: 'feature-1',
                      name: 'Active feature',
                      slug: 'active-feature',
                      status: 'Running',
                      current_phase: 'implement',
                      repos: ['repo-a'],
                      created_at: '2026-07-16T10:00:00Z',
                      active_run: 1,
                      run_count: 1,
                      progress: {},
                    },
                  ],
                };
        return Promise.resolve({ status: 200, body });
      },
    } satisfies ServerTransport);

    const snapshot = await service.getSnapshot();
    const ids = snapshot.items.map((item) => item.id);

    expect(ids).toEqual(
      expect.arrayContaining(['ask-runtime', 'feature-1:session-2', 'perm-active', 'perm-runtime']),
    );
    expect(ids).toHaveLength(4);
  });

  it.each([
    {
      name: 'an ask-user question without its index',
      prompts: {
        ask_user_questions: [
          {
            request_id: 'ask-1',
            feature_id: 'feature-1',
            tool_name: 'AskUserQuestion',
            status: 'pending',
            questions: [{ question: 'Which branch?' }],
          },
        ],
      },
    },
  ])('rejects $name instead of synthesizing a position', async ({ prompts }) => {
    const service = new AttentionService({
      apiRequest: (path) =>
        Promise.resolve({
          status: 200,
          body:
            path === '/api/v1/prompts'
              ? { api_version: 'v1', help_queue: [], ...prompts }
              : path === '/api/v1/permissions'
                ? { api_version: 'v1', requests: [] }
                : { api_version: 'v1', features: [] },
        }),
    } satisfies ServerTransport);

    const err = await service.getSnapshot().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ZodError);
    expect((err as ZodError).issues.map((issue) => issue.path.at(-1))).toContain('index');
  });

  it("routes a refactor pass's prompts to the parent instead of dropping them", async () => {
    const longOptionLabel =
      '**Service-level row and byte caps — Recommended (High confidence).** Configure global maximum rows and decoded bytes, stop scanning as soon as either limit is exceeded, and expose classified overflow telemetry. This protects memory predictably without expanding table metadata or cross-repo configuration contracts.';
    const service = new AttentionService({
      apiRequest: (path) => {
        const body =
          path === '/api/v1/prompts'
            ? {
                api_version: 'v1',
                ask_user_questions: [
                  {
                    request_id: 'ask-pass',
                    feature_id: 'child-1',
                    session_id: 'child-1-fix-01',
                    tool_name: 'ask-user',
                    status: 'pending',
                    questions: [
                      {
                        index: 1,
                        question: 'What scope should control the maximum snapshot size?',
                        options: [{ label: longOptionLabel }],
                      },
                    ],
                  },
                ],
                help_queue: [
                  {
                    feature_id: 'child-1',
                    session_id: 'child-1-fix-01',
                    question: 'pass help',
                    pending: true,
                  },
                ],
              }
            : path === '/api/v1/permissions'
              ? { api_version: 'v1', requests: [] }
              : {
                  api_version: 'v1',
                  features: [
                    {
                      id: 'parent-1',
                      name: 'Parent feature',
                      slug: 'parent-feature',
                      status: 'Published',
                      current_phase: 'Publish',
                      repos: ['repo-a'],
                      created_at: '2026-07-16T10:00:00Z',
                      active_run: 1,
                      run_count: 1,
                      progress: {},
                      active_child: {
                        id: 'child-1',
                        name: 'Fix pass',
                        kind: 'refactor',
                        display_token: 'refactor:child-1',
                        display_state: 'Active — FinalReviewing',
                        pipeline: 'medium',
                        status: 'FinalReviewing',
                        started_at: '2026-07-16T11:00:00Z',
                        cost: { total_usd: 1.2, by_phase: {} },
                        integration_state: 'pending',
                        warnings: [],
                      },
                    },
                  ],
                };
        return Promise.resolve({ status: 200, body });
      },
    } satisfies ServerTransport);

    const snapshot = await service.getSnapshot();
    expect(snapshot.items.map((item) => item.id).sort()).toEqual([
      'ask-pass',
      'child-1:child-1-fix-01',
    ]);
    // Prompts keep the child's featureId (the session owner) and carry the
    // parent so tabs, badges, and jumps route to the tab that exists.
    for (const item of snapshot.items) {
      expect(item).toMatchObject({ featureId: 'child-1', parentFeatureId: 'parent-1' });
    }
    expect(snapshot.items.find((item) => item.id === 'ask-pass')).toMatchObject({
      kind: 'questions',
      questions: [{ options: [{ label: longOptionLabel }] }],
    });
  });

  it('maps the canonical bad_request for a missing pending request to already resolved', async () => {
    const service = new AttentionService({
      apiRequest: () =>
        Promise.resolve({
          status: 400,
          body: {
            api_version: 'v1',
            error: {
              code: 'bad_request',
              class: 'blocking',
              title: 'Bad request',
              summary: 'The request was not valid.',
              remediation: { hint: 'Check the request details and try again.' },
              diagnostics: 'pending request perm-stale not found',
            },
          },
        }),
    } satisfies ServerTransport);

    // The canonical era moved the stale marker from the plain-text body into
    // diagnostics; a submission that raced the item's resolution still reads
    // as already resolved rather than surfacing the raw rejection.
    await expect(
      service.answerPermission({ requestId: 'perm-stale', decision: 'allow_once' }),
    ).resolves.toEqual({
      result: 'Already resolved.',
      alreadyResolved: true,
      notice: 'This item was already resolved. The inbox has been refreshed.',
    });
  });

  it('derives one stable inbox item from each authoritative pending review', async () => {
    const service = new AttentionService({
      apiRequest: (path) => {
        const body =
          path === '/api/v1/prompts'
            ? { api_version: 'v1', ask_user_questions: [], help_queue: [] }
            : path === '/api/v1/permissions'
              ? { api_version: 'v1', requests: [] }
              : {
                  api_version: 'v1',
                  features: [
                    {
                      id: 'feature-1',
                      name: 'Review attention',
                      slug: 'review-attention',
                      status: 'PhasePlanNeedsReview',
                      current_phase: 'plan',
                      repos: ['repo-a'],
                      created_at: '2026-07-16T10:00:00Z',
                      active_run: 4,
                      run_count: 4,
                      progress: {},
                    },
                    {
                      id: 'feature-2',
                      name: 'Running feature',
                      slug: 'running-feature',
                      status: 'Running',
                      current_phase: 'implement',
                      repos: ['repo-a'],
                      created_at: '2026-07-16T10:00:00Z',
                      active_run: 1,
                      run_count: 1,
                      progress: {},
                    },
                  ],
                };
        return Promise.resolve({ status: 200, body });
      },
    } satisfies ServerTransport);

    await expect(service.getSnapshot()).resolves.toEqual({
      items: [
        {
          kind: 'review',
          id: 'review:feature-1:4:plan:PhasePlanNeedsReview',
          featureId: 'feature-1',
          waitingSince: '2026-07-16T10:00:00Z',
          reviewKind: 'PhasePlan',
          phase: 'plan',
        },
      ],
    });
  });
});

describe('AttentionService error items', () => {
  const parentFeature = {
    id: 'parent1234ef567890',
    name: 'Parent feature',
    slug: 'parent-feature',
    status: 'Failed',
    current_phase: 'implement',
    repos: ['repo-a'],
    created_at: '2026-07-16T10:00:00Z',
    active_run: 1,
    run_count: 1,
    progress: {},
  };
  const activeChild = {
    id: 'child1234ef567890',
    name: 'Rework auth',
    kind: 'refactor',
    display_token: 'refactor:child1234ef567890',
    display_state: 'Active — Implementing',
    pipeline: 'large',
    status: 'Implementing',
    started_at: '2026-07-16T10:05:00Z',
    cost: { total_usd: 0, by_phase: {} },
    integration_state: 'attention',
    warnings: [],
  };
  const runEntry = {
    ref: { scope: 'run', code: 'iteration_budget_exhausted', feature_id: 'parent1234ef567890' },
    error: {
      code: 'iteration_budget_exhausted',
      class: 'blocking',
      title: 'Iteration budget exhausted',
      summary: 'The Implement phase exhausted its iteration budget.',
    },
  };
  const transactionEntry = {
    ref: {
      scope: 'transaction',
      code: 'integration_parent_dirty',
      feature_id: 'child1234ef567890',
    },
    error: {
      code: 'integration_parent_dirty',
      class: 'needs_action',
      title: 'Parent worktree is dirty',
      summary: 'The parent worktree for repository "repo-a" has 1 uncommitted change.',
    },
  };

  function errorTransport(errors: unknown[] | undefined): ServerTransport {
    return {
      apiRequest: (path) => {
        const body =
          path === '/api/v1/prompts'
            ? { api_version: 'v1', ask_user_questions: [], help_queue: [] }
            : path === '/api/v1/permissions'
              ? { api_version: 'v1', requests: [] }
              : path === '/api/v1/sessions'
                ? { api_version: 'v1', sessions: [] }
                : {
                    api_version: 'v1',
                    features: [
                      {
                        ...parentFeature,
                        active_child: activeChild,
                        ...(errors === undefined ? {} : { errors }),
                      },
                    ],
                  };
        return Promise.resolve({ status: 200, body });
      },
    } satisfies ServerTransport;
  }

  it('builds one item per owned error, parent-owned for child-scoped entries', async () => {
    const service = new AttentionService(errorTransport([runEntry, transactionEntry]));

    const snapshot = await service.getSnapshot();
    const errorItems = snapshot.items.filter((item) => item.kind === 'error');
    expect(errorItems).toHaveLength(2);

    const runItem = errorItems.find((item) => item.kind === 'error' && item.ref.scope === 'run');
    expect(runItem).toMatchObject({
      kind: 'error',
      id: 'error:parent1234ef567890:run::iteration_budget_exhausted',
      featureId: 'parent1234ef567890',
      class: 'blocking',
      code: 'iteration_budget_exhausted',
      title: 'Iteration budget exhausted',
      ref: { scope: 'run', code: 'iteration_budget_exhausted', featureId: 'parent1234ef567890' },
    });
    expect(runItem).not.toHaveProperty('parentFeatureId');

    // The child-keyed transaction entry routes to the listed parent.
    const transactionItem = errorItems.find(
      (item) => item.kind === 'error' && item.ref.scope === 'transaction',
    );
    expect(transactionItem).toMatchObject({
      id: 'error:child1234ef567890:transaction::integration_parent_dirty',
      featureId: 'child1234ef567890',
      parentFeatureId: 'parent1234ef567890',
      class: 'needs_action',
      title: 'Parent worktree is dirty',
    });
    if (transactionItem?.kind !== 'error') throw new Error('expected error item');
    expect(attentionOwnerFeatureId(transactionItem)).toBe('parent1234ef567890');
  });

  it('keeps waitingSince stable across polls and refreshes it after the entry disappears', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-05T12:00:00Z'));
    try {
      const withErrors = errorTransport([runEntry]);
      const withoutErrors = errorTransport(undefined);
      let transport = withErrors;
      const service = new AttentionService({
        apiRequest: (path) => transport.apiRequest(path),
      } satisfies ServerTransport);

      const first = await service.getSnapshot();
      const firstSince = first.items.find((item) => item.kind === 'error')?.waitingSince;

      vi.setSystemTime(new Date('2026-08-05T12:05:00Z'));
      const second = await service.getSnapshot();
      expect(second.items.find((item) => item.kind === 'error')?.waitingSince).toBe(firstSince);

      // The entry disappears: the id is pruned from the first-observed map.
      transport = withoutErrors;
      const cleared = await service.getSnapshot();
      expect(cleared.items.filter((item) => item.kind === 'error')).toHaveLength(0);

      // It returns later and reads as freshly waiting.
      transport = withErrors;
      vi.setSystemTime(new Date('2026-08-05T12:10:00Z'));
      const returned = await service.getSnapshot();
      const returnedSince = returned.items.find((item) => item.kind === 'error')?.waitingSince;
      expect(returnedSince).not.toBe(firstSince);
      expect(returnedSince).toBe('2026-08-05T12:10:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('never produces items from warning-class entries: the boundary rejects them', async () => {
    const warningEntry = {
      ref: { scope: 'run', code: 'rewind_worktree_reset', feature_id: 'parent1234ef567890' },
      error: {
        code: 'rewind_worktree_reset',
        class: 'warning',
        title: 'Worktree reset to anchor',
        summary: 'The worktree was reset.',
      },
    };
    const service = new AttentionService(errorTransport([warningEntry]));
    await expect(service.getSnapshot()).rejects.toThrow();
  });
});

describe('AttentionService supervisor items', () => {
  const SUPERVISOR_SESSION = '__supervisor__.0b9c6f2e-1d2a-4c55-9e1f-2a3b4c5d6e7f.3';

  function supervisorTransport(apiRequest?: ServerTransport['apiRequest']): ServerTransport {
    return {
      apiRequest:
        apiRequest ??
        ((path) => {
          const body =
            path === '/api/v1/prompts'
              ? {
                  api_version: 'v1',
                  ask_user_questions: [
                    {
                      request_id: 'ask-sup',
                      session_id: SUPERVISOR_SESSION,
                      tool_name: 'AskUserQuestion',
                      status: 'pending',
                      waiting_since: '2026-10-06T10:00:02Z',
                      questions: [
                        { index: 1, question: 'Which feature first?', options: [{ label: 'A' }] },
                      ],
                    },
                    {
                      request_id: 'ask-feature',
                      feature_id: 'feature-1',
                      session_id: 'session-f',
                      tool_name: 'AskUserQuestion',
                      status: 'pending',
                      waiting_since: '2026-10-06T10:00:03Z',
                      questions: [{ index: 1, question: 'Feature question?' }],
                    },
                  ],
                  help_queue: [],
                }
              : path === '/api/v1/permissions'
                ? {
                    api_version: 'v1',
                    requests: [
                      {
                        request_id: 'perm-sup',
                        session_id: SUPERVISOR_SESSION,
                        feature_id: '__supervisor__',
                        tool_name: 'Bash',
                        status: 'pending',
                        waiting_since: '2026-10-06T10:00:00Z',
                        input: { command: 'git status' },
                      },
                      {
                        // A feature-id-only supervisor request is still recognized.
                        request_id: 'perm-sup-feature-only',
                        feature_id: '__supervisor__',
                        tool_name: 'Read',
                        status: 'pending',
                        waiting_since: '2026-10-06T10:00:01Z',
                      },
                      {
                        request_id: 'perm-sup-resolved',
                        session_id: SUPERVISOR_SESSION,
                        tool_name: 'Bash',
                        status: 'allowed',
                      },
                      {
                        request_id: 'perm-feature',
                        feature_id: 'feature-1',
                        session_id: 'session-f',
                        tool_name: 'Edit',
                        status: 'pending',
                        waiting_since: '2026-10-06T10:00:04Z',
                      },
                      {
                        request_id: 'perm-orphan',
                        feature_id: 'missing-feature',
                        tool_name: 'Bash',
                        status: 'pending',
                      },
                    ],
                  }
                : path === '/api/v1/sessions'
                  ? { api_version: 'v1', sessions: [] }
                  : {
                      api_version: 'v1',
                      features: [
                        {
                          id: 'feature-1',
                          name: 'Active feature',
                          slug: 'active-feature',
                          status: 'Running',
                          current_phase: 'implement',
                          repos: ['repo-a'],
                          created_at: '2026-07-16T10:00:00Z',
                          active_run: 1,
                          run_count: 1,
                          progress: {},
                        },
                      ],
                    };
          return Promise.resolve({ status: 200, body });
        }),
    };
  }

  it('keeps supervisor permissions and questions, targeted at the Supervisor with no feature', async () => {
    const snapshot = await new AttentionService(supervisorTransport()).getSnapshot();
    const byId = new Map(snapshot.items.map((item) => [item.id, item]));

    expect(byId.get('perm-sup')).toEqual({
      kind: 'permission',
      id: 'perm-sup',
      target: 'supervisor',
      sessionId: SUPERVISOR_SESSION,
      toolName: 'Bash',
      input: { command: 'git status' },
      waitingSince: '2026-10-06T10:00:00Z',
    });
    expect(byId.get('perm-sup-feature-only')).toMatchObject({
      kind: 'permission',
      target: 'supervisor',
    });
    expect(byId.get('ask-sup')).toEqual({
      kind: 'questions',
      id: 'ask-sup',
      target: 'supervisor',
      sessionId: SUPERVISOR_SESSION,
      waitingSince: '2026-10-06T10:00:02Z',
      questions: [
        {
          index: 1,
          question: 'Which feature first?',
          header: 'Which feature first?',
          multiSelect: false,
          options: [{ label: 'A' }],
        },
      ],
    });
    for (const id of ['perm-sup', 'perm-sup-feature-only', 'ask-sup']) {
      const item = byId.get(id)!;
      expect(isSupervisorAttentionItem(item)).toBe(true);
      expect(attentionOwnerFeatureId(item)).toBeUndefined();
    }
    // Resolved supervisor requests and orphaned feature requests stay out.
    expect(byId.has('perm-sup-resolved')).toBe(false);
    expect(byId.has('perm-orphan')).toBe(false);
  });

  it('leaves feature items exactly as before', async () => {
    const snapshot = await new AttentionService(supervisorTransport()).getSnapshot();
    const byId = new Map(snapshot.items.map((item) => [item.id, item]));

    expect(byId.get('perm-feature')).toEqual({
      kind: 'permission',
      id: 'perm-feature',
      featureId: 'feature-1',
      sessionId: 'session-f',
      toolName: 'Edit',
      waitingSince: '2026-10-06T10:00:04Z',
    });
    expect(byId.get('ask-feature')).toMatchObject({ kind: 'questions', featureId: 'feature-1' });
    expect(byId.get('ask-feature')).not.toHaveProperty('target');
  });

  it('tags supervisor requests with their origin and leaves feature requests untagged', async () => {
    const base = supervisorTransport();
    const childIds = new Set(['perm-sup', 'ask-sup', 'perm-feature']);
    type WireRequest = { request_id: string } & Record<string, unknown>;
    const tag = (request: WireRequest): WireRequest =>
      childIds.has(request.request_id)
        ? { ...request, origin: 'child', child_session_id: 'agent_sub_1' }
        : { ...request, origin: 'root' };
    const transport: ServerTransport = {
      apiRequest: async (path, init) => {
        const result = await base.apiRequest(path, init);
        const body = result.body as Record<string, unknown>;
        if (path === '/api/v1/permissions') {
          return {
            ...result,
            body: { ...body, requests: (body['requests'] as WireRequest[]).map(tag) },
          };
        }
        if (path === '/api/v1/prompts') {
          return {
            ...result,
            body: {
              ...body,
              ask_user_questions: (body['ask_user_questions'] as WireRequest[]).map(tag),
            },
          };
        }
        return result;
      },
    };
    const snapshot = await new AttentionService(transport).getSnapshot();
    const byId = new Map(snapshot.items.map((item) => [item.id, item]));
    expect(byId.get('perm-sup')).toMatchObject({
      target: 'supervisor',
      origin: 'child',
      childSessionId: 'agent_sub_1',
    });
    expect(byId.get('ask-sup')).toMatchObject({
      kind: 'questions',
      target: 'supervisor',
      origin: 'child',
      childSessionId: 'agent_sub_1',
    });
    expect(byId.get('perm-sup-feature-only')).toMatchObject({ origin: 'root' });
    expect(byId.get('perm-sup-feature-only')).not.toHaveProperty('childSessionId');
    expect(byId.get('perm-feature')).not.toHaveProperty('origin');
    expect(byId.get('perm-feature')).not.toHaveProperty('childSessionId');
    expect(AttentionSnapshotSchema.safeParse(snapshot).success).toBe(true);
  });

  it('answers supervisor requests through the existing routes keyed by the session id', async () => {
    const apiRequest = vi.fn(() => Promise.resolve({ status: 200, body: { result: 'ok' } }));
    const service = new AttentionService({ apiRequest } satisfies ServerTransport);

    await service.answerPermission({
      requestId: 'perm-sup',
      sessionId: SUPERVISOR_SESSION,
      decision: 'allow_once',
    });
    await service.answerQuestions({
      requestId: 'ask-sup',
      sessionId: SUPERVISOR_SESSION,
      answers: { '1': 'A' },
    });

    expect(apiRequest.mock.calls).toEqual([
      [
        '/api/v1/permissions/answer',
        {
          method: 'POST',
          body: { request_id: 'perm-sup', session_id: SUPERVISOR_SESSION, decision: 'allow_once' },
        },
      ],
      [
        '/api/v1/prompts/ask-user/answer',
        {
          method: 'POST',
          body: {
            request_id: 'ask-sup',
            session_id: SUPERVISOR_SESSION,
            answers: { '1': 'A' },
          },
        },
      ],
    ]);
  });
});

describe('AttentionService identity and child reviews', () => {
  const parent = {
    id: 'parent-1',
    name: 'Parent feature',
    slug: 'parent-feature',
    status: 'Published',
    current_phase: 'Publish',
    repos: ['repo-a'],
    created_at: '2026-07-16T10:00:00Z',
    active_run: 1,
    run_count: 1,
    progress: {},
  };
  function child(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: 'child-1',
      name: 'Fix pass',
      kind: 'refactor',
      display_token: 'refactor:child-1',
      display_state: 'Active — review',
      pipeline: 'medium',
      status: 'PhasePlanNeedsReview',
      started_at: '2026-07-16T11:00:00Z',
      cost: { total_usd: 0, by_phase: {} },
      integration_state: 'pending',
      warnings: [],
      ...overrides,
    };
  }
  function childDetail(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      api_version: 'v1',
      feature: {
        id: 'child-1',
        name: 'Fix pass',
        slug: 'fix-pass',
        status: 'PhasePlanNeedsReview',
        current_phase: 'plan',
        repos: ['repo-a'],
        created_at: '2026-07-16T10:30:00Z',
        active_run: 2,
        run_count: 2,
        progress: {},
        actions: [],
        automatic_review: { mode: 'default', enabled: false, source: 'global' },
        review_gate: { reviewing_gate: false, review_fixing: false, validating_plan: false },
        ...overrides,
      },
    };
  }

  interface Fixture {
    features: unknown[];
    permissions?: unknown[];
    questions?: unknown[];
    details?: Record<string, unknown>;
  }
  function fixtureTransport(fixture: Fixture): {
    transport: ServerTransport;
    paths: string[];
  } {
    const paths: string[] = [];
    const transport: ServerTransport = {
      apiRequest: (path) => {
        paths.push(path);
        if (path === '/api/v1/prompts') {
          return Promise.resolve({
            status: 200,
            body: {
              api_version: 'v1',
              ask_user_questions: fixture.questions ?? [],
              help_queue: [],
            },
          });
        }
        if (path === '/api/v1/permissions') {
          return Promise.resolve({
            status: 200,
            body: { api_version: 'v1', requests: fixture.permissions ?? [] },
          });
        }
        if (path === '/api/v1/sessions') {
          return Promise.resolve({ status: 200, body: { api_version: 'v1', sessions: [] } });
        }
        if (path === '/api/v1/features') {
          return Promise.resolve({
            status: 200,
            body: { api_version: 'v1', features: fixture.features },
          });
        }
        const detail = fixture.details?.[path];
        if (detail instanceof Error) return Promise.reject(detail);
        if (detail === undefined) {
          return Promise.resolve({ status: 404, body: canonicalBody('not_found') });
        }
        return Promise.resolve({ status: 200, body: detail });
      },
    };
    return { transport, paths };
  }

  it('keeps a permission and a question that share a request id apart', async () => {
    const { transport } = fixtureTransport({
      features: [{ ...parent, id: 'feature-1' }],
      permissions: [
        { request_id: 'req-1', feature_id: 'feature-1', tool_name: 'Bash', status: 'pending' },
        { request_id: 'req-1', feature_id: 'feature-1', tool_name: 'Bash', status: 'pending' },
      ],
      questions: [
        {
          request_id: 'req-1',
          feature_id: 'feature-1',
          tool_name: 'AskUserQuestion',
          status: 'pending',
          questions: [{ index: 1, question: 'Which branch?' }],
        },
      ],
    });
    const snapshot = await new AttentionService(transport).getSnapshot();
    // Equivalent observations of one kind+id still collapse.
    expect(snapshot.items.map((item) => `${item.kind}:${item.id}`).sort()).toEqual([
      'permission:req-1',
      'questions:req-1',
    ]);
  });

  it('never collapses distinct error references that share a code', async () => {
    const recovery = (snapshotId: string, key: string) => ({
      ref: { scope: 'recovery', code: 'recovery_stale', snapshot_id: snapshotId, key },
      error: {
        code: 'recovery_stale',
        class: 'needs_action',
        title: 'Recovery needed',
        summary: 'A session needs recovery.',
      },
    });
    const transaction = {
      ref: { scope: 'transaction', code: 'integration_parent_dirty', feature_id: 'parent-1' },
      error: {
        code: 'integration_parent_dirty',
        class: 'needs_action',
        title: 'Parent worktree is dirty',
        summary: 'The parent worktree has uncommitted changes.',
      },
    };
    const { transport } = fixtureTransport({
      features: [
        {
          ...parent,
          errors: [
            transaction,
            recovery('snap-1', 'k-1'),
            recovery('snap-1', 'k-2'),
            recovery('snap-2', 'k-1'),
          ],
        },
      ],
    });
    const snapshot = await new AttentionService(transport).getSnapshot();
    const base = 'error:parent-1:recovery::recovery_stale';
    expect(
      snapshot.items
        .filter((item) => item.kind === 'error')
        .map((item) => item.id)
        .sort(),
    ).toEqual(
      [
        // Entries without a snapshot or key keep their established id.
        'error:parent-1:transaction::integration_parent_dirty',
        `${base}:snapshot=snap-1:key=k-1`,
        `${base}:snapshot=snap-1:key=k-2`,
        `${base}:snapshot=snap-2:key=k-1`,
      ].sort(),
    );
  });

  it("emits an active child pass's pending review with its parent context", async () => {
    const { transport, paths } = fixtureTransport({
      features: [{ ...parent, active_child: child() }],
      details: { '/api/v1/features/child-1': childDetail() },
    });
    const snapshot = await new AttentionService(transport).getSnapshot();
    expect(snapshot.items).toEqual([
      {
        kind: 'review',
        id: 'review:child-1:2:plan:PhasePlanNeedsReview',
        featureId: 'child-1',
        parentFeatureId: 'parent-1',
        passName: 'Fix pass',
        waitingSince: '2026-07-16T11:00:00Z',
        reviewKind: 'PhasePlan',
        phase: 'plan',
      },
    ]);
    expect(attentionOwnerFeatureId(snapshot.items[0]!)).toBe('parent-1');
    expect(paths.filter((path) => path === '/api/v1/features/child-1')).toHaveLength(1);
  });

  it('omits only the child review whose detail read fails', async () => {
    const { transport } = fixtureTransport({
      features: [
        { ...parent, active_child: child() },
        {
          ...parent,
          id: 'parent-2',
          active_child: child({ id: 'child-2', display_token: 'refactor:child-2' }),
        },
        { ...parent, id: 'feature-3', status: 'PhasePlanNeedsReview', current_phase: 'plan' },
      ],
      details: {
        '/api/v1/features/child-1': new Error('connection reset'),
        '/api/v1/features/child-2': childDetail({ id: 'child-2' }),
      },
    });
    const snapshot = await new AttentionService(transport).getSnapshot();
    expect(snapshot.items.map((item) => item.id).sort()).toEqual([
      'review:child-2:2:plan:PhasePlanNeedsReview',
      'review:feature-3:1:plan:PhasePlanNeedsReview',
    ]);
    // The top-level review stays parentless.
    expect(
      snapshot.items.find((item) => item.id === 'review:feature-3:1:plan:PhasePlanNeedsReview'),
    ).not.toHaveProperty('parentFeatureId');
  });

  it.each([
    { name: 'a closed pass', summary: { closed_at: '2026-07-16T12:00:00Z' }, detail: {} },
    { name: 'a pass with an outcome', summary: { outcome: 'completed' }, detail: {} },
    { name: 'a review the detail shows advanced', summary: {}, detail: { status: 'Implementing' } },
    { name: 'a superseded child', summary: {}, detail: { id: 'child-9' } },
    {
      name: 'a pass the detail shows closed',
      summary: {},
      detail: { closed_at: '2026-07-16T12:00:00Z' },
    },
  ])('ignores $name', async ({ summary, detail }) => {
    const { transport } = fixtureTransport({
      features: [{ ...parent, active_child: child(summary) }],
      details: { '/api/v1/features/child-1': childDetail(detail) },
    });
    const snapshot = await new AttentionService(transport).getSnapshot();
    expect(snapshot.items).toEqual([]);
  });

  it('issues no detail read for a child that is not reviewing', async () => {
    const { transport, paths } = fixtureTransport({
      features: [{ ...parent, active_child: child({ status: 'Implementing' }) }],
      details: { '/api/v1/features/child-1': childDetail() },
    });
    const snapshot = await new AttentionService(transport).getSnapshot();
    expect(snapshot.items).toEqual([]);
    expect(paths.some((path) => path.startsWith('/api/v1/features/'))).toBe(false);
  });
});
