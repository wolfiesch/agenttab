import { isReattachScope } from "./protocol";
import { isIntegerInRange, isRecord } from "./type-guards";

const STORAGE_KEY = "agenttab.keptTabs.v1";

export interface KeptTabProof {
  scope: string;
  documentId: string;
  windowId: number;
}

export interface KeptTabWatch {
  valid: boolean;
  grouping?: boolean;
  observedGroup?: number;
}

/** Kept-tab authority lives in trusted Chrome session storage, never in local task state. */
export class KeptTabs {
  private tail: Promise<unknown> = Promise.resolve();
  private records: Map<number, KeptTabProof> | undefined;
  private dirty = false;
  private readonly watches = new Map<number, KeptTabWatch>();
  generation = 0;

  watch(tabId: number): KeptTabWatch | undefined {
    // A timed-out ownership transition can still be running. Do not overlap claims for one tab.
    if (this.watches.has(tabId)) return undefined;
    const watch = { valid: true };
    this.watches.set(tabId, watch);
    return watch;
  }

  unwatch(tabId: number): void {
    this.watches.delete(tabId);
  }

  invalidate(tabId: number, groupId?: number): Promise<void> {
    const watch = this.watches.get(tabId);
    if (watch?.grouping && groupId !== undefined) {
      // The grant itself emits a group update. Verify it against Chrome's returned group ID.
      if (watch.observedGroup !== undefined && watch.observedGroup !== groupId) watch.valid = false;
      watch.observedGroup = groupId;
      return Promise.resolve();
    }
    if (watch) watch.valid = false;
    return this.forget(tabId);
  }

  find(tabId: number, scope: string): Promise<KeptTabProof | undefined> {
    return this.run((records) => {
      const proof = records.get(tabId);
      return proof?.scope === scope ? proof : undefined;
    });
  }

  remember(tabId: number, proof: KeptTabProof, watch: KeptTabWatch): Promise<void> {
    return this.run(async (records) => {
      if (!watch.valid || !chrome.storage.session) return;
      records.set(tabId, proof);
      this.dirty = true;
      try {
        await this.flush(records);
      } catch (error) {
        records.delete(tabId);
        throw error;
      }
    });
  }

  forget(tabId: number): Promise<void> {
    return this.run(async (records) => {
      if (records.delete(tabId)) this.dirty = true;
      await this.flush(records);
    });
  }

  clear(): Promise<void> {
    this.generation += 1;
    for (const watch of this.watches.values()) watch.valid = false;
    return this.prune(() => false);
  }

  prune(valid: (tabId: number, proof: KeptTabProof) => boolean): Promise<void> {
    return this.run(async (records) => {
      for (const [tabId, proof] of records) {
        if (!valid(tabId, proof)) {
          records.delete(tabId);
          this.dirty = true;
        }
      }
      await this.flush(records);
    });
  }

  // No Chrome tab operations inside this chain; proof storage operations must not overtake one another.
  private run<T>(operation: (records: Map<number, KeptTabProof>) => T | Promise<T>): Promise<T> {
    const next = this.tail.then(async () => operation(this.records ??= await this.load()));
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async load(): Promise<Map<number, KeptTabProof>> {
    const records = new Map<number, KeptTabProof>();
    let raw: unknown;
    try {
      raw = (await chrome.storage.session?.get(STORAGE_KEY))?.[STORAGE_KEY];
    } catch {
      // Never reload possibly stale authority after an invalidation could not read the store.
      this.dirty = true;
      return records;
    }
    if (!isRecord(raw)) return records;
    for (const [key, proof] of Object.entries(raw)) {
      const tabId = Number(key);
      if (
        !isIntegerInRange(tabId, 1, 2_147_483_647) || String(tabId) !== key || !isRecord(proof) ||
        !isReattachScope(proof.scope) || typeof proof.documentId !== "string" || proof.documentId.length === 0 ||
        !isIntegerInRange(proof.windowId, 0, 2_147_483_647)
      ) continue;
      records.set(tabId, { scope: proof.scope, documentId: proof.documentId, windowId: proof.windowId });
    }
    return records;
  }

  private async flush(records: Map<number, KeptTabProof>): Promise<void> {
    if (!this.dirty) return;
    if (records.size === 0) await chrome.storage.session.remove(STORAGE_KEY);
    else await chrome.storage.session.set({ [STORAGE_KEY]: Object.fromEntries(records) });
    this.dirty = false;
  }
}
