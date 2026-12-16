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
 * Which servers the user chose to set up later, for this app session only.
 * Owned above the readiness gate (beside the other per-server session
 * stores), so a reconnect or a switch away and back keeps the choice while
 * the gate itself remounts. A deferral only skips the first-launch page: it
 * never stands in for readiness, which the gate always reads fresh, and it
 * never touches another server. Nothing is persisted; quitting forgets it.
 */
export class SetupDeferrals {
  private readonly deferred = new Set<string>();

  has(serverKey: string): boolean {
    return this.deferred.has(serverKey);
  }

  defer(serverKey: string): void {
    this.deferred.add(serverKey);
  }
}
