import { bus } from './events.js';

export type LimitState = { status: string; resetsAt?: number; limitType?: string; since: string };

// Why a wait in a queue ended without a slot.
export class QueueError extends Error {
  constructor(readonly why: 'cancelled' | 'timeout') {
    super(why);
  }
}

type Waiter = { caseId: string; grant: () => void; fail: (why: 'cancelled' | 'timeout') => void; timer?: NodeJS.Timeout };

// First come, first served: up to `size` holders at a time, the rest wait in order.
// Each holder keeps a stable slot number (0..size-1) while it holds, so the map can show "slot 2 is on case X".
class Gate {
  private holders: { caseId: string; slot: number }[] = [];
  private waiters: Waiter[] = [];
  onChange?: () => void;

  constructor(public size: number) {}

  get cases(): string[] {
    return this.holders.map((h) => h.caseId);
  }

  // Case in each slot, or null when the slot is free.
  get slots(): (string | null)[] {
    return Array.from({ length: this.size }, (_, i) => this.holders.find((h) => h.slot === i)?.caseId ?? null);
  }

  get full(): boolean {
    return this.holders.length >= this.size || this.waiters.length > 0;
  }

  // Resolves with a release function; rejects with a QueueError when cancelled or after timeoutMs in the queue.
  acquire(caseId: string, timeoutMs?: number): Promise<() => void> {
    if (!this.full) return Promise.resolve(this.take(caseId));
    return new Promise((resolve, reject) => {
      const w: Waiter = {
        caseId,
        grant: () => {
          clearTimeout(w.timer);
          resolve(this.take(caseId));
        },
        fail: (why) => {
          clearTimeout(w.timer);
          reject(new QueueError(why));
        },
      };
      if (timeoutMs) w.timer = setTimeout(() => this.drop(w, 'timeout'), timeoutMs);
      this.waiters.push(w);
    });
  }

  // Only when free right now (nobody holding or waiting).
  tryAcquire(caseId: string): (() => void) | undefined {
    return this.full ? undefined : this.take(caseId);
  }

  cancel(caseId: string): void {
    for (const w of this.waiters.filter((x) => x.caseId === caseId)) this.drop(w, 'cancelled');
  }

  private drop(w: Waiter, why: 'cancelled' | 'timeout'): void {
    const i = this.waiters.indexOf(w);
    if (i < 0) return;
    this.waiters.splice(i, 1);
    w.fail(why);
  }

  private take(caseId: string): () => void {
    let slot = 0;
    while (this.holders.some((x) => x.slot === slot)) slot++;
    const h = { caseId, slot };
    this.holders.push(h);
    this.onChange?.();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.holders.splice(this.holders.indexOf(h), 1);
      while (this.waiters.length && this.holders.length < this.size) this.waiters.shift()!.grant();
      this.onChange?.();
    };
  }
}

// Protects the plan and the agents' folders:
// - up to maxManagers manager turns at once (each case has its own manager session), the next case waits;
// - one turn per specialist at a time across all cases (same folder and files), first come first served;
// - up to maxConcurrent specialist turns at once;
// - no new turn after a usage-limit hit.
export class UsageGuard {
  private managers: Gate;
  private slots: Gate;
  private agents = new Map<string, Gate>();
  private turns = new Map<string, number>(); // "caseId agent" -> turns started (running or waiting)
  limit: LimitState | null = null;

  constructor(maxConcurrent: number, maxManagers = 2) {
    this.slots = new Gate(maxConcurrent);
    this.managers = new Gate(maxManagers);
    bus.subscribe((ev) => {
      if (ev.type === 'limit' && ev.status === 'rejected') {
        this.limit = { status: ev.status, resetsAt: ev.resetsAt, limitType: ev.limitType, since: ev.ts };
      }
    });
  }

  get maxConcurrent(): number {
    return this.slots.size;
  }

  get maxManagers(): number {
    return this.managers.size;
  }

  // Returns a reason when no new turn may start, or null.
  blocked(): string | null {
    if (!this.limit) return null;
    if (this.limit.resetsAt && Date.now() >= this.limit.resetsAt * 1000) {
      this.limit = null;
      return null;
    }
    const when = this.limit.resetsAt ? ` Libera em ${new Date(this.limit.resetsAt * 1000).toLocaleString('pt-BR')}.` : '';
    return `Limite de uso do plano atingido.${when} Clique em "Tentar de novo" quando quiser liberar.`;
  }

  clearLimit(): void {
    this.limit = null;
  }

  // ---------- who is working where ----------
  begin(caseId: string, agent: string): void {
    const k = `${caseId} ${agent}`;
    this.turns.set(k, (this.turns.get(k) ?? 0) + 1);
  }

  end(caseId: string, agent: string): void {
    const k = `${caseId} ${agent}`;
    const n = (this.turns.get(k) ?? 1) - 1;
    if (n > 0) this.turns.set(k, n);
    else this.turns.delete(k);
  }

  isBusy(caseId: string, agent: string): boolean {
    return this.turns.has(`${caseId} ${agent}`);
  }

  caseBusy(caseId: string): boolean {
    for (const k of this.turns.keys()) if (k.startsWith(`${caseId} `)) return true;
    return false;
  }

  busyCases(): string[] {
    return [...new Set([...this.turns.keys()].map((k) => k.split(' ')[0]))];
  }

  // ---------- queues ----------
  private gateOf(agent: string): Gate {
    let g = this.agents.get(agent);
    if (!g) this.agents.set(agent, (g = new Gate(1)));
    return g;
  }

  // The case currently holding this specialist, if any.
  holderOf(agent: string): string | undefined {
    return this.agents.get(agent)?.cases[0];
  }

  managerCases(): string[] {
    return this.managers.cases;
  }

  // Case served by each manager slot (null = free). Only for the map; the queue logic does not use it.
  managerSlots(): (string | null)[] {
    return this.managers.slots;
  }

  set onManagersChange(fn: () => void) {
    this.managers.onChange = fn;
  }

  managersFull(): boolean {
    return this.managers.full;
  }

  manager(caseId: string): Promise<() => void> {
    return this.managers.acquire(caseId);
  }

  agentTurn(agent: string, caseId: string, timeoutMs: number): Promise<() => void> {
    return this.gateOf(agent).acquire(caseId, timeoutMs);
  }

  // For short writes outside an agent turn (task board): only when the agent is free right now.
  tryAgent(agent: string, caseId: string): (() => void) | undefined {
    return this.gateOf(agent).tryAcquire(caseId);
  }

  slotsFull(): boolean {
    return this.slots.full;
  }

  slot(caseId: string, timeoutMs: number): Promise<() => void> {
    return this.slots.acquire(caseId, timeoutMs);
  }

  // Drops every queued wait of this case ("Parar"); running turns are aborted by the runner.
  cancel(caseId: string): void {
    this.managers.cancel(caseId);
    this.slots.cancel(caseId);
    for (const g of this.agents.values()) g.cancel(caseId);
  }
}
