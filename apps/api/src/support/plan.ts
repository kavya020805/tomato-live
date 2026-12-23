import { intents } from './answer.ts';
import { arrivalRange } from './evidence.ts';
import { definitions, type bindTools, type Name } from './tools.ts';

type Intent = (typeof intents)[number];
const sources = {
  STATUS: 'get_order_status',
  PAYMENT: 'get_order_status',
  TIMELINE: 'get_order_timeline',
  LOCATION: 'get_rider_location',
  ETA: 'get_delivery_eta',
  DISPATCH: 'get_dispatch_history',
  DELAY: 'classify_delay_reason',
} as const satisfies Record<string, Name>;
type Claim = keyof typeof sources;
export type Plan = { intent: Intent; claims: Claim[] };
const primary: Record<Intent, Claim[]> = {
  WHERE_IS_ORDER: ['STATUS', 'LOCATION', 'DISPATCH', 'ETA', 'TIMELINE'],
  DELAY_REASON: ['DELAY'],
  DELIVERY_ETA: ['ETA'],
  ORDER_STATUS: ['STATUS', 'TIMELINE', 'DISPATCH'],
  PAYMENT_STATUS: ['PAYMENT'],
  DELIVERY_COMPLETE: ['STATUS', 'TIMELINE'],
  CANCELLATION_STATUS: ['STATUS', 'TIMELINE'],
  UNKNOWN: ['STATUS'],
};

export function planSchema(used: Name[]) {
  const claims = (Object.keys(sources) as Claim[]).filter((c) =>
    used.includes(sources[c]),
  );
  return {
    type: 'object',
    additionalProperties: false,
    required: ['intent', 'claims'],
    properties: {
      intent: {
        type: 'string',
        enum: intents.filter((i) => primary[i].some((c) => claims.includes(c))),
      },
      claims: { type: 'array', items: { type: 'string', enum: claims } },
    },
  };
}

export function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export class InvalidOutput extends Error {}

export function validatePlan(value: unknown, used: Name[]): Plan {
  if (
    !object(value) ||
    Object.keys(value).length !== 2 ||
    !Array.isArray(value.claims) ||
    value.claims.length > used.length + 1
  )
    throw new InvalidOutput();
  const schema = planSchema(used).properties;
  const intent = schema.intent.enum.find((i) => i === value.intent);
  const claims = value.claims.map((v) => {
    const claim = schema.claims.items.enum.find((c) => c === v);
    if (!claim) throw new InvalidOutput();
    return claim;
  });
  if (
    !intent ||
    new Set(claims).size !== claims.length ||
    !claims.some((c) => primary[intent].includes(c)) ||
    (claims.includes('PAYMENT') && intent !== 'PAYMENT_STATUS') ||
    (intent === 'UNKNOWN' && claims.length !== 1)
  )
    throw new InvalidOutput();
  return { intent, claims };
}

export type Call = { id: string; name: Name };
export function validateCalls(input: unknown): Call[] {
  if (
    !Array.isArray(input) ||
    input.length < 1 ||
    input.length > definitions.length
  )
    throw new InvalidOutput();
  const ids = new Set<string>();
  return input.map((call: unknown) => {
    if (
      !object(call) ||
      call.type !== 'function' ||
      !object(call.function) ||
      Object.keys(call).some(
        (k) => !['id', 'type', 'function', 'index'].includes(k),
      ) ||
      ('index' in call && call.index !== ids.size) ||
      typeof call.id !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(call.id) ||
      ids.has(call.id)
    )
      throw new InvalidOutput();
    ids.add(call.id);
    const fn = call.function;
    const entry = definitions.find((d) => d.name === fn.name);
    // The entire grammar of the registered arguments is an empty JSON object.
    if (
      !entry ||
      Object.keys(fn).length !== 2 ||
      typeof fn.arguments !== 'string' ||
      fn.arguments.length > 64 ||
      !/^[ \t\r\n]*\{[ \t\r\n]*\}[ \t\r\n]*$/.test(fn.arguments)
    )
      throw new InvalidOutput();
    return { id: call.id, name: entry.name };
  });
}

// Project positive lists of fields. No raw tool result crosses the network.
export function compact(name: Name, { run }: ReturnType<typeof bindTools>) {
  switch (name) {
    case 'get_order_status': {
      const { status, payment } = run(name, {});
      return { status, payment };
    }
    case 'get_order_timeline':
      return { milestones: run(name, {}).events.map((e) => e.status) };
    case 'get_rider_location': {
      const { gps } = run(name, {});
      return { gps };
    }
    case 'get_delivery_eta': {
      const eta = run(name, {});
      return { stage: eta.stage, minutes: arrivalRange(eta) ?? null };
    }
    case 'get_dispatch_history': {
      const { active, pending, searching, expired, truncated } = run(name, {});
      return { active, pending, searching, expired, truncated };
    }
    case 'classify_delay_reason': {
      const { code, is_delayed, observed_seconds } = run(name, {});
      return { code, is_delayed, observed_seconds };
    }
  }
}
