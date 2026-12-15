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
  FeatureDetailResponseSchema,
  FeatureListResponseSchema,
  PermissionSnapshotResponseSchema,
  type ServerPermissionSnapshot,
  PromptSnapshotResponseSchema,
  SessionListResponseSchema,
  validateWithSchema,
  type ServerSessionSummary,
} from '../shared/api/parse';
import {
  AskUserAnswerRequestSchema,
  AttentionSnapshotSchema,
  FeatureIdSchema,
  HelpAnswerRequestSchema,
  PermissionDecisionRequestSchema,
  ATTENTION_ALREADY_RESOLVED_NOTICE,
  SUPERVISOR_FEATURE_ID,
  isPendingReviewStatus,
  isSupervisorSessionId,
  reviewKindLabel,
  type AttentionActionResult,
  type AttentionItem,
  type AttentionSnapshot,
  type AskUserAnswerRequest,
  type HelpAnswerRequest,
  type PermissionDecisionRequest,
  type SupervisorPendingRequest,
} from '../shared/ipc';
import { CanonicalErrorException } from '../shared/errors';
import type { ApiRequestInit } from './gateway/runtimeGateway';
import { serverRequest, type ServerTransport } from './serverClient';
import { defined } from '../shared/defined';

const fallbackTime = '1970-01-01T00:00:00.000Z';

// Fallback for servers that predate HelpQueue.kind: mirrors the synthetic
// help text (internal/server/read_model.go, agentQuestionPrompt).
const syntheticHelpPrompt = 'Agent has a question';

function helpWaitingKind(help: { kind?: string; question: string }): 'question' | 'coordinating' {
  if (help.kind === 'question' || help.kind === 'coordinating') {
    return help.kind;
  }
  // Legacy servers send only the placeholder prose, which marks phase
  // coordination rather than a question.
  if (help.question.trim() === '' || help.question === syntheticHelpPrompt) {
    return 'coordinating';
  }
  return 'question';
}

const WAITING_TURN_STATES = new Set(['waiting_input', 'waiting_question']);

function waitingSessionFor(
  sessions: readonly ServerSessionSummary[],
  help: { feature_id: string; session_id?: string },
): ServerSessionSummary | undefined {
  return (
    sessions.find((session) => session.id === help.session_id) ??
    sessions.find(
      (session) =>
        session.feature_id === help.feature_id &&
        session.turn_state !== undefined &&
        WAITING_TURN_STATES.has(session.turn_state),
    )
  );
}

function runningTaskDescriptions(session: ServerSessionSummary | undefined): string[] {
  return (session?.task_activities ?? [])
    .filter((task) => task.state === 'running')
    .map((task) => task.description ?? '')
    .filter((description) => description !== '');
}

type ServerControlRequest = ServerPermissionSnapshot['requests'][number];
type AttentionPermissionItem = Extract<AttentionItem, { kind: 'permission' }>;
type AttentionQuestionsItem = Extract<AttentionItem, { kind: 'questions' }>;
type AttentionReviewItem = Extract<AttentionItem, { kind: 'review' }>;
type ServerFeatureListEntry = ReturnType<
  typeof FeatureListResponseSchema.parse
>['features'][number];

/**
 * The error item's identity. The prefix shape is stable (journeys key on it);
 * the snapshot id and key are appended only when present so two distinct
 * references sharing a code never collapse into one item.
 */
function errorItemId(
  featureId: string,
  ref: {
    scope: string;
    repository?: string;
    task_key?: string;
    snapshot_id?: string;
    key?: string;
  },
  code: string,
): string {
  const base = `error:${featureId}:${ref.scope}:${ref.repository ?? ref.task_key ?? ''}:${code}`;
  const extra = [
    ...(ref.snapshot_id === undefined ? [] : [`snapshot=${ref.snapshot_id}`]),
    ...(ref.key === undefined ? [] : [`key=${ref.key}`]),
  ];
  return extra.length === 0 ? base : `${base}:${extra.join(':')}`;
}

/**
 * Who owns a control-request item: a feature tab (optionally through its
 * refactor parent) or, for the supervisor conversation, the Supervisor page.
 */
