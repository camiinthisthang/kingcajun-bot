import { createHash } from 'node:crypto';
import type { DateTime } from 'luxon';
import type { DbClient } from '../db/index.js';
import type { Destination, Operation, Owned } from './website-input.js';

export const bookingSchema = `
  CREATE TABLE IF NOT EXISTS website_bookings (
    order_id UUID PRIMARY KEY REFERENCES orders(id),
    customer_key TEXT NOT NULL,
    destination JSONB
  );
  CREATE TABLE IF NOT EXISTS website_operations (
    operation_id TEXT PRIMARY KEY,
    customer_key TEXT NOT NULL,
    action TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    offer_revision TEXT UNIQUE,
    response JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
`;

export function refuse(reason: string, status = 409): never {
  throw Object.assign(new Error(reason), { status, reason });
}

export function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export async function lockSchedule(tx: DbClient) {
  const control = await tx.query('SELECT id FROM scheduled_order_control WHERE id=1 FOR UPDATE');
  if (!control.rowCount) refuse('scheduler_unavailable', 503);
}

type StoredOperation = { customer_key: string; fingerprint: string; action: string; response: unknown };

export async function readOperation(tx: DbClient, input: Operation) {
  const result = await tx.query<StoredOperation>(
    'SELECT customer_key, fingerprint, action, response FROM website_operations WHERE operation_id=$1',
    [input.operationId]);
  const previous = result.rows[0];
  if (previous && previous.customer_key !== hash(input.customerId)) refuse('not_found', 404);
  return previous;
}

// Call with the shared scheduler lock held. Reconciliation returns the original
// committed receipt, even if the hold or the offer has since expired.
export async function mutate(tx: DbClient, action: string, input: Operation & { offer?: { revision: string } },
                             run: () => Promise<unknown>) {
  const previous = await readOperation(tx, input);
  const fingerprint = hash(input);
  if (previous) {
    if (previous.action !== action || previous.fingerprint !== fingerprint) refuse('operation_conflict');
    return previous.response;
  }
  const offer = input.offer?.revision ?? null;
  if (offer && (await tx.query('SELECT 1 FROM website_operations WHERE offer_revision=$1', [offer])).rowCount) {
    refuse('offer_used');
  }
  const response = await run();
  await tx.query(`INSERT INTO website_operations
    (operation_id, customer_key, action, fingerprint, offer_revision, response)
    VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
    [input.operationId, hash(input.customerId), action, fingerprint, offer, JSON.stringify(response)]);
  return response;
}

type BookingRow = {
  bookingId: string; publicId: string; status: string; paymentReference: string; paymentStatus: string;
  refundStatus: string | null; disposition: string | null; phone: string; kind: 'pickup' | 'delivery';
  address: string; destination: Destination | null; startsAt: string; endsAt: string; expiresAt: string;
  subtotalCop: number; deliveryFeeCop: number; totalCop: number; windowId: string; updatedAt: string;
};

export async function receipt(tx: DbClient, input: Omit<Owned, 'revision'> & { revision?: string },
                              now: DateTime, lock = false) {
  const row = (await tx.query<BookingRow>(`
    SELECT o.id AS "bookingId",o.public_id AS "publicId",o.status,
      o.payment_reference AS "paymentReference",p.status AS "paymentStatus",
      o.refund_status AS "refundStatus",x.disposition,b.phone,b.kind,b.address,v.destination,
      w.starts_at AS "startsAt",w.ends_at AS "endsAt",o.payment_expires_at AS "expiresAt",
      o.subtotal_cop AS "subtotalCop",o.delivery_fee_cop AS "deliveryFeeCop",o.total_cop AS "totalCop",
      w.id AS "windowId",o.updated_at AS "updatedAt"
    FROM website_bookings v JOIN orders o ON o.id=v.order_id
    JOIN delivery_windows w ON w.id=o.delivery_window_id
    JOIN scheduled_bookings b ON b.order_id=o.id
    JOIN payments p ON p.order_id=o.id AND p.reference=o.payment_reference AND p.provider='bold'
    LEFT JOIN scheduled_cancellations x ON x.order_id=o.id
    WHERE v.order_id=$1 AND v.customer_key=$2 ${lock ? 'FOR UPDATE OF o, p' : ''}`,
    [input.bookingId, hash(input.customerId)])).rows[0];
  if (!row) refuse('not_found', 404);
  if (row.status === 'awaiting_payment' && Date.parse(row.expiresAt) <= now.toMillis()) row.status = 'expired';
  // The scheduler uses a one-minute storage window for a single pickup instant.
  if (row.kind === 'pickup') row.endsAt = row.startsAt;
  const lines = (await tx.query(`SELECT menu_item_id AS "menuItemId", item_name_snapshot AS name,
      quantity::float8 AS quantity, unit_price_cop AS "unitPriceCop", line_total_cop AS "lineTotalCop",
      customization_json AS customization
    FROM order_line_items WHERE order_id=$1 ORDER BY id`, [row.bookingId])).rows;
  const revision = hash([row, lines]);
  if (input.revision && revision !== input.revision) refuse('stale_booking');
  const { windowId, updatedAt, ...details } = row;
  return { ...details, lines, revision };
}
