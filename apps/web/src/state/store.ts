import { create } from 'zustand';
import {
  applyOps,
  applyOp,
  mergePersons,
  buildGraph,
  checkParentChildLink,
  checkSpouseLink,
  detectPedigreeCollapse,
  enumerateRelationshipPaths,
  getEgoNetwork,
  getSiblings,
  expandPerson,
  parseGedcom,
  type CollapsePoint,
  type EditOp,
  type EventType,
  type GenealogyModel,
  type Graph,
  type GraphView,
  type ParseWarning,
  type Path,
  type Person,
  type Proof,
  type Sex,
} from '@genealogy/core';
import { buildView, focalGenerations, pathsToHighlight } from './viewModel.js';
import { Workspace } from '../fs/workspace.js';
import {
  dirFromHandle,
  hasPermission,
  requestPermissionInteractive,
  pickDirectory,
} from '../fs/fsa.js';
import { saveHandle, loadHandle, clearHandle } from '../fs/handleStore.js';
import { sha256Hex } from '../fs/hash.js';
import { sanitizeProjectName, uniqueProjectName } from '../fs/projectName.js';
import {
  IdbSessionStore,
  requestPersistentStorage,
  type SessionStore,
} from '../fs/sessionStore.js';
import {
  DEFAULT_SETTINGS,
  projectRevision,
  type PedigreeOrientation,
  type ProjectSettings,
  type SarChecklistState,
} from '../fs/project.js';
import type { VaultDoc } from '../fs/vault.js';
import {
  SaveScheduler,
  toProjectFile,
  type FolderStatus,
  type SaveBlockedReason,
  type SaveSnapshot,
  type SaveStatus,
} from './persistence.js';

export const NODE_BUDGET = 300;

/** Per-session display options for the ego network. Defaults = direct ancestors. */
export interface ViewOptions {
  ancestorGenerations: number;
  descendantGenerations: number;
  includeSpouses: boolean;
  showMarriageEdges: boolean;
  showSiblings: boolean;
}

const DEFAULT_VIEW_OPTIONS: ViewOptions = {
  ancestorGenerations: 4,
  descendantGenerations: 0,
  includeSpouses: false,
  showMarriageEdges: false,
  showSiblings: false,
};
export { DEFAULT_VIEW_OPTIONS };

export interface Highlight {
  fromId: string;
  toId: string;
  paths: Path[];
  truncated: boolean;
  nodeIds: Set<string>;
  edgeKeys: Set<string>;
}

// ---- Autosave ------------------------------------------------------------
// One scheduler for the app's lifetime. It pulls a snapshot from the store on
// each run rather than capturing state at schedule time, so a burst of edits
// coalesces into a single write of the latest state.

let scheduler: SaveScheduler | null = null;

