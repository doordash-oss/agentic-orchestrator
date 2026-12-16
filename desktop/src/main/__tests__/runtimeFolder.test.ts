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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectionState, SessionSummary, SupervisorState } from '../../shared/ipc';
import {
  canonicalFolder,
  RuntimeFolderCoordinator,
  type RuntimeFolderDeps,
} from '../gateway/runtimeFolder';
import { detectActiveWork } from '../quitCoordinator';
import { registryEntryKey } from '../gateway/registry';

const OLD = '/rt/old';
const NEW = '/rt/new';

function session(status: string, turnState?: string): SessionSummary {
  return {
    id: 's-1',
    featureId: 'f-1',
    runNumber: 1,
    phase: 'implement',
    kind: 'implement',
    status,
    ...(turnState === undefined ? {} : { turnState }),
    startedAt: '2026-12-01T00:00:00Z',
    taskActivities: [],
    runningTaskCount: 0,
    usage: {} as SessionSummary['usage'],
  };
}

function readyOn(runtimeDir: string, overrides: Partial<ConnectionState> = {}): ConnectionState {
  return {
    status: 'ready',
    stage: 'ready',
    detail: 'Connected.',
    ownership: 'app-owned',
    kind: 'local',
    connectedRuntimeDir: runtimeDir,
    serverKey: registryEntryKey(runtimeDir),
    ...overrides,
  } as ConnectionState;
}

interface World {
  selection: string | null;
  owned: string | null;
  connection: ConnectionState;
  sessions: SessionSummary[] | Error;
  supervisor: SupervisorState['lifecycle'];
  restarts: number;
  restartTo: () => Promise<ConnectionState>;
  writes: string[];
}

function makeWorld(): {
  world: World;
  coordinator: RuntimeFolderCoordinator;
  deps: RuntimeFolderDeps;
} {
  const world: World = {
    selection: NEW,
    owned: OLD,
    connection: readyOn(OLD),
    sessions: [],
    supervisor: 'idle',
    restarts: 0,
    restartTo: async () => readyOn(NEW),
    writes: [],
  };
  const deps: RuntimeFolderDeps = {
    getSelection: () => world.selection,
    setSelection: (selection) => {
      world.writes.push(selection);
      world.selection = selection;
    },
    resolve: (selection) => {
      const dir = (selection ?? '/rt/default').replace(/\/+$/, '');
      return { runtimeDir: dir, stateDir: `${dir}/features`, configPath: `${dir}/config.yaml` };
    },
    connection: () => world.connection,
    ownedRuntimeDir: () => world.owned,
    listSessions: async () => {
      if (world.sessions instanceof Error) throw world.sessions;
      return world.sessions;
    },
    connectionGeneration: () => 1,
    listClones: async () => ({ operations: [] }),
    detectActiveWork: () =>
      detectActiveWork({
        listFeatures: async () => ({ features: [] }),
        getFeature: async (id) => ({ id, actions: [] }),
        getSupervisorState: async () => ({ lifecycle: world.supervisor }),
      }),
    restart: async () => {
      world.restarts += 1;
      const next = await world.restartTo();
      world.connection = next;
      world.owned = next.status === 'ready' ? (next.connectedRuntimeDir ?? null) : null;
      return next;
    },
    log: () => {},
    canonical: (candidate) => path.posix.normalize(candidate).replace(/\/+$/, '') || '/',
  };
  return { world, coordinator: new RuntimeFolderCoordinator(deps), deps };
}

