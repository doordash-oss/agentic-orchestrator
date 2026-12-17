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

import { afterEach, describe, expect, it, vi } from 'vitest';
import { withServerUpdateFixture, type ServerUpdateFixture } from '../serverUpdateFixture';

type FixtureGlobal = typeof globalThis & { __agenticoServerUpdateFixture?: ServerUpdateFixture };

afterEach(() => {
  delete (globalThis as FixtureGlobal).__agenticoServerUpdateFixture;
});

describe('withServerUpdateFixture', () => {
  it('passes everything through until a journey installs a fixture, then answers only update paths', async () => {
    const real = { apiRequest: vi.fn(() => Promise.resolve({ status: 200, body: 'real' })) };
    const transport = withServerUpdateFixture(real);
    await expect(transport.apiRequest('/api/v1/update')).resolves.toEqual({
      status: 200,
      body: 'real',
    });
    const fixture: ServerUpdateFixture = {
      update: { status: 'available', latest_version: '2.0.0', scheduled_for: null },
      calls: [],
    };
    (globalThis as FixtureGlobal).__agenticoServerUpdateFixture = fixture;
    await transport.apiRequest('/api/v1/update/install', {
      method: 'POST',
      body: { consent: true, when: 'idle', version: '2.0.0' },
    });
    expect(fixture.update).toMatchObject({ status: 'scheduled', method: 'idle' });
    await expect(
      transport.apiRequest('/api/v1/update/install', {
        method: 'POST',
        body: { consent: true, when: 'now', version: '2.0.0' },
      }),
    ).resolves.toMatchObject({ status: 409 });
    fixture.update.status = 'draining';
    await expect(
      transport.apiRequest('/api/v1/update/install', { method: 'DELETE', body: {} }),
    ).resolves.toMatchObject({ status: 409 });
    await transport.apiRequest('/api/v1/features');
    expect(real.apiRequest).toHaveBeenCalledTimes(2);
    expect(fixture.calls.map((call) => call.method)).toEqual(['POST', 'POST', 'DELETE']);
  });
});
