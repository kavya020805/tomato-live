import { sql, type Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { PaymentError } from './model.ts';
import type { PaymentEvent } from './schema.ts';

export async function settlePayment(
  db: Kysely<DatabaseTables>,
  event: PaymentEvent,
) {
  const { order_id, amount } = event.data;
  await db
    .transaction()
    .setIsolationLevel('read committed')
    .execute(async (tx) => {
      const order = await tx
        .selectFrom('orders')
        .select(['id', 'total', 'payment_status', 'status'])
        .where('id', '=', order_id)
        .forUpdate()
        .executeTakeFirst();
      if (!order) throw new PaymentError('ORDER_NOT_FOUND');

      // Classify retries before checking current order state, including after cancellation.
      const existing = await tx
        .selectFrom('payment_events')
        .select(['order_id', 'amount', 'event_type'])
        .where('event_id', '=', event.id)
        .executeTakeFirst();
      if (existing) {
        const same =
          existing.order_id === order.id &&
          existing.amount === amount &&
          existing.event_type === event.type;
        throw new PaymentError(
          same ? 'PAYMENT_EVENT_REPLAYED' : 'PAYMENT_EVENT_CONFLICT',
        );
      }
      if (order.payment_status === 'SUCCEEDED')
        throw new PaymentError('ORDER_ALREADY_PAID');
      if (order.total !== amount)
        throw new PaymentError('PAYMENT_AMOUNT_MISMATCH');

      const cancelled = order.status === 'CANCELLED';
      const evidence = await tx
        .insertInto('payment_events')
        .values({
          event_id: event.id,
          order_id: order.id,
          event_type: event.type,
          amount,
          after_cancellation: cancelled,
        })
        .onConflict((oc) => oc.column('event_id').doNothing())
        .returning('processed_at')
        .executeTakeFirst();
      // Same-order contenders serialize above. Only a different order can win this ID during the insert.
      if (!evidence) throw new PaymentError('PAYMENT_EVENT_CONFLICT');

      await tx
        .updateTable('orders')
        .set({
          payment_status: 'SUCCEEDED',
          refund_required: cancelled,
          updated_at: sql<Date>`statement_timestamp()`,
        })
        .where('id', '=', order.id)
        .returning('id')
        .executeTakeFirstOrThrow();
    });
}
