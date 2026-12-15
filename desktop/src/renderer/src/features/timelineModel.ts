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

import type { TranscriptMessage } from '../../../shared/ipc';

export const MAX_RENDERED_ENTRIES = 200;

type SemanticKind = 'agent' | 'phase' | 'error' | 'result' | 'routine-group';

export interface SemanticEntry {
  id: string;
  kind: SemanticKind;
  label: string;
  text: string;
  records: TranscriptMessage[];
}

/** Stable record identity within one session: index plus block. */
export function recordKey(record: Pick<TranscriptMessage, 'index' | 'blockIndex'>): string {
  return `${record.index}:${record.blockIndex ?? 0}`;
}

/**
 * Promotes agent messages, phase changes, failures and results; folds each
 * run of consecutive routine activity — one turn's tool use between those
 * entries — into one group. Source order is preserved, and every id derives
 * from a record key so an entry keeps its identity as rows stream in.
 */
export function semanticTimeline(messages: readonly TranscriptMessage[]): SemanticEntry[] {
  const entries: SemanticEntry[] = [];
  for (const record of messages) {
    const kind = semanticKind(record);
    if (kind === 'routine-group') {
      const previous = entries.at(-1);
      if (previous?.kind === 'routine-group') {
        previous.records.push(record);
        previous.text = `${previous.records.length} routine activities`;
        continue;
      }
      entries.push({
        id: `routine-${recordKey(record)}`,
        kind,
        label: 'Routine activity',
        text: '1 routine activity',
        records: [record],
      });
      continue;
    }
    entries.push({
      id: `record-${recordKey(record)}`,
      kind,
      label: stripUnsafeAnsi(semanticLabel(kind, record)),
      text: stripUnsafeAnsi(record.text ?? record.task?.summary ?? record.task?.description ?? ''),
      records: [record],
    });
  }
  return entries;
}

/** A routine record's one-line name inside its group, stripped of escapes. */
export function routineRecordLabel(record: TranscriptMessage): string {
  return stripUnsafeAnsi(
    record.tool ??
      record.toolCall?.summary ??
      record.task?.description ??
      record.fileChange?.path ??
      record.type,
  );
}

export interface SourceField {
  label: string;
  value: string;
}

/**
 * The fields of a validated, already-redacted transcript record that the
 * source pane shows — an allowlist, never the record serialized whole, so a
 * field the schema grows later is not exposed by accident. Every value is
 * stripped of terminal escapes and rendered as inert text.
 */
export function sourceFields(record: TranscriptMessage): SourceField[] {
  const fields: SourceField[] = [];
  const add = (label: string, value: string | number | undefined): void => {
    if (value === undefined || value === '') return;
    fields.push({ label, value: stripUnsafeAnsi(String(value)) });
  };
  add(
    'Record',
    record.blockIndex === undefined ? record.index : `${record.index} · block ${record.blockIndex}`,
  );
  add('Role', record.role);
  add('Type', record.type);
  add('Status', record.status);
  add('Tool', record.tool);
  add('Tool summary', record.toolCall?.summary);
  if (record.fileChange !== undefined) {
    const change = record.fileChange;
    add(
      'File',
      change.oldPath === undefined ? change.path : `${change.oldPath} → ${change.path ?? ''}`,
    );
    add('Operation', change.operation);
    if (change.addedLines !== undefined || change.removedLines !== undefined) {
      add('Lines', `+${change.addedLines ?? 0} −${change.removedLines ?? 0}`);
    }
  }
  if (record.task !== undefined) {
    add('Task', record.task.description);
    add('Task status', record.task.status);
    add('Task summary', record.task.summary);
  }
  if (record.redacted === true) add('Text', 'Redacted');
  else add('Text', record.text);
  return fields;
}

function semanticKind(record: TranscriptMessage): SemanticKind {
  const type = record.type.toLowerCase();
  if (type.includes('error') || record.status?.toLowerCase() === 'failed') return 'error';
  // A tool's result is part of the turn's routine work, not the run's result.
  if (type.includes('tool')) return 'routine-group';
  if (type.includes('result')) return 'result';
  if (type.includes('phase') || type.includes('status')) return 'phase';
  if (
    record.role.toLowerCase() === 'assistant' ||
    record.role.toLowerCase() === 'agent' ||
    type.includes('agent')
  ) {
    return 'agent';
  }
  return 'routine-group';
}

function semanticLabel(kind: Exclude<SemanticKind, 'routine-group'>, record: TranscriptMessage) {
  if (kind === 'agent') return 'Agent';
  if (kind === 'phase')
    return record.status === undefined ? 'Phase change' : `Status · ${record.status}`;
  if (kind === 'error') return 'Error';
  return 'Result';
}

/** Plain-text terminal policy: remove CSI and OSC sequences, retain no HTML. */
export function stripUnsafeAnsi(value: string): string {
  const escape = '\u001b';
  const bell = '\u0007';
  return (
    value
      .replace(new RegExp(`${escape}\\][^${bell}${escape}]*(?:${bell}|${escape}\\\\)?`, 'g'), '')
      .replace(new RegExp(`${escape}\\[[0-?]*[ -/]*[@-~]`, 'g'), '')
      // Any remaining control character (a lone ESC, a backspace, a C1 CSI)
      // is dropped; tabs and line breaks stay.
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
  );
}
