// Example of src/policy.local.ts: extra shell rules for your own environment, kept out of git.
// Copy it to policy.local.ts and restart the server. Deny rules from agents.json and the secret checks
// run before it; base(cmd) runs the built-in rules (alwaysAsk, destructive commands, read-only commands).
import type { ShellPolicy } from './permissions.js';

// A tool that only reads, so it can run without approval when nothing else in the command needs it.
const READ_ONLY_TOOL = /^\s*my-inventory\s+(list|show)\b/i;

export const shellPolicy: ShellPolicy = (agent, cmd, base) => {
  if (/\bmy-inventory\s+delete\b/i.test(cmd)) return { verdict: 'ask', reason: 'deletes from the inventory' };
  const d = base(cmd);
  if (d.reason === 'shell command' && READ_ONLY_TOOL.test(cmd) && !/[;&|>]|`|\$\(/.test(cmd)) return { verdict: 'allow', reason: 'read-only inventory query' };
  return d;
};
