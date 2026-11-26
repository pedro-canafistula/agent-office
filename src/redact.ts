// Masks values that look like secrets before anything is printed, logged or streamed.
const PATTERNS: [RegExp, string][] = [
  [/\b(ApiKey|Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]'],
  [/\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*)\s*[=:]\s*["']?[^\s"',;]{4,}/gi, '$1=[REDACTED]'],
  [/"((?:api_?key|token|secret|password|encoded|access_token|refresh_token|secret_?access_?key|session_?token))"\s*:\s*"[^"]{4,}"/gi, '"$1":"[REDACTED]"'],
  [/\bsk-ant-[A-Za-z0-9_-]{10,}/g, '[REDACTED]'],
  // AWS access key ids: AKIA = long-term, ASIA = temporary (STS / Identity Center).
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]'],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}
