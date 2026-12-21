import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import type { AppConfig } from '../config.ts';
import type { DatabaseTables } from '../db/database.ts';
import { sendError } from '../http-errors.ts';
import { PaymentError } from './model.ts';
import { webhookSchema, type PaymentEvent } from './schema.ts';
import { settlePayment } from './service.ts';
import { verifySignature } from './signature.ts';

const json =
  /^application\/json[ \t]*(?:;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8")[ \t]*)?$/i;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function parseAuthenticated(body: Buffer): unknown {
  try {
    return JSON.parse(
      utf8.decode(body),
      (key: string, value: unknown, context?: { source?: string }) => {
        // Check the original numeric token before a rounded fraction can pass integer validation.
        if (key === 'amount' && !/^[1-9]\d*$/.test(context?.source ?? ''))
          throw new PaymentError('VALIDATION_ERROR');
        if (key === 'id' && typeof value === 'string' && !value.isWellFormed())
          throw new PaymentError('VALIDATION_ERROR');
        return value;
      },
    );
  } catch {
    throw new PaymentError('VALIDATION_ERROR');
  }
}

export function registerPaymentRoute(
  app: FastifyInstance,
  db: Kysely<DatabaseTables>,
  config: AppConfig,
) {
  app.setErrorHandler((error, _request, reply) => {
    if (!(error instanceof PaymentError)) throw error;
    return sendError(reply, error.statusCode, error.code, error.message);
  });
  app.addHook('onRequest', async (request, reply) => {
    const fields = request.raw.rawHeaders
      .filter((_, index) => index % 2 === 0)
      .map((name) => name.toLowerCase());
    if (
      fields.filter((name) => name === 'content-type').length !== 1 ||
      !json.test(request.headers['content-type'] ?? '') ||
      !/^identity$/i.test(request.headers['content-encoding'] ?? 'identity')
    ) {
      return sendError(
        reply,
        415,
        'UNSUPPORTED_MEDIA_TYPE',
        'The request media type is unsupported.',
      );
    }
    if (fields.filter((name) => name === 'x-signature').length !== 1)
      throw new PaymentError('INVALID_PAYMENT_SIGNATURE');
  });
  app.removeAllContentTypeParsers();
  app.addContentTypeParser<Buffer>(
    'application/json',
    { parseAs: 'buffer' },
    async (request: FastifyRequest, body: Buffer) => {
      const header = request.headers['x-signature'];
      if (typeof header !== 'string' || !verifySignature(header, body, config))
        throw new PaymentError('INVALID_PAYMENT_SIGNATURE');
      return parseAuthenticated(body);
    },
  );
  app.post<{ Body: PaymentEvent }>(
    '/api/payments/webhook',
    { bodyLimit: 8192, schema: webhookSchema },
    async (request) => {
      await settlePayment(db, request.body);
      return { payment_status: 'SUCCEEDED' };
    },
  );
}
