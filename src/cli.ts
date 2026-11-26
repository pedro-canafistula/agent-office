import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { bus } from './events.js';
import { loadRegistry, MANAGER_ID } from './registry.js';
import { runManager, runSpecialist, type OfficeContext } from './runner.js';
import { SessionStore } from './sessions.js';
import { startupWarnings } from './startup.js';
import { UsageGuard } from './usage.js';

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

for (const w of startupWarnings()) console.log(yellow(`WARNING: ${w}`));

const registry = loadRegistry();
const rl = createInterface({ input: stdin, output: stdout });

const ctx: OfficeContext = {
  registry,
  sessions: new SessionStore(),
  usage: new UsageGuard(registry.maxConcurrent, registry.maxManagers),
  approver: async (req) => {
    console.log(yellow(`\n[${req.agent}] wants to run ${req.tool} (${req.reason}):\n  ${req.summary}`));
    const answer = (await rl.question(yellow('Approve? [y/N or a deny message] '))).trim();
    if (/^y(es)?$/i.test(answer)) return { allow: true };
    return { allow: false, message: answer && !/^n(o)?$/i.test(answer) ? answer : undefined };
  },
};

bus.subscribe((ev) => {
  const tag = ev.agent === MANAGER_ID ? bold(cyan(`[${ev.agent}]`)) : bold(`[${ev.agent}]`);
  switch (ev.type) {
    case 'text':
      if (ev.agent !== MANAGER_ID) console.log(`${tag} ${dim(clip(ev.text.replace(/\s+/g, ' '), 200))}`);
      break;
    case 'tool':
      console.log(`${tag} ${dim(`⚙ ${ev.tool}: ${ev.input}`)}`);
      break;
    case 'handoff':
      console.log(`${tag} ${cyan(`→ ${ev.to}${ev.model ? ` (${ev.model})` : ''}:`)} ${clip(ev.task.replace(/\s+/g, ' '), 160)}`);
      break;
    case 'handoff_result':
      console.log(`${tag} ${cyan(`← ${ev.to}`)} ${ev.isError ? red('(error)') : ''}`);
      break;
    case 'status':
      if (ev.status === 'error') console.log(`${tag} ${red(`error: ${ev.detail ?? ''}`)}`);
      break;
    case 'limit':
      console.log(red(`\n*** Usage limit ${ev.status}${ev.limitType ? ` (${ev.limitType})` : ''}${ev.resetsAt ? `, resets ${new Date(ev.resetsAt * 1000).toLocaleString()}` : ''} ***`));
      break;
  }
});

console.log(bold('Agent office (terminal)'));
console.log(dim(`Agents: ${registry.agents.map((a) => a.id).join(', ')}`));
console.log(dim(`Caso atual: "${ctx.sessions.current.title}". Não rode o terminal e o servidor web ao mesmo tempo (eles dividem data/sessions.json).`));
console.log(dim('Fale com o gerente. "@ID <msg>" fala direto com um agente. /new = caso novo, /cases = listar, /case <n> = retomar, /exit = sair.\n'));

while (true) {
  const line = (await rl.question(bold('you> '))).trim();
  if (!line) continue;
  if (line === '/exit') break;
  if (line === '/new') {
    ctx.sessions.newCase();
    console.log(dim('Caso novo: todos os agentes começam do zero.'));
    continue;
  }
  if (line === '/cases') {
    ctx.sessions.list().forEach((c, i) => console.log(dim(`${i + 1}. ${c.id === ctx.sessions.current.id ? '* ' : ''}${c.title} (${c.agents.join(', ') || 'sem sessões'}, ${c.updatedAt.slice(0, 16)})`)));
    continue;
  }
  const pick = line.match(/^\/case\s+(\d+)$/);
  if (pick) {
    const c = ctx.sessions.list()[Number(pick[1]) - 1];
    console.log(dim(c && ctx.sessions.switchTo(c.id) ? `Caso retomado: "${c.title}".` : 'Número inválido.'));
    continue;
  }
  const caseId = ctx.sessions.current.id;
  ctx.sessions.touch(caseId, line);
  const direct = line.match(/^@(\w+)\s+([\s\S]+)/);
  const r = direct ? await runSpecialist(caseId, direct[1].toUpperCase(), direct[2], ctx, false) : await runManager(caseId, line, ctx);
  console.log(`\n${r.isError ? red(r.text) : r.text}\n`);
}
rl.close();
process.exit(0);
