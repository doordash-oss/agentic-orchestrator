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
 * Shared narrow client for the authoritative server's authenticated REST
 * surface. Main-process services route every request through here so the
 * success check, structured-error parsing, redaction, and fail-closed
 * fallback stay identical across services instead of drifting per call site.
 * A canonical server error crosses unchanged (the catalog owns its human
 * text); anything else degrades to the desktop catalog's transport error.
 */
import { randomUUID } from 'node:crypto';
import {
  buildCanonicalError,
  CanonicalErrorException,
  redactText,
  toCanonicalError,
} from '../shared/errors';
import {
  CanonicalErrorResponseSchema,
  SessionDetailResponseSchema,
  SessionListResponseSchema,
  SessionOutputChunkSchema,
  TranscriptResponseSchema,
  parseServerJson,
  validateWithSchema,
  type ServerSessionDetail,
  type ServerSessionSummary,
  type ServerTranscriptMessage,
} from '../shared/api/parse';
import {
  SessionDetailSchema,
  SessionIdSchema,
  SessionOutputEventSchema,
  SessionOutputOpenRequestSchema,
  SessionSummarySchema,
  SessionTranscriptRequestSchema,
  SessionTranscriptSchema,
  type SessionDetail,
  type SessionOutputEvent,
  type SessionOutputOpenRequest,
  type SessionSummary,
  type SessionTranscript,
  type SessionTranscriptRequest,
  type TranscriptMessage,
} from '../shared/ipc';
import { assertCompatibleApiVersion } from '../shared/apiVersion';
import { assertNoPrototypePollution, assertWithinByteSize } from '../shared/sanitize';
import { SseBlockAssembler, type SseBlock, type SseStream } from './gateway/events';
import type { ApiRequestInit, HttpResult } from './gateway/runtimeGateway';
import { defined } from '../shared/defined';

/** The authenticated transport surface the runtime gateway provides. */
export interface ServerTransport {
  apiRequest(path: string, init?: ApiRequestInit): Promise<HttpResult>;
}

export interface SessionTransport extends ServerTransport {
  openSessionOutputStream(sessionId: string, options?: { from?: number }): Promise<SseStream>;
}

/**
 * Performs one authenticated request and returns the raw success body for
 * the caller to schema-validate. Non-2xx responses throw a
 * CanonicalErrorException — either the server's catalog-rendered error
 * (passed through unchanged) or the desktop catalog's transport error;
 * nothing from the wire crosses unredacted.
 */
export async function serverRequest(
  transport: ServerTransport,
  path: string,
  init: ApiRequestInit | undefined,
): Promise<unknown> {
  const result = await transport.apiRequest(path, init);
  if (result.status >= 200 && result.status < 300) {
    assertSafeParsedPayload(result.body);
    return result.body;
  }
  throw mapServerError(result);
}

/**
 * Performs one mutation whose 409 is an expected answer: a canonical
 * `conflict` resolves as such, so callers refetch and explain it. Every
 * other failure throws as in `serverRequest`.
 */
export async function serverMutation(
  transport: ServerTransport,
  path: string,
  body: Record<string, unknown>,
  method: 'POST' | 'PUT' = 'POST',
): Promise<{ type: 'body'; body: unknown } | { type: 'conflict' }> {
  const response = await transport.apiRequest(path, { method, body });
  if (response.status >= 200 && response.status < 300) {
    return { type: 'body', body: response.body };
  }
  if (response.status === 409) {
    assertNoPrototypePollution(response.body);
    assertWithinByteSize(JSON.stringify(response.body) ?? '');
    const conflict = CanonicalErrorResponseSchema.safeParse(response.body);
    if (conflict.success && conflict.data.error.code === 'conflict') {
      assertCompatibleApiVersion(conflict.data.api_version);
      return { type: 'conflict' };
    }
  }
  throw mapServerError(response);
}

