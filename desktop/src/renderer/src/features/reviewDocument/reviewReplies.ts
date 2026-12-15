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

import type { CanonicalError } from '../../../../shared/ipc';

/**
 * How to read a failed review request. The server answers with its own
 * lowercase catalogue codes, so such a failure is a definite answer: the
 * request was refused. The desktop's transport codes (`E_…`) mean the reply
 * never arrived, so the server may or may not have acted — except for the
 * few that are refused before anything is sent.
 */
const REFUSED_BEFORE_SENDING = new Set([
  'E_PAYLOAD_TOO_LARGE',
  'E_REQUIRES_LOCAL_SERVER',
  'E_UNTRUSTED_SENDER',
  'E_IPC_PROTOCOL',
  'E_NOT_CONNECTED',
]);

/** True when the server may have acted on a request whose reply was lost. */
export function replyIsUncertain(error: CanonicalError): boolean {
  return error.code.startsWith('E_') && !REFUSED_BEFORE_SENDING.has(error.code);
}

/** True when a read says the review is no longer open: decided, replaced or removed. */
export function reviewIsClosed(error: CanonicalError): boolean {
  return error.code === 'not_found' || error.code === 'conflict';
}
