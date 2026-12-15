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

import { ConfirmLossDialog } from './ConfirmLossDialog';
import type { Confirmation } from './reviewSession';

/** The wording of each loss the review document asks about before acting. */
export function ReviewConfirmation({
  confirmation,
  documentName,
  savedText,
  onCancel,
  onConfirm,
}: {
  confirmation: Confirmation;
  documentName: string;
  /** The saved text a repeated decision would be for. */
  savedText: string;
  onCancel(): void;
  onConfirm(confirmation: Confirmation): void;
}) {
  const confirm = () => onConfirm(confirmation);
  switch (confirmation.kind) {
    case 'discard':
      return (
        <ConfirmLossDialog
          title="Discard recovered draft?"
          documentName={documentName}
          consequence="Your local text is removed from this computer and the server draft is shown. Nothing is written to the server."
          lostLabel="Local text that will be removed"
          lostText={confirmation.lostText}
          confirmLabel="Discard recovered draft"
          onCancel={onCancel}
          onConfirm={confirm}
        />
      );
    case 'take-server':
      return (
        <ConfirmLossDialog
          title="Take the server draft?"
          documentName={documentName}
          consequence="The server draft replaces your text here, and your local copy is removed from this computer. Nothing is written to the server."
          lostLabel="Local text that will be removed"
          lostText={confirmation.lostText}
          confirmLabel="Take server draft"
          onCancel={onCancel}
          onConfirm={confirm}
        />
      );
    case 'replace':
      return (
        <ConfirmLossDialog
          title="Replace the server draft?"
          documentName={documentName}
          consequence="Your text is saved over the newer server draft. The document still needs a separate decision."
          lostLabel="Server text that will be replaced"
          lostText={confirmation.lostText}
          confirmLabel="Replace server"
          onCancel={onCancel}
          onConfirm={confirm}
        />
      );
    case 'overwrite':
      return (
        <ConfirmLossDialog
          title="Save over the newer server draft?"
          documentName={documentName}
          consequence="You kept your text against a newer server draft. Saving replaces that draft with yours."
          lostLabel="Server text that will be replaced"
          lostText={confirmation.lostText}
          confirmLabel="Save and replace"
          onCancel={onCancel}
          onConfirm={confirm}
        />
      );
    case 'resend':
      return (
        <ConfirmLossDialog
          title={confirmation.decision === 'proceed' ? 'Approve again?' : 'Iterate again?'}
          documentName={documentName}
          consequence="The earlier reply was lost and the review is still waiting, so it was not recorded. Sending again records this decision once."
          lostLabel="Saved text the decision is for"
          lostText={savedText}
          confirmLabel={confirmation.decision === 'proceed' ? 'Approve' : 'Iterate'}
          onCancel={onCancel}
          onConfirm={confirm}
        />
      );
  }
}
