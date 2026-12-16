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
import { serverLabel, serverLabels } from './serverLabels';

describe('serverLabels', () => {
  it('prefers the nickname and leaves a unique name alone', () => {
    const labels = serverLabels([
      { serverKey: 'aa11', kind: 'remote', name: 'build-box', nickname: 'CI' },
      { serverKey: 'bb22', kind: 'remote', name: 'lab' },
    ]);
    expect(labels.get('aa11')).toMatchObject({ display: 'CI', shortId: null });
    expect(labels.get('bb22')).toMatchObject({ display: 'lab', shortId: null });
  });

  it('tells same-named locals apart by runtime path, without an ID', () => {
    const labels = serverLabels([
      { serverKey: 'k1', kind: 'local', name: 'alpha', runtimeDir: '/rt/one' },
      { serverKey: 'k2', kind: 'local', name: 'alpha', runtimeDir: '/rt/two' },
    ]);
    expect(labels.get('k1')).toMatchObject({ display: 'alpha', location: '/rt/one' });
    expect(labels.get('k2')).toMatchObject({ display: 'alpha', location: '/rt/two' });
  });

  it('gives duplicate and unnamed remotes a stable key-derived short ID', () => {
    const servers = [
      { serverKey: '3f9a0c11', kind: 'remote' as const, name: 'far' },
      { serverKey: '8d21bb07', kind: 'remote' as const, name: 'far' },
      { serverKey: 'e0c4aa90', kind: 'remote' as const, name: null },
    ];
    const labels = serverLabels(servers);
    expect(labels.get('3f9a0c11')?.display).toBe('far (3f9a)');
    expect(labels.get('8d21bb07')?.display).toBe('far (8d21)');
    expect(labels.get('e0c4aa90')?.display).toBe('Unnamed server (e0c4)');
    // The same server keeps its ID in a different list.
    expect(serverLabel(servers[0]!, servers.slice(0, 2)).shortId).toBe('3f9a');
  });

  it('extends the ID until colliding prefixes differ', () => {
    const labels = serverLabels([
      { serverKey: 'abcd1234', kind: 'remote', name: null },
      { serverKey: 'abcd9876', kind: 'remote', name: null },
    ]);
    expect(labels.get('abcd1234')?.shortId).toBe('abcd12');
    expect(labels.get('abcd9876')?.shortId).toBe('abcd98');
  });

  it('labels an unnamed remote on its own, with no peers known', () => {
    expect(serverLabel({ serverKey: 'f00dcafe', kind: 'remote', name: null }).display).toBe(
      'Unnamed server (f00d)',
    );
  });
});
