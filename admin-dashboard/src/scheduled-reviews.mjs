// Decisions and receipts are restaurant records. This module never initiates
// a refund. Only an authenticated operator can record a completed one.
// The dashboard and booking process can initialize in either order.
export const reviewSchema = `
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
  ALTER TABLE website_payment_results ADD COLUMN IF NOT EXISTS refund_json JSONB;
  CREATE UNIQUE INDEX IF NOT EXISTS website_movement_refund_reference
    ON website_payment_results ((refund_json->>'reference')) WHERE refund_json IS NOT NULL;
  CREATE TABLE IF NOT EXISTS scheduled_cancellations (
    order_id UUID PRIMARY KEY REFERENCES orders(id),
    disposition TEXT NOT NULL CHECK (disposition IN
      ('cancelled','refund_pending','reschedule','rescheduled','pickup_review')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  ALTER TABLE scheduled_cancellations ADD COLUMN IF NOT EXISTS review_json JSONB;
  ALTER TABLE scheduled_cancellations ADD COLUMN IF NOT EXISTS refund_json JSONB;
  CREATE UNIQUE INDEX IF NOT EXISTS scheduled_refund_reference
    ON scheduled_cancellations ((refund_json->>'reference')) WHERE refund_json IS NOT NULL;
`;

export async function stopOrderMessages(tx, orderId) {
  // A delayed callback must not revive a cancelled website confirmation.
  await tx.query(`UPDATE message_outbox SET status='cancelled' WHERE order_id=$1
    AND (status IN ('pending','failed') OR (status='sending' AND kind='order_confirmation'
      AND EXISTS (SELECT 1 FROM payments WHERE order_id=$1 AND provider='bold')))`, [orderId]);
}

export async function refundsFor(db, date) {
  return (await db.query(`SELECT o.public_id, b.kind, b.starts_at,
      COALESCE(r.amount_cop,o.total_cop) AS total_cop, r.provider_payment_id, r.review_reason
    FROM (
      SELECT order_id, NULL::integer AS amount_cop, NULL::text AS provider_payment_id, NULL::text AS review_reason
      FROM scheduled_cancellations WHERE disposition='refund_pending' AND refund_json IS NULL
      UNION ALL
      SELECT order_id, amount_cop, provider_payment_id, review_reason
      FROM website_payment_results WHERE outcome='review' AND refund_json IS NULL
    ) r JOIN orders o ON o.id=r.order_id JOIN scheduled_bookings b ON b.order_id=o.id
    WHERE (r.provider_payment_id IS NOT NULL OR (o.status='cancelled' AND o.refund_status='pending'))
      AND (b.starts_at AT TIME ZONE 'America/Bogota')::date=$1::date
    ORDER BY b.starts_at,o.public_id,r.provider_payment_id NULLS FIRST`, [date])).rows;
}

function requireReview(condition, message = 'El pedido cambió. Revisa el estado de la cancelación.') {
  if (!condition) throw Object.assign(Error(message), {status:409});
}

async function decidePickup(tx, row, input, actor, at) {
  const {refund, prepared} = input;
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  requireReview(row.kind === 'pickup' && typeof refund === 'boolean' && typeof prepared === 'boolean'
    && reason.length > 0 && reason.length <= 500, 'Indica la preparación, la decisión y el motivo.');
  const saved = row.review_json;
  if (saved) {
    requireReview(saved.reason === reason && saved.refund === refund && saved.prepared === prepared);
    return;
  }
  requireReview(row.status === 'confirmed' && row.disposition === 'pickup_review' && !row.refund_status);
  await tx.query(`UPDATE scheduled_cancellations SET disposition=$2, review_json=$3::jsonb WHERE order_id=$1`,
    [row.id, refund ? 'refund_pending' : 'cancelled', JSON.stringify({actor, at, refund, prepared, reason})]);
  await tx.query(`UPDATE orders SET status='cancelled', cancelled_at=$2, updated_at=$2,
    cancellation_reason=$3, refund_status=$4 WHERE id=$1`,
    [row.id, at, refund ? 'Recogida cancelada con reembolso' : 'Recogida cancelada sin reembolso', refund ? 'pending' : null]);
  await stopOrderMessages(tx, row.id);
}

// The schedule lock serializes both types of receipt. One bank reference
// can settle one movement only, even if the order numbers or amounts match.
async function refundEvidence(tx, saved, input, actor, at) {
  const reference = typeof input.reference === 'string' ? input.reference.trim() : '';
  requireReview(reference.length > 0 && reference.length <= 160 && !/[\u0000-\u001f]/.test(reference),
    'Verifica la referencia del reembolso.');
  if (saved) {
    requireReview(saved.reference === reference && saved.amountCop === input.amountCop);
    return null;
  }
  const prior = await tx.query(`SELECT 1 FROM scheduled_cancellations WHERE refund_json->>'reference'=$1
    UNION ALL SELECT 1 FROM website_payment_results WHERE refund_json->>'reference'=$1`, [reference]);
  requireReview(!prior.rowCount, 'Esa referencia ya pertenece a otro reembolso.');
  return JSON.stringify({actor, at, reference, amountCop:input.amountCop});
}

