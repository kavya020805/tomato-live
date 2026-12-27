import type { Generated } from 'kysely';
import { Type, type Static } from '@sinclair/typebox';

export const roles = ['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'] as const;
export type Role = (typeof roles)[number];
export const roleSchema = Type.Union(roles.map((role) => Type.Literal(role)));
export const uuidSchema = Type.String({ format: 'uuid' });
export const maxRiderCapacity = 100;

export const actorSchema = Type.Object({
  id: uuidSchema,
  role: roleSchema,
  active: Type.Boolean(),
  created_at: Type.String({ format: 'date-time' }),
});

export type SafeActor = Static<typeof actorSchema>;

export interface IdentityTables {
  actors: {
    id: string;
    role: Role;
    active: Generated<boolean>;
    created_at: Generated<Date>;
    eval_batch_id: string | null;
    demo_session_id: Generated<string | null>;
  };
  rider_profiles: {
    actor_id: string;
    role: Generated<'RIDER'>;
    capacity: number;
  };
  restaurant_profiles: {
    actor_id: string;
    role: Generated<'RESTAURANT'>;
    pickup_location: string;
  };
  customer_profiles: {
    actor_id: string;
    role: Generated<'CUSTOMER'>;
    default_delivery_location: string | null;
  };
  auth_credentials: {
    actor_id: string;
    login_identifier: string;
    password_hash: string;
  };
}

export interface Actor {
  id: string;
  role: Role;
  active: boolean;
  created_at: Date;
}

export function safeActor(actor: Actor): SafeActor {
  return {
    id: actor.id,
    role: actor.role,
    active: actor.active,
    created_at: actor.created_at.toISOString(),
  };
}
