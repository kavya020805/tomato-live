import type { Generated } from 'kysely';

export interface DemoTables {
  demo_sessions: {
    id: string;
    created_at: Generated<Date>;
    expires_at: Date;
    closed_at: Date | null;
  };
}

/** Enough for a shared delivery and a small queue, and no more. */
export const maxOrdersPerSession = 4;
export const endedReason = 'Demonstration session ended';

// Fixed places in Ahmedabad. Short legs keep one delivery near a minute at the
// normal five second ping interval.
export const places = {
  restaurant: { lat: 23.0337, lng: 72.5569 },
  customer: { lat: 23.0366, lng: 72.5608 },
  rider: { lat: 23.0325, lng: 72.5555 },
} as const;
