import type { FsDir } from './fsa.js';
import { sha256Hex } from './hash.js';
import {
  newProject,
  parseProject,
  projectRevision,
  serializeProject,
  type ProjectFile,
} from './project.js';
import {
  classifyUpload,
  emptyVaultIndex,
  findByHash,
  parseVaultIndex,
  serializeVaultIndex,
  type VaultDoc,
  type VaultIndex,
} from './vault.js';

// The workspace root: a real local folder bound via the File System Access API.
// Disk layout (handoff §2):
//
//   <root>/
//     projects/<name>/{ source.ged, project.json }
//     vault/{ documents/<hash>.<ext>, vault-index.json }
//
// Projects are folders; the vault is global so a document deduped by content
// hash can back checklists across projects. Writes go temp-then-promote so a
// crash mid-write cannot corrupt project.json.

const PROJECTS = 'projects';
const VAULT = 'vault';
const DOCUMENTS = 'documents';
const VAULT_INDEX = 'vault-index.json';
const PROJECT_JSON = 'project.json';
const PROJECT_TMP = 'project.json.tmp';
const SOURCE_GED = 'source.ged';

export interface AddDocumentResult {
  doc: VaultDoc;
  /** True when an identical file was already in the vault (linked, not copied). */
  deduped: boolean;
}

/** Match verifies source bytes only. Edits must be checked independently.
 * Unknown means the directory exists but the project could not be verified. */
export type SourceComparison = 'absent' | 'match' | 'differs' | 'unknown';

export class Workspace {
  constructor(public readonly root: FsDir) {}

  // ---- Projects --------------------------------------------------------

  private async projectsDir(create: boolean): Promise<FsDir | null> {
    return this.root.getDir(PROJECTS, create);
  }

  /** Every entry reserves its name, even if it isn't one of our projects. */
  async reservedNames(): Promise<string[]> {
    const dir = await this.projectsDir(false);
    return dir ? (await dir.listEntries()).map((e) => e.name) : [];
  }

  async listProjects(): Promise<string[]> {
    return (await this.listProjectSummaries()).map((p) => p.name);
  }

  async hasProject(name: string): Promise<boolean> {
    return (await this.listProjects()).includes(name);
  }

  /**
   * Read one project folder's project.json, falling back to the temp file
   * whenever the main file is absent *or unreadable*. Both halves matter:
   * writeProjectFile truncates project.json on open, so a drive that drops out
   * mid-write leaves a 0-byte project.json sitting beside a complete
   * project.json.tmp. Treating that as "no project here" would let a caller
   * conclude the folder is unclaimed and write over a real project.
   *
   * Single source of truth for both openProject() and readSummary() so the two
   * can never drift apart on which files they are willing to recover from.
   */
  private async readProjectFile(dir: FsDir): Promise<ProjectFile | null> {
    const main = await dir.getFile(PROJECT_JSON, false);
    let project = main ? parseProject(await main.readText()) : null;
    if (!project) {
      const tmp = await dir.getFile(PROJECT_TMP, false);
      if (tmp) project = parseProject(await tmp.readText());
    }
    return project;
  }

  /**
   * Name + content hash for one project. Only legacy folders require a source read. Null when the folder or
   * its project.json is absent or unreadable (after the temp-file fallback).
   */
  private async readSummary(
    parent: FsDir,
    name: string,
  ): Promise<{ name: string; sourceHash: string } | null> {
    const dir = await parent.getDir(name, false);
    const project = dir ? await this.readProjectFile(dir) : null;
    if (!project || project.name !== name) return null;
    // Establish identity at listing time for older, unhashed folders too.
    if (project.sourceHash) return { name, sourceHash: project.sourceHash };
    const source = await dir?.getFile(SOURCE_GED, false);
    return source ? { name, sourceHash: await sha256Hex(await source.read()) } : null;
  }

  /** Never let a declared hash vouch for bytes we have not checked. */
  async compareSource(name: string, sourceHash: string): Promise<SourceComparison> {
    if (!(await (await this.projectsDir(false))?.getDir(name, false))) return 'absent';
    const opened = await this.openProject(name);
    if (!opened) return 'unknown';
    return opened.hash === sourceHash ? 'match' : 'differs';
  }

