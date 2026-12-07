import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { OFFICE_DIR } from './registry.js';

// Folders the user allowed an agent to write in ("Aprovar e liberar esta pasta" on an approval card), kept in
// data/writeGrants.json as { AGENT_ID: [folder, ...] } so they survive a restart. Delete a line from that file (and
// restart) to take a folder back. The policy (permissions.ts) still denies secret files, read-only agents and the
// office's own security files before it looks here; a grant only turns an "ask" into "allow".
const DATA_DIR = path.join(OFFICE_DIR, 'data');
const FILE = path.join(DATA_DIR, 'writeGrants.json');

let grants: Record<string, string[]> = load();

function load(): Record<string, string[]> {
  try {
    if (existsSync(FILE)) {
      const raw = JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Array.isArray(v) ? v.filter((d): d is string => typeof d === 'string') : []]));
    }
  } catch {
    // Corrupt file: no grants (everything asks again) rather than a crash.
  }
  return {};
}

export function grantedDirs(agentId: string): string[] {
  return grants[agentId] ?? [];
}

// A drive root or filesystem root is too broad to be granted.
export const tooBroad = (dir: string) => path.parse(dir).root === dir;

export function addGrant(agentId: string, dir: string): boolean {
  if (!path.isAbsolute(dir) || tooBroad(dir)) return false;
  const list = grants[agentId] ?? [];
  if (list.some((d) => path.relative(d, dir) === '')) return true;
  grants = { ...grants, [agentId]: [...list, dir] };
  mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(grants, null, 2), 'utf8');
  renameSync(tmp, FILE);
  return true;
}
