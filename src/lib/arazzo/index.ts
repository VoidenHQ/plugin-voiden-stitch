/** Reads and writes the files for Arazzo import and export. The conversion itself has no access to the app. */
import { parse, stringify } from 'yaml';
import type { StitchConfig } from '../types';
import { loadStitchDocs } from '../stitchEngine';
import { exportArazzo } from './exportArazzo';
import { importArazzo, isArazzo, readableSource, slug, type Note, type Source } from './importArazzo';

const electron = () => (window as any).electron;
const forward = (path: string) => path.replace(/\\/g, '/');
const folderOf = (path: string) => path.slice(0, path.lastIndexOf('/'));

async function activeProject(): Promise<string> {
  const project = (await electron()?.state?.getProjects?.())?.activeProject;
  if (!project) throw new Error('Open a project folder first.');
  return forward(project).replace(/\/+$/, '');
}

function read(text: string): any {
  try {
    return parse(text);
  } catch (error: any) {
    throw new Error(`it isn't valid YAML or JSON (${String(error?.message ?? error).split('\n')[0]})`);
  }
}

/** Cheap check on the start of a file, to decide whether to offer the import. */
export const looksLikeArazzo = (text: string) => /^\s*(?:\{\s*)?["']?arazzo["']?\s*:\s*["']?1\./m.test(text.slice(0, 65536));

const isUrl = (text: string) => /^https?:\/\//i.test(text);

async function loadSource(source: any, documentPath: string, self: unknown): Promise<Source> {
  const out: Source = { name: String(source?.name ?? ''), type: source?.type, url: String(source?.url ?? '') };
  if (out.type === 'asyncapi' || out.type === 'arazzo' || !out.url) return out;
  try {
    let text: string | null = null;
    if (!isUrl(out.url)) {
      const relative = out.url.replace(/#.*$/, '');
      const absolute = relative.startsWith('/') || /^[a-z]:[\\/]/i.test(relative);
      for (const name of new Set([relative, safeDecode(relative)])) {
        text ??= await electron()?.files?.read?.(absolute ? name : `${folderOf(documentPath)}/${name}`) ?? null;
      }
      if (text === null && typeof self === 'string' && isUrl(self)) out.url = new URL(out.url, self).href;
    }
    if (text === null) {
      if (!isUrl(out.url)) throw new Error('the file was not found');
      const response = await fetch(out.url, { signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error(`the server answered ${response.status}`);
      text = await response.text();
    }
    const doc = read(text);
    if (!readableSource(doc)) throw new Error('it isn’t an OpenAPI description');
    out.doc = doc;
  } catch (error: any) {
    out.error = String(error?.message ?? error);
  }
  return out;
}

function safeDecode(text: string): string {
  try { return decodeURIComponent(text); } catch { return text; }
}

export interface ImportResult { stitch: string; workflows: number; requests: number; notes: number }

/** Convert an Arazzo file and write the result to a new folder in the project. */
export async function importArazzoFile(path: string, text?: string): Promise<ImportResult> {
  const project = await activeProject();
  const documentPath = forward(path);
  const raw = text ?? await electron()?.files?.read?.(path);
  if (!raw) throw new Error('The file is empty or could not be read.');
  let doc: any;
  try { doc = read(raw); } catch (error: any) { throw new Error(`The file can't be imported: ${error.message}.`); }
  if (!isArazzo(doc)) throw new Error('This file is not an Arazzo workflow.');

  const sources = await Promise.all((Array.isArray(doc.sourceDescriptions) ? doc.sourceDescriptions : [])
    .map((s: any) => loadSource(s, documentPath, doc.$self)));
  const result = importArazzo(doc, sources);

  // createDirectory picks a free name, so an earlier import is never overwritten.
  const { createDirectory, write } = electron().files;
  const folder = await createDirectory(project, result.folder);
  for (const sub of new Set(result.requests.map((f) => folderOf(f.path)))) await createDirectory(`${project}/${folder}`, sub);
  for (const f of result.requests) await write(`${project}/${folder}/${f.path}`, f.content);
  for (const s of result.stitches) await write(`${project}/${folder}/${s.path}`, s.build(folder));
  return {
    stitch: `${folder}/${result.stitches[0].path}`,
    workflows: result.stitches.length,
    requests: result.requests.length,
    notes: result.noteCount,
  };
}

export interface ExportResult { files: string[]; steps: number; notes: Note[] }

/** Write the matched requests of a Stitch block as an Arazzo file, next to the file the block is in. */
export async function exportStitchToArazzo(
  config: StitchConfig,
  currentFilePath: string,
  environment: Record<string, string> | undefined,
): Promise<ExportResult> {
  const project = await activeProject();
  const files = await loadStitchDocs(config, currentFilePath);
  const own = forward(currentFilePath);
  const folder = own.includes('/') ? folderOf(own) : project;
  const title = (own.split('/').pop() ?? '').replace(/\.void$/i, '') || 'Stitch workflow';
  const name = slug(title, 'workflow');

  const notes: Note[] = [];
  let scenarios: any[] = [];
  try { scenarios = JSON.parse(config.scenarios || '[]'); } catch { /* the run ignores it too */ }
  if (scenarios.some((s) => s?.enabled !== false) || config.dataSource) {
    notes.push({ message: 'Scenario values are left out. Run the workflow once for each set of inputs.' });
  }
  if (config.parallel) notes.push({ message: 'Parallel running is left out. The steps run one after the other.' });
  if (config.isolateFiles) notes.push({ message: 'Variable isolation is left out. Arazzo steps can always read the outputs of earlier steps.' });
  if (config.delayBetweenFiles > 0) notes.push({ message: `The ${config.delayBetweenFiles} ms delay between files is left out.` });

  for (let n = 1; ; n++) {
    const fileName = n === 1 ? name : `${name}-${n}`;
    const result = exportArazzo(files, { name, fileName, title, stopOnFailure: config.stopOnFailure, environment, notes });
    if (result.stepCount === 0) throw new Error('There are no HTTP requests to export.');
    const out = [
      { name: `${fileName}.arazzo.yaml`, document: result.arazzo },
      ...result.descriptions.map((d) => ({ name: d.fileName, document: d.document })),
    ];
    const taken = await Promise.all(out.map((f) => electron().files.getFileExist(folder, f.name)));
    if (taken.includes(true)) continue;
    // Repeated parts are written out: many Arazzo tools don't read YAML aliases.
    for (const f of out) await electron().files.write(`${folder}/${f.name}`, stringify(f.document, { lineWidth: 0, aliasDuplicateObjects: false }));
    return { files: out.map((f) => f.name), steps: result.stepCount, notes: result.notes };
  }
}