type ControlRequestOwner =
  { featureId?: string; parentFeatureId?: string } | { target: 'supervisor' };

/**
 * A permission or question raised by the supervisor conversation: its
 * session id is `__supervisor__.<conversation>.<generation>` and/or its
 * feature id is the reserved `__supervisor__`. Such requests are never
 * dropped as orphans even though no listed feature owns them.
 */
function isSupervisorControlRequest(request: {
  feature_id?: string;
  session_id?: string;
}): boolean {
  return request.feature_id === SUPERVISOR_FEATURE_ID || isSupervisorSessionId(request.session_id);
}

/**
 * The origin fields a supervisor item carries: who raised the request, and
 * for a sub-agent its session id. Feature items carry none.
 */
function supervisorOriginFields(
  request: ServerControlRequest,
  owner: ControlRequestOwner,
): { origin?: 'root' | 'child'; childSessionId?: string } {
  const origin = request.origin;
  if (!('target' in owner) || origin === undefined) return {};
  return origin === 'child' && request.child_session_id !== undefined
    ? { origin, childSessionId: request.child_session_id }
    : { origin };
}

/** Maps one pending server permission request to its attention item. */
function controlRequestPermissionItem(
  request: ServerControlRequest,
  owner: ControlRequestOwner,
): AttentionPermissionItem {
  return {
    kind: 'permission' as const,
    id: request.request_id,
    ...owner,
    ...defined('sessionId', request.session_id),
    ...defined('phase', request.phase),
    toolName: request.tool_name,
    ...defined('summary', request.summary),
    ...defined('input', request.input),
    waitingSince: request.waiting_since ?? fallbackTime,
    ...defined(
      'remember',
      request.remember === undefined
        ? undefined
        : {
            pattern: request.remember.pattern,
            scope: request.remember.scope,
            scopeDisplay: request.remember.scope_display,
          },
    ),
    ...(request.automatic_review === undefined
      ? {}
      : {
          automaticReview: {
            provider: request.automatic_review.provider,
            model: request.automatic_review.model,
            outcome: request.automatic_review.outcome,
            reason: request.automatic_review.reason,
            paused: request.automatic_review.paused,
            ...defined('retryAt', request.automatic_review.retry_at),
          },
        }),
    ...defined(
      'autoApprove',
      request.auto_approve === undefined
        ? undefined
        : { wouldFastPath: request.auto_approve.would_fast_path },
    ),
    ...supervisorOriginFields(request, owner),
  };
}

/** Maps one pending AskUser request to its attention item; null without questions. */
function controlRequestQuestionsItem(
  request: ServerControlRequest,
  owner: ControlRequestOwner,
): AttentionQuestionsItem | null {
  const questions = request.questions ?? [];
  if (questions.length === 0) return null;
  return {
    kind: 'questions' as const,
    id: request.request_id,
    ...owner,
    ...defined('sessionId', request.session_id),
    ...defined('phase', request.phase),
    waitingSince: request.waiting_since ?? fallbackTime,
    questions: questions.map((question) => ({
      index: question.index,
      question: question.question,
      header: question.header ?? question.question,
      multiSelect: question.multi_select === true,
      options: (question.options ?? []).flatMap((option) =>
        option.label === undefined
          ? []
          : [
              {
                label: option.label,
                ...defined('description', option.description),
                ...defined('confidence', option.confidence),
              },
            ],
      ),
    })),
    ...supervisorOriginFields(request, owner),
  };
}

/**
 * Maps a supervisor control request (from the state read model or a stream
 * `request` event) to the attention item shape: AskUser requests with
 * questions become question bundles, everything else a permission.
 */
export function supervisorPendingRequest(request: ServerControlRequest): SupervisorPendingRequest {
  const owner = { target: 'supervisor' as const };
  return (
    controlRequestQuestionsItem(request, owner) ?? controlRequestPermissionItem(request, owner)
  );
}