describe('RuntimeFolderCoordinator status', () => {
  it('is pending only while the app-owned runtime runs from another folder', () => {
    const { world, coordinator } = makeWorld();
    expect(coordinator.status().pendingRuntimeDir).toBe(NEW);

    world.owned = NEW;
    world.connection = readyOn(NEW);
    expect(coordinator.status().pendingRuntimeDir).toBeNull();

    // No app-owned runtime: the next start simply uses the configured folder.
    world.owned = null;
    expect(coordinator.status().pendingRuntimeDir).toBeNull();
  });

  it('never creates a pending change by switching servers', () => {
    const { world, coordinator } = makeWorld();
    world.selection = OLD;
    world.connection = readyOn('/rt/elsewhere', { ownership: 'external' });
    const status = coordinator.status();
    expect(status.pendingRuntimeDir).toBeNull();
    expect(status.connected).toMatchObject({ isBundled: false, runtimeDir: '/rt/elsewhere' });

    world.connection = readyOn('', {
      kind: 'remote',
      ownership: 'external',
      connectedRuntimeDir: null,
      serverKey: 'f'.repeat(32),
    });
    expect(coordinator.status().pendingRuntimeDir).toBeNull();
  });

  it('compares canonically: a trailing slash or dot segment is the same folder', () => {
    const { world, coordinator } = makeWorld();
    world.selection = '/rt/old/./';
    expect(coordinator.status().pendingRuntimeDir).toBeNull();
  });
});

describe('RuntimeFolderCoordinator set', () => {
  it('writes nothing when the picked folder is canonically the configured one', () => {
    const { world, coordinator } = makeWorld();
    const result = coordinator.set('/rt/new/');
    expect(result.changed).toBe(false);
    expect(world.writes).toEqual([]);
  });

  it('persists a different folder immediately', () => {
    const { world, coordinator } = makeWorld();
    const result = coordinator.set('/rt/third');
    expect(result.changed).toBe(true);
    expect(world.writes).toEqual(['/rt/third']);
    expect(result.status.pendingRuntimeDir).toBe('/rt/third');
  });
});

describe('RuntimeFolderCoordinator check', () => {
  it('is eligible when the bundled runtime is connected and idle', async () => {
    const { world, coordinator } = makeWorld();
    world.sessions = [session('Done'), session('failed')];
    await expect(coordinator.check({ runtimeDir: NEW })).resolves.toEqual({
      eligible: true,
      runtimeDir: NEW,
    });
  });

  it.each([
    ['running sessions', { sessions: [session('Running')] }, 'busy'],
    ['a working Supervisor', { supervisor: 'running' as const }, 'busy'],
    ['a Supervisor waiting for input', { supervisor: 'waiting_question' as const }, 'waiting'],
    ['a session waiting for input', { sessions: [session('Running', 'waiting_input')] }, 'waiting'],
    ['unreadable work', { sessions: new Error('offline') }, 'unknown'],
  ])('blocks on %s', async (_label, patch, reason) => {
    const { world, coordinator } = makeWorld();
    Object.assign(world, patch);
    await expect(coordinator.check({ runtimeDir: NEW })).resolves.toMatchObject({
      eligible: false,
      reason,
    });
  });

  it('identifies a connection elsewhere before reading any work', async () => {
    const { world, coordinator, deps } = makeWorld();
    world.connection = readyOn('/rt/other', { ownership: 'external' });
    let reads = 0;
    deps.listSessions = async () => {
      reads += 1;
      return [];
    };
    await expect(coordinator.check({ runtimeDir: NEW })).resolves.toMatchObject({
      eligible: false,
      reason: 'connected-elsewhere',
    });
    expect(reads).toBe(0);
  });

  it('rejects a prompt for a folder that is no longer pending', async () => {
    const { world, coordinator } = makeWorld();
    world.selection = '/rt/third';
    await expect(coordinator.check({ runtimeDir: NEW })).resolves.toMatchObject({
      eligible: false,
      reason: 'path-changed',
    });
  });
});

