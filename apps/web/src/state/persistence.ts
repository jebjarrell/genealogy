import {
  ProjectConflictError,
  type SessionProjectRecord,
  type SessionStore,
} from '../fs/sessionStore.js';
import type { Workspace } from '../fs/workspace.js';
import { projectRevision, type ProjectFile } from '../fs/project.js';

// Autosave orchestration, kept out of store.ts so the store stays about state
// and this stays about durability.
//
// Two targets with different costs and different guarantees:
//   session store (IndexedDB) - authoritative, fast, debounced 300ms
//   workspace folder          - best-effort mirror, slower, debounced 1s
// A failure of the first is reported as a save error; a failure of the second
// only marks the folder unavailable, because the user's work is still safe.

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';
/**
 * Why a save is not happening, carried alongside the status because the status
 * alone cannot say it and a transient notice cannot survive the next edit.
 *
 *   storage  - the write failed or there is nowhere to write (quota, no
 *              IndexedDB, a rejected put). Retrying / freeing space may help.
 *   conflict - another tab owns this project's record. Nothing is wrong with
 *              storage; we are deliberately refusing so we do not clobber it.
 */
export type SaveBlockedReason = 'storage' | 'conflict';
export type FolderStatus =
  | 'none'
  | 'connected'
  | 'needs-permission'
  | 'error'
  | 'revision-conflict'
  | 'name-conflict';

export const SESSION_DEBOUNCE_MS = 300;
export const FOLDER_DEBOUNCE_MS = 1000;

/**
 * A trailing-edge debounce whose runs never overlap. Work requested while a run
 * is in flight sets a dirty flag and triggers exactly one catch-up run, so a
 * burst of edits can never interleave two writes to the same record.
 *
 * fire() always resolves only once the run it triggered (or joined) has
 * actually finished - including any catch-up pass. A caller that reaches
 * fire() while another run is already in progress does not get an early
 * "queued" resolution; it shares the promise for the run that will cover its
 * request. This matters because flush() is built on fire(): the app calls
 * flush() when the tab is closing, and needs "the write has happened" by the
 * time the returned promise settles, not just "the write has been queued."
 */
export class Debounced {
  private timer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Non-null exactly while a run (including any catch-up pass) is in flight.
   * Doubles as the reentrancy guard and the promise joiners await - both
   * assigned synchronously, before run() is ever invoked, and cleared
   * synchronously, before that assignment's promise is allowed to settle.
   * See fire() for why both edges have to be atomic with no gap.
   */
  private runPromise: Promise<void> | null = null;
  private dirty = false;

  constructor(
    private readonly delayMs: number,
    private readonly run: () => Promise<void>,
  ) {}

  get pending(): boolean {
    return this.timer !== null;
  }

  schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.fire(), this.delayMs);
  }

  /** Run now, cancelling any pending timer. */
  async fire(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.runPromise) {
      // A run is already in flight. Fold this request into it rather than
      // starting a second, overlapping run - and wait for that run (plus its
      // catch-up pass) to actually finish before resolving, not just for the
      // request to be queued.
      this.dirty = true;
      return this.runPromise;
    }

    // Claimed synchronously, before run() is invoked, so a reentrant fire()
    // call arriving from inside run() itself (e.g. a host callback invoked
    // synchronously that calls flush()) sees a run already in flight instead
    // of racing to start a second one.
    let settle!: () => void;
    this.runPromise = new Promise<void>((resolve) => {
      settle = resolve;
    });
    try {
      await this.run();
      while (this.dirty) {
        this.dirty = false;
        await this.run();
      }
    } finally {
      // Cleared here - synchronously, in the same turn that resolves the
      // promise - not in a later continuation of this method. If it were
      // cleared after an `await this.runPromise` one level up instead, there
      // would be a one-microtask window where runPromise is still non-null
      // but already resolved: a fire() landing in that window would "join" a
      // promise that will never run again, silently dropping its request
      // (the dirty flag it sets would be stranded, since the while loop that
      // checks it has already exited). Clearing before settle() closes that
      // window: any fire() that observes runPromise has not yet had its
      // settlement effects run, so it either truly joins an active run or
      // correctly sees none and starts a fresh one.
      this.runPromise = null;
      settle();
    }
  }

  cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