function snapshotOf(s: AppState): SaveSnapshot | null {
  // A falsy sourceHash ('' or null) is not a real content hash - it is the
  // "unknown" placeholder ProjectFile documents for pre-existing records. That
  // placeholder must never be treated as a key into the content-addressed
  // source store: two different projects with an unknown hash would collide
  // on the same '' key, and the second putSource() would be skipped as
  // "already stored", leaving its record pointing at the first project's
  // GEDCOM bytes. Refusing to save is strictly better than saving under a
  // colliding key.
  if (!s.projectName || !s.baseModel || !s.sourceHash) return null;
  return {
    record: {
      name: s.projectName,
      sourceHash: s.sourceHash,
      sourceFileName: s.fileName ?? 'source.ged',
      focalPersonId: s.focalPersonId,
      ops: s.ops,
      checklists: s.checklists,
      settings: s.settings,
      createdAt: s.projectCreatedAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    sourceBytes: s.sourceBytes,
  };
}

/** Queue a save of the current state to every available backend. */
function persist(_get: () => AppState): void {
  scheduler?.schedule();
}

// ---- Survivor mapping (ids that may have been merged away) --------------

function survivorMap(ops: EditOp[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const op of ops) if (op.kind === 'merge') m.set(op.mergeId, op.keepId);
  return m;
}
function survivorOf(
  id: string | null,
  byMerge: Map<string, string>,
  model: GenealogyModel,
): string | null {
  if (!id) return null;
  let cur = id;
  const seen = new Set<string>();
  while (!model.persons.has(cur) && byMerge.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    cur = byMerge.get(cur)!;
  }
  return model.persons.has(cur) ? cur : null;
}

/** Next free id of the form `<prefix><n>` among the given existing ids. */
function nextId(existing: Iterable<string>, prefix: string): string {
  let max = 0;
  const re = new RegExp(`^${prefix}(\\d+)$`);
  for (const id of existing) {
    const m = re.exec(id);
    if (m) max = Math.max(max, Number.parseInt(m[1]!, 10));
  }
  return `${prefix}${max + 1}`;
}

interface InternalState {
  model: GenealogyModel | null;
  graph: Graph | null;
  collapseSet: Set<string>;
  genMap: Map<string, number>;
  viewIds: Set<string>;
}

export interface PersonInput {
  nameRaws: string[];
  sex: Sex;
  notes?: string[];
}
export interface EventInput {
  eventType: EventType;
  participantIds: string[];
  dateRaw?: string;
  placeRaw?: string;
  description?: string;
  familyId?: string;
}

export interface AppState extends InternalState {
  baseModel: GenealogyModel | null;
  /** Unified edit op-log (merges + manual add/edit), replayed over baseModel. */
  ops: EditOp[];
  /** Undone ops available to redo. */
  redoStack: EditOp[];
  fileName: string | null;
  /** Raw GEDCOM bytes of the loaded source, for "save as project" + export. */
  sourceBytes: Uint8Array | null;
  focalPersonId: string | null;
  view: GraphView | null;
  collapsePoints: CollapsePoint[];
  warnings: ParseWarning[];
  detailPersonId: string | null;
  selectedIds: string[];
  highlight: Highlight | null;
  notice: string | null;
  viewOptions: ViewOptions;
  focalPickerOpen: boolean;
  mergeOpen: boolean;
  mapAncestorId: string | null;

  // ---- persistence / workspace ----
  workspace: Workspace | null;
  workspaceName: string | null;
  projects: string[];
  projectLocations: Map<string, string>;
  projectHashes: Map<string, string>;
  projectName: string | null;
  /** Content hash of the open project's GEDCOM. */
  sourceHash: string | null;
  projectCreatedAt: string | null;
  folderStatus: FolderStatus;
  reconnectWorkspace: () => Promise<void>;
  backfillFolder: () => Promise<void>;
  session: SessionStore | null;
  /**
   * `blockedReason` is the durable half of a failed save. The status alone
   * cannot distinguish "storage is broken" from "another tab owns this
   * record", and the notice that used to carry that distinction is overwritten
   * by the very next edit - so the true explanation was transient while the
   * false one ("storage unavailable") was the one that stuck.
   */
  saveState: {
    status: SaveStatus;
    lastSavedAt: string | null;
    blockedReason?: SaveBlockedReason;
  };
  vaultDocs: VaultDoc[];
  checklists: SarChecklistState[];
  settings: ProjectSettings;

  // ---- session lifecycle ----
  setSessionStore: (store: SessionStore | null) => void;
  importGedcom: (bytes: Uint8Array, fileName: string) => Promise<void>;
  restoreSession: () => Promise<void>;
  flushSaves: () => Promise<void>;

  // ---- model loading ----
  loadModel: (
    model: GenealogyModel,
    fileName: string,
    sourceBytes?: Uint8Array,
  ) => void;
  setFocal: (personId: string) => void;
  selectPerson: (personId: string) => void;
  deselectPerson: (personId: string) => void;
  clearSelection: () => void;
  expand: (personId: string, direction: 'ancestors' | 'descendants' | 'all') => void;
  showRelationship: (fromId: string, toId: string) => void;
  clearHighlight: () => void;
  resetView: () => void;
  setViewOptions: (partial: Partial<ViewOptions>) => void;
  openFocalPicker: () => void;
  closeFocalPicker: () => void;
  openMerge: () => void;
  closeMerge: () => void;
  setMapAncestor: (personId: string | null) => void;
  search: (query: string) => Person[];
  dismissWarnings: () => void;

  // ---- edit layer (op-log) ----
  mergePeople: (keepId: string, mergeId: string) => void;
  /** Remove the op at `index`; pushes to the redo stack when it is the last op. */
  undoOp: (index: number) => void;
  /** Alias kept for the Review list. */
  undoMerge: (index: number) => void;
  redo: () => void;
  addPerson: (input: PersonInput) => string | null;
  editPerson: (personId: string, input: PersonInput) => void;
  addEvent: (input: EventInput) => string | null;
  editEvent: (
    eventId: string,
    patch: {
      eventType?: EventType;
      dateRaw?: string | null;
      placeRaw?: string | null;
      description?: string | null;
    },
  ) => void;
  /**
   * Link two people. Pass `familyId` to join an existing family (see
   * candidateFamiliesFor* in core); omit it to create a new one. Refuses links
   * that core reports as blocking, so no caller can bypass the check.
   */
  linkRelationship: (
    relation: 'parent-child' | 'spouse',
    ids: {
      parentId?: string;
      childId?: string;
      spouseAId?: string;
      spouseBId?: string;
    },
    familyId?: string,
  ) => void;
  unlinkRelationship: (
    familyId: string,
    relation: 'parent-child' | 'spouse',
    ids: {
      parentId?: string;
      childId?: string;
      spouseAId?: string;
      spouseBId?: string;
    },
  ) => void;

  // ---- pedigree orientation ----
  setOrientation: (orientation: PedigreeOrientation) => void;

  // ---- workspace / projects / vault ----
  connectWorkspace: () => Promise<void>;
  restoreWorkspace: () => Promise<void>;
  disconnectWorkspace: () => Promise<void>;
  refreshProjects: () => Promise<void>;
  refreshVault: () => Promise<void>;
  openProjectByName: (name: string, expectedHash?: string) => Promise<void>;
  /** Rename the open project. The name is sanitized; collisions are refused. */
  renameCurrentProject: (requestedName: string) => Promise<void>;
  deleteProjectByName: (name: string) => Promise<void>;
  addVaultDocument: (file: File) => Promise<{ deduped: boolean; name: string } | null>;

  // ---- SAR checklists ----
  createChecklist: (patriotId: string) => string;
  deleteChecklist: (id: string) => void;
  addChecklistProof: (id: string, proof: Proof) => void;
  removeChecklistProof: (id: string, index: number) => void;
  linkDocumentToChecklist: (id: string, linkKey: string, docId: string) => void;
}

const emptyInternal: InternalState = {
  model: null,
  graph: null,
  collapseSet: new Set(),
  genMap: new Map(),
  viewIds: new Set(),
};

function baseViewIds(
  graph: Graph,
  model: GenealogyModel,
  focalId: string,
  options: ViewOptions,
): Set<string> {
  const ego = getEgoNetwork(graph, model, focalId, {
    ancestorGenerations: options.ancestorGenerations,
    descendantGenerations: options.descendantGenerations,
    includeSpouses: options.includeSpouses,
    nodeBudget: NODE_BUDGET,
  });
  const ids = new Set(ego.nodes.map((n) => n.person.id));
  if (options.showSiblings) {
    for (const id of [...ids]) {
      if (ids.size >= NODE_BUDGET) break;
      for (const sib of getSiblings(graph, id)) {
        if (ids.size >= NODE_BUDGET) break;
        ids.add(sib);
      }
    }
  }
  return ids;
}

function deriveFocalState(
  graph: Graph,
  model: GenealogyModel,
  focalId: string,
  options: ViewOptions,
): Pick<AppState, 'collapsePoints' | 'collapseSet' | 'genMap' | 'viewIds' | 'view'> {
  const collapsePoints = detectPedigreeCollapse(graph, focalId);
  const collapseSet = new Set(collapsePoints.map((c) => c.ancestorId));
  const genMap = focalGenerations(graph, focalId);
  const viewIds = baseViewIds(graph, model, focalId, options);
  return {
    collapsePoints,
    collapseSet,
    genMap,
    viewIds,
    view: buildView(graph, model, focalId, collapseSet, genMap, viewIds),
  };
}

export const useStore = create<AppState>((set, get) => {
  /**
   * Replay an op-log over the base model and refresh all derived state, mapping
   * the focal/detail/map selections through any merges and preserving the
   * visible node set where possible. The single path through which every edit,
   * merge, undo, and redo updates the model (op-log fidelity, TRD §8.2).
   */
  const applyOpLog = (
    nextOps: EditOp[],
    redoStack: EditOp[],
    opts?: { addedIds?: string[]; focusId?: string; notice?: string | null },
  ): void => {
    const {
      baseModel,
      focalPersonId,
      viewOptions,
      viewIds,
      detailPersonId,
      mapAncestorId,
    } = get();
    if (!baseModel) return;
    const model = applyOps(baseModel, nextOps);
    const graph = buildGraph(model);
    const byMerge = survivorMap(nextOps);
    const focal = survivorOf(focalPersonId, byMerge, model);

    let derived: Pick<
      AppState,
      'collapsePoints' | 'collapseSet' | 'genMap' | 'viewIds' | 'view'
    >;
    if (focal) {
      const collapsePoints = detectPedigreeCollapse(graph, focal);
      const collapseSet = new Set(collapsePoints.map((c) => c.ancestorId));
      const genMap = focalGenerations(graph, focal);
      let nextViewIds: Set<string>;
      if (viewIds.size === 0) {
        nextViewIds = baseViewIds(graph, model, focal, viewOptions);
      } else {
        nextViewIds = new Set<string>();
        for (const id of viewIds) {
          const s = survivorOf(id, byMerge, model);
          if (s) nextViewIds.add(s);
        }
        nextViewIds.add(focal);
        for (const id of opts?.addedIds ?? [])
          if (model.persons.has(id)) nextViewIds.add(id);
      }
      derived = {
        collapsePoints,
        collapseSet,
        genMap,
        viewIds: nextViewIds,
        view: buildView(graph, model, focal, collapseSet, genMap, nextViewIds),
      };
    } else {
      derived = {
        collapsePoints: [],
        collapseSet: new Set(),
        genMap: new Map(),
        viewIds: new Set(),
        view: null,
      };
    }

    set({
      ops: nextOps,
      redoStack,
      model,
      graph,
      focalPersonId: focal,
      ...derived,
      detailPersonId:
        opts?.focusId ?? survivorOf(detailPersonId, byMerge, model) ?? focal ?? null,
      mapAncestorId: survivorOf(mapAncestorId, byMerge, model),
      selectedIds: [],
      highlight: null,
      ...(opts && 'notice' in opts ? { notice: opts.notice ?? null } : {}),
    });
    persist(get);
  };

  return {
    ...emptyInternal,
    baseModel: null,
    ops: [],
    redoStack: [],
    fileName: null,
    sourceBytes: null,
    focalPersonId: null,
    view: null,
    collapsePoints: [],
    warnings: [],
    detailPersonId: null,
    selectedIds: [],
    highlight: null,
    notice: null,
    viewOptions: DEFAULT_VIEW_OPTIONS,
    focalPickerOpen: false,
    mergeOpen: false,
    mapAncestorId: null,
    workspace: null,
    workspaceName: null,
    projects: [],
    projectLocations: new Map(),
    projectHashes: new Map(),
    projectName: null,
    sourceHash: null,
    projectCreatedAt: null,
    folderStatus: 'none',
    session: typeof indexedDB !== 'undefined' ? new IdbSessionStore() : null,
    saveState: { status: 'idle', lastSavedAt: null },
    vaultDocs: [],
    checklists: [],
    settings: { ...DEFAULT_SETTINGS },

    loadModel: (baseModel, fileName, sourceBytes) => {
      const model = applyOps(baseModel, []);
      const graph = buildGraph(model);
      set({
        ...emptyInternal,
        baseModel,
        ops: [],
        redoStack: [],
        model,
        graph,
        fileName,
        sourceBytes: sourceBytes ?? null,
        warnings: model.warnings,
        focalPersonId: null,
        view: null,
        collapsePoints: [],
        detailPersonId: null,
        selectedIds: [],
        highlight: null,
        focalPickerOpen: false,
        mergeOpen: false,
        notice: null,
        mapAncestorId: null,
        checklists: [],
        settings: { ...DEFAULT_SETTINGS },
        // Loading a loose file leaves any bound workspace, but clears the project.
        projectName: null,
        sourceHash: null,
      });

      if (model.persons.size === 0) {
        set({ notice: 'No individuals found in this file.' });
        return;
      }
      const declared = model.header?.rootPersonId;
      if (declared && model.persons.has(declared)) get().setFocal(declared);
      else set({ focalPickerOpen: true });
    },

    setFocal: (personId) => {
      const { graph, model, viewOptions } = get();
      if (!graph || !model) return;
      set({
        focalPersonId: personId,
        ...deriveFocalState(graph, model, personId, viewOptions),
        detailPersonId: personId,
        selectedIds: [],
        highlight: null,
        notice: null,
        focalPickerOpen: false,
        mapAncestorId: null,
      });
      persist(get);
    },

    selectPerson: (personId) =>
      set((s) => {
        const selectedIds = s.selectedIds.includes(personId)
          ? s.selectedIds.filter((id) => id !== personId)
          : [...s.selectedIds, personId].slice(-2);
        return { detailPersonId: personId, selectedIds };
      }),

    deselectPerson: (personId) =>
      set((s) => ({ selectedIds: s.selectedIds.filter((id) => id !== personId) })),

    clearSelection: () => set({ selectedIds: [] }),

    expand: (personId, direction) => {
      const { graph, model, focalPersonId, collapseSet, genMap, viewIds } = get();
      if (!graph || !model || !focalPersonId) return;
      const view = get().view;
      if (!view) return;
      const { addedNodes } = expandPerson(graph, model, view, personId, direction);
      if (addedNodes.length === 0) {
        set({ notice: 'No more neighbours to reveal here.' });
        return;
      }
      const nextIds = new Set(viewIds);
      for (const n of addedNodes) nextIds.add(n.person.id);
      const overBudget = nextIds.size > NODE_BUDGET;
      set({
        viewIds: nextIds,
        view: buildView(graph, model, focalPersonId, collapseSet, genMap, nextIds),
        notice: overBudget
          ? `Showing ${nextIds.size} people — past the ${NODE_BUDGET}-node budget; the graph may get dense.`
          : null,
      });
    },

    showRelationship: (fromId, toId) => {
      const { graph, model, focalPersonId, collapseSet, genMap, viewIds } = get();
      if (!graph || !model || !focalPersonId) return;
      const { paths, truncated } = enumerateRelationshipPaths(graph, fromId, toId);
      const { nodeIds, edgeKeys } = pathsToHighlight(paths);
      const nextIds = new Set(viewIds);
      for (const id of nodeIds) nextIds.add(id);
      set({
        viewIds: nextIds,
        view: buildView(graph, model, focalPersonId, collapseSet, genMap, nextIds),
        highlight: { fromId, toId, paths, truncated, nodeIds, edgeKeys },
      });
    },

    clearHighlight: () => set({ highlight: null }),

    resetView: () => {
      const { focalPersonId } = get();
      if (focalPersonId) get().setFocal(focalPersonId);
    },

    setViewOptions: (partial) => {
      const {
        graph,
        model,
        focalPersonId,
        collapseSet,
        genMap,
        viewOptions,
        highlight,
      } = get();
      const next = { ...viewOptions, ...partial };
      if (!graph || !model || !focalPersonId) {
        set({ viewOptions: next });
        return;
      }
      const ids = baseViewIds(graph, model, focalPersonId, next);
      if (highlight) for (const id of highlight.nodeIds) ids.add(id);
      set({
        viewOptions: next,
        viewIds: ids,
        view: buildView(graph, model, focalPersonId, collapseSet, genMap, ids),
      });
    },

    openFocalPicker: () => set({ focalPickerOpen: true }),
    closeFocalPicker: () => set({ focalPickerOpen: false }),
    openMerge: () => set({ mergeOpen: true }),
    closeMerge: () => set({ mergeOpen: false }),
    setMapAncestor: (personId) => set({ mapAncestorId: personId }),

    search: (query) => {
      const { model } = get();
      if (!model) return [];
      const q = query.trim().toLowerCase();
      if (!q) return [];
      const results: Person[] = [];
      for (const person of model.persons.values()) {
        const hit = person.names.some((n) =>
          [n.full, n.given, n.surname, n.raw].some((s) => s?.toLowerCase().includes(q)),
        );
        if (hit) results.push(person);
        if (results.length >= 50) break;
      }
      return results;
    },

    dismissWarnings: () => set({ warnings: [] }),

    // ---- edit layer ----

    mergePeople: (keepId, mergeId) => {
      const { ops, model } = get();
      if (!model || keepId === mergeId) return;
      if (mergePersons(model, keepId, mergeId) === model) {
        set({
          notice: 'Merge refused. Check for missing people or an ancestry cycle.',
        });
        return;
      }
      applyOpLog(
        [...ops, { kind: 'merge', keepId, mergeId, at: new Date().toISOString() }],
        [],
        {
          focusId: keepId,
          notice: 'Merged. Undo it any time from the Review tab.',
          addedIds: [keepId],
        },
      );
      set({ mergeOpen: false });
    },

    undoOp: (index) => {
      const { ops } = get();
      if (index < 0 || index >= ops.length) return;
      const removed = ops[index]!;
      const nextOps = ops.filter((_, i) => i !== index);
      const redoStack = index === ops.length - 1 ? [...get().redoStack, removed] : [];
      applyOpLog(nextOps, redoStack, { notice: 'Edit undone.' });
    },

    undoMerge: (index) => get().undoOp(index),

    redo: () => {
      const { ops, redoStack } = get();
      if (redoStack.length === 0) return;
      const op = redoStack[redoStack.length - 1]!;
      applyOpLog([...ops, op], redoStack.slice(0, -1), { notice: 'Edit redone.' });
    },

    addPerson: (input) => {
      const { model, ops } = get();
      if (!model) return null;
      const personId = nextId(model.persons.keys(), 'U');
      const op: EditOp = {
        kind: 'addPerson',
        personId,
        nameRaws: input.nameRaws,
        sex: input.sex,
        at: new Date().toISOString(),
        ...(input.notes && input.notes.length > 0 ? { notes: input.notes } : {}),
      };
      applyOpLog([...ops, op], [], {
        addedIds: [personId],
        focusId: personId,
        notice: 'Person added (user-supplied).',
      });
      return personId;
    },

    editPerson: (personId, input) => {
      const { ops } = get();
      const op: EditOp = {
        kind: 'editPerson',
        personId,
        nameRaws: input.nameRaws,
        sex: input.sex,
        at: new Date().toISOString(),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
      };
      applyOpLog([...ops, op], [], { focusId: personId, notice: 'Person updated.' });
    },

    addEvent: (input) => {
      const { model, ops } = get();
      if (!model) return null;
      const eventId = nextId(model.events.keys(), 'EVU');
      const op: EditOp = {
        kind: 'addEvent',
        eventId,
        eventType: input.eventType,
        participantIds: input.participantIds,
        at: new Date().toISOString(),
        ...(input.dateRaw ? { dateRaw: input.dateRaw } : {}),
        ...(input.placeRaw ? { placeRaw: input.placeRaw } : {}),
        ...(input.description ? { description: input.description } : {}),
        ...(input.familyId ? { familyId: input.familyId } : {}),
      };
      const focus = input.participantIds[0];
      applyOpLog([...ops, op], [], {
        ...(focus ? { focusId: focus } : {}),
        notice: 'Event added.',
      });
      return eventId;
    },

    editEvent: (eventId, patch) => {
      const { ops } = get();
      const op: EditOp = {
        kind: 'editEvent',
        eventId,
        at: new Date().toISOString(),
        ...patch,
      };
      applyOpLog([...ops, op], [], { notice: 'Event updated.' });
    },

    linkRelationship: (relation, ids, familyId) => {
      const { model, graph, ops } = get();
      if (!model) return;

      // Enforced here rather than only in the modal, so every caller - including
      // the create-and-attach flow - is covered.
      if (graph) {
        const issues =
          relation === 'parent-child'
            ? ids.parentId && ids.childId
              ? checkParentChildLink(model, graph, ids.parentId, ids.childId)
              : []
            : ids.spouseAId && ids.spouseBId
              ? checkSpouseLink(model, graph, ids.spouseAId, ids.spouseBId)
              : [];
        const blocking = issues.find((i) => i.severity === 'block');
        if (blocking) {
          set({ notice: blocking.message });
          return;
        }
      }

      const targetFamily = familyId ?? nextId(model.families.keys(), 'FU');
      const op: EditOp = {
        kind: 'linkRelationship',
        relation,
        familyId: targetFamily,
        at: new Date().toISOString(),
        ...ids,
      };
      if (applyOp(model, op) === model) {
        set({
          notice:
            'Link refused. Check for an ancestry cycle or a family with more than two parents.',
        });
        return;
      }
      const focus = ids.childId ?? ids.parentId ?? ids.spouseAId;
      applyOpLog([...ops, op], [], {
        ...(focus ? { focusId: focus } : {}),
        notice: 'Relationship linked.',
      });
    },

    unlinkRelationship: (familyId, relation, ids) => {
      const { ops } = get();
      const op: EditOp = {
        kind: 'unlinkRelationship',
        relation,
        familyId,
        at: new Date().toISOString(),
        ...ids,
      };
      applyOpLog([...ops, op], [], { notice: 'Relationship unlinked.' });
    },

    setOrientation: (orientation) => {
      set((s) => ({ settings: { ...s.settings, orientation } }));
      persist(get);
    },

    // ---- session lifecycle ----

    setSessionStore: (store) => set({ session: store }),

    flushSaves: async () => {
      await scheduler?.flush();
    },

    importGedcom: async (bytes, fileName) => {
      // Flush whatever project is currently open before we start reassigning
      // state out from under it. The scheduler snapshots at *run* time, so an
      // outgoing project's pending debounce would otherwise silently get
      // repointed at the incoming one by the `persist(get)` below (which just
      // reschedules the same timer) - discarding, not deferring, any edit
      // made in the last 300ms/1s.
      await get().flushSaves();

      const hash = await sha256Hex(bytes);
      const { session, workspace } = get();

      // 1. Same bytes already imported? Reopen, keeping every edit.
      const records = session ? await session.listProjects() : [];
      const sessionHit = records.find((r) => r.sourceHash === hash);
      if (sessionHit) {
        await get().openProjectByName(sessionHit.name, hash);
        // openProjectByName has a real failure path (bad/missing project);
        // only claim success if the open actually landed - otherwise leave
        // its own failure notice in place rather than paving over it.
        if (get().projectName === sessionHit.name && get().sourceHash === hash) {
          set({ notice: `Reopened "${sessionHit.name}".` });
        }
        return;
      }
      if (workspace) {
        const summaries = await workspace.listProjectSummaries();
        const folderHit = summaries.find((p) => p.sourceHash === hash);
        if (folderHit) {
          await get().openProjectByName(folderHit.name, hash);
          if (get().projectName === folderHit.name && get().sourceHash === hash) {
            set({ notice: `Reopened "${folderHit.name}".` });
          }
          return;
        }
      }

      // 2. New content: create a project named from the file. Seed `taken`
      // with the project currently open (it may not appear in `records` or a
      // folder listing yet - nothing has autosaved it there) and a *fresh*
      // folder name listing rather than the cached `projects`, which can lag
      // a folder create still sitting behind its own debounce. Without both,
      // two different files that happen to share a name can be assigned the
      // same project name, and the second autosave silently overwrites the
      // first project's op-log and source hash while its GEDCOM stays on disk.
      const currentName = get().projectName;
      const folderNames = workspace ? await workspace.reservedNames() : get().projects;
      const taken = [
        ...records.map((r) => r.name),
        ...folderNames,
        ...(currentName ? [currentName] : []),
      ];
      const name = uniqueProjectName(sanitizeProjectName(fileName), taken);
      const now = new Date().toISOString();

      get().loadModel(parseGedcom(bytes), fileName, bytes);

      // A file that parses to no individuals is not a tree: a .txt, a PDF
      // renamed, a truncated GEDCOM. loadModel has already said so and cleared
      // the project - so stop here rather than overwrite its notice with
      // `Created project "..."`, persist a junk record, and repoint
      // lastProject at it, which would make the next boot restore the junk
      // instead of the user's real tree.
      if (get().model?.persons.size === 0) return;

      set({
        projectName: name,
        sourceHash: hash,
        projectCreatedAt: now,
        notice: `Created project "${name}".`,
      });
      // A brand-new record: nothing stored to compare against, and any
      // conflict latched before this import no longer applies - not even one
      // latched on this same name, which happens when the contested project is
      // deleted and a new file takes the freed name.
      scheduler?.noteOpened(name, null, projectRevision(get()));

      if (session) void requestPersistentStorage();
      persist(get);
      await get().refreshProjects();
    },

    /**
     * Cold start. Two independent halves: the project restores from the session
     * store with no permission and no user gesture, and the folder rebinds
     * opportunistically. A restored project renders whether or not the folder
     * comes back, so the folder half runs second and is wrapped - nothing it
     * does (or fails to do) may undo or abort the restore above it.
     */
    restoreSession: async () => {
      const { session } = get();
      if (session) {
        const lastName = await session.getLastProject();
        const record = lastName ? await session.getProject(lastName) : null;
        const source = record ? await session.getSource(record.sourceHash) : null;

        if (record && source && (await sha256Hex(source)) === record.sourceHash) {
          const baseModel = parseGedcom(source);
          const model = applyOps(baseModel, record.ops);
          const graph = buildGraph(model);
          set({
            ...emptyInternal,
            baseModel,
            ops: record.ops,
            redoStack: [],
            model,
            graph,
            fileName: record.sourceFileName,
            sourceBytes: source,
            sourceHash: record.sourceHash,
            projectName: record.name,
            projectCreatedAt: record.createdAt,
            checklists: record.checklists,
            settings: record.settings,
            warnings: model.warnings,
            focalPersonId: null,
            view: null,
            collapsePoints: [],
            detailPersonId: null,
            selectedIds: [],
            highlight: null,
            focalPickerOpen: false,
            mergeOpen: false,
            notice: null,
            mapAncestorId: null,
            saveState: { status: 'saved', lastSavedAt: record.updatedAt },
          });
          // This record is what our next save is based on. Telling the
          // scheduler makes the first write after a cold start compare against
          // it, so a second tab that has since written this project is noticed
          // instead of being overwritten.
          scheduler?.noteOpened(record.name, record.updatedAt, projectRevision(record));
          const focal = record.focalPersonId;
          if (focal && model.persons.has(focal)) get().setFocal(focal);
          else if (model.persons.size > 0) set({ focalPickerOpen: true });
        } else if (record) {
          // Pointer survived but the bytes did not - clear it so the next boot
          // starts clean instead of hitting this every time.
          await session.setLastProject(null);
          set({
            notice: `Project "${record.name}" could not be restored — its source is missing or does not match.`,
          });
        } else if (lastName) {
          // Pointer to a record that is no longer there at all. Nothing worth
          // telling the user (the project is simply gone), but the dangling
          // pointer must not survive to the next boot.
          await session.setLastProject(null);
        }
        // The project list has to be populated here, not by the folder half:
        // with no folder ever connected, restoreWorkspace returns at its
        // 'none' branch and backfillFolder is skipped, so nothing else would
        // ever list the browser-only projects this union exists for.
        await get().refreshProjects();
      }

      try {
        await get().restoreWorkspace();
        if (get().workspace) await get().backfillFolder();
      } catch {
        // The folder is opportunistic. A throw here (revoked handle, unplugged
        // drive) is a folder status change, never a failed restore.
        set({ folderStatus: 'error' });
      }
    },

    // ---- workspace / projects / vault ----

    connectWorkspace: async () => {
      const handle = await pickDirectory();
      if (!handle) return;
      if (!(await requestPermissionInteractive(handle))) {
        set({ notice: 'Permission to the workspace folder was denied.' });
        return;
      }
      await saveHandle(handle);
      const ws = new Workspace(dirFromHandle(handle));
      set({
        workspace: ws,
        workspaceName: (handle as { name?: string }).name ?? 'workspace',
        folderStatus: 'connected',
        notice: 'Workspace connected.',
      });
      await get().refreshProjects();
      await get().refreshVault();
    },

    restoreWorkspace: async () => {
      const handle = await loadHandle();
      if (!handle) {
        set({ folderStatus: 'none' });
        return;
      }
      if (!(await hasPermission(handle))) {
        // The grant lapsed. Surface a Reconnect control rather than failing mute;
        // re-granting needs a user gesture we do not have here.
        set({ folderStatus: 'needs-permission' });
        return;
      }
      const ws = new Workspace(dirFromHandle(handle));
      set({
        workspace: ws,
        workspaceName: (handle as { name?: string }).name ?? 'workspace',
        folderStatus: 'connected',
      });
      await get().refreshProjects();
      await get().refreshVault();
    },

    /** Re-grant permission to the remembered folder. Must be called from a click. */
    reconnectWorkspace: async () => {
      const handle = await loadHandle();
      if (!handle) {
        await get().connectWorkspace();
        return;
      }
      if (!(await requestPermissionInteractive(handle))) {
        set({
          folderStatus: 'needs-permission',
          notice: 'Folder permission was denied.',
        });
        return;
      }
      const ws = new Workspace(dirFromHandle(handle));
      set({
        workspace: ws,
        workspaceName: (handle as { name?: string }).name ?? 'workspace',
        folderStatus: 'connected',
        notice: 'Workspace reconnected.',
      });
      await get().refreshProjects();
      await get().refreshVault();
      await get().backfillFolder();
    },

    /**
     * Mirror any project that exists only in the browser to the bound folder.
     * Runs after a folder is connected or rebound: the session store is the
     * authoritative copy, so the folder is brought up to it, never the reverse.
     * A project already on disk is left completely alone - the folder copy may
     * be the newer one, and this is a backfill, not a sync.
     */
    backfillFolder: async () => {
      const { workspace, session } = get();
      if (!workspace || !session) return;
      try {
        const onDisk = new Set(
          (await workspace.reservedNames()).map((name) => name.toLowerCase()),
        );
        let status: FolderStatus = 'connected';
        for (const record of await session.listProjects()) {
          if (onDisk.has(record.name.toLowerCase())) {
            if (record.name === get().projectName) {
              const disk = await workspace.openProject(record.name);
              if (!disk || disk.hash !== record.sourceHash) status = 'name-conflict';
              else if (projectRevision(disk.project) !== projectRevision(record))
                status = 'revision-conflict';
            }
            continue;
          }
          const source = await session.getSource(record.sourceHash);
          if (!source) continue;
          if ((await sha256Hex(source)) !== record.sourceHash)
            throw new Error('Invalid source.');
          const result = await workspace.mirrorProject(
            toProjectFile(record),
            source,
            projectRevision(record),
          );
          if (result !== 'connected') {
            set({ folderStatus: result });
            return;
          }
          scheduler?.noteMirrored(record.name, projectRevision(record));
          onDisk.add(record.name.toLowerCase());
        }
        set({ folderStatus: status });
        await get().refreshProjects();
      } catch {
        set({ folderStatus: 'error' });
      }
    },

    disconnectWorkspace: async () => {
      await clearHandle();
      // Disconnecting stops the folder *mirror*, not the browser copy: the
      // open project (and its autosave to the session store) must keep
      // running, or every edit made after this point is silently lost.
      set({
        workspace: null,
        workspaceName: null,
        folderStatus: 'none',
        vaultDocs: [],
      });
      // Projects also live in the browser now; re-derive the list from the
      // session store rather than assuming disconnecting the folder empties it.
      await get().refreshProjects();
    },

    refreshProjects: async () => {
      const { workspace, session } = get();
      const names = new Map<string, string>();
      const hashes = new Map<string, string>();
      // Union of both backends: a project can exist only in the browser (no
      // folder ever connected) or only on disk (written by another machine).
      // Guarded separately on purpose - a broken folder must not hide the
      // browser's own projects, which are the authoritative copy.
      try {
        if (workspace)
          for (const p of await workspace.listProjectSummaries()) {
            names.set(p.name, 'folder');
            hashes.set(p.name, p.sourceHash);
          }
      } catch {
        /* ignore - a partial list is better than none */
      }
      try {
        if (session)
          for (const r of await session.listProjects()) {
            names.set(r.name, names.has(r.name) ? 'browser and folder' : 'browser');
            hashes.set(r.name, r.sourceHash);
          }
      } catch {
        /* ignore - a partial list is better than none */
      }
      set({
        projects: [...names.keys()].sort((a, b) => a.localeCompare(b)),
        projectLocations: names,
        projectHashes: hashes,
      });
    },

    refreshVault: async () => {
      const { workspace } = get();
      if (!workspace) return;
      try {
        const docs = await workspace.listDocuments();
        if (workspace === get().workspace) set({ vaultDocs: docs });
      } catch {
        if (workspace === get().workspace)
          set({
            vaultDocs: [],
            notice: 'Vault verification failed. Check the folder and vault index.',
          });
      }
    },

    openProjectByName: async (name, expectedHash) => {
      await get().flushSaves(); // don't lose pending edits on the outgoing project
      const { workspace, session } = get();

      // Prefer the browser copy: it is authoritative and needs no permission,
      // so a reopen works with no folder connected at all.
      const record = session ? await session.getProject(name) : null;
      const cached =
        record && session ? await session.getSource(record.sourceHash) : null;

      let gedcomBytes: Uint8Array;
      let ops: EditOp[];
      let checklists: SarChecklistState[];
      let settings: ProjectSettings;
      let sourceHash: string;
      let sourceFileName: string;
      let createdAt: string;
      let focalPersonId: string | null;

      const useFolder = !!(
        record &&
        expectedHash &&
        record.sourceHash !== expectedHash
      );
      if (record && cached && !useFolder) {
        if ((await sha256Hex(cached)) !== record.sourceHash) {
          set({
            notice: 'The stored GEDCOM does not match its source hash. Open refused.',
          });
          return;
        }
        gedcomBytes = cached;
        ({ ops, checklists, settings, sourceHash, sourceFileName, focalPersonId } =
          record);
        createdAt = record.createdAt;
      } else {
        // Every exit from here sets a notice: a reopen that cannot proceed must
        // never look like nothing happened.
        if (!workspace) {
          set({ notice: `Could not open project "${name}".` });
          return;
        }
        const opened = await workspace.openProject(name).catch(() => null);
        if (
          !opened ||
          (expectedHash && opened.hash !== expectedHash) ||
          (record && !useFolder)
        ) {
          set({ notice: `Could not open project "${name}".` });
          return;
        }
        gedcomBytes = opened.gedcomBytes;
        ops = opened.project.ops;
        checklists = opened.project.checklists;
        settings = opened.project.settings;
        sourceFileName = opened.project.sourceFileName;
        focalPersonId = opened.project.focalPersonId;
        // ProjectFile has no createdAt; its updatedAt is the best available
        // lower bound and only ever seeds a record that has none yet.
        createdAt = opened.project.updatedAt;
        sourceHash = opened.hash;
        if (useFolder) {
          // Keep both trees. Never cache a folder import over a different browser record.
          name = uniqueProjectName(name, [
            ...(await workspace.reservedNames()),
            ...(await session!.listProjects()).map((r) => r.name),
          ]);
        }
      }

      const baseModel = parseGedcom(gedcomBytes);
      const model = applyOps(baseModel, ops);
      const graph = buildGraph(model);
      set({
        ...emptyInternal,
        baseModel,
        ops,
        redoStack: [],
        model,
        graph,
        fileName: sourceFileName,
        sourceBytes: gedcomBytes,
        sourceHash,
        projectName: name,
        projectCreatedAt: createdAt,
        checklists,
        settings,
        saveState: { status: 'idle', lastSavedAt: null },
        warnings: model.warnings,
        focalPersonId: null,
        view: null,
        collapsePoints: [],
        detailPersonId: null,
        selectedIds: [],
        highlight: null,
        focalPickerOpen: false,
        mergeOpen: false,
        notice: `Opened project "${name}".`,
        mapAncestorId: null,
      });
      // Base the next save on the record we just read (null when there is no
      // stored record yet - a folder-only project). Also retires any latched
      // conflict, so both switching projects and re-opening the contested one
      // resume saving instead of going quietly dead: we are now working from
      // the record we just re-read, and the claim above is staked on it.
      scheduler?.noteOpened(
        name,
        useFolder ? null : (record?.updatedAt ?? null),
        projectRevision({ ops, checklists, settings, focalPersonId }),
      );

      if (focalPersonId && model.persons.has(focalPersonId))
        get().setFocal(focalPersonId);
      else if (model.persons.size > 0) set({ focalPickerOpen: true });

      // Cache a folder-only project into the session store so the next cold
      // start restores it without the folder being present. Reached on both
      // paths: harmless re-save for one that was already there.
      persist(get);
      if (useFolder) {
        await get().flushSaves();
        await get().refreshProjects();
        set({
          notice: `Opened the folder tree as "${name}" to preserve the different browser copy.`,
        });
      }
      await get().refreshVault();
    },

    renameCurrentProject: async (requested) => {
      const { projectName } = get();
      if (!projectName) return;

      // These become Windows directory names, which is the whole reason
      // sanitizeProjectName exists - but only importGedcom was calling it.
      // "Wills/Deeds" made the folder rename throw (swallowed), the session
      // rename succeed, and the app adopt a name every later folder write
      // would throw on: a permanent "Can't write to the workspace folder"
      // banner with a Reconnect button that could never fix it.
      const name = sanitizeProjectName(requested);

      if (name === projectName) {
        // Asking for the name it already has is not an error, and must not be
        // allowed to reach the renames below, where "rename onto yourself"
        // means copy-then-delete-the-original.
        set({ notice: `"${projectName}" already has that name.` });
        return;
      }
      if (name.toLowerCase() === projectName.toLowerCase()) {
        // A letters-only case change. On Windows (and on the File System
        // Access API over it) the target directory *is* the source directory,
        // so renameProject would copy the project onto itself and then delete
        // it. Refuse loudly rather than destroy a tree to restyle its name.
        set({
          notice: `"${projectName}" already has that name — folder names ignore capitalisation, so nothing was changed.`,
        });
        return;
      }

      // Settle any pending save under the OLD name and disarm both timers
      // first. A debounce firing partway through the renames below would write
      // the old record straight back, leaving a duplicate the rename just moved.
      await get().flushSaves();
      const { workspace, session, sourceHash } = get();

      // Check both destinations before attempting either rename.
      let folderNames: string[];
      try {
        folderNames = workspace ? await workspace.reservedNames() : [];
      } catch {
        // A folder we cannot list is a folder we cannot check for collisions.
        // Refuse the whole rename rather than do half of it.
        set({
          notice: `Could not rename "${projectName}" — the workspace folder could not be read.`,
        });
        return;
      }
      const sessionNames = session
        ? (await session.listProjects()).map((r) => r.name)
        : [];
      // Case-insensitively, because these are Windows directory names. Our own
      // name cannot be in the way here: both spellings of "same name" returned
      // above.
      const target = name.toLowerCase();
      if ([...folderNames, ...sessionNames].some((n) => n.toLowerCase() === target)) {
        set({
          notice: `A project named "${name}" already exists. Renaming onto it would replace it, so nothing was changed.`,
        });
        return;
      }

      // Only rename a folder project that is provably ours. `name-conflict` is
      // set precisely when the folder project sharing our name is a *different*
      // tree; renaming then would move the user's untouched on-disk tree
      // somewhere they never asked for, leave it unreachable through the app
      // (the session copy wins in openProjectByName), and set it up to be
      // destroyed by a later Delete on what looks like a duplicate.
      let folderCmp,
        wsOk = false,
        sessionOk = false;
      const revision = projectRevision(get());
      try {
        if (get().saveState.blockedReason === 'conflict')
          throw new Error('Stale browser record.');
        const record = await session?.getProject(projectName);
        if (
          record &&
          (record.sourceHash !== sourceHash || projectRevision(record) !== revision)
        )
          throw new Error('Browser project changed.');
        folderCmp = workspace
          ? await workspace.compareSource(projectName, sourceHash ?? '')
          : 'absent';
        if (folderCmp === 'match' && workspace) {
          const disk = await workspace.openProject(projectName);
          if (!disk || projectRevision(disk.project) !== revision)
            folderCmp = 'differs';
          else
            wsOk = !!(await workspace.renameProject(
              projectName,
              name,
              sourceHash!,
              revision,
            ));
        }
        sessionOk = !!(
          session &&
          record &&
          (await session.renameProject(projectName, name, record))
        );
        if (record && !sessionOk) throw new Error('Browser rename failed.');
        if (sessionOk || wsOk)
          scheduler?.noteOpened(name, record?.updatedAt ?? null, revision);
      } catch {
        set({
          notice: `Could not rename "${projectName}". Verify the project files before retrying.`,
          folderStatus: 'error',
        });
        return;
      }
      // Both backends refused (or there were none). Bail rather than adopt the
      // new name: persist() would then write a fresh record under it and leave
      // the surviving original beside it as a duplicate.
      if (!wsOk && !sessionOk) {
        set({ notice: `Could not rename "${projectName}".` });
        return;
      }
      // Say what actually happened. Renaming to a name the user did not type
      // (because it had to be made legal) is not a silent success, and neither
      // is leaving a folder project of the same name standing.
      const adjusted =
        name !== requested.trim() ? ` (adjusted from "${requested.trim()}")` : '';
      // Only when there really is a foreign project standing under the old
      // name - 'absent' means the folder simply had nothing there yet.
      const leftAlone =
        folderCmp === 'differs' || folderCmp === 'unknown'
          ? ` A different project is stored as "${projectName}" in the workspace folder; it was left exactly as it was.`
          : '';
      set({
        projectName: name,
        notice: `Renamed to "${name}"${adjusted}.${leftAlone}`,
      });
      persist(get);
      await get().refreshProjects();
    },

    deleteProjectByName: async (name) => {
      const listed = get().projectLocations.get(name);
      const listedHash = get().projectHashes.get(name);
      await get().flushSaves();
      const { workspace, session, projectName, sourceHash, saveState } = get();
      try {
        const record = await session?.getProject(name);
        const browserSource = record
          ? await session!.getSource(record.sourceHash)
          : null;
        const reserved =
          workspace &&
          (await workspace.reservedNames()).some(
            (n) => n.toLowerCase() === name.toLowerCase(),
          );
        const disk = reserved ? await workspace!.openProject(name) : null;
        const hash = record?.sourceHash ?? disk?.hash;
        const revision = record
          ? projectRevision(record)
          : disk && projectRevision(disk.project);
        const location = record
          ? reserved
            ? 'browser and folder'
            : 'browser'
          : 'folder';
        if (
          !hash ||
          !revision ||
          (listed && listed !== location) ||
          (listedHash && listedHash !== hash) ||
          (reserved && !disk) ||
          (disk &&
            (disk.hash !== hash || projectRevision(disk.project) !== revision)) ||
          (record && (!browserSource || (await sha256Hex(browserSource)) !== hash)) ||
          (projectName === name &&
            (saveState.blockedReason === 'conflict' ||
              sourceHash !== hash ||
              projectRevision(get()) !== revision))
        ) {
          set({
            notice:
              'Delete refused. The copies are different, missing or in conflict. Check both locations.',
          });
          await get().refreshProjects();
          return;
        }
        if (disk) await workspace!.deleteProject(name, hash, revision);
        if (record && session) {
          await session.deleteProject(name, record);
          if (await session.getProject(name)) throw new Error('Browser delete failed.');
        }
        if (projectName === name) {
          set({
            projectName: null,
            sourceHash: null,
            projectCreatedAt: null,
            saveState: { status: 'idle', lastSavedAt: null },
          });
        }
        set({ notice: `Deleted "${name}" from ${location}.` });
      } catch {
        set({
          notice:
            'Could not delete the project. Check for other files, changed copies or a folder error.',
        });
      }
      await get().refreshProjects();
    },

    addVaultDocument: async (file) => {
      const { workspace } = get();
      if (!workspace) {
        set({ notice: 'Connect a workspace folder to use the vault.' });
        return null;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      let result;
      try {
        result = await workspace.addDocument(bytes, file.name, file.type);
      } catch {
        set({
          notice: 'Could not save the document. Check the vault index and folder.',
        });
        return null;
      }
      if (!result) {
        set({ notice: 'Unsupported file type — vault accepts PDF, JPG, and PNG.' });
        return null;
      }
      await get().refreshVault();
      set({
        notice: result.deduped
          ? 'That document is already in your vault — linked, not duplicated.'
          : `Added "${file.name}" to the vault.`,
      });
      return { deduped: result.deduped, name: result.doc.originalName };
    },

    // ---- SAR checklists ----

    createChecklist: (patriotId) => {
      const id = `chk-${Date.now().toString(36)}`;
      const checklist: SarChecklistState = {
        id,
        societyId: 'sar',
        patriotId,
        proofs: [],
        createdAt: new Date().toISOString(),
      };
      set((s) => ({
        checklists: [...s.checklists, checklist],
        notice: 'Checklist created.',
      }));
      persist(get);
      return id;
    },

    deleteChecklist: (id) => {
      set((s) => ({ checklists: s.checklists.filter((c) => c.id !== id) }));
      persist(get);
    },

    addChecklistProof: (id, proof) => {
      set((s) => ({
        checklists: s.checklists.map((c) =>
          c.id === id ? { ...c, proofs: [...c.proofs, proof] } : c,
        ),
      }));
      persist(get);
    },

    removeChecklistProof: (id, index) => {
      set((s) => ({
        checklists: s.checklists.map((c) =>
          c.id === id ? { ...c, proofs: c.proofs.filter((_, i) => i !== index) } : c,
        ),
      }));
      persist(get);
    },

    linkDocumentToChecklist: (id, linkKey, docId) => {
      get().addChecklistProof(id, { kind: 'document', linkKey, docId });
      const { workspace } = get();
      if (workspace) {
        const ref = `sar:${id}:${linkKey}`;
        const doc = get().vaultDocs.find((d) => d.docId === docId);
        const links = [...(doc?.citationLinks ?? []), ref];
        void workspace
          .setDocumentLinks(docId, links)
          .then(() => get().refreshVault())
          .catch(() =>
            set({
              notice: 'The vault link could not be saved. Check the vault index.',
            }),
          );
      }
    },
  };
});

// The scheduler pulls live state through `useStore.getState()`, so it is wired
// after the store exists. Snapshot-on-run (not on-schedule) is what lets a burst
// of edits collapse into one write of the final state.
scheduler = new SaveScheduler({
  snapshot: () => snapshotOf(useStore.getState()),
  session: () => useStore.getState().session,
  workspace: () => useStore.getState().workspace,
  onSaveState: (status, at, blockedReason) =>
    useStore.setState((s) => ({
      saveState: {
        status,
        lastSavedAt: at ?? s.saveState.lastSavedAt,
        // Always reassigned, never merged: a save that succeeds must clear the
        // last reason it failed, or the banner outlives the problem.
        blockedReason,
      },
    })),
  onFolderState: (status) => useStore.setState({ folderStatus: status }),
  onConflict: (name) =>
    useStore.setState({
      notice: `"${name}" is open in another tab. Editing is no longer being saved here - close this tab or reload to continue.`,
    }),
});
