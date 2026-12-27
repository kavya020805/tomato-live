import pino, { type DestinationStream } from 'pino';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { LogLevel } from './config.ts';

// The driver reports these limits without a code. Name them, or an exhausted
// pool looks like any other failure in the log.
const limits = new Map([
  ['timeout exceeded when trying to connect', 'POOL_ACQUIRE_TIMEOUT'],
  ['Query read timeout', 'QUERY_READ_TIMEOUT'],
]);

function errorCode(error: unknown) {
  if (!(error instanceof Error)) return 'UNCLASSIFIED';
  if (
    'code' in error &&
    typeof error.code === 'string' &&
    /^[A-Z0-9_]{1,40}$/.test(error.code)
  )
    return error.code;
  return limits.get(error.message) ?? 'UNCLASSIFIED';
}

export function createLogger(level: LogLevel, destination?: DestinationStream) {
  return pino(
    {
      level,
      serializers: {
        // URLs, bodies and client headers may contain credentials or customer data.
        req: (request: FastifyRequest) => ({ method: request.method }),
        res: (reply: FastifyReply) => ({ statusCode: reply.statusCode }),
        err: (error: unknown) => ({ code: errorCode(error) }),
      },
      redact: {
        remove: true,
        paths: [
          'req.headers',
          'req.body',
          'res.headers',
          'headers',
          'body',
          'databaseUrl',
          'password',
          'token',
          'access_token',
          'password_hash',
          'authorization',
          'jwtSecret',
          'apiKey',
          'supportAI.apiKey',
          'GROQ_API_KEY',
          'paymentWebhookSecret',
          'PAYMENT_WEBHOOK_SECRET',
          'signature',
          '["x-signature"]',
          'rawBody',
          'secret',
        ],
      },
    },
    destination,
  );
}
