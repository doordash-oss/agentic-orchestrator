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
 * How each server's status groups were left, for the life of the app
 * process. It lives above the readiness gate, so reconnects and server
 * switches keep it, and rides the main-process session handoff, so a reload
 * or a recreated window keeps it too. A fresh launch starts from defaults:
 * nothing here is written to Settings or disk.
 *
 * Defaults: Needs you and Running open. Ready & past opens while it holds
 * resting or published work and stays closed while it is done-only — until
 * unfinished work first arrives in it, after which it stays open even when
 * everything finishes. Loading and empty lists say nothing about the group,
 * so they never settle that choice. A person's own toggle always wins.
 */
import { createContext, useContext, useState, useSyncExternalStore } from 'react';
import type { SessionSidebarDisclosure } from '../../../../shared/ipc';
import { SIDEBAR_GROUPS, type SidebarGroup, type SidebarModel } from './sidebarGroups';

interface ServerDisclosure {
  manual: Partial<Record<SidebarGroup, boolean>>;
  /** Unfinished work has appeared in Ready & past at least once. */
  readyUnfinishedSeen: boolean;
}

/** True when Ready & past holds resting or published work. */
export function readyHasUnfinished(model: SidebarModel): boolean {
  const ready = model.groups.find((group) => group.group === 'ready');
  return ready?.rows.some((row) => row.state !== 'done') ?? false;
}

export class SidebarDisclosureStore {
  private servers = new Map<string, ServerDisclosure>();
  private listeners = new Set<() => void>();
  private version = 0;

  private entry(serverKey: string): ServerDisclosure {
    let entry = this.servers.get(serverKey);
    if (entry === undefined) {
      entry = { manual: {}, readyUnfinishedSeen: false };
      this.servers.set(serverKey, entry);
    }
    return entry;
  }

  /**
   * Notes what a loaded list shows. Only a loaded list with unfinished work
   * in Ready & past settles anything; call it from loaded lists only.
   */
  observe(serverKey: string, model: SidebarModel): void {
    const entry = this.entry(serverKey);
    if (entry.readyUnfinishedSeen || !readyHasUnfinished(model)) return;
    entry.readyUnfinishedSeen = true;
    this.emit();
  }

  isOpen(serverKey: string, group: SidebarGroup, model: SidebarModel | null): boolean {
    const entry = this.servers.get(serverKey);
    const manual = entry?.manual[group];
    if (manual !== undefined) return manual;
    if (group !== 'ready') return true;
    if (entry?.readyUnfinishedSeen === true) return true;
    return model !== null && readyHasUnfinished(model);
  }

  /** A person's choice; it outlives regrouping, the group vanishing and reconnects. */
  setOpen(serverKey: string, group: SidebarGroup, open: boolean): void {
    const entry = this.entry(serverKey);
    if (entry.manual[group] === open) return;
    entry.manual[group] = open;
    this.emit();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getVersion(): number {
    return this.version;
  }

  exportHandoff(): SessionSidebarDisclosure[] {
    const out: SessionSidebarDisclosure[] = [];
    for (const [serverKey, entry] of this.servers) {
      out.push({
        serverKey,
        readyUnfinishedSeen: entry.readyUnfinishedSeen,
        manual: SIDEBAR_GROUPS.flatMap((group) => {
          const open = entry.manual[group];
          return open === undefined ? [] : [{ group, open }];
        }),
      });
    }
    return out.slice(0, 32);
  }

  importHandoff(entries: readonly SessionSidebarDisclosure[]): void {
    for (const item of entries) {
      const manual: Partial<Record<SidebarGroup, boolean>> = {};
      for (const choice of item.manual) manual[choice.group] = choice.open;
      this.servers.set(item.serverKey, { manual, readyUnfinishedSeen: item.readyUnfinishedSeen });
    }
    this.emit();
  }

  private emit(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
}

export const SidebarDisclosureContext = createContext<SidebarDisclosureStore | null>(null);

/** The app's store, or a per-mount one where no provider exists (isolated tests). */
export function useSidebarDisclosure(): SidebarDisclosureStore {
  const provided = useContext(SidebarDisclosureContext);
  const [local] = useState(() => new SidebarDisclosureStore());
  const store = provided ?? local;
  useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.getVersion(),
  );
  return store;
}