/** Applies byte, pollution, and API-version gates to already-decoded JSON. */
function assertSafeParsedPayload(body: unknown): void {
  assertNoPrototypePollution(body);
  const serialized = JSON.stringify(body);
  assertWithinByteSize(serialized ?? '');
  if (typeof body === 'object' && body !== null && 'api_version' in body) {
    const version = (body as { api_version?: unknown }).api_version;
    assertCompatibleApiVersion(typeof version === 'string' ? version : '');
  }
}

export class SessionService {
  private readonly subscriptions = new Map<
    string,
    { cancelled: boolean; stream: SseStream | null; closed: boolean }
  >();

  constructor(
    private readonly transport: SessionTransport,
    private readonly makeSubscriptionId: () => string = randomUUID,
  ) {}

  async list(): Promise<SessionSummary[]> {
    const response = validateWithSchema(
      await this.api('/api/v1/sessions'),
      SessionListResponseSchema,
    );
    return response.sessions.map(toSessionSummary);
  }

  async get(sessionId: string): Promise<SessionDetail> {
    const id = validateWithSchema(sessionId, SessionIdSchema);
    const response = validateWithSchema(
      await this.api(`/api/v1/sessions/${id}`),
      SessionDetailResponseSchema,
    );
    return toSessionDetail(response.session);
  }

  async transcript(request: SessionTranscriptRequest): Promise<SessionTranscript> {
    const input = validateWithSchema(request, SessionTranscriptRequestSchema);
    const query = new URLSearchParams();
    if (input.offset !== undefined) query.set('offset', String(input.offset));
    if (input.limit !== undefined) query.set('limit', String(input.limit));
    const suffix = query.size === 0 ? '' : `?${query.toString()}`;
    const path =
      input.featureId !== undefined && input.runNumber !== undefined
        ? `/api/v1/features/${input.featureId}/runs/${input.runNumber}/sessions/${input.sessionId}/transcript`
        : `/api/v1/sessions/${input.sessionId}/transcript`;
    const response = validateWithSchema(
      await this.api(`${path}${suffix}`),
      TranscriptResponseSchema,
    );
    return validateWithSchema(
      {
        sessionId: input.sessionId,
        cursor: response.cursor,
        messages: response.messages.map(toTranscriptMessage),
      },
      SessionTranscriptSchema,
    );
  }

  subscribe(request: SessionOutputOpenRequest, emit: (event: SessionOutputEvent) => void): string {
    const input = validateWithSchema(request, SessionOutputOpenRequestSchema);
    const subscriptionId = this.makeSubscriptionId();
    const state = { cancelled: false, stream: null as SseStream | null, closed: false };
    this.subscriptions.set(subscriptionId, state);
    void this.consume(subscriptionId, input, state, emit);
    return subscriptionId;
  }

  cancel(subscriptionId: string): boolean {
    const state = this.subscriptions.get(subscriptionId);
    if (state === undefined) return false;
    state.cancelled = true;
    this.close(state);
    this.subscriptions.delete(subscriptionId);
    return true;
  }

  cancelAll(): void {
    for (const subscriptionId of [...this.subscriptions.keys()]) this.cancel(subscriptionId);
  }

  activeSubscriptionCount(): number {
    return this.subscriptions.size;
  }