describe('RuntimeFolderCoordinator apply', () => {
  it('rechecks at activation: work that started under the prompt blocks the restart', async () => {
    const { world, coordinator } = makeWorld();
    const earlier = await coordinator.check({ runtimeDir: NEW });
    expect(earlier.eligible).toBe(true);

    world.supervisor = 'waiting_permission';
    const result = await coordinator.apply({ runtimeDir: NEW });

    expect(result).toMatchObject({ status: 'blocked', check: { reason: 'waiting' } });
    expect(world.restarts).toBe(0);
  });

  it.each([
    { featureIds: ['running'], detectionFailed: false, reason: 'busy' },
    { featureIds: [], detectionFailed: true, reason: 'unknown' },
  ])(
    'blocks a restart when feature work becomes $reason between sessions',
    async ({ featureIds, detectionFailed, reason }) => {
      const { world, coordinator, deps } = makeWorld();
      expect((await coordinator.check({ runtimeDir: NEW })).eligible).toBe(true);
      deps.detectActiveWork = async () => ({
        featureIds,
        detectionFailed,
        supervisorActive: false,
        supervisorWaiting: false,
      });
      await expect(coordinator.apply({ runtimeDir: NEW })).resolves.toMatchObject({
        status: 'blocked',
        check: { reason },
      });
      expect(world.restarts).toBe(0);
    },
  );

  it('blocks a restart when the same folder reconnects during the work check', async () => {
    const { world, coordinator, deps } = makeWorld();
    let generation = 1;
    deps.connectionGeneration = () => generation;
    deps.listSessions = async () => {
      generation++;
      return [];
    };
    await expect(coordinator.apply({ runtimeDir: NEW })).resolves.toMatchObject({
      status: 'blocked',
      check: { reason: 'unknown' },
    });
    expect(world.restarts).toBe(0);
  });

  it('blocks a restart during clone publication without active sessions', async () => {
    const { world, coordinator, deps } = makeWorld();
    deps.listClones = async () => ({ operations: [{ state: 'finalizing' }] });
    await expect(coordinator.apply({ runtimeDir: NEW })).resolves.toMatchObject({
      status: 'blocked',
      check: { reason: 'busy' },
    });
    expect(world.restarts).toBe(0);
  });

  it('runs one restart cycle for duplicate activations and confirms the connected folder', async () => {
    const { world, coordinator } = makeWorld();
    let release: (() => void) | undefined;
    world.restartTo = () =>
      new Promise((resolve) => {
        release = () => resolve(readyOn(NEW));
      });

    const first = coordinator.apply({ runtimeDir: NEW });
    // Let the activation's recheck finish so the restart is in flight.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = await coordinator.apply({ runtimeDir: NEW });
    expect(second).toMatchObject({ status: 'blocked', check: { reason: 'restarting' } });
    expect(coordinator.status().restarting).toBe(true);

    release!();
    await expect(first).resolves.toEqual({ status: 'applied', runtimeDir: NEW });
    expect(world.restarts).toBe(1);
    expect(coordinator.status()).toMatchObject({ pendingRuntimeDir: null, restarting: false });
  });

  it('reports a different destination and keeps the change pending', async () => {
    const { world, coordinator } = makeWorld();
    world.restartTo = async () => {
      // The cycle attached to another running server instead.
      world.owned = OLD;
      return readyOn('/rt/other', { ownership: 'external' });
    };
    const result = await coordinator.apply({ runtimeDir: NEW });
    expect(result).toEqual({ status: 'different-destination', connectedRuntimeDir: '/rt/other' });
  });

  it('reports a failed cycle', async () => {
    const { world, coordinator } = makeWorld();
    world.restartTo = async () =>
      ({
        status: 'launch-failed',
        stage: 'launch',
        detail: 'x',
        ownership: 'none',
      }) as unknown as ConnectionState;
    await expect(coordinator.apply({ runtimeDir: NEW })).resolves.toEqual({ status: 'failed' });
  });
});

describe('canonicalFolder', () => {
  const temp: string[] = [];
  afterEach(() => {
    for (const dir of temp.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('resolves symlinks and strips trailing separators', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-folder-'));
    temp.push(root);
    const real = path.join(root, 'real');
    fs.mkdirSync(real);
    const link = path.join(root, 'link');
    fs.symlinkSync(real, link);
    const canonicalReal = fs.realpathSync.native(real);
    expect(canonicalFolder(`${link}/`)).toBe(canonicalReal);
    expect(canonicalFolder(`${real}/./`)).toBe(canonicalReal);
    expect(canonicalFolder('/')).toBe('/');
  });
});
