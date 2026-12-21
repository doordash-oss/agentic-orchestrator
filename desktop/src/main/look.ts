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
  LookDecisionResponseSchema,
  LookResponseSchema,
  validateWithSchema,
} from '../shared/api/parse';
import { defined } from '../shared/defined';
import { buildCanonicalError, CanonicalErrorException } from '../shared/errors';
import {
  LookDecisionRequestSchema,
  LookImageRequestSchema,
  LookReadRequestSchema,
  LookSchema,
  MAX_LOOK_IMAGE_BYTES,
  type Look,
  type LookDecisionRequest,
  type LookDecisionResult,
  type LookImage,
  type LookImageRequest,
} from '../shared/ipc';
import {
  mapServerError,
  serverMutation,
  serverRequest,
  type ServerTransport,
} from './serverClient';

/** A 10 MiB picture over a slow remote connection outlasts an ordinary read. */
const IMAGE_TIMEOUT_MS = 120_000;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Main-process-only adapter for the Pick a look REST contract. */
export class LookService {
  constructor(private readonly transport: ServerTransport) {}

  async read(request: { featureId: string }): Promise<Look> {
    const { featureId } = validateWithSchema(request, LookReadRequestSchema);
    const look = validateWithSchema(
      await serverRequest(this.transport, `/api/v1/features/${featureId}/look`, undefined),
      LookResponseSchema,
    );
    return validateWithSchema(
      {
        featureId: look.feature_id,
        runNumber: look.run_number,
        state: look.state,
        round: look.round,
        screens: look.screens.map(({ id, name }) => ({ id, name })),
        options: look.options.map(({ id, summary }) => ({ id, summary })),
        ...defined('option', look.option === '' ? undefined : look.option),
        ...defined('notes', look.notes),
      },
      LookSchema,
    );
  }

  async readImage(request: LookImageRequest): Promise<LookImage> {
    const { featureId, round, option, screen } = validateWithSchema(
      request,
      LookImageRequestSchema,
    );
    const result = await this.transport.apiRequest(
      `/api/v1/features/${featureId}/look/rounds/${String(round)}/options/${option}/screens/${screen}`,
      { accept: 'image/png', maxResponseBytes: MAX_LOOK_IMAGE_BYTES, timeoutMs: IMAGE_TIMEOUT_MS },
    );
    if (result.status < 200 || result.status >= 300) throw mapServerError(result);
    return toLookImage(result.body);
  }

  async decide(request: LookDecisionRequest): Promise<LookDecisionResult> {
    const { featureId, ...decision } = validateWithSchema(request, LookDecisionRequestSchema);
    const result = await serverMutation(
      this.transport,
      `/api/v1/features/${featureId}/look/decision`,
      decision,
    );
    if (result.type === 'conflict') return { type: 'conflict' };
    validateWithSchema(result.body, LookDecisionResponseSchema);
    return { type: 'saved' };
  }
}

/** The renderer only ever receives bytes that are a PNG within the size limit. */
function toLookImage(body: unknown): LookImage {
  const bytes = body instanceof Uint8Array ? Buffer.from(body) : Buffer.alloc(0);
  const isPng =
    bytes.length >= 24 &&
    bytes.length <= MAX_LOOK_IMAGE_BYTES &&
    bytes.subarray(0, 8).equals(PNG_SIGNATURE) &&
    bytes.toString('latin1', 12, 16) === 'IHDR';
  const width = isPng ? bytes.readUInt32BE(16) : 0;
  const height = isPng ? bytes.readUInt32BE(20) : 0;
  if (width === 0 || height === 0) {
    throw new CanonicalErrorException(
      buildCanonicalError('E_SCHEMA_MISMATCH', { params: { paths: 'picture' } }),
    );
  }
  return { url: `data:image/png;base64,${bytes.toString('base64')}`, width, height };
}
