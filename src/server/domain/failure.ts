/**
 * Deterministic classification of provider execution errors into stable
 * operational categories. Order matters: more specific matches first.
 * These categories are used for filtering and aggregate failure reports.
 */
export const FAILURE_CATEGORIES = [
  'credential_auth',
  'rate_limit',
  'timeout',
  'network',
  'http_status',
  'validation',
  'not_found',
  'database',
  'expression',
  'workflow_config',
  'canceled',
  'provider_error',
  'unknown',
] as const;

export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

export interface ErrorSignals {
  message: string | null;
  nodeType?: string | null;
  httpCode?: number | null;
  status?: string | null;
}

const RULES: Array<{ category: FailureCategory; test: (s: ErrorSignals, text: string) => boolean }> = [
  {
    category: 'canceled',
    test: (s) => s.status === 'canceled' || /\bcancel+ed\b/i.test(s.message ?? ''),
  },
  {
    category: 'credential_auth',
    test: (s, t) =>
      s.httpCode === 401 ||
      s.httpCode === 403 ||
      /\b(401|403)\b/.test(t) ||
      /\b(unauthori[sz]ed|forbidden|authentication failed|invalid (api )?(key|token|credential)|credential.*(not found|invalid)|access denied)\b/i.test(
        t,
      ),
  },
  {
    category: 'rate_limit',
    test: (s, t) => s.httpCode === 429 || /\b(429|rate.?limit|too many requests|quota exceeded)\b/i.test(t),
  },
  {
    category: 'timeout',
    test: (_s, t) =>
      /\b(ETIMEDOUT|ESOCKETTIMEDOUT|timeout|timed out|TimeoutError|deadline exceeded)\b/i.test(t),
  },
  {
    category: 'network',
    test: (_s, t) =>
      /\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|socket hang up|network error|getaddrinfo)\b/i.test(
        t,
      ),
  },
  {
    category: 'database',
    test: (_s, t) =>
      /\b(sqlite|postgres|mysql|deadlock|constraint (failed|violation)|duplicate key|ER_[A-Z]+|SQLSTATE)\b/i.test(
        t,
      ) && !/\bSQLITE_BUSY\b/i.test(t),
  },
  {
    category: 'validation',
    test: (s, t) =>
      s.httpCode === 400 ||
      s.httpCode === 422 ||
      /\b(validation|invalid (input|value|json|parameter)|required (field|parameter)|cannot parse|unexpected token)\b/i.test(
        t,
      ),
  },
  {
    category: 'not_found',
    test: (s, t) =>
      s.httpCode === 404 || /\b(404|not found|does not exist|unknown node|no such)\b/i.test(t),
  },
  {
    category: 'expression',
    test: (_s, t) =>
      /\b(expression|Cannot read propert(y|ies)|undefined is not|is not a function|ReferenceError|TypeError:|evaluate expression)\b/i.test(
        t,
      ),
  },
  {
    category: 'workflow_config',
    test: (_s, t) =>
      /(workflow.*(not active|is not published)|no (trigger|node)|missing credential|node.*not connected|only one node|workflow could not be started)/i.test(
        t,
      ),
  },
  {
    category: 'provider_error',
    test: (s, t) => (s.httpCode ?? 0) >= 500 || /\b(5\d\d|internal server error|service unavailable)\b/i.test(t),
  },
  {
    category: 'http_status',
    test: (s, t) =>
      s.httpCode !== null && s.httpCode !== undefined
        ? s.httpCode >= 400
        : /\b(HTTP (?:4|5)\d\d|status code (?:4|5)\d\d|responded with (?:4|5)\d\d)\b/i.test(t),
  },
];

export function classifyFailure(signals: ErrorSignals): FailureCategory {
  const text = [signals.message ?? '', signals.nodeType ?? ''].join(' ');
  if (signals.status === 'canceled') return 'canceled';
  if (!text.trim()) return 'unknown';
  for (const rule of RULES) {
    if (rule.test(signals, text)) return rule.category;
  }
  return 'unknown';
}

export function isFailureStatus(status: string): boolean {
  return status === 'error' || status === 'crashed';
}

export function isTerminalStatus(status: string): boolean {
  return ['success', 'error', 'crashed', 'canceled'].includes(status);
}
