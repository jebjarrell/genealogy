import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useStore } from './store.js';
import { MemSessionStore } from '../fs/memSessionStore.js';
import { Workspace } from '../fs/workspace.js';
import { MemDir } from '../fs/memfs.js';
import { sha256Hex } from '../fs/hash.js';
import tree from '../../../../packages/core/tests/fixtures/pedigree-collapse.ged?raw';
import other from '../../../../packages/core/tests/fixtures/cousins.ged?raw';

const state = useStore.getState;
const a = new TextEncoder().encode(tree),
  b = new TextEncoder().encode(other);
describe('integrity across storage boundaries', () => {
  let session: MemSessionStore, ws: Workspace, root: MemDir;
  beforeEach(async () => {
    useStore.setState(useStore.getInitialState(), true);
    session = new MemSessionStore();
    state().setSessionStore(session);
    root = new MemDir();
    ws = new Workspace(root);
    await state().importGedcom(a, 'Tree.ged');
    await state().flushSaves();
  });
  afterEach(async () => {
    await state().flushSaves();
    useStore.setState(useStore.getInitialState(), true);
  });
  const connect = () => useStore.setState({ workspace: ws, folderStatus: 'connected' });
  const folder = async (name: string) =>
    (await (await root.getDir('projects'))!.getDir(name))!;
  it('refuses to delete two unrelated copies under the same name', async () => {
    await ws.createProject('Tree', b, 'other.ged', await sha256Hex(b));
    connect();
    await state().deleteProjectByName('Tree');
    expect(await ws.hasProject('Tree')).toBe(true);
    expect(await session.getProject('Tree')).not.toBeNull();
    expect(state().projectName).toBe('Tree');
    expect(state().notice).toMatch(/conflict|different/i);
  });
  it('never reopens the wrong tree when the folder hash matches an import', async () => {
    await ws.createProject('Tree', b, 'other.ged', await sha256Hex(b));
    connect();
    await state().importGedcom(b, 'other.ged');
    await state().flushSaves();
    expect(state().sourceHash).toBe(await sha256Hex(b));
    expect((await session.getProject('Tree'))?.sourceHash).toBe(await sha256Hex(a));
    expect((await ws.openProject('Tree'))?.project.sourceHash).toBe(await sha256Hex(b));
  });
  it('rejects a mismatched GEDCOM before caching or replaying it', async () => {
    await ws.createProject('Other', b, 'other.ged', await sha256Hex(b));
    await (await (await folder('Other')).getFile('source.ged'))!.write(a);
    connect();
    await state().openProjectByName('Other');
    await state().flushSaves();
    expect(state().projectName).toBe('Tree');
    expect(await session.hasSource(await sha256Hex(b))).toBe(false);
    expect(await session.getProject('Other')).toBeNull();
  });
  it('refuses a cached project whose stored bytes no longer match', async () => {
    await session.putSource(await sha256Hex(a), b);
    useStore.setState(useStore.getInitialState(), true);
    state().setSessionStore(session);
    await state().restoreSession();
    expect(state().projectName).toBeNull();
    expect(state().notice).toMatch(/source|match/i);
  });
  it('leaves divergent edits on disk through open, autosave and delete', async () => {
    const project = await ws.createProject('Tree', a, 'Tree.ged', await sha256Hex(a));
    project.ops.push({
      kind: 'editPerson',
      personId: 'I11',
      notes: ['newer'],
      at: 't',
    });
    await ws.saveProject(project);
    connect();
    await state().openProjectByName('Tree');
    await state().flushSaves();
    expect((await ws.openProject('Tree'))?.project.ops).toEqual(project.ops);
    state().editPerson('I11', {
      nameRaws: ['Browser /Change/'],
      sex: 'male',
      notes: ['browser'],
    });
    await state().flushSaves();
    expect((await ws.openProject('Tree'))?.project.ops).toEqual(project.ops);
    expect((await session.getProject('Tree'))?.ops).toHaveLength(1);
    await state().deleteProjectByName('Tree');
    expect((await ws.openProject('Tree'))?.project.ops).toEqual(project.ops);
  });
  it('identifies an existing folder conflict as soon as it reconnects', async () => {
    const p = await ws.createProject('Tree', a, 'Tree.ged', await sha256Hex(a));
    await ws.saveProject({ ...p, focalPersonId: 'I11' });
    connect();
    await state().backfillFolder();
    expect(state().folderStatus).toBe('revision-conflict');
    await state().renameCurrentProject('Browser edition');
    await state().flushSaves();
    expect((await ws.openProject('Tree'))?.project.focalPersonId).toBe('I11');
    expect((await ws.openProject('Browser edition'))?.project.focalPersonId).toBeNull();
  });

  it('rejects another tab changing the browser revision within the same millisecond', async () => {
    const record = (await session.getProject('Tree'))!;
    await session.putProject({ ...record, focalPersonId: 'I3' });
    state().setFocal('I11');
    await state().flushSaves();
    expect(state().saveState.blockedReason).toBe('conflict');
    expect((await session.getProject('Tree'))?.focalPersonId).toBe('I3');
  });

  it('detects a folder edit after a successful mirror', async () => {
    connect();
    await state().backfillFolder();
    const p = (await ws.openProject('Tree'))!.project;
    p.checklists.push({
      id: 'abc',
      patriotId: 'I1',
      societyId: 'sar',
      proofs: [],
      createdAt: 't',
    });
    await ws.saveProject(p);
    state().setFocal('I11');
    await state().flushSaves();
    expect((await ws.openProject('Tree'))!.project.checklists).toEqual(p.checklists);
  });
  it('does not offer or recursively remove arbitrary folders or personal files', async () => {
    const projects = (await root.getDir('projects', true))!;
    await projects.getDir('Notes', true);
    await ws.createProject('Tree', a, 'Tree.ged', await sha256Hex(a));
    await (await (await folder('Tree')).getFile('misc.txt', true))!.write('keep');
    connect();
    await state().refreshProjects();
    expect(state().projects).not.toContain('Notes');
    await state().deleteProjectByName('Notes');
    await state().deleteProjectByName('Tree');
    expect(await projects.getDir('Notes')).toBeTruthy();
    expect(await projects.getDir('Tree')).toBeTruthy();
    expect(await session.getProject('Tree')).not.toBeNull();
  });
  it('keeps the old folder when the new source cannot be created', async () => {
    await ws.createProject('Tree', a, 'Tree.ged', await sha256Hex(a));
    const projects = (await root.getDir('projects'))!;
    const get = projects.getDir.bind(projects);
    vi.spyOn(projects, 'getDir').mockImplementation(async (n, create) => {
      const dir = await get(n, create);
      if (n === 'New' && create && dir)
        vi.spyOn(dir, 'getFile').mockResolvedValue(null);
      return dir;
    });
    connect();
    await state().renameCurrentProject('New');
    expect(state().projectName).toBe('Tree');
    expect(new TextDecoder().decode((await ws.openProject('Tree'))!.gedcomBytes)).toBe(
      tree,
    );
    expect(await session.getProject('Tree')).not.toBeNull();
  });
  it('surfaces a missing destination file and preserves recovery metadata', async () => {
    connect();
    await state().backfillFolder();
    const dir = await folder('Tree');
    const get = dir.getFile.bind(dir);
    vi.spyOn(dir, 'getFile').mockImplementation((n, c) =>
      n === 'project.json' && c ? Promise.resolve(null) : get(n, c),
    );
    state().setFocal('I11');
    await state().flushSaves();
    expect(state().folderStatus).toBe('error');
    expect(await get('project.json.tmp')).not.toBeNull();
  });
  it('does not overwrite a malformed vault manifest', async () => {
    const index = await (await root.getDir('vault', true))!.getFile(
      'vault-index.json',
      true,
    );
    await index!.write('{');
    await expect(ws.addDocument(a, 'test.png', 'image/png')).rejects.toThrow();
    expect(await index!.readText()).toBe('{');
  });
  it('deletes the last source only and can import the same bytes again', async () => {
    const hash = await sha256Hex(a);
    const p = (await session.getProject('Tree'))!;
    await session.putProject({ ...p, name: 'Shared' });
    await state().deleteProjectByName('Shared');
    expect(await session.hasSource(hash)).toBe(true);
    await state().deleteProjectByName('Tree');
    expect(await session.hasSource(hash)).toBe(false);
    await state().importGedcom(a, 'Again.ged');
    await state().flushSaves();
    expect(await session.hasSource(hash)).toBe(true);
    expect((await session.getProject('Again'))?.sourceHash).toBe(hash);
  });

  it('does not delete a replacement project under a previously listed name', async () => {
    await ws.createProject('Listed', a, 'a.ged');
    connect();
    await state().refreshProjects();
    await ws.deleteProject('Listed');
    await ws.createProject('Listed', b, 'b.ged', await sha256Hex(b));
    await state().deleteProjectByName('Listed');
    expect((await ws.openProject('Listed'))?.hash).toBe(await sha256Hex(b));
  });

  it('preserves a different recovery copy when autosave runs', async () => {
    connect();
    await state().backfillFolder();
    const p = (await ws.openProject('Tree'))!.project;
    const temp = await (await folder('Tree')).getFile('project.json.tmp', true);
    const backup = JSON.stringify({ ...p, focalPersonId: 'I2' });
    await temp!.write(backup);
    state().setFocal('I11');
    await state().flushSaves();
    expect(await temp!.readText()).toBe(backup);
    expect((await ws.openProject('Tree'))!.project.focalPersonId).toBeNull();
    expect(state().folderStatus).toBe('error');
  });

  it('does not count a vault entry whose file is missing or corrupted', async () => {
    const uploaded = (await ws.addDocument(a, 'doc.pdf', 'application/pdf'))!;
    const docs = (await (await root.getDir('vault'))!.getDir('documents'))!;
    await (await docs.getFile(uploaded.doc.filename))!.write(b);
    expect(await ws.listDocuments()).toEqual([]);
    await docs.removeEntry(uploaded.doc.filename);
    expect(await ws.listDocuments()).toEqual([]);
  });

  it('refuses to record an ancestor merge that introduces a cycle', () => {
    state().mergePeople('I11', 'I3');
    expect(state().ops).toHaveLength(0);
    expect(state().notice).toMatch(/ancestor|cycle/i);
  });
});
