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

/** The welcome landscape sits behind the greeting and the most urgent
 * feature, or the setup prompt when the workspace needs attention. */
import { Horizon } from '../../components/Horizon';
import { ArrowUpRightIcon } from '../../components/icons';
import type { WelcomeDaypart } from './supervisorWelcomeModel';

export interface WelcomeOverview {
  name: string;
  action: string;
  onSelect(): void;
}
export function SupervisorWelcome({
  greeting,
  daypart,
  prompt,
  setupCue = false,
  overview,
}: {
  greeting: string;
  daypart: WelcomeDaypart;
  prompt: string;
  setupCue?: boolean;
  overview?: WelcomeOverview | undefined;
}) {
  return (
    <div className="supervisor-page__welcome" data-daypart={daypart}>
      <Horizon />
      <h2 id="supervisor-welcome-greeting" className="supervisor-page__welcome-greeting">
        {greeting}
      </h2>
      {overview ? (
        <button
          type="button"
          className="welcome-jump"
          onClick={overview.onSelect}
          title={overview.name}
        >
          <span>{overview.action}</span>
          <strong>{overview.name}</strong>
          <ArrowUpRightIcon />
        </button>
      ) : (
        <p className="supervisor-page__welcome-line" data-setup={setupCue}>
          {prompt}
        </p>
      )}
    </div>
  );
}
