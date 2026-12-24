import { Type } from '@sinclair/typebox';
import { errorResponse } from '../http-errors.ts';

const header = (type: string, description: string) => ({ type, description });

export const limited = Type.Object(errorResponse.properties, {
  description:
    'RATE_LIMIT_EXCEEDED when distributed limits are enabled and this policy has no allowance.',
  headers: {
    'Retry-After': header('integer', 'Whole seconds until one request fits.'),
    RateLimit: header(
      'string',
      'Policy, remaining requests (r) and seconds to a full allowance (t).',
    ),
    'RateLimit-Policy': header(
      'string',
      'Policy, burst quota (q) and seconds to refill it from empty (w).',
    ),
  },
});

export const undecided = Type.Object(errorResponse.properties, {
  description:
    'RATE_LIMIT_UNAVAILABLE when the shared store cannot decide admission.',
});
