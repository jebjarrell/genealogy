import type { EditOp } from '@genealogy/core';
import type { ProjectSettings, SarChecklistState } from './project.js';
import {
  openDb,
  idbAvailable,
  idbDelete,
  idbGet,
  idbGetAll,
  idbPut,
  STORE_META,
  STORE_PROJECTS,
  STORE_SOURCES,
} from './idb.js';

// The browser-side session store: the copy of the user's work that restores
// instantly on load, with no folder permission and no user gesture. GEDCOM bytes
// are content-addressed in their own store so a 20 MB source is never rewritten
// alongside a one-line op on every autosave.

export interface SessionProjectRecord {
  name: string;
  /** sha256 hex of the GEDCOM bytes; the key into the sources store. */
  sourceHash: string;
  sourceFileName: string;
  focalPersonId: string | null;
  ops: EditOp[];
  checklists: SarChecklistState[];
  settings: ProjectSettings;
  createdAt: string;
  updatedAt: string;
}

export class ProjectConflictError extends Error {
  constructor() {
    super('Browser project changed.');
  }
}

export interface SessionStore {
  /** False when the browser gives us no durable storage; all calls become no-ops. */
  available(): boolean;

  putSource(hash: string, bytes: Uint8Array): Promise<void>;
  getSource(hash: string): Promise<Uint8Array | null>;
  hasSource(hash: string): Promise<boolean>;
  deleteSource(hash: string): Promise<void>;

  /** Returns false when the write did not land. */
  putProject(
    record: SessionProjectRecord,
    expected?: SessionProjectRecord | null,
  ): Promise<boolean>;
  getProject(name: string): Promise<SessionProjectRecord | null>;
  listProjects(): Promise<SessionProjectRecord[]>;
  deleteProject(name: string, expected?: SessionProjectRecord): Promise<void>;
  renameProject(
    from: string,
    to: string,
    expected?: SessionProjectRecord,
  ): Promise<SessionProjectRecord | null>;

  getLastProject(): Promise<string | null>;
  setLastProject(name: string | null): Promise<void>;
}

const LAST_PROJECT = 'lastProject';

export class IdbSessionStore implements SessionStore {
  available(): boolean {
    return idbAvailable();
  }

  async putSource(hash: string, bytes: Uint8Array): Promise<void> {
    await idbPut(STORE_SOURCES, hash, bytes);
  }

  async getSource(hash: string): Promise<Uint8Array | null> {
    const raw = await idbGet<ArrayBufferLike | Uint8Array>(STORE_SOURCES, hash);
    if (!raw) return null;
    return raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  }

  async hasSource(hash: string): Promise<boolean> {
    return (await this.getSource(hash)) !== null;
  }

  async deleteSource(hash: string): Promise<void> {
    await idbDelete(STORE_SOURCES, hash);
  }

  async putProject(
    record: SessionProjectRecord,
    expected?: SessionProjectRecord | null,
  ): Promise<boolean> {
    if (expected === undefined) return idbPut(STORE_PROJECTS, record.name, record);
    // Recheck under the write lock. Another tab can commit between our
    // optimistic read and this transaction, even with the same updatedAt.
    const db = await openDb();
    if (!db) return false;
    try {
      return await new Promise<boolean>((resolve, reject) => {
        const tx = db.transaction([STORE_PROJECTS, STORE_SOURCES], 'readwrite');
        const projects = tx.objectStore(STORE_PROJECTS);
        const read = projects.get(record.name);
        let conflict = false;
        tx.onabort = () =>
          conflict ? reject(new ProjectConflictError()) : resolve(false);
        tx.oncomplete = () => resolve(true);
        read.onsuccess = () => {
          if (JSON.stringify(read.result ?? null) !== JSON.stringify(expected)) {
            conflict = true;
            tx.abort();
            return;
          }
          const source = tx.objectStore(STORE_SOURCES).getKey(record.sourceHash);
          source.onsuccess = () => {
            if (source.result === undefined) tx.abort();
            else projects.put(record, record.name);
          };
        };
      });
    } finally {
      db.close();
    }
  }

  async getProject(name: string): Promise<SessionProjectRecord | null> {
    return idbGet<SessionProjectRecord>(STORE_PROJECTS, name);
  }

  async listProjects(): Promise<SessionProjectRecord[]> {
    return idbGetAll<SessionProjectRecord>(STORE_PROJECTS);
  }

  async deleteProject(name: string, expected?: SessionProjectRecord): Promise<void> {
    await this.moveOrRemove(name, null, expected);
  }

  async renameProject(
    from: string,
    to: string,
    expected?: SessionProjectRecord,
  ): Promise<SessionProjectRecord | null> {
    return this.moveOrRemove(from, to, expected);
  }

  /** Commit the name, last-project pointer and source reference together.
   * A failed list read must never look like an unreferenced GEDCOM. */
  private async moveOrRemove(
    from: string,
    to: string | null,
    expected?: SessionProjectRecord,
  ): Promise<SessionProjectRecord | null> {
    const db = await openDb();
    if (!db) {
      if (expected) throw new Error('Browser storage unavailable.');
      return null;
    }
    try {
      return await new Promise<SessionProjectRecord | null>((resolve, reject) => {
        const tx = db.transaction(
          [STORE_PROJECTS, STORE_SOURCES, STORE_META],
          'readwrite',
        );
        const projects = tx.objectStore(STORE_PROJECTS);
        const meta = tx.objectStore(STORE_META);
        let renamed: SessionProjectRecord | null = null;
        tx.onabort = () => reject(tx.error ?? new Error('Browser project changed.'));
        tx.oncomplete = () => resolve(renamed);
        const list = projects.getAll();
        list.onsuccess = () => {
          const records = list.result as SessionProjectRecord[];
          const current = records.find((r) => r.name === from);
          if (expected && JSON.stringify(current) !== JSON.stringify(expected)) {
            tx.abort();
            return;
          }
          if (!current) return;
          if (to !== null) {
            if (records.some((r) => r.name.toLowerCase() === to.toLowerCase())) return;
            renamed = { ...current, name: to };
            projects.add(renamed, to);
          } else if (
            !records.some((r) => r.name !== from && r.sourceHash === current.sourceHash)
          ) {
            tx.objectStore(STORE_SOURCES).delete(current.sourceHash);
          }
          projects.delete(from);
          const last = meta.get(LAST_PROJECT);
          last.onsuccess = () => {
            if (last.result !== from) return;
            if (to === null) meta.delete(LAST_PROJECT);
            else meta.put(to, LAST_PROJECT);
          };
        };
      });
    } finally {
      db.close();
    }
  }

  async getLastProject(): Promise<string | null> {
    return idbGet<string>(STORE_META, LAST_PROJECT);
  }

  async setLastProject(name: string | null): Promise<void> {
    if (name === null) await idbDelete(STORE_META, LAST_PROJECT);
    else await idbPut(STORE_META, LAST_PROJECT, name);
  }
}

/**
 * Ask the browser not to evict our IndexedDB data under storage pressure. Called
 * once when the first project is created. Safe no-op where unsupported.
 */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    const storage = (navigator as { storage?: { persist?: () => Promise<boolean> } })
      .storage;
    if (!storage?.persist) return false;
    return await storage.persist();
  } catch {
    return false;
  }
}