async function recordRefund(tx, row, input, actor, at) {
  requireReview(row.status === 'cancelled' && row.disposition === 'refund_pending',
    'Verifica la referencia del reembolso y el estado del pedido.');
  const proof = await refundEvidence(tx, row.refund_json, input, actor, at);
  if (!proof) return;
  requireReview(row.refund_status === 'pending');
  await tx.query('UPDATE scheduled_cancellations SET refund_json=$2::jsonb WHERE order_id=$1', [row.id, proof]);
  await tx.query("UPDATE orders SET refund_status='refunded', updated_at=$2 WHERE id=$1", [row.id, at]);
}

async function recordMovementRefund(tx, publicId, input, actor, at) {
  const {providerPaymentId, amountCop} = input;
  requireReview(typeof providerPaymentId === 'string' && providerPaymentId.length > 0);
  const row = (await tx.query(`SELECT o.id, o.status, o.refund_status, m.amount_cop,
      m.review_reason, m.refund_json
    FROM website_payment_results m JOIN orders o ON o.id=m.order_id
    WHERE o.public_id=$1 AND m.provider_payment_id=$2 AND m.outcome='review'
    FOR UPDATE OF o,m`, [publicId, providerPaymentId])).rows[0];
  requireReview(row && row.amount_cop === amountCop, 'Verifica el pedido, el movimiento y el valor recibido.');
  const proof = await refundEvidence(tx, row.refund_json, input, actor, at);
  if (!proof) return;
  await tx.query('UPDATE website_payment_results SET refund_json=$2::jsonb WHERE provider_payment_id=$1',
    [providerPaymentId, proof]);
  if (row.review_reason === 'additional_payment') {
    // Older deployments flagged the whole order for an extra payment. Clear
    // only that obsolete flag. Never change the original cancellation receipt.
    if (row.refund_status === 'pending') {
      await tx.query(`UPDATE orders SET refund_status=NULL,updated_at=$2
        WHERE id=$1 AND status IN ('confirmed','fulfilled') AND refund_status='pending'
          AND NOT EXISTS (SELECT 1 FROM scheduled_cancellations WHERE order_id=$1 AND disposition='refund_pending')
          AND NOT EXISTS (SELECT 1 FROM website_payment_results WHERE order_id=$1 AND outcome='review' AND refund_json IS NULL)`,
        [row.id, at]);
    }
    return;
  }
  // This was the original uncredited payment. A refund never restores its hold.
  requireReview(['expired','cancelled','payment_review'].includes(row.status));
  if (row.status === 'payment_review') {
    await tx.query(`UPDATE orders SET status='cancelled', refund_status='refunded',
      cancellation_reason='Pago en revisión devuelto', cancelled_at=$2, updated_at=$2 WHERE id=$1`, [row.id, at]);
    await stopOrderMessages(tx, row.id);
  } else {
    await tx.query("UPDATE orders SET refund_status='refunded',updated_at=$2 WHERE id=$1", [row.id, at]);
  }
}

export async function resolveCancellation(db, publicId, input, actor) {
  requireReview(actor && input && ['decidePickup','recordRefund','recordMovementRefund'].includes(input.action));
  return db.transaction(async tx => {
    await tx.query('SELECT id FROM scheduled_order_control WHERE id=1 FOR UPDATE');
    const at = new Date().toISOString();
    if (input.action === 'recordMovementRefund') {
      await recordMovementRefund(tx, publicId, input, actor, at);
      return {publicId, action:input.action, providerPaymentId:input.providerPaymentId};
    }
    requireReview(input.providerPaymentId === undefined);
    const row = (await tx.query(`SELECT o.id, o.status, o.total_cop, o.refund_status, b.kind, r.disposition,
      r.review_json, r.refund_json,
      (SELECT sum(amount_cop) FROM payments p
      WHERE p.order_id=o.id AND p.status='confirmed') AS paid
      FROM orders o JOIN scheduled_bookings b ON b.order_id=o.id
      JOIN scheduled_cancellations r ON r.order_id=o.id WHERE o.public_id=$1 FOR UPDATE OF o,r`, [publicId])).rows[0];
    requireReview(row && Number(row.paid) === row.total_cop && input.amountCop === row.total_cop);
    if (input.action === 'decidePickup') await decidePickup(tx, row, input, actor, at);
    else await recordRefund(tx, row, input, actor, at);
    return {publicId, action:input.action};
  });
}