  /**
   * Summary for a single named project. Lets a caller that already knows the
   * name check what is on disk without paying for a full listing.
   */
  async projectSummary(
    name: string,
  ): Promise<{ name: string; sourceHash: string } | null> {
    const parent = await this.projectsDir(false);
    return parent ? this.readSummary(parent, name) : null;
  }

  /**
   * Name + content hash for every project on disk. Used to match an imported
   * GEDCOM against existing folder projects without reading every source.
   * Folders without a readable project.json are skipped rather than failing
   * the whole listing.
   */
  async listProjectSummaries(): Promise<{ name: string; sourceHash: string }[]> {
    const out: { name: string; sourceHash: string }[] = [];
    const parent = await this.projectsDir(false);
    if (!parent) return out;
    for (const { name, kind } of await parent.listEntries()) {
      if (kind !== 'directory') continue;
      const summary = await this.readSummary(parent, name);
      if (summary) out.push(summary);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Verify each write before removing the recovery file. */
  private async writeProjectFile(dir: FsDir, project: ProjectFile): Promise<void> {
    const text = serializeProject({ ...project, updatedAt: new Date().toISOString() });
    const tmp = await dir.getFile(PROJECT_TMP, true);
    if (!tmp) throw new Error('Cannot create recovery file.');
    await tmp.write(text);
    if ((await tmp.readText()) !== text) throw new Error('Recovery file write failed.');
    const final = await dir.getFile(PROJECT_JSON, true);
    if (!final) throw new Error('Cannot open project file.');
    await final.write(text);
    if ((await final.readText()) !== text)
      throw new Error('Project file verification failed.');
    await dir.removeEntry(PROJECT_TMP);
  }

  async createProject(
    name: string,
    gedcomBytes: Uint8Array,
    sourceFileName: string,
    sourceHash = '',
  ): Promise<ProjectFile> {
    const parent = await this.projectsDir(true);
    if (!parent) throw new Error('Cannot open the projects folder.');
    if (
      (await this.reservedNames()).some((n) => n.toLowerCase() === name.toLowerCase())
    )
      throw new Error('A workspace entry already uses that name.');
    const hash = await sha256Hex(gedcomBytes);
    if (sourceHash && sourceHash !== hash) throw new Error('Source hash mismatch.');
    const dir = await parent.getDir(name, true);
    if (!dir) throw new Error(`Cannot create project "${name}".`);

    const source = await dir.getFile(SOURCE_GED, true);
    if (!source) throw new Error('Cannot create GEDCOM source.');
    await source.write(gedcomBytes);
    if ((await sha256Hex(await source.read())) !== hash)
      throw new Error('GEDCOM verification failed.');

    const project = newProject(name, sourceFileName, SOURCE_GED, sourceHash);
    await this.writeProjectFile(dir, project);
    return project;
  }

  async openProject(
    name: string,
  ): Promise<{ project: ProjectFile; gedcomBytes: Uint8Array; hash: string } | null> {
    const parent = await this.projectsDir(false);
    const dir = parent ? await parent.getDir(name, false) : null;
    if (!dir) return null;

    // Prefer project.json; fall back to the temp file if a write was interrupted.
    const project = await this.readProjectFile(dir);
    if (!project || project.name !== name) return null;

    const source = await dir.getFile(project.sourceFile, false);
    if (!source) return null;
    const gedcomBytes = await source.read();
    const hash = await sha256Hex(gedcomBytes);
    if (project.sourceHash && hash !== project.sourceHash) return null;
    return { project, gedcomBytes, hash };
  }

  async saveProject(project: ProjectFile, expectedRevision?: string): Promise<void> {
    const current = await this.openProject(project.name);
    if (
      !current ||
      (project.sourceHash && current.hash !== project.sourceHash) ||
      (expectedRevision !== undefined &&
        projectRevision(current.project) !== expectedRevision)
    )
      throw new Error('The folder project changed during save.');
    const dir = await (await this.projectsDir(false))?.getDir(project.name, false);
    if (!dir) throw new Error('Cannot open the project folder to save.');
    await this.checkRecovery(dir, current);
    await this.writeProjectFile(dir, project);
  }

  /** Only replace a verified, unchanged base. A matching GEDCOM alone
   * cannot establish whether an independent edit happened on another device. */
  async mirrorProject(
    project: ProjectFile,
    bytes: Uint8Array | null,
    baseline: string,
  ): Promise<'connected' | 'name-conflict' | 'revision-conflict'> {
    const existing = await (await this.projectsDir(false))?.getDir(project.name, false);
    let prior: ProjectFile;
    if (existing) {
      const disk = await this.openProject(project.name);
      if (!disk || disk.hash !== project.sourceHash) return 'name-conflict';
      prior = disk.project;
      if (projectRevision(prior) === projectRevision(project)) return 'connected';
      if (projectRevision(prior) !== baseline) return 'revision-conflict';
    } else {
      if (!bytes) throw new Error('Missing project source.');
      prior = await this.createProject(
        project.name,
        bytes,
        project.sourceFileName,
        project.sourceHash,
      );
    }
    await this.saveProject(project, projectRevision(prior));
    return 'connected';
  }

  /** A folder can contain personal files the app never created. Refuse
   * destructive changes unless every file belongs to this exact project. */
  private async removable(
    name: string,
    expectedHash?: string,
    expectedRevision?: string,
  ) {
    const parent = await this.projectsDir(false);
    const dir = await parent?.getDir(name, false);
    const opened = await this.openProject(name);
    if (
      !parent ||
      !dir ||
      !opened ||
      (expectedHash && opened.hash !== expectedHash) ||
      (expectedRevision !== undefined &&
        expectedRevision !== projectRevision(opened.project))
    )
      throw new Error('Cannot verify the folder project.');
    const entries = await dir.listEntries();
    if (
      entries.some(
        (e) =>
          e.kind !== 'file' ||
          ![PROJECT_JSON, PROJECT_TMP, SOURCE_GED].includes(e.name),
      )
    )
      throw new Error('The folder contains other files.');
    await this.checkRecovery(dir, opened);
    return { parent, dir, entries, opened };
  }

  private async checkRecovery(
    dir: FsDir,
    opened: { project: ProjectFile; hash: string },
  ): Promise<void> {
    const tmp = await dir.getFile(PROJECT_TMP, false);
    if (tmp) {
      const recovered = parseProject(await tmp.readText());
      if (
        !recovered ||
        recovered.name !== opened.project.name ||
        (recovered.sourceHash && recovered.sourceHash !== opened.hash) ||
        projectRevision(recovered) !== projectRevision(opened.project)
      )
        throw new Error('The folder contains a different recovery copy.');
    }
  }

  async renameProject(
    oldName: string,
    newName: string,
    expectedHash?: string,
    expectedRevision?: string,
  ): Promise<ProjectFile | null> {
    const { opened } = await this.removable(oldName, expectedHash, expectedRevision);
    const created = await this.createProject(
      newName,
      opened.gedcomBytes,
      opened.project.sourceFileName,
      opened.hash,
    );
    const renamed = { ...opened.project, name: newName, sourceHash: opened.hash };
    await this.saveProject(renamed, projectRevision(created));
    const copy = await this.openProject(newName);
    if (
      !copy ||
      copy.hash !== opened.hash ||
      projectRevision(copy.project) !== projectRevision(renamed)
    )
      throw new Error('Cannot verify renamed project.');
    await this.deleteProject(oldName, opened.hash, projectRevision(opened.project));
    return renamed;
  }

  async deleteProject(
    name: string,
    expectedHash?: string,
    expectedRevision?: string,
  ): Promise<void> {
    const { parent, dir, entries } = await this.removable(
      name,
      expectedHash,
      expectedRevision,
    );
    // Never recursively remove a directory, even if another writer adds a file.
    for (const entry of entries) await dir.removeEntry(entry.name);
    await parent.removeEntry(name);
  }

  // ---- Vault (global, content-addressed) -------------------------------

  private async vaultDir(create: boolean): Promise<FsDir | null> {
    return this.root.getDir(VAULT, create);
  }

  private async documentsDir(create: boolean): Promise<FsDir | null> {
    const vault = await this.vaultDir(create);
    return vault ? vault.getDir(DOCUMENTS, create) : null;
  }

  async readVaultIndex(): Promise<VaultIndex> {
    const vault = await this.vaultDir(false);
    const file = vault ? await vault.getFile(VAULT_INDEX, false) : null;
    if (!file) return emptyVaultIndex();
    return parseVaultIndex(await file.readText());
  }

  private async writeVaultIndex(index: VaultIndex): Promise<void> {
    const vault = await this.vaultDir(true);
    const file = vault ? await vault.getFile(VAULT_INDEX, true) : null;
    if (!file) throw new Error('Cannot create the vault index.');
    const text = serializeVaultIndex(index);
    await file.write(text);
    if ((await file.readText()) !== text)
      throw new Error('Vault index verification failed.');
  }

  async listDocuments(): Promise<VaultDoc[]> {
    const dir = await this.documentsDir(false);
    if (!dir) return [];
    const verified: VaultDoc[] = [];
    for (const doc of (await this.readVaultIndex()).documents) {
      const file = await dir.getFile(doc.filename, false);
      if (file && (await sha256Hex(await file.read())) === doc.hash) verified.push(doc);
    }
    return verified;
  }

  /**
   * Add a document to the global vault. Dedup by content hash: if the same bytes
   * are already present, the existing entry is returned (deduped=true) and no
   * second copy is written. Returns null when the type is not PDF/JPG/PNG.
   */
  async addDocument(
    bytes: Uint8Array,
    originalName: string,
    mimetype: string,
  ): Promise<AddDocumentResult | null> {
    const kind = classifyUpload(mimetype, originalName);
    if (!kind) return null;

    const hash = await sha256Hex(bytes);
    const index = await this.readVaultIndex();
    const existing = findByHash(index, hash);
    if (existing) {
      const stored = await this.readDocument(existing.docId);
      if (!stored || (await sha256Hex(stored.bytes)) !== hash)
        throw new Error('Vault document unavailable.');
      return { doc: existing, deduped: true };
    }

    const filename = `${hash}.${kind.ext}`;
    const docsDir = await this.documentsDir(true);
    const file = docsDir ? await docsDir.getFile(filename, true) : null;
    if (!file) throw new Error('Cannot create the vault document.');
    await file.write(bytes);
    if ((await sha256Hex(await file.read())) !== hash)
      throw new Error('Vault document verification failed.');

    const doc: VaultDoc = {
      docId: hash,
      filename,
      originalName,
      hash,
      mimetype: kind.mime,
      size: bytes.byteLength,
      addedAt: new Date().toISOString(),
      citationLinks: [],
    };
    index.documents.push(doc);
    await this.writeVaultIndex(index);
    return { doc, deduped: false };
  }

  /** Replace a document's citation links and persist the index. */
  async setDocumentLinks(docId: string, citationLinks: string[]): Promise<void> {
    const index = await this.readVaultIndex();
    const doc = index.documents.find((d) => d.docId === docId);
    if (!doc) return;
    doc.citationLinks = [...new Set(citationLinks)];
    await this.writeVaultIndex(index);
  }

  /** Read a stored document's bytes (for preview / open). */
  async readDocument(
    docId: string,
  ): Promise<{ bytes: Uint8Array; doc: VaultDoc } | null> {
    const index = await this.readVaultIndex();
    const doc = index.documents.find((d) => d.docId === docId);
    if (!doc) return null;
    const docsDir = await this.documentsDir(false);
    const file = docsDir ? await docsDir.getFile(doc.filename, false) : null;
    if (!file) return null;
    return { bytes: await file.read(), doc };
  }
}
