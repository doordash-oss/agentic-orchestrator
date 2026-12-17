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

// The tray builders are pure; the module's Electron imports only need to load.
vi.mock('electron', () => ({
  BrowserWindow: {},
  Menu: {},
  Tray: class {},
  nativeImage: {},
}));

const { buildTrayMenuTemplate, trayToolTip } = await import('../nativeCommands');

function handlers() {
  return { showWindow: vi.fn(), route: vi.fn(), quit: vi.fn() };
}

describe('tray', () => {
  it('names the supervisor lifecycle grade in the tooltip', () => {
    expect(
      trayToolTip({ attentionCount: 2, attentionState: 'current', supervisorGrade: 'working' }),
    ).toBe('Agentico - 2 attention - Supervisor working');
    expect(
      trayToolTip({ attentionCount: 1, attentionState: 'current', supervisorGrade: 'waiting' }),
    ).toBe('Agentico - 1 attention - Supervisor waiting for you');
    expect(
      trayToolTip({ attentionCount: 0, attentionState: 'current', supervisorGrade: 'idle' }),
    ).toBe('Agentico - 0 attention - Supervisor idle');
  });

  it('offers a Supervisor item that reads the grade and routes home', () => {
    const deps = handlers();
    const waiting = buildTrayMenuTemplate(
      { attentionCount: 0, attentionState: 'current', supervisorGrade: 'waiting' },
      deps,
    );
    const item = waiting.find((entry) => entry.label === 'Supervisor waiting for you');
    item?.click?.({} as never, undefined, {} as never);
    expect(deps.route).toHaveBeenCalledWith({ target: 'home' });
  });

  it('labels the attention count by how far it can be trusted', () => {
    const cases = [
      { attentionCount: 3, attentionState: 'current', label: 'Attention (3)', tip: '3 attention' },
      {
        attentionCount: 3,
        attentionState: 'stale',
        label: 'Attention (3, out of date)',
        tip: '3 attention (out of date)',
      },
      {
        attentionCount: 0,
        attentionState: 'unknown',
        label: 'Attention (unknown)',
        tip: 'attention unknown',
      },
    ] as const;
    for (const { label, tip, ...counts } of cases) {
      const status = { ...counts, supervisorGrade: 'idle' as const };
      const template = buildTrayMenuTemplate(status, handlers());
      expect(template.map((entry) => entry.label)).toContain(label);
      expect(trayToolTip(status)).toBe(`Agentico - ${tip} - Supervisor idle`);
    }
  });
});
