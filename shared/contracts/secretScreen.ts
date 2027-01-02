const SECRET_PATTERNS: { label: string; regex: RegExp }[] = [
  { label: "private key", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: "API key", regex: /\bsk-(ant-)?[A-Za-z0-9_-]{16,}\b/ },
  {
    label: "GitHub token",
    regex: /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  },
  { label: "GitHub token", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { label: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "Slack token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { label: "bearer token", regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i },
  {
    label: "JWT",
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  },
  { label: "Google API key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { label: "GitLab token", regex: /\bglpat-[A-Za-z0-9_-]{16,}\b/ },
  { label: "npm token", regex: /\bnpm_[A-Za-z0-9]{30,}\b/ },
  { label: "AWS access key", regex: /\bASIA[0-9A-Z]{16}\b/ },
  {
    label: "URL credentials",
    regex: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i,
  },
  {
    label: "credential assignment",
    regex:
      /\b\w*(?:access[ _-]?key(?:[ _-]?id)?|(?:api|private|secret|signing)[ _-]?key|pass(?:word|phrase|code|wd)|pin(?:[ _-]?(?:code|number))?|otp|secret|token|authorization|cookie|credentials?)\b["']?(?:\s*[:=]\s*|\s+)\S+/i,
  },
];

/**
 * Returns a human-readable reason if the text looks like it contains a
 * secret, otherwise null. Memory is plain local JSON, so secrets must
 * never be stored in it by default.
 */
export function detectSecret(text: string): string | null {
  for (const { label, regex } of SECRET_PATTERNS) {
    if (regex.test(text)) {
      return label;
    }
  }
  return null;
}

