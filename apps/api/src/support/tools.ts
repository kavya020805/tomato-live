import { classify } from './delay.ts';
import type { Evidence } from './evidence.ts';

const parameters = {
  type: 'object',
  properties: {},
  required: [],
  additionalProperties: false,
} as const;
function tool<N extends string, T>(
  name: N,
  description: string,
  read: (facts: Evidence) => T,
) {
  return { name, description, parameters, read };
}
const registry = [
  tool(
    'get_order_status',
    'Read lifecycle, payment and refund review status',
    (f) => f.order,
  ),
  tool(
    'get_order_timeline',
    'Read ordered transitions and settlement and assignment times',
    (f) => f.timeline,
  ),
  tool(
    'get_rider_location',
    'Check location freshness and movement without coordinates',
    (f) => f.location,
  ),
  tool(
    'get_delivery_eta',
    'Read the current delivery estimate and uncertainty',
    (f) => f.eta,
  ),
  tool(
    'get_dispatch_history',
    'Inspect recent offer counts and assignment presence',
    (f) => f.dispatch,
  ),
  tool(
    'classify_delay_reason',
    'Evaluate current conditions and stage allowances',
    classify,
  ),
] as const;
export const definitions = registry.map(
  ({ name, description, parameters }) => ({ name, description, parameters }),
);
type Entry = (typeof registry)[number];
export type Name = Entry['name'];
export function bindTools(facts: Evidence) {
  const results = new Map<Name, unknown>();
  function run<N extends Name>(
    name: N,
    args: Record<string, never>,
  ): ReturnType<Extract<Entry, { name: N }>['read']>;
  function run(name: unknown, args: unknown): unknown;
  function run(name: unknown, args: unknown) {
    const entry = registry.find((t) => t.name === name);
    if (
      !entry ||
      !args ||
      typeof args !== 'object' ||
      Object.getPrototypeOf(args) !== Object.prototype ||
      Reflect.ownKeys(args).length
    )
      throw new Error('Invalid support tool call');
    if (!results.has(entry.name)) results.set(entry.name, entry.read(facts));
    return results.get(entry.name);
  }
  return { run, used: () => [...results.keys()] };
}
