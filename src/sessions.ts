import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { LEGACY_AGENT_IDS, OFFICE_DIR } from './registry.js';

// A case groups one SDK session per agent (the manager's too, under MANAGER), so an investigation can be resumed later.
// Several cases can run at once: every turn names its case. "current" is only the case open on the screen.
// kind "agent": a direct conversation with one specialist (its own case, shown in the specialist's drawer, never the
// case open on the manager's chat). agent is that specialist.
export type CaseInfo = { id: string; title: string; createdAt: string; updatedAt: string; sessions: Record<string, string>; kind?: 'agent'; agent?: string };
type StoreFile = { currentCase: string; cases: Record<string, CaseInfo> };

const DATA_DIR = path.join(OFFICE_DIR, 'data');
const FILE = path.join(DATA_DIR, 'sessions.json');

// A renamed agent keeps its sessions: the old key moves to the new id (in memory; saved with the next change).
function renameLegacyAgents(data: StoreFile): StoreFile {
  for (const c of Object.values(data.cases ?? {})) {
    for (const [old, now] of Object.entries(LEGACY_AGENT_IDS)) {
      if (c.sessions?.[old] && !c.sessions[now]) c.sessions[now] = c.sessions[old];
      if (c.sessions) delete c.sessions[old];
    }
  }
  return data;
}

export class SessionStore {
  private data: StoreFile;

  constructor(private file = FILE) {
    this.data = this.load();
    if (!this.data.cases[this.data.currentCase]) this.newCase();
  }

  private load(): StoreFile {
    try {
      if (existsSync(this.file)) return renameLegacyAgents(JSON.parse(readFileSync(this.file, 'utf8')) as StoreFile);
    } catch {
      // Corrupt file: start over rather than crash. The SDK transcripts stay in ~/.claude/projects.
    }
    return { currentCase: '', cases: {} };
  }

  private save(): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    renameSync(tmp, this.file);
  }

  get current(): CaseInfo {
    return this.data.cases[this.data.currentCase];
  }

  find(id: string): CaseInfo | undefined {
    return this.data.cases[id];
  }

  title(id: string): string {
    return this.data.cases[id]?.title ?? 'caso excluído';
  }

  // A case deleted while one of its turns was finishing is simply not written to anymore.
  get(caseId: string, agent: string): string | undefined {
    return this.data.cases[caseId]?.sessions[agent];
  }

  set(caseId: string, agent: string, sessionId: string): void {
    const c = this.data.cases[caseId];
    if (!c || c.sessions[agent] === sessionId) return;
    c.sessions[agent] = sessionId;
    c.updatedAt = new Date().toISOString();
    this.save();
  }

  forget(caseId: string, agent: string): void {
    const c = this.data.cases[caseId];
    if (!c) return;
    delete c.sessions[agent];
    this.save();
  }

  // Called on every message you send: moves the case to the top of the list and names it after its first message.
  touch(caseId: string, text: string): void {
    const c = this.data.cases[caseId];
    if (!c) return;
    if (c.title === 'Caso novo') {
      const t = (c.kind === 'agent' ? `🔧 ${c.agent}: ${text.replace(/^@\S+\s*/, '')}` : text).replace(/\s+/g, ' ').trim().slice(0, 60);
      c.title = t || c.title;
    }
    c.updatedAt = new Date().toISOString();
    this.save();
  }

  newCase(): CaseInfo {
    const now = new Date().toISOString();
    const c: CaseInfo = { id: randomUUID(), title: 'Caso novo', createdAt: now, updatedAt: now, sessions: {} };
    this.data.cases[c.id] = c;
    this.data.currentCase = c.id;
    this.save();
    return c;
  }

  // A direct conversation with a specialist. The case open on the screen does not change.
  newAgentCase(agent: string): CaseInfo {
    const now = new Date().toISOString();
    const c: CaseInfo = { id: randomUUID(), title: 'Caso novo', createdAt: now, updatedAt: now, sessions: {}, kind: 'agent', agent };
    this.data.cases[c.id] = c;
    this.save();
    return c;
  }

  switchTo(id: string): boolean {
    const target = this.data.cases[id];
    if (!target || target.kind === 'agent') return false; // direct conversations open in the specialist's drawer
    this.data.currentCase = id;
    this.save();
    return true;
  }

  // Removes a case from the list. Deleting the current one moves to the most recent case left (or a new one).
  // The SDK transcripts in ~/.claude/projects are kept.
  remove(id: string): CaseInfo | undefined {
    const c = this.data.cases[id];
    if (!c) return undefined;
    delete this.data.cases[id];
    if (this.data.currentCase === id) {
      const next = Object.values(this.data.cases).filter((x) => x.kind !== 'agent').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      if (!next) {
        this.newCase(); // saves
        return c;
      }
      this.data.currentCase = next.id;
    }
    this.save();
    return c;
  }

  list(): { id: string; title: string; updatedAt: string; agents: string[]; kind?: 'agent'; agent?: string }[] {
    return Object.values(this.data.cases)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, agents: Object.keys(c.sessions), kind: c.kind, agent: c.agent }));
  }
}
