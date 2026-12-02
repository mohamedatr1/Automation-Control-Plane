import pino from 'pino';
import type { AppConfig } from '../config.js';

export type Logger = pino.Logger;

export function createLogger(config: AppConfig): Logger {
  return pino({
    level: config.nodeEnv === 'test' ? 'silent' : config.isProduction ? 'info' : 'debug',
    base: { service: 'automation-control-plane' },
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-api-key"]',
        'req.headers["x-n8n-api-key"]',
        'req.headers["x-csrf-token"]',
        'res.headers["set-cookie"]',
        '*.password',
        '*.apiKey',
        '*.secret',
        '*.token',
        'body.password',
        'body.apiKey',
        'body.token',
        'config.apiKey',
      ],
      censor: '[REDACTED]',
    },
    serializers: {
      err: pino.stdSerializers.err,
      req: (req) => ({
        method: req.method,
        url: req.url,
        remoteAddress: req.ip,
      }),
    },
  });
}