/** Server-owned blocking prompts, translated once in the main process. */
export class AttentionService {
  /**
   * The time this service first observed each error item id. The server's
   * projection carries no timestamps, so the inbox's wait duration starts
   * at first observation; ids that disappear are pruned so a returning
   * entry reads as freshly waiting.
   */
  private readonly errorFirstSeen = new Map<string, string>();

  constructor(private readonly transport: ServerTransport) {}

  async getSnapshot(): Promise<AttentionSnapshot> {
    const [promptsRaw, permissionsRaw, featuresRaw, sessionsRaw] = await Promise.all([
      this.get('/api/v1/prompts', PromptSnapshotResponseSchema),
      this.get('/api/v1/permissions', PermissionSnapshotResponseSchema),
      this.get('/api/v1/features', FeatureListResponseSchema),
      // Session provenance is best-effort: the inbox must survive without it.
      this.get('/api/v1/sessions', SessionListResponseSchema).catch(() => null),
    ]);
    const sessions = sessionsRaw?.sessions ?? [];
    const featureIDs = new Set(featuresRaw.features.map((feature) => feature.id));
    // Refactor passes never appear as top-level features, but their sessions
    // raise prompts under the child's feature id. Route them to the parent
    // tab instead of dropping them as orphans.
    const parentByChild = new Map(
      featuresRaw.features.flatMap((feature) =>
        feature.active_child === undefined ? [] : [[feature.active_child.id, feature.id] as const],
      ),
    );
    const hasListedFeature = (featureID: string | undefined): boolean =>
      featureID === undefined || featureIDs.has(featureID) || parentByChild.has(featureID);
    const hasRequiredListedFeature = (featureID: string | undefined): featureID is string =>
      featureID !== undefined && (featureIDs.has(featureID) || parentByChild.has(featureID));
    const parentOf = (featureID: string | undefined): { parentFeatureId: string } | object => {
      const parent = featureID === undefined ? undefined : parentByChild.get(featureID);
      return defined('parentFeatureId', parent);
    };
    // Supervisor requests belong to no feature: they keep their session id for
    // answering and are targeted at the Supervisor page instead of a tab.
    const ownerOf = (request: ServerControlRequest): ControlRequestOwner =>
      isSupervisorControlRequest(request)
        ? { target: 'supervisor' }
        : {
            ...defined('featureId', request.feature_id),
            ...parentOf(request.feature_id),
          };
    // One attention item per owned error on every listed feature's summary
    // projection. Child-scoped entries route to the parent tab; the wait
    // clock is this service's first observation of the item id.
    const errorItems = featuresRaw.features.flatMap((feature) =>
      (feature.errors ?? []).flatMap((entry) => {
        // The parse boundary already rejects warning-class entries; this
        // check keeps the item's class type honest without trusting it.
        if (entry.error.class === 'warning') return [];
        const refFeatureId = entry.ref.feature_id ?? feature.id;
        const id = errorItemId(refFeatureId, entry.ref, entry.error.code);
        return [
          {
            kind: 'error' as const,
            id,
            featureId: refFeatureId,
            ...(refFeatureId === feature.id ? {} : parentOf(refFeatureId)),
            waitingSince: this.observeErrorItem(id),
            ref: {
              scope: entry.ref.scope,
              code: entry.ref.code,
              ...defined('featureId', entry.ref.feature_id),
              ...defined('repository', entry.ref.repository),
              ...defined('taskKey', entry.ref.task_key),
              ...defined('snapshotId', entry.ref.snapshot_id),
              ...defined('key', entry.ref.key),
            },
            class: entry.error.class,
            code: entry.error.code,
            title: entry.error.title,
          },
        ];
      }),
    );
    const childReviews = await this.activeChildReviewItems(featuresRaw.features);
    const errorIds = new Set(errorItems.map((item) => item.id));
    for (const id of this.errorFirstSeen.keys()) {
      if (!errorIds.has(id)) this.errorFirstSeen.delete(id);
    }
    const items: AttentionItem[] = [
      ...permissionsRaw.requests
        .filter(
          (request) =>
            request.status === 'pending' &&
            (isSupervisorControlRequest(request) || hasListedFeature(request.feature_id)),
        )
        .map((request) => controlRequestPermissionItem(request, ownerOf(request))),
      ...promptsRaw.ask_user_questions
        .filter(
          (request) =>
            request.status === 'pending' &&
            (request.questions?.length ?? 0) > 0 &&
            (isSupervisorControlRequest(request) || hasListedFeature(request.feature_id)),
        )
        .flatMap((request) => {
          const item = controlRequestQuestionsItem(request, ownerOf(request));
          return item === null ? [] : [item];
        }),
      ...promptsRaw.help_queue
        .filter((help) => help.pending && hasRequiredListedFeature(help.feature_id))
        .map((help) => {
          const session = waitingSessionFor(sessions, help);
          const sessionId = help.session_id ?? session?.id;
          const runningTasks = runningTaskDescriptions(session);
          return {
            kind: 'help' as const,
            id: `${help.feature_id}:${help.session_id ?? ''}`,
            featureId: help.feature_id,
            ...parentOf(help.feature_id),
            ...defined('sessionId', sessionId),
            ...defined('phase', session?.phase === undefined ? undefined : session.phase),
            waitingSince: help.time ?? fallbackTime,
            prompt: help.question,
            waitingKind: helpWaitingKind(help),
            ...(runningTasks.length === 0 ? {} : { runningTasks }),
          };
        }),
      ...featuresRaw.features
        .filter((feature) => isPendingReviewStatus(feature.status))
        .map((feature) => ({
          kind: 'review' as const,
          // This identity changes only when the server opens a new review or advances it.
          id: `review:${feature.id}:${feature.active_run}:${feature.current_phase}:${feature.status}`,
          featureId: feature.id,
          waitingSince: feature.created_at ?? fallbackTime,
          reviewKind: reviewKindLabel(feature.status),
          phase: feature.current_phase,
        })),
      ...childReviews.items,
      ...errorItems,
    ];
    // Ids are only unique within a kind: a permission and a question may share
    // a request id. Equivalent observations of one kind+id collapse (last wins).
    const unique = new Map(items.map((item) => [`${item.kind}:${item.id}`, item]));
    const classRank: Record<AttentionItem['kind'], number> = {
      recovery: 0,
      permission: 1,
      questions: 2,
      review: 3,
      error: 4,
      help: 5,
    };
    return validateWithSchema(
      {
        items: [...unique.values()].sort(
          (a, b) =>
            a.waitingSince.localeCompare(b.waitingSince) ||
            classRank[a.kind] - classRank[b.kind] ||
            a.id.localeCompare(b.id),
        ),
        ...(childReviews.unverified.length === 0
          ? {}
          : { unverifiedFeatureIds: childReviews.unverified }),
      },
      AttentionSnapshotSchema,
    );
  }

