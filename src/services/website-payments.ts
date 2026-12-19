import { randomUUID } from 'node:crypto';
import type { DateTime } from 'luxon';
import type { z } from 'zod';
import type { DbClient } from '../db/index.js';
import type { PaymentService } from './payments.js';
import type { payment } from './website-input.js';
import { refuse } from './website-store.js';

type WebsitePayment = z.infer<typeof payment>;
type Outcome = 'confirmed' | 'review';

// webhook_events retains each notification. A movement can have many notifications
// but only one outcome, including when the booking has since changed.
export const paymentSchema = `
  CREATE TABLE IF NOT EXISTS website_payment_results (
    provider_payment_id TEXT PRIMARY KEY,
    order_id UUID NOT NULL REFERENCES orders(id),
    account TEXT NOT NULL,
    reference TEXT NOT NULL,
    amount_cop INTEGER NOT NULL CHECK (amount_cop > 0),
    outcome TEXT NOT NULL CHECK (outcome IN ('confirmed','review')),
    review_reason TEXT,
    recorded_at TIMESTAMPTZ NOT NULL,
    CHECK ((outcome = 'review') = (review_reason IS NOT NULL))
  );
  CREATE INDEX IF NOT EXISTS website_payment_results_order_idx ON website_payment_results(order_id);
  CREATE UNIQUE INDEX IF NOT EXISTS website_one_confirmed_payment ON website_payment_results(order_id)
    WHERE outcome='confirmed';
`;

// The authenticated payment endpoint holds the scheduling lock for this transaction.
export async function recordWebsitePayment(tx: DbClient, service: PaymentService, input: WebsitePayment, now: DateTime) {
  const bookingId = input.bookingId.toLowerCase();
  const { account, providerPaymentId, eventId, reference, amountCop, status, currency } = input;
  const payload = JSON.stringify({ bookingId, account, providerPaymentId, eventId, reference, amountCop, status, currency });
  const at = now.toUTC().toISO();
  const claimed = await tx.query(`
    INSERT INTO webhook_events (id, provider, provider_event_id, payload_json, received_at, processed_at)
    VALUES ($1, 'bold', $2, $3::jsonb, $4, $4)
    ON CONFLICT (provider, provider_event_id) DO NOTHING RETURNING id
  `, [randomUUID(), eventId, payload, at]);
  if (!claimed.rowCount) {
    const sameEvent = await tx.query(`
      SELECT 1 FROM webhook_events WHERE provider='bold' AND provider_event_id=$1 AND payload_json=$2::jsonb
    `, [eventId, payload]);
    if (!sameEvent.rowCount) refuse('payment_conflict');
  }

  const prior = (await tx.query<{matches: boolean; outcome: Outcome}>(`
    SELECT order_id::text=$2 AND account=$3 AND reference=$4 AND amount_cop=$5 AS matches, outcome
    FROM website_payment_results WHERE provider_payment_id=$1
  `, [providerPaymentId, bookingId, account, reference, amountCop])).rows[0];
  if (prior) {
    if (!prior.matches) refuse('payment_conflict');
    return { bookingId, outcome: prior.outcome };
  }
  if (!claimed.rowCount) refuse('payment_conflict');

  const booking = (await tx.query<{reference: string; order_status: string; already_received: boolean}>(`
    SELECT p.reference, o.status AS order_status,
           EXISTS (SELECT 1 FROM payments WHERE order_id=o.id AND status IN ('confirmed','amount_mismatch'))
           OR EXISTS (SELECT 1 FROM website_payment_results WHERE order_id=o.id) AS already_received
    FROM website_bookings b JOIN orders o ON o.id=b.order_id
    JOIN payments p ON p.order_id=o.id AND p.provider='bold' AND p.reference=o.payment_reference
    WHERE b.order_id=$1 FOR UPDATE OF o,p
  `, [bookingId])).rows[0];
  if (!booking) refuse('not_found', 404);
  if (booking.reference !== reference) refuse('payment_conflict');

  let reason: string | null = null;
  if (booking.already_received || ['confirmed','fulfilled','payment_review'].includes(booking.order_status)) {
    // Keep the credited payment and the booking intact. Staff can reconcile the
    // extra movement from its own result and the existing pending-refunds queue.
    reason = 'additional_payment';
    await tx.query("UPDATE orders SET refund_status='pending', updated_at=$2 WHERE id=$1", [bookingId, at]);
  } else {
    const result = await service.confirmWebsite(tx, { orderId: bookingId, account, providerPaymentId, eventId, reference, amountCop }, now);
    if (!result.confirmed) {
      reason = result.cancelled ? 'cancelled' : result.late ? 'expired' : result.mismatch ? 'amount_mismatch' : 'payment_review';
    }
  }

  const outcome: Outcome = reason ? 'review' : 'confirmed';
  await tx.query(`
    INSERT INTO website_payment_results
      (provider_payment_id, order_id, account, reference, amount_cop, outcome, review_reason, recorded_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
  `, [providerPaymentId, bookingId, account, reference, amountCop, outcome, reason, at]);
  return { bookingId, outcome };
}
