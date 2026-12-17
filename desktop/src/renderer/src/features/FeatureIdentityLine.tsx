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

import { useId, useState } from 'react';
import type { FeatureIdentity } from './featureView';

/**
 * The header's identity: the repository the work is about, its own branch,
 * and how many more repositories the feature spans. Long names truncate in
 * place; the disclosure lists every repository in full for keyboard and
 * pointer alike.
 */
export function FeatureIdentityLine({ identity }: { identity: FeatureIdentity }) {
  const [open, setOpen] = useState(false);
  const listId = `feature-repos-${useId().replace(/:/g, '')}`;
  if (identity.repo === null) return null;
  const count = identity.others.length;
  return (
    <div className="cockpit__repo-line" role="group" aria-label="Repository and branch">
      <span className="cockpit__repo-line-repo" title={identity.repo}>
        {identity.repo}
      </span>
      {identity.branch !== null ? (
        <code className="cockpit__repo-line-branch" title={identity.branch}>
          {identity.branch}
        </code>
      ) : null}
      {count > 0 ? (
        <>
          <button
            type="button"
            className="cockpit__repo-line-more"
            aria-expanded={open}
            aria-controls={listId}
            onClick={() => setOpen((current) => !current)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && open) {
                event.stopPropagation();
                setOpen(false);
              }
            }}
          >
            +{count} {count === 1 ? 'repository' : 'repositories'}
          </button>
          {open ? (
            <ul id={listId} className="cockpit__repo-line-list" aria-label="All repositories">
              {[identity.repo, ...identity.others].map((name) => (
                <li key={name}>{name}</li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
