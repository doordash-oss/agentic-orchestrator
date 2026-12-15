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
 * Session memory for pass views: which owner a parent's page shows, launch
 * receipts and closure results. Process-lifetime only — never persisted —
 * and keyed by server so identical ids on two servers never mix.
 */

export type PassViewOwner = 'pass' | 'parent';

interface PassViewMemory {
  owner: PassViewOwner;
  /** The pass the choice was made for; a different pass never inherits it. */
  childId: string;
}

export interface PassReceipt {
  /** "2 changed, 1 omitted, 3 deferred since review" style text from the server. */
  text: string;
  changed?: number;
  omitted?: number;
  deferred?: number;
}

export interface PassClosure {
  childId: string;
  name: string;
  outcome: 'completed' | 'discarded' | 'closed';
  warnings: number;
}

const views = new Map<string, PassViewMemory>();
const receipts = new Map<string, PassReceipt>();
const closures = new Map<string, PassClosure>();

function key(serverKey: string, id: string): string {
  return `${serverKey}\u0000${id}`;
}

/** The owner to show for this parent and pass; the pass when nothing valid is remembered. */
export function recallPassView(
  serverKey: string,
  parentId: string,
  childId: string,
): PassViewOwner {
  const memory = views.get(key(serverKey, parentId));
  return memory !== undefined && memory.childId === childId ? memory.owner : 'pass';
}

export function rememberPassView(
  serverKey: string,
  parentId: string,
  childId: string,
  owner: PassViewOwner,
): void {
  views.set(key(serverKey, parentId), { owner, childId });
}

export function rememberPassReceipt(
  serverKey: string,
  childId: string,
  receipt: PassReceipt,
): void {
  receipts.set(key(serverKey, childId), receipt);
}

export function passReceipt(serverKey: string, childId: string): PassReceipt | undefined {
  return receipts.get(key(serverKey, childId));
}

export function rememberPassClosure(
  serverKey: string,
  parentId: string,
  closure: PassClosure,
): void {
  closures.set(key(serverKey, parentId), closure);
}

export function passClosure(serverKey: string, parentId: string): PassClosure | undefined {
  return closures.get(key(serverKey, parentId));
}

export function forgetPassClosure(serverKey: string, parentId: string): void {
  closures.delete(key(serverKey, parentId));
}

export function resetPassSessionForTests(): void {
  views.clear();
  receipts.clear();
  closures.clear();
}
