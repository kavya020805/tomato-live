import type { Generated } from 'kysely';
import type { Stop } from './planner.ts';

export interface RouteTables {
  rider_routes: {
    id: Generated<string>;
    rider_id: string;
    order_a: string;
    order_b: string;
    version: Generated<number>;
    state: Generated<'ACTIVE' | 'DELIVERED' | 'CANCELLED' | 'SUPERSEDED'>;
    stops: Stop[];
    meters: number;
    seconds: number;
    decision: object;
    created_at: Generated<Date>;
    updated_at: Generated<Date>;
  };
}
