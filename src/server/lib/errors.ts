export type ErrorCode =
  | 'BAD_REQUEST'
  | 'VALIDATION_FAILED'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'SETUP_REQUIRED'
  | 'SETUP_CLOSED'
  | 'INTERNAL'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_AUTH_FAILED'
  | 'PROVIDER_RATE_LIMITED'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_ERROR'
  | 'PROVIDER_UNSUPPORTED'
  | 'PROVIDER_INVALID_RESPONSE'
  | 'EGRESS_BLOCKED'
  | 'POLICY_DENIED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'NOT_ELIGIBLE';

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly statusCode: number;
  readonly details?: unknown;
  readonly retryable: boolean;

  constructor(
    code: ErrorCode,
    message: string,
    statusCode = 400,
    options: { details?: unknown; retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'AppError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = options.details;
    this.retryable = options.retryable ?? false;
  }
}

export const errors = {
  badRequest: (message: string, details?: unknown) =>
    new AppError('BAD_REQUEST', message, 400, { details }),
  validation: (message: string, details?: unknown) =>
    new AppError('VALIDATION_FAILED', message, 422, { details }),
  unauthorized: (message = 'Authentication required') => new AppError('UNAUTHORIZED', message, 401),
  forbidden: (message = 'You do not have permission to perform this action') =>
    new AppError('FORBIDDEN', message, 403),
  notFound: (what = 'Resource') => new AppError('NOT_FOUND', `${what} not found`, 404),
  conflict: (message: string, details?: unknown) => new AppError('CONFLICT', message, 409, { details }),
  rateLimited: (message = 'Too many requests') => new AppError('RATE_LIMITED', message, 429),
  internal: (message = 'Internal server error', cause?: unknown) =>
    new AppError('INTERNAL', message, 500, { cause }),
  egressBlocked: (message: string) => new AppError('EGRESS_BLOCKED', message, 400),
  unsupported: (message: string) => new AppError('PROVIDER_UNSUPPORTED', message, 422),
  provider: (message: string, details?: unknown) =>
    new AppError('PROVIDER_ERROR', message, 502, { details, retryable: true }),
  providerAuth: (message = 'Provider rejected the API credential') =>
    new AppError('PROVIDER_AUTH_FAILED', message, 502),
  providerRateLimited: (message = 'Provider rate limit exceeded', retryAfterSeconds?: number) =>
    new AppError('PROVIDER_RATE_LIMITED', message, 429, {
      details: { retryAfterSeconds },
      retryable: true,
    }),
  notEligible: (message: string, details?: unknown) =>
    new AppError('NOT_ELIGIBLE', message, 409, { details }),
  policy: (message: string, details?: unknown) => new AppError('POLICY_DENIED', message, 403, { details }),
};

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
