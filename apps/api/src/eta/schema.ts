import { Type } from '@sinclair/typebox';
import { etaReasons, etaStages, type DeliveryEta } from './estimate.ts';

export const etaExample: DeliveryEta = {
  stage: 'TO_CUSTOMER',
  method: 'GEOGRAPHIC_ESTIMATE',
  confidence: 'MEDIUM',
  reason: null,
  remaining_seconds: 270,
  lower_seconds: 195,
  upper_seconds: 345,
  estimated_arrival_at: '2026-12-22T10:34:30.000Z',
  updated_at: '2026-12-22T10:30:00.000Z',
};

const seconds = Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]);
const time = Type.String({ format: 'date-time' });

export const etaSchema = Type.Object(
  {
    stage: Type.Union(etaStages.map((stage) => Type.Literal(stage))),
    method: Type.Union([
      Type.Literal('GEOGRAPHIC_ESTIMATE'),
      Type.Literal('ACTUAL'),
      Type.Literal('UNAVAILABLE'),
    ]),
    shared_delivery: Type.Optional(Type.Literal(true)),
    confidence: Type.Union([
      Type.Literal('LOW'),
      Type.Literal('MEDIUM'),
      Type.Null(),
    ]),
    reason: Type.Union([
      ...etaReasons.map((reason) => Type.Literal(reason)),
      Type.Null(),
    ]),
    remaining_seconds: seconds,
    lower_seconds: seconds,
    upper_seconds: seconds,
    estimated_arrival_at: Type.Union([time, Type.Null()]),
    updated_at: time,
  },
  {
    additionalProperties: false,
    examples: [etaExample],
    description:
      'Delivery ETA with heuristic bounds in seconds. Unavailable stages have null timing fields.',
  },
);