  private async consume(
    subscriptionId: string,
    input: SessionOutputOpenRequest,
    state: { cancelled: boolean; stream: SseStream | null; closed: boolean },
    emit: (event: SessionOutputEvent) => void,
  ): Promise<void> {
    try {
      const stream = await this.transport.openSessionOutputStream(input.sessionId, {
        ...defined('from', input.from),
      });
      state.stream = stream;
      if (state.cancelled) return;
      if (stream.status !== 200) {
        throw new CanonicalErrorException(
          buildCanonicalError('E_SESSION_STREAM_REJECTED', {
            params: { status: String(stream.status) },
          }),
        );
      }
      const assembler = new SseBlockAssembler();
      for await (const line of stream.lines) {
        if (state.cancelled) return;
        const block = assembler.push(line);
        if (block === null) continue;
        const parsed = parseSessionOutputBlock(block);
        const event: SessionOutputEvent =
          parsed.type === 'record'
            ? {
                subscriptionId,
                type: 'record',
                sessionId: parsed.sessionId,
                index: parsed.index,
                message: parsed.message,
              }
            : {
                subscriptionId,
                type: 'done',
                sessionId: parsed.sessionId,
                nextIndex: parsed.nextIndex,
              };
        emit(validateWithSchema(event, SessionOutputEventSchema));
        if (parsed.type === 'done') return;
      }
    } catch (error) {
      if (!state.cancelled) {
        try {
          emit(
            validateWithSchema(
              {
                subscriptionId,
                type: 'error',
                sessionId: input.sessionId,
                error: toCanonicalError(error, 'E_SESSION_STREAM'),
              },
              SessionOutputEventSchema,
            ),
          );
        } catch {
          // The renderer may disappear between stream failure and error delivery.
        }
      }
    } finally {
      this.close(state);
      if (this.subscriptions.get(subscriptionId) === state) {
        this.subscriptions.delete(subscriptionId);
      }
    }
  }

  private close(state: { stream: SseStream | null; closed: boolean }): void {
    if (state.closed || state.stream === null) return;
    state.closed = true;
    state.stream.close();
  }

  private api(path: string): Promise<unknown> {
    return serverRequest(this.transport, path, undefined);
  }
}

type ParsedSessionOutput =
  | { type: 'record'; sessionId: string; index: number; message: TranscriptMessage }
  | { type: 'done'; sessionId: string; nextIndex: number };

/** Parses one bounded, versioned session-output SSE block. */
export function parseSessionOutputBlock(block: SseBlock): ParsedSessionOutput {
  if (!['session.output', 'session.output.done'].includes(block.event)) {
    throw new CanonicalErrorException(buildCanonicalError('E_STREAM_PROTOCOL_UNKNOWN_EVENT'));
  }
  const chunk = parseServerJson(block.data, SessionOutputChunkSchema, 2 * 1024 * 1024);
  if (chunk.session_id === undefined || chunk.session_id === '') {
    throw new CanonicalErrorException(buildCanonicalError('E_STREAM_PROTOCOL_MISSING_SESSION_ID'));
  }
  if (block.event === 'session.output.done' || chunk.done === true) {
    return { type: 'done', sessionId: chunk.session_id, nextIndex: chunk.index };
  }
  if (chunk.message === undefined || chunk.message.index !== chunk.index) {
    throw new CanonicalErrorException(buildCanonicalError('E_STREAM_PROTOCOL_CURSOR_MISMATCH'));
  }
  return {
    type: 'record',
    sessionId: chunk.session_id,
    index: chunk.index,
    message: toTranscriptMessage(chunk.message),
  };
}

export function toSessionSummary(session: ServerSessionSummary): SessionSummary {
  return validateWithSchema(
    {
      id: session.id,
      featureId: session.feature_id,
      runNumber: session.run_number,
      phase: session.phase,
      ...defined('repo', session.repo),
      kind: session.kind,
      ...defined('label', session.label),
      ...defined('provider', session.provider),
      ...defined('model', session.model),
      status: session.status,
      ...defined('turnState', session.turn_state),
      startedAt: session.started_at,
      ...defined('iteration', session.iteration),
      ...defined('contextPercentage', session.context_percentage),
      taskActivities: session.task_activities.map((task) => ({
        taskId: task.task_id,
        ...defined('toolUseId', task.tool_use_id),
        ...defined('childSessionId', task.child_session_id),
        ...defined('description', task.description),
        ...defined('taskType', task.task_type),
        state: task.state,
        ...defined('lastToolName', task.last_tool_name),
        ...defined('lastPath', task.last_path),
        ...defined('status', task.status),
        ...defined('summary', task.summary),
        ...defined('outputFile', task.output_file),
        ...defined('totalTokens', task.usage?.total_tokens),
        ...defined('toolUses', task.usage?.tool_uses),
        ...defined('durationMs', task.usage?.duration_ms),
        startedAt: task.started_at,
        updatedAt: task.updated_at,
        ...defined('finishedAt', task.finished_at),
      })),
      runningTaskCount: session.running_task_count,
      usage: {
        ...defined('inputTokens', session.usage.input_tokens),
        ...defined('outputTokens', session.usage.output_tokens),
        ...defined('costUsd', session.usage.cost_usd),
      },
    },
    SessionSummarySchema,
  );
}

