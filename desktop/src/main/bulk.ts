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
 * Main-process bulk resume/retry preview. Composes a fresh preview from each
 * feature's current server action catalogue (there is no server-side bulk
 * endpoint). Bulk work is feature-level and only ever proposes Resume or
 * Retry: an enabled Resume wins, then an enabled Retry; anything else is an
 * exclusion carrying the first applicable reason — the offered action's own
 * first disabled reason, the fact that neither is offered, or why the
 * feature's detail could not be read. The renderer combines this with an
 * orphan scan and owns selection and the sequential queue.
 */
import { toCanonicalError } from '../shared/errors';
import type {
  BulkPreview,
  BulkPreviewRow,
  FeatureActionView,
  FeatureSnapshot,
} from '../shared/ipc';
import type { FeatureService } from './features';

type BulkFeatures = Pick<FeatureService, 'listFeatures' | 'getFeature'>;

const NOT_OFFERED = 'Resume and Retry are not available for this feature.';

function firstReason(action: FeatureActionView | undefined): string | undefined {
  return action?.disabledReasons?.[0]?.message;
}

function readFailureReason(error: unknown): string {
  // Only the catalog title crosses: never diagnostics or a raw message.
  return `Couldn't read this feature: ${toCanonicalError(error, 'E_INTERNAL').title}`;
}

export class BulkService {
  constructor(private readonly featureService: BulkFeatures) {}

  async preview(): Promise<BulkPreview> {
    const list = await this.featureService.listFeatures();
    const eligible: BulkPreviewRow[] = [];
    const excluded: BulkPreviewRow[] = [];

    for (const summary of list.features) {
      const base = { featureId: summary.id, featureName: summary.name, repos: summary.repos };
      let snapshot: FeatureSnapshot;
      try {
        snapshot = await this.featureService.getFeature(summary.id);
      } catch (error) {
        excluded.push({
          ...base,
          action: 'resume',
          enabled: false,
          disabledReason: readFailureReason(error),
        });
        continue;
      }
      const resume = snapshot.actions.find((a) => a.id === 'resume');
      const retry = snapshot.actions.find((a) => a.id === 'retry');
      const run = snapshot.activeRun;
      if (resume?.enabled === true) {
        eligible.push({ ...base, action: 'resume', enabled: true, run });
      } else if (retry?.enabled === true) {
        eligible.push({ ...base, action: 'retry', enabled: true, run });
      } else {
        // The first offered action names the reason; Resume outranks Retry.
        const offered = resume ?? retry;
        excluded.push({
          ...base,
          action: offered === retry && retry !== undefined ? 'retry' : 'resume',
          enabled: false,
          disabledReason:
            offered === undefined
              ? NOT_OFFERED
              : (firstReason(offered) ??
                `${offered.id === 'retry' ? 'Retry' : 'Resume'} is not available right now.`),
          run,
        });
      }
    }

    const previewId = `bulk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return { previewId, eligible, excluded };
  }
}
