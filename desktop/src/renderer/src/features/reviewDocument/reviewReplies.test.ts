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
import type { CanonicalError } from '../../../../shared/ipc';
import { replyIsUncertain, reviewIsClosed } from './reviewReplies';

const error = (code: string) => ({ code, summary: code }) as unknown as CanonicalError;

describe('review replies', () => {
  it('treats lost transport replies as uncertain and server answers as definite', () => {
    expect(replyIsUncertain(error('E_REQUEST_TIMEOUT'))).toBe(true);
    expect(replyIsUncertain(error('E_IPC_UNREACHABLE'))).toBe(true);
    expect(replyIsUncertain(error('E_PAYLOAD_TOO_LARGE'))).toBe(false);
    expect(replyIsUncertain(error('E_NOT_CONNECTED'))).toBe(false);
    expect(replyIsUncertain(error('conflict'))).toBe(false);
    expect(replyIsUncertain(error('forbidden'))).toBe(false);
  });

  it('reads not_found and conflict as a closed review', () => {
    expect(reviewIsClosed(error('not_found'))).toBe(true);
    expect(reviewIsClosed(error('conflict'))).toBe(true);
    expect(reviewIsClosed(error('E_REQUEST_TIMEOUT'))).toBe(false);
  });
});
