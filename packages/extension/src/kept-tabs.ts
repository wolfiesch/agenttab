import { isReattachScope } from "./protocol";
import { isIntegerInRange, isRecord } from "./type-guards";

const STORAGE_KEY = "agenttab.keptTabs.v1";

export interface KeptTabProof {
  scope: string;
  documentId: string;
  windowId: number;
  groupId: number;
}

export interface KeptTabWatch {
  valid: boolean;
  groupId?: number;
  readonly tabIds: Set<number>;
}

/** Kept-tab authority lives in trusted Chrome session storage, never in local task state. */
export class KeptTabs {
  private tail: Promise<unknown> = Promise.resolve();
  private records: Map<number, KeptTabProof> | undefined;
  private dirty = false;
  private readonly watches = new Map<number, KeptTabWatch>();
  generation = 0;

  watch(tabId: number, groupId?: number, tabIds: Iterable<number> = [tabId]): KeptTabWatch | undefined {
    // A timed-out ownership transition can still be running. Do not overlap claims for one tab.
    if (this.watches.has(tabId)) return undefined;
    const watch = { valid: true, groupId, tabIds: new Set(tabIds) };
    this.watches.set(tabId, watch);
    return watch;
  }

  unwatch(tabId: number): void {
    this.watches.delete(tabId);
  }

  invalidate(tabId: number): Promise<void> {
    for (const watch of this.watches.values()) {
      if (watch.tabIds.has(tabId)) watch.valid = false;
    }
    return this.run(async (records) => {
      const groupId = records.get(tabId)?.groupId;
      if (groupId !== undefined) this.removeGroup(records, groupId);
      await this.flush(records);
    });
  }

  invalidateGroup(groupId: number): Promise<void> {
    this.invalidateGroupWatches(groupId);
    return this.run(async (records) => {
      this.removeGroup(records, groupId);
      await this.flush(records);
    });
  }

  private removeGroup(records: Map<number, KeptTabProof>, groupId: number): void {
    this.invalidateGroupWatches(groupId);
    for (const [tabId, proof] of records) {
      if (proof.groupId !== groupId) continue;
      records.delete(tabId);
      this.dirty = true;
    }
  }

  private invalidateGroupWatches(groupId: number): void {
    for (const watch of this.watches.values()) {
      if (watch.groupId === groupId) watch.valid = false;
    }
  }

  find(
    tabId: number, scope: string, watch: KeptTabWatch,
  ): Promise<Map<number, KeptTabProof> | undefined> {
    return this.run((records) => {
      const proof = records.get(tabId);
      if (proof?.scope !== scope) return undefined;
      watch.groupId = proof.groupId;
      return this.groupProofs(records, proof, watch);
    });
  }

  siblings(proof: KeptTabProof, watch: KeptTabWatch): Promise<Map<number, KeptTabProof>> {
    return this.run((records) => this.groupProofs(records, proof, watch));
  }

  hasPendingSiblings(groupId: number, ownedTabIds: readonly number[]): Promise<boolean> {
    return this.run((records) => {
      for (const [tabId, proof] of records) {
        if (proof.groupId === groupId && !ownedTabIds.includes(tabId)) return true;
      }
      return false;
    });
  }

  private groupProofs(
    records: Map<number, KeptTabProof>, proof: KeptTabProof, watch: KeptTabWatch,
  ): Map<number, KeptTabProof> {
    const members = new Map<number, KeptTabProof>();
    for (const [id, member] of records) {
      if (member.groupId !== proof.groupId || member.windowId !== proof.windowId || member.scope !== proof.scope) continue;
      watch.tabIds.add(id);
      members.set(id, member);
    }
    return members;
  }

  remember(proofs: Map<number, KeptTabProof>, watch: KeptTabWatch): Promise<void> {
    return this.run(async (records) => {
      if (!watch.valid || !chrome.storage.session) return;
      for (const [id, proof] of proofs) records.set(id, proof);
      this.dirty = true;
      try {
        await this.flush(records);
      } catch (error) {
        for (const id of proofs.keys()) records.delete(id);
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
      const invalidGroups = new Set<number>();
      for (const [tabId, proof] of records) {
        if (!valid(tabId, proof)) invalidGroups.add(proof.groupId);
      }
      for (const groupId of invalidGroups) this.invalidateGroupWatches(groupId);
      for (const [tabId, proof] of records) {
        if (!invalidGroups.has(proof.groupId)) continue;
        records.delete(tabId);
        this.dirty = true;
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
        !isIntegerInRange(proof.windowId, 0, 2_147_483_647) || !isIntegerInRange(proof.groupId, 0, 2_147_483_647)
      ) {
        this.dirty = true;
        continue;
      }
      records.set(tabId, {
        scope: proof.scope, documentId: proof.documentId, windowId: proof.windowId, groupId: proof.groupId,
      });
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
