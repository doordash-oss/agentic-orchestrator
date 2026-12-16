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
 * Informed consent before a choice that skips permissions takes its place in
 * a draft: it names every affected target, the approvals and reviewer checks
 * that stop, and the risk. Cancel is focused and keeps the prior value;
 * confirming only changes the draft — a separate Save is still required.
 */
import { useId, useRef, type ReactNode } from 'react';
import { useModalDismiss } from '../../components/useModalDismiss';
import { SettingsConfirmationDialog } from '../SettingsConfirmationDialog';

export const SKIP_PERMISSIONS_TITLE = 'Dangerously Skip Permissions?';

export interface ConsentDialogProps {
  /** `settings` inside the Settings window; `sheet` over the main window. */
  variant: 'settings' | 'sheet';
  /** Every record or scope the choice reaches, named as people know them. */
  targets: readonly string[];
  /** How far the choice reaches and when it takes effect. */
  scope: ReactNode;
  /** Shown when an earlier consent no longer covers what the save would affect. */
  renewal?: ReactNode;
  confirmLabel: string;
  onConfirm(): void;
  onCancel(): void;
}

function ConsentBody({
  titleId,
  descriptionId,
  targets,
  scope,
  renewal,
  confirmLabel,
  onConfirm,
  onCancel,
}: Omit<ConsentDialogProps, 'variant'> & { titleId: string; descriptionId: string }) {
  return (
    <>
      <h2 id={titleId} className="consent-dialog__title config-editor__danger">
        {SKIP_PERMISSIONS_TITLE}
      </h2>
      <div id={descriptionId} className="consent-dialog__body">
        {renewal === undefined ? null : <p className="config-consent__renewal">{renewal}</p>}
        <p>
          Every permission request is approved automatically. No approval requests reach you, and
          the permission reviewer does not check commands.
        </p>
        <p className="config-consent__targets-label">This affects:</p>
        <ul className="config-consent__targets">
          {targets.map((target) => (
            <li key={target}>{target}</li>
          ))}
        </ul>
        <p>Commands can delete files, read credentials or change external systems.</p>
        <p>{scope} Nothing changes until you save.</p>
      </div>
      <div className="consent-dialog__actions">
        <button type="button" data-autofocus data-initial-focus onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="config-editor__danger" onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    </>
  );
}

function SheetConsent(props: Omit<ConsentDialogProps, 'variant'>) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  useModalDismiss(ref, props.onCancel);
  return (
    <div className="consent-dialog__scrim">
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        className="consent-dialog"
        tabIndex={-1}
      >
        <ConsentBody {...props} titleId={titleId} descriptionId={descriptionId} />
      </div>
    </div>
  );
}

export function ConsentDialog({ variant, ...props }: ConsentDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  if (variant === 'sheet') return <SheetConsent {...props} />;
  return (
    <SettingsConfirmationDialog
      ariaLabel={SKIP_PERMISSIONS_TITLE}
      ariaDescribedBy={descriptionId}
      onCancel={props.onCancel}
    >
      <div className="consent-dialog config-consent">
        <ConsentBody {...props} titleId={titleId} descriptionId={descriptionId} />
      </div>
    </SettingsConfirmationDialog>
  );
}
