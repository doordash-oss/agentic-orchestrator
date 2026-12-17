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
 * Repository-status vocabulary shared by the Changes surface and the pending
 * delivery facts.
 */
export const STATUS_LABELS: Record<string, string> = {
  eligible: 'Eligible',
  already_published: 'Already published',
  completed: 'Completed',
  ineligible: 'Local only',
  untouched: 'No changes',
  blocked: 'Blocked',
  unpublished_changes: 'Unpublished changes',
  unmerged_changes: 'Unmerged changes',
};

export function isEligibleForPublish(repo: {
  publishable: boolean;
  status: string;
  touched: boolean;
}): boolean {
  return repo.publishable && repo.status === 'eligible' && repo.touched;
}

export function PrLinkButton({
  url,
  openExternal,
}: {
  url: string;
  openExternal: (url: string) => Promise<{ ok: boolean }>;
}) {
  return (
    <button
      type="button"
      className="completion-workspace__pr-link"
      onClick={() => void openExternal(url)}
    >
      PR ↗
    </button>
  );
}
