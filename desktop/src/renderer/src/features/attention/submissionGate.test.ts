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
import { buildCanonicalError, CanonicalErrorException } from '../../../../shared/errors';
import { AttentionSubmissionGate, busyReason } from './submissionGate';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function codeOf(error: unknown): string | undefined {
  return error instanceof CanonicalErrorException ? error.canonical.code : undefined;
}

describe('AttentionSubmissionGate', () => {
  it('refuses a second send while one is in flight, from any entry point', async () => {
    const storage = memoryStorage();
    const gate = new AttentionSubmissionGate(() => storage);
    gate.setServer('a');
    const first = deferred<string>();
    const send = vi.fn(() => first.promise);
    const running = gate.run('permission:p1', send);
    // The lock is taken synchronously: a same-tick repeat never dispatches.
    await expect(gate.run('permission:p1', send)).rejects.toSatisfy(
      (error) => codeOf(error) === 'E_ATTENTION_ANSWER_BUSY',
    );
    await expect(gate.run('questions:q1', vi.fn())).rejects.toSatisfy(
      (error) => codeOf(error) === 'E_ATTENTION_ANSWER_BUSY',
    );
    expect(busyReason(gate.getState(), 'questions:q1')).toMatch(/Another answer/);
    first.resolve('ok');
    await expect(running).resolves.toBe('ok');
    expect(send).toHaveBeenCalledTimes(1);
    expect(gate.getState().busy).toBeNull();
  });

  it('releases after a definite refusal so the reader can correct and retry', async () => {
    const gate = new AttentionSubmissionGate(() => memoryStorage());
    gate.setServer('a');
    const refusal = new CanonicalErrorException(buildCanonicalError('E_INTERNAL'));
    await expect(gate.run('help:h1', () => Promise.reject(refusal))).rejects.toBe(refusal);
    expect(gate.isHeld('help:h1')).toBe(false);
    await expect(gate.run('help:h1', () => Promise.resolve(1))).resolves.toBe(1);
  });

  it('holds an occurrence whose send ended without acknowledgment, across a reload', async () => {
    const storage = memoryStorage();
    const gate = new AttentionSubmissionGate(() => storage);
    gate.setServer('a');
    const timeout = new CanonicalErrorException(buildCanonicalError('E_REQUEST_TIMEOUT'));
    await expect(gate.run('help:h1', () => Promise.reject(timeout))).rejects.toBe(timeout);
    expect(gate.isHeld('help:h1')).toBe(true);
    const resend = vi.fn();
    await expect(gate.run('help:h1', resend)).rejects.toSatisfy(
      (error) => codeOf(error) === 'E_ATTENTION_ANSWER_HELD',
    );
    expect(resend).not.toHaveBeenCalled();
    // A different request stays answerable once the send has ended.
    await expect(gate.run('help:h2', () => Promise.resolve('sent'))).resolves.toBe('sent');

    // Same-process reload: a fresh gate over the same session storage.
    const reloaded = new AttentionSubmissionGate(() => storage);
    reloaded.setServer('a');
    expect(reloaded.isHeld('help:h1')).toBe(true);
    // Identical ids on another server are not held.
    reloaded.setServer('b');
    expect(reloaded.isHeld('help:h1')).toBe(false);
  });

  it('releases a hold only deliberately or once the request stops waiting', () => {
    const storage = memoryStorage();
    storage.setItem(
      'agentico.attention.heldAnswers.v1',
      JSON.stringify({ a: ['help:h1', 'permission:p1'] }),
    );
    const gate = new AttentionSubmissionGate(() => storage);
    gate.setServer('a');
    gate.prune(new Set(['help:h1']));
    expect(gate.isHeld('permission:p1')).toBe(false);
    expect(gate.isHeld('help:h1')).toBe(true);
    gate.release('help:h1');
    expect(gate.isHeld('help:h1')).toBe(false);
  });
});
