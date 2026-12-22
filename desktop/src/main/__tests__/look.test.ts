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

import { describe, expect, it } from 'vitest';
import { CanonicalErrorException } from '../../shared/errors';
import { MAX_LOOK_IMAGE_BYTES } from '../../shared/ipc';
import { LookService } from '../look';
import type { ServerTransport } from '../serverClient';

const round = {
  api_version: 'v1',
  feature_id: 'feature-1',
  run_number: 2,
  state: 'ready',
  round: 3,
  screens: [{ id: 'plan', name: 'Plan' }],
  options: [
    { id: 'A', summary: 'Map first.' },
    { id: 'B', summary: 'One clear answer.' },
    { id: 'C', summary: 'A timeline.' },
  ],
  notes: 'Warmer colours.',
};

function transport(body: unknown, status = 200): ServerTransport & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    calls,
    apiRequest: (...args) => {
      calls.push(args);
      return Promise.resolve({ status, body });
    },
  };
}

function png(width: number, height: number, bytes = 64): Uint8Array {
  const image = Buffer.alloc(bytes);
  image.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  image.writeUInt32BE(13, 8);
  image.write('IHDR', 12, 'latin1');
  image.writeUInt32BE(width, 16);
  image.writeUInt32BE(height, 20);
  return new Uint8Array(image);
}

const IMAGE = { featureId: 'feature-1', round: 3, option: 'B', screen: 'plan' } as const;

const errorBody = (code: string) => ({
  api_version: 'v1',
  error: { code, class: 'blocking', title: 'Rejected', summary: 'Rejected.' },
});

describe('LookService', () => {
  it('reads the round and leaves out an option nobody picked', async () => {
    const client = transport(round);
    await expect(new LookService(client).read({ featureId: 'feature-1' })).resolves.toEqual({
      featureId: 'feature-1',
      runNumber: 2,
      state: 'ready',
      round: 3,
      screens: round.screens,
      options: round.options,
      notes: 'Warmer colours.',
    });
    expect(client.calls).toEqual([['/api/v1/features/feature-1/look', undefined]]);
  });

  it('reads the earlier pick after a rewind', async () => {
    const client = transport({ ...round, option: 'C' });
    await expect(new LookService(client).read({ featureId: 'feature-1' })).resolves.toMatchObject({
      option: 'C',
    });
  });

  it('returns a picture as a data URL with its size', async () => {
    const bytes = png(786, 1704);
    const client = transport(bytes);
    await expect(new LookService(client).readImage(IMAGE)).resolves.toEqual({
      url: `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`,
      width: 786,
      height: 1704,
    });
    expect(client.calls[0]?.[0]).toBe(
      '/api/v1/features/feature-1/look/rounds/3/options/B/screens/plan',
    );
    expect(client.calls[0]?.[1]).toMatchObject({
      accept: 'image/png',
      maxResponseBytes: MAX_LOOK_IMAGE_BYTES,
    });
  });

  it.each([
    ['another file type', new Uint8Array(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">'))],
    ['a cut-off file', png(786, 1704).subarray(0, 12)],
    ['a picture without a size', png(0, 1704)],
    ['a file over the limit', png(786, 1704, MAX_LOOK_IMAGE_BYTES + 1)],
    ['a JSON answer', { ok: true }],
  ])('rejects %s', async (_name, body) => {
    await expect(new LookService(transport(body)).readImage(IMAGE)).rejects.toBeInstanceOf(
      CanonicalErrorException,
    );
  });

  it('never asks the server for an id that is not one', async () => {
    const client = transport(png(786, 1704));
    const service = new LookService(client);
    await expect(service.readImage({ ...IMAGE, screen: '../plan' })).rejects.toThrow();
    await expect(service.readImage({ ...IMAGE, option: 'D' as 'A' })).rejects.toThrow();
    await expect(service.readImage({ ...IMAGE, round: 0 })).rejects.toThrow();
    await expect(service.read({ featureId: '../x' })).rejects.toThrow();
    expect(client.calls).toEqual([]);
  });

  it('sends each decision with only its own fields', async () => {
    const client = transport({
      api_version: 'v1',
      feature_id: 'feature-1',
      decision: 'pick',
      result: 'ok',
    });
    const service = new LookService(client);
    const base = { featureId: 'feature-1', round: 3 };
    await expect(
      service.decide({ ...base, decision: 'pick', option: 'B', notes: 'Less orange.' }),
    ).resolves.toEqual({ type: 'saved' });
    await service.decide({ ...base, decision: 'another_round', notes: 'Warmer.' });
    await service.decide({ ...base, decision: 'skip' });
    expect(client.calls.map(([, init]) => init)).toEqual([
      {
        method: 'POST',
        body: { round: 3, decision: 'pick', option: 'B', notes: 'Less orange.' },
      },
      { method: 'POST', body: { round: 3, decision: 'another_round', notes: 'Warmer.' } },
      { method: 'POST', body: { round: 3, decision: 'skip' } },
    ]);
  });

  it('answers a stale round as a conflict and throws everything else', async () => {
    const skip = { featureId: 'feature-1', round: 3, decision: 'skip' } as const;
    await expect(
      new LookService(transport(errorBody('conflict'), 409)).decide(skip),
    ).resolves.toEqual({ type: 'conflict' });
    await expect(
      new LookService(transport(errorBody('parent_mutation_locked'), 409)).decide(skip),
    ).rejects.toMatchObject({ canonical: { code: 'parent_mutation_locked' } });
    await expect(
      new LookService(transport(errorBody('not_found'), 404)).read({ featureId: 'feature-1' }),
    ).rejects.toMatchObject({ canonical: { code: 'not_found' } });
  });
});
