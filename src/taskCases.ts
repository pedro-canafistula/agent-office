import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { OFFICE_DIR } from './registry.js';

// Which case works on which task (data/task-cases.json), so the board can offer "Continuar de onde parei".
// Keyed by the normalized title: the task id is a hash of the whole line and changes with every note.
// Nothing goes into the notebook. A task started again in another case points to the newest one.
const FILE = path.join(OFFICE_DIR, 'data', 'task-cases.json');
const key = (title: string) => title.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

let links: Record<string, string> | undefined;
const listeners = new Set<() => void>();

function load(): Record<string, string> {
  if (links) return links;
  try {
    links = existsSync(FILE) ? (JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, string>) : {};
  } catch {
    links = {}; // corrupt file: start over, it is only a shortcut
  }
  return links;
}

function save(): void {
  mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(links, null, 2), 'utf8');
  renameSync(tmp, FILE);
  for (const fn of listeners) fn();
}

export const caseOfTask = (title: string): string | undefined => load()[key(title)];

// Called when a task is started (board or manager tool) in a case.
export function linkTask(title: string, caseId: string): void {
  const l = load();
  if (l[key(title)] === caseId) return;
  l[key(title)] = caseId;
  save();
}

// A deleted case stops being offered.
export function unlinkCase(caseId: string): void {
  const l = load();
  const before = Object.keys(l).length;
  for (const k of Object.keys(l)) if (l[k] === caseId) delete l[k];
  if (Object.keys(l).length !== before) save();
}

export function onTaskCasesChanged(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
