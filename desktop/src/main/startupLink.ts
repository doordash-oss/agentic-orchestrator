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
 * The cold-start server link. When a connection-string link launched the
 * app, startup attaches to that server instead of the standard selection,
 * and a failure parks visibly instead of spawning the bundled runtime. Retry
 * re-attempts the same link. Any explicit choice of another target (a
 * picker choice, a switch or Start bundled runtime) retires the link at
 * once, before its outcome is known: later retries run the standard cycle,
 * and a late result of an earlier link attempt can neither revive the link
 * nor overwrite the replacement's state. Repeated Retry while an attempt is
 * in flight joins that attempt rather than starting a competing one.
 */
import type { CanonicalError } from '../shared/api/parse';
import type { ChooseServerRequest, ConnectionState, SwitchServerRequest } from '../shared/ipc';
import type { AddServerLinkOutcome } from './externalRoutes';

interface StartupLinkGateway {
  start(): Promise<boolean>;
  retry(): Promise<ConnectionState>;
  getState(): ConnectionState;
  failStartup(error: CanonicalError, detail: string): ConnectionState;
  startLocal(): Promise<ConnectionState>;
  switchServer(request: SwitchServerRequest): Promise<ConnectionState>;
  chooseServer(request: ChooseServerRequest): Promise<ConnectionState>;
}

interface StartupLinkDeps {
  gateway: StartupLinkGateway;
  connectFromLink(link: string): Promise<AddServerLinkOutcome>;
}

const LINK_REMEDY =
  'Agentico was launched from a server link, so its bundled runtime was not started. ' +
  'Make the linked server reachable and retry, or quit and launch Agentico normally.';

export class StartupLinkCoordinator {
  private link: string | null = null;
  /** Bumped by every link attempt and retirement; a stale outcome is ignored. */
  private attempt = 0;
  private inflight: Promise<ConnectionState> | null = null;

  constructor(private readonly deps: StartupLinkDeps) {}

  /** The link that launched the app; null for an ordinary launch. */
  setColdStartLink(link: string | null): void {
    this.link = link;
  }

  /** Whether Retry still re-attempts a cold-start link. */
  get pending(): boolean {
    return this.link !== null;
  }

  /** The main window's first connection: the link when one is pending. */
  start(): void {
    if (this.link === null) {
      void this.deps.gateway.start();
      return;
    }
    void this.retry();
  }

  retry(): Promise<ConnectionState> {
    const link = this.link;
    if (link === null) {
      return this.deps.gateway.retry();
    }
    if (this.inflight !== null) {
      return this.inflight;
    }
    const attempt = ++this.attempt;
    const run = this.connect(link, attempt).finally(() => {
      if (this.inflight === run) this.inflight = null;
    });
    this.inflight = run;
    return run;
  }

  startLocal(): Promise<ConnectionState> {
    this.retire();
    return this.deps.gateway.startLocal();
  }

  switchServer(request: SwitchServerRequest): Promise<ConnectionState> {
    this.retire();
    return this.deps.gateway.switchServer(request);
  }

  chooseServer(request: ChooseServerRequest): Promise<ConnectionState> {
    this.retire();
    return this.deps.gateway.chooseServer(request);
  }

  private retire(): void {
    if (this.link === null) return;
    this.link = null;
    this.attempt += 1;
    this.inflight = null;
  }

  private async connect(link: string, attempt: number): Promise<ConnectionState> {
    const outcome = await this.deps.connectFromLink(link);
    if (attempt !== this.attempt || this.link !== link) {
      // Retired or superseded while in flight: the replacement owns the state.
      return this.deps.gateway.getState();
    }
    if (outcome.added) {
      this.link = null;
      return this.deps.gateway.getState();
    }
    return this.deps.gateway.failStartup(
      { ...outcome.error, remediation: { hint: LINK_REMEDY } },
      'The server this launch was linked to could not be added.',
    );
  }
}
