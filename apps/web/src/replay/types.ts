/** The recording format of docs/replay/schema.json, version 1. */

export type Point = { lat: number; lng: number };

export type EvidenceKind = 'observed' | 'simulated';

export type StopType = 'PICKUP' | 'DELIVERY';
export type RouteStop = { order: string; type: StopType };

export type EtaDetail = {
  stage: string;
  method: string;
  remaining_seconds: number;
  lower_seconds: number;
  upper_seconds: number;
  shared: boolean;
};

export type PressureLevel = 'NORMAL' | 'HIGH' | 'CRITICAL';

export type SurgeDetail = {
  waiting: number;
  free_slots: number;
  online_riders: number;
  levels: Partial<Record<PressureLevel, number>>;
  delayed_in_page: number;
};

type Base = { t_ms: number; evidence: EvidenceKind };

export type ReplayEvent = Base &
  (
    | {
        type:
          | 'order_created'
          | 'payment_confirmed'
          | 'order_accepted'
          | 'order_ready'
          | 'order_cancelled';
        order: string;
      }
    | {
        type:
          | 'offer_observed'
          | 'assignment_accepted'
          | 'order_picked_up'
          | 'order_delivered';
        order: string;
        rider: string;
      }
    | {
        type: 'route_confirmed';
        rider: string;
        detail: { version: number; stops: RouteStop[] };
      }
    | { type: 'rider_moved'; rider: string; point: Point }
    | { type: 'eta_observed'; order: string; detail: EtaDetail }
    | { type: 'surge_snapshot'; detail: SurgeDetail }
    | { type: 'rate_limited' | 'fault_injected' | 'run_stopping' }
  );

export type EventType = ReplayEvent['type'];

export type ReplayOrder = {
  alias: string;
  customer: string;
  restaurant: string;
  destination: Point;
  outcome: 'DELIVERED' | 'CANCELLED';
};

export type ReplayMetrics = {
  orders: number;
  delivered: number;
  cancelled: number;
  riders_moved: number;
  confirmed_batches: number;
  reordered_offers: number;
  correctness_violations: number;
  ready_to_offer_p50_ms: number;
  ready_to_offer_p95_ms: number;
  acceptance_to_pickup_p50_ms: number;
  pickup_to_delivery_p50_ms: number;
};

export type ReplayDocument = {
  schema: 'tomato-live-replay';
  schema_version: 1;
  kind: 'recorded_simulation';
  notice: string;
  scenario: {
    name: string;
    layout: string;
    seed: number;
    features: { batching: boolean; surge: boolean; rateLimits: boolean };
    rider_capacity: number;
  };
  source: {
    run_id: string;
    revision: string;
    recorded_at: string;
    reproduce: string;
  };
  clock: {
    duration_ms: number;
    travel_time_scale: number;
    gps_interval_ms: number;
  };
  bounds: { south_west: Point; north_east: Point };
  actors: {
    restaurants: { alias: string; point: Point }[];
    riders: { alias: string; start: Point }[];
    customers: { alias: string }[];
  };
  orders: ReplayOrder[];
  metrics: ReplayMetrics;
  events: ReplayEvent[];
};
