import { EventEmitter } from 'node:events';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { redact } from './redact.js';

export type Status = 'idle' | 'queued' | 'thinking' | 'using_tool' | 'waiting_approval' | 'done' | 'error';

type Payload =
  | { type: 'status'; status: Status; detail?: string }
  | { type: 'text'; text: string }
  | { type: 'tool'; tool: string; input: string }
  | { type: 'tool_result'; output: string; isError: boolean }
  | { type: 'handoff'; to: string; task: string; context: string; model?: string }
  | { type: 'handoff_result'; to: string; summary: string; isError: boolean }
  | { type: 'result'; text: string; isError: boolean; turns: number; sessionId: string }
  | { type: 'limit'; status: string; resetsAt?: number; limitType?: string }
  | { type: 'user'; text: string; images?: number }
  | { type: 'notice'; text: string }
  | { type: 'approval'; id: string; tool: string; summary: string; reason: string; sessionOption?: boolean; grantDir?: string; direct?: boolean }
  | { type: 'approval_resolved'; id: string; allow: boolean; message?: string; always?: boolean; granted?: string }
  // Approved by the case's auto mode without a card (kept in the case log).
  | { type: 'auto_approved'; tool: string; summary: string; reason: string; level?: 'full'; direct?: boolean };

// caseId: the case the event belongs to. Events without one are office-wide (e.g. the AWS session) and go to the open case.
export type OfficeEvent = Payload & { agent: string; ts: string; caseId?: string };

class EventBus extends EventEmitter {
  publish(agent: string, payload: Payload, caseId?: string): void {
    const ev = { ...payload, agent, ts: new Date().toISOString(), ...(caseId ? { caseId } : {}) } as OfficeEvent;
    this.emit('event', scrub(ev));
  }
  subscribe(fn: (ev: OfficeEvent) => void): () => void {
    this.on('event', fn);
    return () => this.off('event', fn);
  }
}

export const bus = new EventBus();
const officeBus = bus;

export function scrub(ev: OfficeEvent): OfficeEvent {
  const out: Record<string, unknown> = { ...ev };
  for (const [k, v] of Object.entries(out)) if (typeof v === 'string') out[k] = redact(v);
  return out as OfficeEvent;
}

export function preview(value: unknown, max = 160): string {
  const s = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > max ? one.slice(0, max - 1) + '…' : one;
}

// Short human label for a tool call, used in speech bubbles.
export function describeTool(tool: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const pick = i.command ?? i.file_path ?? i.pattern ?? i.path ?? i.url ?? i.query ?? i.agent;
  return pick === undefined ? preview(input) : preview(pick);
}

// Translates one SDK message into office events for `agent` in case `caseId`.
export function publishSdkMessage(agent: string, msg: SDKMessage, caseId: string): void {
  const bus = { publish: (a: string, p: Payload) => officeBus.publish(a, p, caseId) };
  switch (msg.type) {
    case 'assistant': {
      if (msg.error) {
        bus.publish(agent, { type: 'status', status: 'error', detail: msg.error });
        if (msg.error === 'rate_limit') bus.publish(agent, { type: 'limit', status: 'rejected' });
      }
      for (const block of msg.message.content) {
        if (block.type === 'text' && block.text.trim()) {
          bus.publish(agent, { type: 'status', status: 'thinking' });
          bus.publish(agent, { type: 'text', text: block.text });
        } else if (block.type === 'thinking') {
          bus.publish(agent, { type: 'status', status: 'thinking' });
        } else if (block.type === 'tool_use') {
          const label = describeTool(block.name, block.input);
          bus.publish(agent, { type: 'status', status: 'using_tool', detail: `${block.name}: ${label}` });
          bus.publish(agent, { type: 'tool', tool: block.name, input: label });
        }
      }
      break;
    }
    case 'user': {
      const content = msg.message.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (typeof block === 'object' && block && 'type' in block && block.type === 'tool_result') {
            bus.publish(agent, {
              type: 'tool_result',
              output: preview(block.content, 300),
              isError: Boolean(block.is_error),
            });
          }
        }
      }
      break;
    }
    case 'result': {
      const text = msg.subtype === 'success' ? msg.result : `${msg.subtype}`;
      const isError = msg.is_error || msg.subtype !== 'success';
      bus.publish(agent, { type: 'result', text, isError, turns: msg.num_turns, sessionId: msg.session_id });
      bus.publish(agent, { type: 'status', status: isError ? 'error' : 'done' });
      break;
    }
    case 'rate_limit_event': {
      const info = msg.rate_limit_info;
      if (info.status !== 'allowed') {
        bus.publish(agent, {
          type: 'limit',
          status: info.status,
          resetsAt: info.resetsAt,
          limitType: info.rateLimitType,
        });
      }
      break;
    }
    default:
      break;
  }
}
