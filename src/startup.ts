import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The office must run on the Claude subscription login, never on an API key.
export function startupWarnings(): string[] {
  const warnings: string[] = [];
  for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) {
    if (process.env[name]) {
      warnings.push(`${name} is set: the SDK will bill that key instead of your Claude subscription. Unset it to use your Pro login.`);
    }
  }
  if (!existsSync(path.join(os.homedir(), '.claude', '.credentials.json'))) {
    warnings.push('No Claude Code login found (~/.claude/.credentials.json). Run `claude` once and log in with your subscription.');
  }
  return warnings;
}
