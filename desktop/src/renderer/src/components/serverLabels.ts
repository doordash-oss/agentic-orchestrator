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
 * One way to name a server everywhere it is offered: the startup picker,
 * the live switcher and every recovery label. Nicknames win over the
 * server's own name. Local servers are told apart by their runtime path.
 * A remote server has no path, so an unnamed remote or one whose name
 * another listed server shares carries a short ID cut from its opaque key,
 * extended until it is unique among the servers that need one. The ID is
 * stable for a server across lists because it is derived from the key
 * alone. Dispatch always uses the full key, never the label.
 */

export interface ServerIdentity {
  serverKey: string;
  kind: 'local' | 'remote';
  name: string | null;
  nickname?: string;
  runtimeDir?: string;
}

export interface ServerLabel {
  /** Nickname, server name or the unnamed placeholder. */
  name: string;
  /** Key-derived ID shown beside the name, when the name alone is ambiguous. */
  shortId: string | null;
  /** The name with its short ID: the visible and accessible label. */
  display: string;
  /** The local runtime path that tells same-named locals apart. */
  location: string | null;
}

export const UNNAMED_SERVER = 'Unnamed server';
const SHORT_ID_MIN = 4;

function baseName(server: ServerIdentity): string | null {
  const name = server.nickname ?? server.name;
  return name === null || name.trim() === '' ? null : name;
}

function keyChars(serverKey: string): string {
  return serverKey.toLowerCase().replace(/[^0-9a-z]/g, '');
}

/**
 * A fixed-length ID cut from one server's key, for places that name a single
 * server with no peer list to disambiguate against (the Settings scope
 * label). Same derivation as the list IDs, so it reads as their prefix.
 */
export function serverShortId(serverKey: string, length = 6): string {
  return keyChars(serverKey).slice(0, length);
}

function hasLocation(server: ServerIdentity): boolean {
  return server.runtimeDir !== undefined && server.runtimeDir !== '';
}

/** Labels for every server in one list, disambiguated against each other. */
export function serverLabels(servers: readonly ServerIdentity[]): Map<string, ServerLabel> {
  const counts = new Map<string, number>();
  for (const server of servers) {
    const name = baseName(server);
    if (name !== null) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const needsId = servers.filter((server) => {
    if (hasLocation(server)) return false;
    const name = baseName(server);
    return name === null || (counts.get(name) ?? 0) > 1;
  });
  const ids = shortIds(needsId.map((server) => server.serverKey));
  const labels = new Map<string, ServerLabel>();
  for (const server of servers) {
    const name = baseName(server) ?? UNNAMED_SERVER;
    const shortId = ids.get(server.serverKey) ?? null;
    labels.set(server.serverKey, {
      name,
      shortId,
      display: shortId === null ? name : `${name} (${shortId})`,
      location: hasLocation(server) ? (server.runtimeDir ?? null) : null,
    });
  }
  return labels;
}

/** The label of one server, disambiguated against any peers that are known. */
export function serverLabel(
  server: ServerIdentity,
  peers: readonly ServerIdentity[] = [],
): ServerLabel {
  const all = peers.some((peer) => peer.serverKey === server.serverKey)
    ? peers
    : [...peers, server];
  return serverLabels(all).get(server.serverKey)!;
}

function shortIds(keys: readonly string[]): Map<string, string> {
  const unique = [...new Set(keys)];
  const chars = new Map(unique.map((key) => [key, keyChars(key)]));
  let length = SHORT_ID_MIN;
  const longest = Math.max(SHORT_ID_MIN, ...[...chars.values()].map((value) => value.length));
  while (length < longest) {
    const prefixes = unique.map((key) => chars.get(key)!.slice(0, length));
    if (new Set(prefixes).size === prefixes.length) break;
    length += 2;
  }
  return new Map(unique.map((key) => [key, chars.get(key)!.slice(0, length)]));
}