function toSessionDetail(session: ServerSessionDetail): SessionDetail {
  return validateWithSchema(
    {
      ...toSessionSummary(session),
      transcriptCursor: session.transcript_cursor,
      pendingControlCount: session.pending_controls.length,
      ...defined('initialPrompt', session.initial_prompt),
      canAttach: session.can_attach,
      logAvailable: session.log_available,
    },
    SessionDetailSchema,
  );
}

export function toTranscriptMessage(message: ServerTranscriptMessage): TranscriptMessage {
  return {
    index: message.index,
    ...defined('blockIndex', message.block_index),
    role: message.role,
    type: message.type,
    ...defined('text', message.text),
    ...defined('tool', message.tool),
    ...defined('status', message.status),
    ...defined('redacted', message.redacted),
    ...defined('locallyAppended', message.locally_appended),
    ...defined('autoPicked', message.auto_picked),
    ...defined('autoPickQuestion', message.auto_pick_question),
    ...defined('autoPickConfidence', message.auto_pick_confidence),
    ...(message.file_change === undefined
      ? {}
      : {
          fileChange: {
            ...defined('path', message.file_change.path),
            ...defined('oldPath', message.file_change.old_path),
            ...defined('operation', message.file_change.operation),
            ...defined('detail', message.file_change.detail),
            ...defined('addedLines', message.file_change.added_lines),
            ...defined('removedLines', message.file_change.removed_lines),
            ...defined('hasDiffPatch', message.file_change.has_diff_patch),
          },
        }),
    ...(message.tool_call === undefined
      ? {}
      : {
          toolCall: {
            ...defined('summary', message.tool_call.summary),
            ...defined('prompt', message.tool_call.prompt),
          },
        }),
    ...(message.task === undefined
      ? {}
      : {
          task: {
            ...defined('id', message.task.id),
            ...defined('toolUseId', message.task.tool_use_id),
            ...defined('description', message.task.description),
            ...defined('taskType', message.task.task_type),
            ...defined('prompt', message.task.prompt),
            ...defined('lastToolName', message.task.last_tool_name),
            ...defined('lastPath', message.task.last_path),
            ...defined('status', message.task.status),
            ...defined('summary', message.task.summary),
            ...defined('outputFile', message.task.output_file),
            ...defined('totalTokens', message.task.usage?.total_tokens),
            ...defined('toolUses', message.task.usage?.tool_uses),
            ...defined('durationMs', message.task.usage?.duration_ms),
          },
        }),
  };
}

/**
 * Maps a non-2xx server response. A body that parses as the canonical error
 * envelope crosses unchanged as a CanonicalErrorException — the catalog owns
 * its title, summary, remediation, and typed context. Anything else (or a
 * body that fails canonical parsing) fails closed to the desktop catalog's
 * fixed HTTP-rejection code with the status in the summary.
 */
export function mapServerError(result: HttpResult): CanonicalErrorException {
  const parsed = CanonicalErrorResponseSchema.safeParse(result.body);
  if (parsed.success) {
    // The catalog owns every authored field, so the object crosses intact;
    // only the raw diagnostics text is free-form server output, and it alone
    // is redacted before crossing the IPC boundary.
    const error = parsed.data.error;
    const canonical =
      error.diagnostics === undefined
        ? error
        : { ...error, diagnostics: redactText(error.diagnostics) };
    return new CanonicalErrorException(canonical);
  }
  return new CanonicalErrorException(
    buildCanonicalError('E_HTTP_REJECTED', { params: { status: String(result.status) } }),
  );
}