export interface SaveSnapshot {
  record: SessionProjectRecord;
  /** Null when the source is already known to be stored. */
  sourceBytes: Uint8Array | null;
}

export interface SaveSchedulerOptions {
  /** Current state to persist; null when there is nothing open. */
  snapshot: () => SaveSnapshot | null;
  session: () => SessionStore | null;
  workspace: () => Workspace | null;
  onSaveState: (
    status: SaveStatus,
    at: string | null,
    blockedReason?: SaveBlockedReason,
  ) => void;
  onFolderState: (status: FolderStatus) => void;
  /** Called when another tab has written this project since our last save. */
  onConflict?: (name: string) => void;
}

export class SaveScheduler {
  private readonly sessionSave: Debounced;
  private readonly folderSave: Debounced;
  private folderBase: { name: string; revision: string } | null = null;
  /** Hashes already confirmed written during this project session. */
  private readonly storedSources = new Set<string>();
  /** The session store the cache above was built against; see runSession(). */
  private lastSession: SessionStore | null = null;
  /** The revision we read or last saved, scoped to the current project. */
  private claim: {
    name: string;
    updatedAt: string;
    revision: string | undefined;
  } | null = null;
  /**
   * The project a conflict latched on, or null for none. Latched rather than
   * per-cycle: a losing tab must stop saving *that project* permanently, not
   * just for one debounce cycle, or it would silently resume clobbering the
   * winning tab's work.
   *
   * Scoped to a name rather than a bare boolean because the latch is about one
   * record, not about this tab forever. Opening a different project means a
   * different record and a fresh claim, and a scheduler that stayed latched
   * would then sit there writing nothing, to no project, with the app looking
   * perfectly healthy (final review, item 3).
   *
   * It is retired by noteOpened() - unconditionally, including for the
   * contested project itself. See there for why that is safe.
   */
  private conflictedProject: string | null = null;

  constructor(private readonly opts: SaveSchedulerOptions) {
    this.sessionSave = new Debounced(SESSION_DEBOUNCE_MS, () => this.runSession());
    this.folderSave = new Debounced(FOLDER_DEBOUNCE_MS, () => this.runFolder());
  }

  /**
   * Adopt a stored record as the basis for the next save: `updatedAt` is what
   * the app just loaded, so a stored record that no longer carries it has been
   * written by somebody else. Called by the host whenever a project is opened
   * or restored.
   *
   * Without this, "the claim self-invalidates on a project switch" cuts both
   * ways: after switching away and back, there is no claim at all, and the
   * first save writes over whatever another tab has done in the meantime. A
   * null `updatedAt` means there is no stored record to compare against (a
   * brand-new project, or one opened from the folder alone).
   *
   * This also retires any latched conflict - including one latched on this
   * very project (residual review, N1). Delegating to clearStaleConflict()
   * instead left the latch permanent for two cases it should never have
   * survived:
   *
   *   - Re-opening the contested project from the Workspace modal. The record
   *     has just been re-read and the app is now showing the winning tab's
   *     data, which is precisely the state that makes clearing safe on the
   *     away-and-back path - but the name matched, so nothing cleared and the
   *     project stayed blocked forever.
   *   - Deleting the contested project and importing a GEDCOM that takes the
   *     freed name. The new project is a different tree that no other tab has
   *     ever seen, and it was never written to either backend, behind a banner
   *     saying it was open in another tab that had saved since.
   *
   * Clearing here cannot resurrect the clobber the latch exists to prevent,
   * because every caller re-reads the authoritative record immediately before
   * calling and loads it into the app, then stakes its claim from it:
   *   - a non-null `updatedAt` arms the comparison against the record we just
   *     read, so the next foreign write is caught again;
   *   - a null one means there is no stored record at all (deleted, or
   *     folder-only), so the first write creates one rather than overwriting
   *     anybody's work.
   * Either way the state this tab would go on to write is the winner's, not
   * the stale state the latch was protecting against.
   */
  noteOpened(name: string, updatedAt: string | null, revision?: string): void {
    this.folderBase = revision === undefined ? null : { name, revision };
    this.syncSession(this.opts.session());
    // A previous project may have released the last reference to these bytes.
    this.storedSources.clear();
    this.claim = updatedAt ? { name, updatedAt, revision } : null;
    this.conflictedProject = null;
  }

