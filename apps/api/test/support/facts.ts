import { evidence } from '../../src/support/evidence.ts';
import type { OrderStatus } from '../../src/orders/model.ts';
import type { EtaEvidence } from '../../src/eta/estimate.ts';

export const now = '2026-12-22T10:00:00Z';
export const ago = (seconds: number) =>
  new Date(Date.parse(now) - seconds * 1000).toISOString();
export function facts(
  status: OrderStatus,
  seconds: number,
  options: {
    pending?: boolean;
    assigned?: boolean;
    expired?: number;
    stale?: number;
    stationary?: number;
    missing?: boolean;
  } = {},
) {
  const {
    pending,
    assigned,
    expired = 0,
    stale,
    stationary,
    missing,
  } = options;
  const start = ago(seconds);
  const eta_evidence: EtaEvidence = {
    createdAt: ago(900),
    paidAt: pending || missing ? null : start,
    assignedAt: assigned ? start : null,
    deliveryMeters: 1000,
    riderLegMeters: 500,
    gps:
      !assigned || missing
        ? 'MISSING'
        : stale !== undefined && stale >= 60
          ? 'OFFLINE'
          : 'FRESH',
    movementAt: ago(stationary ?? 0),
    speedMps: null,
    speedSamples: 0,
    multipleAssignments: false,
  };
  return evidence({
    id: 'order',
    active: true,
    refund_required: status === 'CANCELLED' && !pending,
    demo_session: null,
    receipt: assigned && !missing ? new Date(ago(stale ?? 0)) : null,
    dispatch: {
      offers: expired + Number(!!assigned),
      expired,
      pending: false,
      searching: status === 'READY' && !assigned,
      truncated: false,
    },
    state: {
      status,
      version: 1,
      payment_status: pending ? 'PENDING' : 'SUCCEEDED',
      offer_id: null,
      rider_id: null,
      location: null,
      location_revision: null,
      fresh_for_ms: null,
      server_time: now,
      history: missing ? [] : [{ sequence: 1, status, occurred_at: start }],
      eta_evidence,
    },
  });
}
