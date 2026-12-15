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
 * Durable, owner-only records of consequential feature operations whose
 * outcome may need a read-only check: Stop, Restart, Delete and Rewind.
 *
 * A record is written *before* the command is sent and survives window
 * recreation, reconnects and full relaunch, so a lost reply can never be
 * replayed or silently forgotten. Each record holds only what reconciliation
 * needs (server identity, feature or pass, source run, operation identity,
 * requested effect and, for Rewind, the exact choices). The schemas are
 * strict, so consent, typed text, session lists, paths, drafts and
 * diagnostics cannot be stored even by mistake.
 */
import fs from 'node:fs';
import path from 'node:path';
import { buildCanonicalError, CanonicalErrorException, redactText } from '../shared/errors';
import {
  MAX_OPERATION_CHECKS,
  OperationCheckClearRequestSchema,
  OperationCheckRecordRequestSchema,
  OperationCheckStoreSchema,
  OperationCheckUpdateRequestSchema,
  PublishLockRequestSchema,
  type OperationCheck,
  type OperationCheckClearRequest,
  type OperationCheckRecordRequest,
  type OperationCheckUpdateRequest,
  type PublishLockRequest,
} from '../shared/ipc';
import {
  assertNoPrototypePollution,
  assertWithinByteSize,
  MAX_PAYLOAD_BYTES,
} from '../shared/sanitize';

const FILE_NAME = 'operation-checks.json';

interface OperationCheckStoreOptions {
  /** The connected server's identity; a record for another server is refused. */
  currentServerKey: () => string | null;
  warn?: (message: string) => void;
  now?: () => Date;
}

function invalid(): CanonicalErrorException {
  return new CanonicalErrorException(buildCanonicalError('E_UNSAFE_PAYLOAD'));
}

export class OperationCheckStore {
  private readonly file: string;
  private readonly warn: (message: string) => void;
  private readonly now: () => Date;
  private checks: OperationCheck[];
  /**
   * Features whose Publish reply timed out during this process. Held in
   * memory only, on purpose: the documented remedy is a full quit and
   * reopen, so the lock must outlive windows and sheets but not the app.
   */
  private readonly publishLocks = new Set<string>();

  constructor(
    private readonly dir: string,
    private readonly options: OperationCheckStoreOptions,
  ) {
    this.file = path.join(dir, FILE_NAME);
    this.warn = options.warn ?? ((message) => console.warn(message));
    this.now = options.now ?? (() => new Date());
    this.checks = this.load();
  }

  list(serverKey: string): OperationCheck[] {
    return this.checks
      .filter((check) => check.serverKey === serverKey)
      .map((check) => ({ ...check }));
  }

  record(request: OperationCheckRecordRequest): OperationCheck {
    const parsed = OperationCheckRecordRequestSchema.safeParse(request);
    if (!parsed.success) throw invalid();
    if (this.options.currentServerKey() !== parsed.data.serverKey) {
      throw new CanonicalErrorException(buildCanonicalError('E_OPERATION_CHECK_SERVER_CHANGED'));
    }
    const existing = this.checks.find(
      (check) => check.id === parsed.data.id && check.serverKey === parsed.data.serverKey,
    );
    if (existing !== undefined) return { ...existing };
    const check: OperationCheck = {
      ...parsed.data,
      recordedAt: this.now().toISOString(),
      status: 'pending',
    };
    // The oldest records yield only when the cap is reached; a protective
    // record is never refused for lack of room.
    const next = [...this.checks, check].slice(-MAX_OPERATION_CHECKS);
    this.commit(next);
    return { ...check };
  }

  update(request: OperationCheckUpdateRequest): OperationCheck | null {
    const parsed = OperationCheckUpdateRequestSchema.safeParse(request);
    if (!parsed.success) throw invalid();
    const { id, serverKey, ...changes } = parsed.data;
    const index = this.checks.findIndex(
      (check) => check.id === id && check.serverKey === serverKey,
    );
    if (index === -1) return null;
    const current = this.checks[index];
    if (current === undefined) return null;
    const updated: OperationCheck = { ...current, ...changes };
    this.commit(this.checks.map((check, i) => (i === index ? updated : check)));
    return { ...updated };
  }

  clear(request: OperationCheckClearRequest): boolean {
    const parsed = OperationCheckClearRequestSchema.safeParse(request);
    if (!parsed.success) throw invalid();
    const next = this.checks.filter(
      (check) => !(check.id === parsed.data.id && check.serverKey === parsed.data.serverKey),
    );
    if (next.length === this.checks.length) return false;
    this.commit(next);
    return true;
  }

  listPublishLocks(serverKey: string): string[] {
    const prefix = `${serverKey}\u0000`;
    return [...this.publishLocks]
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length));
  }

  lockPublish(request: PublishLockRequest): boolean {
    const parsed = PublishLockRequestSchema.safeParse(request);
    if (!parsed.success) throw invalid();
    this.publishLocks.add(`${parsed.data.serverKey}\u0000${parsed.data.featureId}`);
    return true;
  }

  private load(): OperationCheck[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      this.recover('was unreadable');
      return [];
    }
    try {
      assertWithinByteSize(raw, MAX_PAYLOAD_BYTES);
      const data: unknown = JSON.parse(raw);
      assertNoPrototypePollution(data);
      const parsed = OperationCheckStoreSchema.safeParse(data);
      if (!parsed.success) {
        this.recover('did not match the supported schema version');
        return [];
      }
      return parsed.data.checks;
    } catch {
      this.recover('was corrupt or truncated');
      return [];
    }
  }

  private recover(reason: string): void {
    let counter = 1;
    try {
      while (fs.existsSync(`${this.file}.bak-${counter}`)) counter += 1;
      fs.renameSync(this.file, `${this.file}.bak-${counter}`);
    } catch {
      // Best effort: the warning below still explains the reset.
    }
    this.warn(
      redactText(
        `Recovered pending operation checks: the file ${reason}; it was saved as ` +
          `${FILE_NAME}.bak-${counter} and no pending check was restored.`,
      ),
    );
  }

  /** Adopts `next` only once it is on disk, so memory always matches the file. */
  private commit(next: OperationCheck[]): void {
    try {
      this.persist(next);
    } catch {
      throw new CanonicalErrorException(buildCanonicalError('E_OPERATION_CHECK_SAVE_FAILED'));
    }
    this.checks = next;
  }

  /** Atomic replace: temp file in the same directory, 0600, fsync, rename. */
  private persist(checks: OperationCheck[]): void {
    const store = OperationCheckStoreSchema.parse({ schemaVersion: 1, checks });
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temp = `${this.file}.tmp-${process.pid}`;
    const fd = fs.openSync(temp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
      fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, this.file);
  }
}
