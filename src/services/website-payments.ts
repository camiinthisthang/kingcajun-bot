import { randomUUID } from 'node:crypto';
import type { DateTime } from 'luxon';
import type { z } from 'zod';
import type { DbClient } from '../db/index.js';
import type { PaymentService } from './payments.js';
import type { payment } from './website-input.js';
import { refuse } from './website-store.js';

type WebsitePayment = z.infer<typeof payment>;
type Outcome = 'confirmed' | 'review';

function decision(bookingId: string, outcome: Outcome, reason: string | null) {
  if (outcome === 'confirmed') return { bookingId, outcome };
  // A timely flagged payment remains in review and continues occupying its
  // original slot. A late receipt must never cause a second reservation.
  return { bookingId, outcome, capacityHeld: reason === 'amount_mismatch' || reason === 'payment_review' };
}

// webhook_events retains each notification. A movement can have many notifications
// but only one outcome, including when the booking has since changed.
export const paymentSchema = `
  CREATE TABLE IF NOT EXISTS website_checkouts (
    order_id UUID PRIMARY KEY REFERENCES website_bookings(order_id),
    account TEXT NOT NULL,
    project TEXT NOT NULL,
    subject TEXT NOT NULL,
    operation TEXT NOT NULL,
    provider_reference TEXT NOT NULL,
    total_cop INTEGER NOT NULL CHECK (total_cop > 0),
    expires_at TIMESTAMPTZ NOT NULL,
    UNIQUE (project, operation),
    UNIQUE (project, subject),
    UNIQUE (account, provider_reference)
  );
`;

function paymentEvent(input: WebsitePayment) {
  const { account, project, providerReference, providerPaymentId, eventId, reference, amountCop, status, currency } = input;
  return JSON.stringify({ bookingId: input.bookingId.toLowerCase(), account, project, providerReference,
    providerPaymentId, eventId, reference, amountCop, status, currency,
    ...(input.reviewRequired && {reviewRequired:true}) });
}

// A booking status does not identify which of its transfers was accepted.
// Only a committed event joined to its original binding and durable result
// proves this exact report, including the review flag.
export async function readWebsitePayment(tx: DbClient, input: WebsitePayment) {
  const { bookingId, account, project, providerReference, providerPaymentId, eventId, reference, amountCop } = input;
  const result = (await tx.query<{payment: WebsitePayment; outcome: Outcome; review_reason: string | null}>(`
    SELECT e.payload_json AS payment, r.outcome, r.review_reason
    FROM website_payment_results r
    JOIN website_checkouts x ON x.order_id=r.order_id AND x.account=r.account
    JOIN webhook_events e ON e.provider='bold' AND e.provider_event_id=$8 AND e.payload_json=$9::jsonb
    WHERE r.provider_payment_id=$1 AND r.order_id=$2 AND r.account=$3 AND r.reference=$4
      AND r.amount_cop=$5 AND x.project=$6 AND x.provider_reference=$7
  `, [providerPaymentId, bookingId, account, reference, amountCop, project, providerReference, eventId, paymentEvent(input)])).rows[0];
  if (!result) refuse('not_found', 404);
  return { ...decision(result.payment.bookingId, result.outcome, result.review_reason), payment: result.payment };
}

// The authenticated payment endpoint holds the scheduling lock for this transaction.
export async function recordWebsitePayment(tx: DbClient, service: PaymentService, input: WebsitePayment, now: DateTime) {
  const bookingId = input.bookingId.toLowerCase();
  const { account, project, providerReference, providerPaymentId, eventId, reference, amountCop } = input;
  // Check the original terms even on replay. A matching late, cancelled or
  // short payment still needs to be recorded for staff to reconcile.
  const booking = (await tx.query<{reference: string; bound: boolean; order_status: string; already_received: boolean}>(`
    SELECT p.reference, x.order_id IS NOT NULL AS bound, o.status AS order_status,
           EXISTS (SELECT 1 FROM payments WHERE order_id=o.id AND status IN ('confirmed','amount_mismatch'))
           OR EXISTS (SELECT 1 FROM website_payment_results WHERE order_id=o.id) AS already_received
    FROM website_bookings b JOIN orders o ON o.id=b.order_id
    JOIN payments p ON p.order_id=o.id AND p.provider='bold' AND p.reference=o.payment_reference
    LEFT JOIN website_checkouts x ON x.order_id=b.order_id
      AND x.account=$2 AND x.project=$3 AND x.provider_reference=$4
      AND x.total_cop=o.total_cop AND x.total_cop=p.amount_cop AND x.expires_at=o.payment_expires_at
    WHERE b.order_id=$1 FOR UPDATE OF o,p
  `, [bookingId, account, project, providerReference])).rows[0];
  if (!booking) refuse('not_found', 404);
  if (!booking.bound || booking.reference !== reference) refuse('payment_conflict');

  const payload = paymentEvent(input);
  const at = now.toUTC().toISO();
  const claimed = await tx.query(`
    INSERT INTO webhook_events (id, provider, provider_event_id, payload_json, received_at, processed_at)
    VALUES ($1, 'bold', $2, $3::jsonb, $4, $4)
    ON CONFLICT (provider, provider_event_id) DO NOTHING RETURNING id
  `, [randomUUID(), eventId, payload, at]);
  if (!claimed.rowCount) {
    const sameEvent = await tx.query(`
      SELECT 1 FROM webhook_events WHERE provider='bold' AND provider_event_id=$1
        AND (payload_json=$2::jsonb OR payload_json=($2::jsonb - 'project' - 'providerReference'))
    `, [eventId, payload]);
    if (!sameEvent.rowCount) refuse('payment_conflict');
  }

  const prior = (await tx.query<{matches: boolean; outcome: Outcome; review_reason: string | null}>(`
    SELECT order_id::text=$2 AND account=$3 AND reference=$4 AND amount_cop=$5 AS matches, outcome, review_reason
    FROM website_payment_results WHERE provider_payment_id=$1
  `, [providerPaymentId, bookingId, account, reference, amountCop])).rows[0];
  if (prior) {
    if (!prior.matches) refuse('payment_conflict');
    return decision(bookingId, prior.outcome, prior.review_reason);
  }
  if (!claimed.rowCount) refuse('payment_conflict');

  let reason: string | null = null;
  if (booking.already_received || ['confirmed','fulfilled','payment_review'].includes(booking.order_status)) {
    // The extra receipt has its own refund record. Marking the original
    // order as refund-pending would block a valid cancellation or pickup.
    reason = 'additional_payment';
  } else {
    const result = await service.confirmWebsite(tx, { orderId: bookingId, account, providerPaymentId, eventId, reference, amountCop, reviewRequired:input.reviewRequired }, now);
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
  return decision(bookingId, outcome, reason);
}