  async answerPermission(request: PermissionDecisionRequest): Promise<AttentionActionResult> {
    const input = validateWithSchema(request, PermissionDecisionRequestSchema);
    return this.mutate('/api/v1/permissions/answer', {
      request_id: input.requestId,
      ...defined('session_id', input.sessionId),
      decision: input.decision,
      ...(input.decision === 'allow_remember'
        ? { remember_pattern: input.rememberPattern, remember_scope: input.rememberScope }
        : {}),
      ...defined('auto_approve_scope', input.autoApproveScope),
    });
  }
  async answerQuestions(request: AskUserAnswerRequest): Promise<AttentionActionResult> {
    const input = validateWithSchema(request, AskUserAnswerRequestSchema);
    return this.mutate('/api/v1/prompts/ask-user/answer', {
      request_id: input.requestId,
      ...defined('session_id', input.sessionId),
      answers: input.answers,
    });
  }
  async sendHelp(request: HelpAnswerRequest): Promise<AttentionActionResult> {
    const input = validateWithSchema(request, HelpAnswerRequestSchema);
    return this.mutate('/api/v1/prompts/help/send', {
      ...defined('feature_id', input.featureId),
      ...defined('session_id', input.sessionId),
      message: input.message,
    });
  }
  /**
   * One review item per listed feature whose open active child pass sits in
   * a pending review. The list projection only hints at the child's status,
   * so each candidate is confirmed with a single bounded detail read; a
   * pass that is no longer pending review is omitted without failing the
   * snapshot; a failed read is omitted too but reported as unverified, so
   * nothing treats its absence as a resolution. Children that are not
   * reviewing are never read.
   */
  private async activeChildReviewItems(
    features: readonly ServerFeatureListEntry[],
  ): Promise<{ items: AttentionReviewItem[]; unverified: string[] }> {
    const unverified: string[] = [];
    const candidates = features.flatMap((feature) => {
      const child = feature.active_child;
      if (
        child === undefined ||
        child.closed_at !== undefined ||
        child.outcome !== undefined ||
        !isPendingReviewStatus(child.status)
      ) {
        return [];
      }
      return [{ parentId: feature.id, child }];
    });
    const items = await Promise.all(
      candidates.map(async ({ parentId, child }): Promise<AttentionReviewItem | null> => {
        let childId: string;
        try {
          childId = validateWithSchema(child.id, FeatureIdSchema);
        } catch {
          return null;
        }
        try {
          const detail = await this.get(
            `/api/v1/features/${encodeURIComponent(childId)}`,
            FeatureDetailResponseSchema,
          );
          const current = detail.feature;
          // A closed pass, a superseded child, or an advanced review is ignored.
          if (
            current.id !== childId ||
            current.closed_at !== undefined ||
            !isPendingReviewStatus(current.status)
          ) {
            return null;
          }
          return {
            kind: 'review',
            id: `review:${childId}:${current.active_run}:${current.current_phase}:${current.status}`,
            featureId: childId,
            parentFeatureId: parentId,
            passName: child.name,
            waitingSince: child.started_at || current.created_at || fallbackTime,
            reviewKind: reviewKindLabel(current.status),
            phase: current.current_phase,
          };
        } catch {
          unverified.push(childId);
          return null;
        }
      }),
    );
    return {
      items: items.filter((item): item is AttentionReviewItem => item !== null),
      unverified: [...new Set(unverified)].sort(),
    };
  }

