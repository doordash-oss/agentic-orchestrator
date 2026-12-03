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
import { SupervisorStateSchema } from '../../../shared/ipc';
import {
  supervisorPendingPermission,
  supervisorPendingQuestion,
  supervisorState,
} from './agenticoMock';

describe('installAgenticoMock supervisor surface', () => {
  it('builds schema-valid root and sub-agent pending requests', () => {
    const child = { origin: 'child' as const, childSessionId: 'agent_sub_1' };
    const state = supervisorState({
      lifecycle: 'waiting_permission',
      pendingRequests: [
        supervisorPendingPermission(),
        supervisorPendingPermission({ id: 'perm-child', ...child }),
        supervisorPendingQuestion({ id: 'ask-child', ...child }),
      ],
    });
    expect(SupervisorStateSchema.safeParse(state).success).toBe(true);
    expect(state.pendingRequests.map((item) => item.origin)).toEqual(['root', 'child', 'child']);
  });
});
