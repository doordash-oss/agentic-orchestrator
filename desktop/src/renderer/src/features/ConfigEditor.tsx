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
 * Structured configuration editors: models and effort per phase, behavior
 * (Inquireness, input alerts, Auto mode) and gates. The pieces live in
 * `./config/`; this module is the stable entry point the cockpit, Settings,
 * creation and the refactor launcher import from.
 *
 *  - `FeatureConfigPanel` edits one live feature (or a parent and its active
 *    pass together) as a verified draft.
 *  - `WorkspaceDefaultsPanel` edits the workspace's defaults for new work.
 */
export {
  EFFORT_LABELS,
  GATE_FIELDS,
  applicableGates,
  applicablePassGates,
  offeredGates,
  applicablePhaseFields,
  type PhaseKey,
} from './config/configModel';
export { ModelEffortRow, useModelCatalogue } from './config/ModelEffortField';
export {
  FeatureConfigEditor as FeatureConfigPanel,
  type FeatureConfigDismissGuard,
} from './config/FeatureConfigEditor';
export { WorkspaceDefaultsEditor as WorkspaceDefaultsPanel } from './config/WorkspaceDefaultsEditor';