  /**
   * `session` is a getter, not a fixed reference - the host can hand back a
   * different SessionStore instance (e.g. after a storage reconnect). The
   * stored-sources cache is only valid against the store it was built against,
   * so drop it when the instance changes rather than trusting hashes that may
   * only exist in a store we are no longer writing to. The same applies to the
   * conflict-detection claim: it was staked against the old instance, so treat
   * it as unknown against the new one rather than risk comparing it to
   * unrelated data and firing a spurious conflict against a healthy single tab.
   */
  private syncSession(session: SessionStore | null): void {
    if (session === this.lastSession) return;
    this.storedSources.clear();
    this.claim = null;
    this.lastSession = session;
  }

  /**
   * A latch belongs to one project; working on another one retires it. Used by
   * the run methods for the paths that change the open project without going
   * through noteOpened() (a rename, or state replaced under the scheduler).
   */
  private clearStaleConflict(name: string): void {
    if (this.conflictedProject && this.conflictedProject !== name) {
      this.conflictedProject = null;
    }
  }

  schedule(): void {
    this.sessionSave.schedule();
    this.folderSave.schedule();
  }

  noteMirrored(name: string, revision: string): void {
    if (this.opts.snapshot()?.record.name === name)
      this.folderBase = { name, revision };
  }

  /** Write both targets now. Called on page hide and before switching projects. */
  async flush(): Promise<void> {
    await this.sessionSave.fire();
    await this.folderSave.fire();
  }

  dispose(): void {
    this.sessionSave.cancel();
    this.folderSave.cancel();
  }

