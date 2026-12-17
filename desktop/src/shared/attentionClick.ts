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

/**
 * The identity a request notification carries from its issue to the click
 * that follows it. Only the kind, id and a short occurrence fingerprint
 * cross to the renderer: never a prompt, an answer, a tool argument or a
 * credential.
 */

import { z } from 'zod';
import type { AttentionItem } from './ipc';

/** A short stable fingerprint (FNV-1a), never the text itself. */
export function textFingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export type ActionableAttentionKind = Exclude<AttentionItem['kind'], 'recovery'>;

/**
 * One pending occurrence of a request on its server. A help prompt reuses
 * its feature or session address, so its occurrence also carries the
 * session, when it started waiting and a fingerprint of its prompt: a
 * replaced prompt at the same address is a different occurrence.
 */
export function attentionClickOccurrence(item: AttentionItem): string {
  const base = `${item.kind}:${item.id}@${item.waitingSince}`;
  if (item.kind !== 'help') return textFingerprint(base);
  return textFingerprint(`${base}#${item.sessionId ?? ''}#${textFingerprint(item.prompt)}`);
}

const ActionableKindSchema = z.enum(['permission', 'questions', 'help', 'review', 'error']);

/**
 * How main judged the click when it was delivered: `live` when the request
 * was still pending on the same connection, `expired` when it disappeared,
 * was replaced or the connection changed since, and `foreign-server` when
 * another server is attached now.
 */
export const AttentionClickStatusSchema = z.enum(['live', 'expired', 'foreign-server']);
export type AttentionClickStatus = z.output<typeof AttentionClickStatusSchema>;

export const AttentionClickSchema = z.strictObject({
  clickId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
  kind: ActionableKindSchema,
  id: z.string().min(1).max(1000),
  occurrence: z.string().regex(/^[a-z0-9]{1,16}$/),
  status: AttentionClickStatusSchema,
});
export type AttentionClick = z.output<typeof AttentionClickSchema>;

/**
 * Main → renderer: a click to follow, a pending one cancelled (the window
 * was hidden or the app is shutting down), or — to the Settings window
 * alone, without any request identity — a click held back by its
 * confirmation.
 */
export const AttentionClickEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('click'), click: AttentionClickSchema }),
  z.strictObject({ type: z.literal('cancel') }),
  z.strictObject({ type: z.literal('blocked') }),
]);
export type AttentionClickEvent = z.output<typeof AttentionClickEventSchema>;

export const AttentionClickReadinessSchema = z.strictObject({ ready: z.boolean() });
export const AttentionClickRefSchema = z.strictObject({
  clickId: AttentionClickSchema.shape.clickId,
});
export const AttentionClickCheckSchema = z.strictObject({ status: AttentionClickStatusSchema });
export type AttentionClickCheck = z.output<typeof AttentionClickCheckSchema>;
export const SettingsBlockingSchema = z.strictObject({ blocking: z.boolean() });
