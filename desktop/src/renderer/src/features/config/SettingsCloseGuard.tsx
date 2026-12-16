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
 * Closing Settings accounts for every unsaved configuration draft in this
 * window, on every server. `beforeunload` holds the close while any draft is
 * dirty; main then asks (outside quitting) and this guard lists what would
 * be lost, with Keep editing focused. Discard drops every draft and closes.
 */
import { useEffect, useId, useState } from 'react';
import { draftRevision } from '../../../../shared/draftItems';
import type { DraftCaptureItem, DraftCaptureRequest } from '../../../../shared/ipc';
import { SettingsConfirmationDialog } from '../SettingsConfirmationDialog';
import {
  draftKeyId,
  settingsDrafts,
  useSettingsDrafts,
  type DraftEntry,
} from '../settings/settingsDrafts';

/** The forms main hears about: the first 64, each by id and name only. */
function heldForms(): { id: string; workspace: string; entry: DraftEntry }[] {
  return settingsDrafts
    .list()
    .slice(0, 64)
    .map((entry) => ({
      id: draftKeyId(entry.key).slice(0, 300),
      workspace: (entry.label ?? 'Configuration changes').slice(0, 200) || 'Configuration changes',
      entry,
    }));
}

/**
 * Tells main which configuration forms are unsaved, by name only, so a
 * desktop update never restarts over them. Values stay in this window.
 */
function reportDraftHolds(): void {
  const items = heldForms().map(({ id, workspace }) => ({ id, workspace }));
  void window.agentico.reportDraftHolds?.({ items })?.catch(() => {
    // Main treats a missing report as no Settings drafts only while this
    // window is closed; an open window simply reports again on the next edit.
  });
}

/** A form's fingerprint; its values never leave this window. */
function formRevision(id: string, entry: DraftEntry): Promise<string> {
  try {
    return draftRevision({ id, content: entry.draft });
  } catch {
    // Values JSON cannot read still change with each edit's timestamp.
    return draftRevision({ id, content: { updatedAt: entry.updatedAt } });
  }
}

/**
 * Main asks this window to capture its last edit: re-report the unsaved
 * forms, then answer with each one by name. Closing the main window never
 * touches these, so each counts as carried. Nothing is saved or discarded.
 */
async function answerDraftCapture(request: DraftCaptureRequest): Promise<void> {
  reportDraftHolds();
  const items: DraftCaptureItem[] = await Promise.all(
    heldForms().map(async ({ id, workspace, entry }) => ({
      id,
      kind: 'configuration-form' as const,
      serverKey: null,
      label: workspace,
      carried: true,
      revision: await formRevision(id, entry),
    })),
  );
  await window.agentico.completeDraftCapture({ requestId: request.requestId, items });
}

export function SettingsCloseGuard() {
  const [asking, setAsking] = useState(false);
  const drafts = useSettingsDrafts();
  const descriptionId = useId();

  useEffect(() => {
    const hold = (event: BeforeUnloadEvent) => {
      if (!settingsDrafts.hasDirty()) return;
      event.preventDefault();
      // Electron reads returnValue to decide whether the unload is held.
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', hold);
    reportDraftHolds();
    const unsubscribeDrafts = settingsDrafts.subscribe(reportDraftHolds);
    const unsubscribe = window.agentico.onSettingsCloseRequested(() => {
      if (settingsDrafts.hasDirty()) setAsking(true);
    });
    const unsubscribeCapture = window.agentico.onDraftCaptureRequested?.((request) => {
      answerDraftCapture(request).catch(() => {
        // Unanswered: main names this window unchecked rather than clear.
      });
    });
    return () => {
      window.removeEventListener('beforeunload', hold);
      unsubscribe();
      unsubscribeDrafts();
      unsubscribeCapture?.();
    };
  }, []);

  if (!asking || drafts.length === 0) return null;
  const names = drafts.map((entry) => entry.label ?? 'Configuration changes');
  return (
    <SettingsConfirmationDialog
      ariaLabel="Close Settings with unsaved changes?"
      ariaDescribedBy={descriptionId}
      onCancel={() => setAsking(false)}
    >
      <div className="consent-dialog config-close-guard">
        <h2 className="consent-dialog__title">Close Settings with unsaved changes?</h2>
        <div id={descriptionId} className="consent-dialog__body">
          <p>These changes haven’t been saved and will be lost:</p>
          <ul className="config-close-guard__list">
            {names.map((name, index) => (
              <li key={`${name}-${String(index)}`}>{name}</li>
            ))}
          </ul>
        </div>
        <div className="consent-dialog__actions">
          <button type="button" data-autofocus onClick={() => setAsking(false)}>
            Keep editing
          </button>
          <button
            type="button"
            onClick={() => {
              for (const entry of drafts) settingsDrafts.discard(entry.key);
              setAsking(false);
              window.close();
            }}
          >
            Discard and close
          </button>
        </div>
      </div>
    </SettingsConfirmationDialog>
  );
}