  private async runSession(): Promise<void> {
    const snap = this.opts.snapshot();
    // Nothing is open (or nothing that could be written yet). This is the only
    // silent return in either run method, and it is not a refusal: there is no
    // project on screen to report anything about. Every path below that
    // declines to write says so through onSaveState, because a save that
    // quietly stops looks exactly like a save that is working.
    if (!snap) return;
    this.clearStaleConflict(snap.record.name);

    const session = this.opts.session();
    if (!session) {
      // No browser storage at all. The folder mirror may still be running, but
      // the authoritative copy - the one a reload restores from - is not being
      // written, and the user has to know that.
      this.opts.onSaveState('error', null, 'storage');
      return;
    }
    if (this.conflictedProject) {
      // Re-asserted every cycle rather than announced once: the status is what
      // the UI renders persistently, and an edit that resets it must not leave
      // the app looking saved. onConflict is deliberately NOT re-fired - it
      // writes a one-shot notice, and repeating it every 300ms would bury
      // every other message the app has to show.
      this.opts.onSaveState('error', null, 'conflict');
      return;
    }

    this.syncSession(session);

    this.opts.onSaveState('saving', null);
    try {
      const current = await session.getProject(snap.record.name);
      const claim = this.claim?.name === snap.record.name ? this.claim : null;
      const revision = projectRevision(snap.record);
      const storedRevision = current ? projectRevision(current) : null;
      if (
        (current && current.sourceHash !== snap.record.sourceHash) ||
        (claim &&
          (!current ||
            current.updatedAt !== claim.updatedAt ||
            (claim.revision !== undefined && storedRevision !== claim.revision))) ||
        (!claim && current && storedRevision !== revision)
      ) {
        throw new ProjectConflictError();
      }

      if (snap.sourceBytes && !this.storedSources.has(snap.record.sourceHash)) {
        if (!(await session.hasSource(snap.record.sourceHash))) {
          await session.putSource(snap.record.sourceHash, snap.sourceBytes);
          // putSource() returns void and both implementations swallow a
          // failed write rather than surfacing it: MemSessionStore no-ops
          // under failWrites, and IdbSessionStore awaits idbPut() but
          // discards the boolean it resolves to (idbPut itself swallows
          // onerror/onabort and resolves false). Without this check, a
          // quota-exceeded source write would still get cached as "stored",
          // and a later putProject() could succeed and report "saved" for a
          // record whose sourceHash points at a blob that was never written
          // - unopenable on reload. Verify the write actually landed before
          // trusting the cache.
          if (!(await session.hasSource(snap.record.sourceHash))) {
            this.opts.onSaveState('error', null, 'storage');
            return;
          }
        }
        this.storedSources.add(snap.record.sourceHash);
      }
      if (claim && current && storedRevision === revision) {
        await session.setLastProject(snap.record.name);
        this.opts.onSaveState('saved', current.updatedAt);
        return;
      }
      const updatedAt = new Date().toISOString();
      const ok = await session.putProject({ ...snap.record, updatedAt }, current);
      if (ok) {
        // Only point "last project" at a record that is actually there - a
        // failed write must not leave a dangling pointer that a later reload
        // would try (and fail) to restore.
        await session.setLastProject(snap.record.name);
        // This is now our claim on the record: the next run compares the
        // stored updatedAt against this value to notice if another tab wrote
        // over it in between.
        this.claim = { name: snap.record.name, updatedAt, revision };
        this.opts.onSaveState('saved', updatedAt);
      } else {
        this.opts.onSaveState('error', null, 'storage');
      }
    } catch (error) {
      if (error instanceof ProjectConflictError) {
        this.conflictedProject = snap.record.name;
        this.opts.onSaveState('error', null, 'conflict');
        this.opts.onConflict?.(snap.record.name);
        return;
      }
      this.opts.onSaveState('error', null, 'storage');
    }
  }

  private async runFolder(): Promise<void> {
    const snap = this.opts.snapshot();
    if (!snap) return; // nothing open; see runSession()
    this.clearStaleConflict(snap.record.name);

    const workspace = this.opts.workspace();
    // No folder bound is the ordinary state of a browser-only user, not a
    // refusal to write: folderStatus already says 'none' and the session store
    // holds the work.
    if (!workspace) return;

    // Once a session-store conflict has latched, the folder mirror must stop
    // too - it is the same project, so it would otherwise keep overwriting
    // the winning tab's project.json with this tab's stale state even though
    // the session-store write already refused (fix round 1, finding 2). The
    // `name-conflict` hash guard below does not catch this: same project,
    // same sourceHash, so it never triggers. Re-assert the reason on the way
    // out so this branch is never a silent decline.
    if (this.conflictedProject) {
      this.opts.onSaveState('error', null, 'conflict');
      return;
    }

    try {
      const file = toProjectFile(snap.record);
      const revision = projectRevision(file);
      const baseline =
        this.folderBase?.name === file.name ? this.folderBase.revision : revision;
      const result = await workspace.mirrorProject(file, snap.sourceBytes, baseline);
      if (result === 'connected') this.noteMirrored(file.name, revision);
      this.opts.onFolderState(result);
    } catch {
      // Drive unplugged, permission revoked, folder deleted. The session store
      // still has the work, so this is a status change, not a save failure.
      this.opts.onFolderState('error');
    }
  }
}

/** Project record (browser shape) -> project.json (disk shape). */
export function toProjectFile(record: SessionProjectRecord): ProjectFile {
  return {
    format: 'genealogy-graph/project',
    version: 1,
    name: record.name,
    sourceFile: 'source.ged',
    sourceFileName: record.sourceFileName,
    sourceHash: record.sourceHash,
    focalPersonId: record.focalPersonId,
    ops: record.ops,
    checklists: record.checklists,
    settings: record.settings,
    updatedAt: record.updatedAt,
  };
}
