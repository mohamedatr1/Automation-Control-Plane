const SENSITIVE_KEY_PATTERN =
  /(pass(word|wd)?|secret|token|api[-_]?key|authorization|auth[-_]?header|cookie|credential|private[-_]?key|client[-_]?secret|signature|webhook[-_]?url|dsn|connection[-_]?string)/i;

const SECRET_VALUE_PATTERNS: Array<[RegExp, string]> = [
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]'],
  [/\b(n8n_api_[A-Za-z0-9_-]{8,})/gi, '[REDACTED_N8N_KEY]'],
  [/\b(sk-[A-Za-z0-9_-]{12,})/g, '[REDACTED_KEY]'],
  [/\b(xox[baprs]-[A-Za-z0-9-]{8,})/g, '[REDACTED_SLACK_TOKEN]'],
  [/(https:\/\/hooks\.slack\.com\/services\/)[A-Za-z0-9/_-]+/gi, '$1[REDACTED]'],
  [/([?&](?:api[_-]?key|token|secret|signature)=)[^&\s]+/gi, '$1[REDACTED]'],
  [/("(?:password|secret|token|apiKey|api_key)"\s*:\s*")[^"]{4,}(")/gi, '$1[REDACTED]$2'],
];

export function redactString(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_VALUE_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

export function deepRedact(value: unknown, maxDepth = 6, depth = 0): unknown {
  if (depth > maxDepth) return '[depth-limit]';
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return redactString(value.length > 4000 ? value.slice(0, 4000) + '…' : value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => deepRedact(v, maxDepth, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
      out[key] = SENSITIVE_KEY_PATTERN.test(key) ? '[REDACTED]' : deepRedact(v, maxDepth, depth + 1);
    }
    return out;
  }
  return String(value);
}

/** Truncate by UTF-8 bytes without splitting a code point. */
export function truncateUtf8(input: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(input, 'utf8');
  if (buf.length <= maxBytes) return { text: input, truncated: false };
  let end = maxBytes;
  while (end > 0) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, end));
      return { text, truncated: true };
    } catch {
      end -= 1;
    }
  }
  return { text: '', truncated: true };
}

export function sanitizeErrorMessage(message: unknown, maxLength = 2000): string | null {
  if (message === null || message === undefined) return null;
  let text: string;
  if (typeof message === 'string') text = message;
  else if (message instanceof Error) text = message.message;
  else {
    try {
      text = JSON.stringify(message);
    } catch {
      text = String(message);
    }
  }
  text = redactString(text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')).trim();
  if (!text) return null;
  const { text: clipped } = truncateUtf8(text, maxLength);
  return clipped;
}

export function responseExcerpt(text: string, maxLength = 500): string {
  return redactString(text).replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

export function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
