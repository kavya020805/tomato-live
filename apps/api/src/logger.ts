import pino, { type DestinationStream } from 'pino';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { LogLevel } from './config.ts';

export function createLogger(level: LogLevel, destination?: DestinationStream) {
  return pino(
    {
      level,
      serializers: {
        // URLs, bodies and client headers may contain credentials or customer data.
        req: (request: FastifyRequest) => ({ method: request.method }),
        res: (reply: FastifyReply) => ({ statusCode: reply.statusCode }),
        err: (error: unknown) => ({
          code:
            error instanceof Error &&
            'code' in error &&
            typeof error.code === 'string' &&
            /^[A-Z0-9_]{1,40}$/.test(error.code)
              ? error.code
              : 'UNCLASSIFIED',
        }),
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
