import type { FastifyInstance, FastifyReply } from 'fastify';
import { Type } from '@sinclair/typebox';

export const errorResponse = Type.Object({
  error: Type.Object({
    code: Type.String(),
    message: Type.String(),
    request_id: Type.String(),
  }),
});

export function sendError(
  reply: FastifyReply,
  status: number,
  code: string,
  message: string,
) {
  return reply
    .code(status)
    .send({ error: { code, message, request_id: reply.request.id } });
}

export function registerErrorHandlers(app: FastifyInstance) {
  app.setNotFoundHandler((_request, reply) => {
    return sendError(reply, 404, 'NOT_FOUND', 'Route not found.');
  });

  app.setErrorHandler((error, request, reply) => {
    const status =
      error instanceof Error &&
      'statusCode' in error &&
      typeof error.statusCode === 'number'
        ? error.statusCode
        : undefined;
    if (status === 400) {
      return sendError(
        reply,
        400,
        'VALIDATION_ERROR',
        'The request is invalid.',
      );
    }
    if (status === 413) {
      return sendError(
        reply,
        413,
        'PAYLOAD_TOO_LARGE',
        'The request body is too large.',
      );
    }
    if (status === 415) {
      return sendError(
        reply,
        415,
        'UNSUPPORTED_MEDIA_TYPE',
        'The request media type is unsupported.',
      );
    }
    if (status === 429) {
      return sendError(reply, 429, 'TOO_MANY_REQUESTS', 'Try again shortly.');
    }
    if (
      status !== undefined &&
      Number.isInteger(status) &&
      status >= 400 &&
      status < 500
    ) {
      return sendError(
        reply,
        status,
        'REQUEST_REJECTED',
        'The request was rejected.',
      );
    }

    request.log.error({ err: error }, 'Request failed');
    return sendError(
      reply,
      500,
      'INTERNAL_ERROR',
      'An unexpected error occurred.',
    );
  });
}