  private async get<T extends { api_version: string }>(
    path: string,
    schema: { parse: (value: unknown) => T },
  ): Promise<T> {
    const body = await serverRequest(this.transport, path, undefined);
    return schema.parse(body);
  }

  /** Records (or returns) this service's first observation of an error item id. */
  private observeErrorItem(id: string): string {
    const seen = this.errorFirstSeen.get(id);
    if (seen !== undefined) return seen;
    const now = new Date().toISOString();
    this.errorFirstSeen.set(id, now);
    return now;
  }
  private async mutate(
    path: string,
    body: Record<string, unknown>,
  ): Promise<AttentionActionResult> {
    try {
      const response = await serverRequest(this.transport, path, {
        method: 'POST',
        body,
      } as ApiRequestInit);
      const value = response as {
        result?: unknown;
        permission_answer_response?: { audit_warning?: unknown; already_existed?: unknown };
      };
      const permission = value.permission_answer_response;
      return {
        result: typeof value.result === 'string' ? value.result : 'Submitted.',
        ...(permission?.already_existed === true
          ? { notice: 'A matching remembered rule already exists.' }
          : {}),
        ...(typeof permission?.audit_warning === 'string'
          ? { notice: permission.audit_warning }
          : {}),
      };
    } catch (error) {
      // A submission racing the item's resolution reads as already resolved
      // when the canonical bad_request's diagnostics name the missing pending
      // request; every other canonical rejection (conflict, not_found, ...)
      // propagates so the surface renders the server's authored card.
      const canonical = error instanceof CanonicalErrorException ? error.canonical : undefined;
      const stalePendingRequest =
        canonical?.code === 'bad_request' &&
        /^pending request \S+ not found$/i.test(canonical.diagnostics ?? '');
      if (stalePendingRequest === true) {
        return {
          result: 'Already resolved.',
          alreadyResolved: true,
          notice: ATTENTION_ALREADY_RESOLVED_NOTICE,
        };
      }
      throw error;
    }
  }
}
