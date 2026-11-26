import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { awsSession, parseArn, type AwsHandle } from './awsSession.js';
import { bus } from './events.js';
import { holdWsl, runKiro, type KiroConfig, type KiroResult } from './kiro.js';
import type { Approver } from './permissions.js';
import type { AgentConfig } from './registry.js';

const MAX_REPLY = 10000;
const REGION = /^[a-z]{2}(-gov)?-[a-z]+-\d$/;
const PROBE = 'Make exactly one use_aws call: service sts, operation get-caller-identity. Do not call anything else. Reply only with the JSON output.';

export type KiroAgent = AgentConfig & { kiro: KiroConfig };
export const hasKiro = (a: AgentConfig): a is KiroAgent => Boolean(a.kiro);

function config(agent: KiroAgent, s: AwsHandle, region?: string): KiroConfig {
  return { ...agent.kiro, region: region ?? s.creds.region ?? agent.kiro.region };
}

// Applies what kiro reported to the session: a forbidden call or an auth error ends it.
function settle(agentId: string, s: AwsHandle, r: KiroResult, caseId?: string): void {
  if (r.violation) {
    awsSession.end(`kiro tentou uma operação proibida (${r.violation}); o kiro foi encerrado`);
    bus.publish(agentId, { type: 'notice', text: `ALERTA: o kiro tentou uma operação proibida (${r.violation}). Encerrei o kiro e a sessão AWS. Revise a pergunta antes de colar novas credenciais.` }, caseId);
  } else if (r.authError && awsSession.isCurrent(s.gen)) {
    awsSession.end(r.authError === 'expired' ? 'as credenciais expiraram (ExpiredToken)' : 'a AWS recusou as credenciais');
  }
}

// Right after the paste: one sts get-caller-identity through kiro, to show the role / permission set in the panel.
export async function verifyAwsSession(agent: KiroAgent): Promise<void> {
  const s = awsSession.current();
  if (!s) return;
  const r = await runKiro(PROBE, s.creds, config(agent, s), s.signal);
  settle(agent.id, s, r);
  if (!awsSession.isCurrent(s.gen)) return;
  if (r.wslError) {
    awsSession.end('o WSL não iniciou', `${r.error} As credenciais foram apagadas da memória.`);
    return;
  }
  // WSL is up: keep its VM awake until the session ends (the office may be unable to start it again).
  const release = holdWsl(agent.kiro.distro);
  awsSession.once('ended', release);
  const out = r.calls.find((c) => c.service === 'sts' && c.operation === 'get-caller-identity' && c.output)?.output ?? '';
  const arn = /"Arn"\s*:\s*"(arn:[^"]+)"/.exec(out)?.[1];
  awsSession.setIdentity(s.gen, arn ? parseArn(arn) : undefined, arn ? undefined : `Não consegui ler a identidade pelo kiro${r.error ? `: ${r.error}` : '.'}`);
}

function who(s: AwsHandle): string {
  const id = s.identity;
  if (!id) return 'identidade ainda não verificada';
  return `conta ${id.account} · ${id.permissionSet ? `permission set ${id.permissionSet}` : `role ${id.role}`}${id.readOnly === false ? ' (NÃO parece só leitura)' : ''}`;
}

function reply(r: KiroResult): string {
  const calls = r.calls.map((c) => `- ${c.service} ${c.operation}: ${c.status}`).join('\n');
  const text = [r.text.trim() || '(kiro não respondeu nada)', calls && `\nChamadas do kiro:\n${calls}`, r.error && `\nErro: ${r.error}`].filter(Boolean).join('\n');
  return text.length > MAX_REPLY ? text.slice(0, MAX_REPLY) + '\n[resposta truncada]' : text;
}

const err = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });

// caseId: the case of this turn. "Permitir todas nesta sessão" frees the queries of this case only.
export function createKiroMcpServer(agent: KiroAgent, approver: Approver, caseId: string) {
  const queryKiro = tool(
    'query_kiro',
    'Ask kiro-cli (read-only AWS access, the only access allowed by company policy) a question about the AWS environment. kiro runs read-only AWS API calls (describe/list/get) and answers. Ask for exactly the data you need and the output format you want (e.g. JSON fields, a table). Writes and secret reads are refused and end the session. Needs credentials pasted by the user in the "Credenciais AWS" panel.',
    {
      question: z.string().min(3).max(4000).describe('Question or instruction for kiro, in plain language. Name services, filters, region and output format.'),
      region: z.string().regex(REGION).optional().describe('AWS region, e.g. sa-east-1. Defaults to the session region.'),
    },
    async ({ question, region }) => {
      const s = awsSession.current();
      if (!s) return err('No AWS session. Ask the user to paste temporary credentials in the "Credenciais AWS" panel (AWS agent drawer), then try again.');
      if (!awsSession.allowsAll(s.gen, caseId)) {
        bus.publish(agent.id, { type: 'status', status: 'waiting_approval', detail: 'query_kiro: consulta à AWS pelo kiro' }, caseId);
        const answer = await approver({
          agent: agent.id,
          tool: 'query_kiro',
          summary: `${question}${region ? `\n(região ${region})` : ''}`,
          reason: `consulta à AWS pelo kiro · ${who(s)}`,
          sessionOption: true,
          autoOk: true, // read-only AWS queries: the case's auto mode may approve them
        });
        if (!answer.allow) return err(`Denied by the user${answer.message ? `: ${answer.message}` : '.'} Do not retry; report back.`);
        if (answer.always) awsSession.allowAllFor(s.gen, caseId);
      }
      const now = awsSession.current();
      if (!now || now.gen !== s.gen) return err('The AWS session ended while waiting for approval. Ask the user for new credentials.');
      bus.publish(agent.id, { type: 'status', status: 'using_tool', detail: `kiro: ${question.slice(0, 80)}` }, caseId);
      const r = await runKiro(question, now.creds, config(agent, now, region), now.signal);
      settle(agent.id, now, r, caseId);
      if (r.violation) return err(`kiro attempted a forbidden operation (${r.violation}). kiro was stopped, its output discarded and the AWS session ended. Do not retry; report back to the user.`);
      if (r.wslError) return err(`WSL failed before kiro could run, nothing reached AWS: ${r.error} Tell the user; the AWS session is still open.`);
      if (r.authError) return err(`AWS rejected the credentials (${r.authError === 'expired' ? 'expired' : 'invalid'}); the session was ended. Ask the user to paste new credentials.`);
      return { content: [{ type: 'text' as const, text: reply(r) }], isError: Boolean(r.error) };
    },
  );
  return createSdkMcpServer({ name: 'kiro', version: '0.1.0', tools: [queryKiro] });
}
