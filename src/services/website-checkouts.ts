import { z } from 'zod';
import type { DateTime } from 'luxon';
import type { DbClient } from '../db/index.js';
import { checkoutScope, providerReference } from './website-input.js';
import { hash, refuse } from './website-store.js';

const opaque = z.string().min(1).max(512).regex(/^[^\u0000-\u001f]+$/);
export const checkoutQuery = z.union([
  z.object({ ...checkoutScope, operation: opaque }).strict(),
  z.object({ ...checkoutScope, providerReference }).strict()
]);
export const checkoutLink = z.object({
  ...checkoutScope, operation: opaque, providerReference, subject: opaque,
  customerId: z.string().regex(/^[a-f0-9]{64}$/), bookingId: z.string().uuid(),
  totalCop: z.number().int().positive(), expiresAt: z.string().datetime({offset:true})
}).strict();

type Query = z.output<typeof checkoutQuery>;
type Binding = z.output<typeof checkoutLink>;
type Link = Omit<Binding, 'customerId'> & { paymentReference: string; publicId: string; status: string };

// Only the authenticated verifier can retrieve an original checkout after the
// reservation expires. Keep the original amount and deadline across rebooking.
export async function findCheckout(tx: DbClient, query: Query, account: string) {
  if (query.account !== account) refuse('wrong_account',403);
  const link = (await tx.query<Link>(`
    SELECT x.order_id AS "bookingId",x.account,x.project,x.subject,x.operation,
      x.provider_reference AS "providerReference",x.total_cop AS "totalCop",
      x.expires_at AS "expiresAt",o.payment_reference AS "paymentReference",o.public_id AS "publicId",o.status
    FROM website_checkouts x JOIN orders o ON o.id=x.order_id
    WHERE x.project=$1 AND x.account=$2 AND
      (x.operation=$3 OR x.provider_reference=$4)`,
    [query.project,account,'operation' in query ? query.operation : null,
      'providerReference' in query ? query.providerReference : null])).rows[0];
  if (!link) refuse('not_found',404);
  return link;
}

// The caller holds the scheduler lock. A replay may recover a prior link but
// cannot change the subject, extend the hold or attach a second operation.
export async function bindCheckout(tx: DbClient, input: Binding, account: string, now: DateTime) {
  if (input.account !== account) refuse('wrong_account',403);
  const { bookingId, project, subject, operation, providerReference, totalCop, expiresAt } = input;
  const row = (await tx.query<{active:boolean; bound:boolean}>(`
    SELECT (o.status='awaiting_payment' AND o.payment_expires_at>$3) AS active,
      EXISTS(SELECT 1 FROM website_checkouts WHERE order_id=o.id) AS bound
    FROM website_bookings b JOIN orders o ON o.id=b.order_id
    WHERE o.id=$1 AND b.customer_key=$2 AND o.total_cop=$4 AND o.payment_expires_at=$5
      AND EXISTS(SELECT 1 FROM payments p WHERE p.order_id=o.id AND p.provider='bold'
        AND p.reference=o.payment_reference)
    FOR UPDATE OF o`,[bookingId,hash(input.customerId),now.toUTC().toISO(),totalCop,expiresAt])).rows[0];
  if (!row || (!row.active && !row.bound)) refuse('checkout_unavailable');
  await tx.query(`INSERT INTO website_checkouts
    (order_id,account,project,subject,operation,provider_reference,total_cop,expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
    [bookingId,account,project,subject,operation,providerReference,totalCop,expiresAt]);
  const match = await findCheckout(tx,{project,account,operation},account).catch(error => {
    if (error?.reason === 'not_found') refuse('checkout_conflict');
    throw error;
  });
  if (match.bookingId !== bookingId || match.subject !== subject || match.providerReference !== providerReference ||
      match.totalCop !== totalCop || +new Date(match.expiresAt)!==Date.parse(expiresAt)) refuse('checkout_conflict');
  return match;
}
