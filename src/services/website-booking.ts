import { checkStock } from '../../admin-dashboard/src/order-extras.mjs';
import { restaurantAddress } from './restaurant-information.js';
import { createHmac } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DateTime } from 'luxon';
import {
  availableScheduledTimes, localTime, policy, prepareScheduledCheckout,
  replaceScheduledCheckout, validPoint, ZONE
} from '../../admin-dashboard/src/scheduled-orders.mjs';
import type { DbClient } from '../db/index.js';
import type { Runtime } from '../runtime.js';
import { coverageSnapshot } from './delivery-coverage.js';
import { loadCartItems, type CreateOrderInput } from './orders.js';
import { cancelScheduled } from './scheduled-cancellation.js';
import { availability, type Cancellation, type Commitment, type Destination, type Selection } from './website-input.js';
import { hash, receipt, refuse } from './website-store.js';

type Schedule = NonNullable<CreateOrderInput['scheduled']>;
type Credentials = { key: string; coverageRevision: string };
type Option = { startsAt: string; recommended: boolean };

function destinationFor(destination: Destination, revision: string, startsAt: string) {
  const { street, unit, neighborhood, area, municipality, point, coverage } = destination;
  if (!validPoint(point) || coverage.revision !== revision) refuse('review_destination');
  // The authenticated website supplies the pin-to-boundary decision. The bot's
  // independently maintained map labels also determine WhatsApp grouping.
  const assessed = coverageSnapshot({ municipality, area });
  if (assessed.status !== 'inside') refuse('review_destination');
  const address = [street, unit, neighborhood, municipality].join(', ');
  const scheduled: Schedule = {
    kind: 'delivery', startsAt, address, area: assessed.label, point, pinConfirmed: true
  };
  return { assessed, scheduled };
}

async function review(tx: DbClient, input: Selection, now: DateTime<true>, config: Credentials, lock: boolean) {
  if ('bookingId' in input) {
    const original = await receipt(tx, input, now, lock);
    if (original.kind !== 'delivery' || original.status !== 'cancelled' ||
        original.disposition !== 'reschedule' || original.paymentStatus !== 'confirmed' ||
        original.refundStatus || !original.destination) refuse('replacement_unavailable');
    if (localTime(input.startsAt).startOf('day') <= localTime(original.startsAt).startOf('day')) {
      refuse('choose_later_date');
    }
    // Re-check the same stop when the coverage map has changed. The website
    // must obtain fresh evidence before requesting a new offer. Never migrate
    // the saved decision or spend the credit on a different address.
    const destination = input.destination ?? original.destination;
    if (!isDeepStrictEqual(destination, { ...original.destination, coverage: destination.coverage })) {
      refuse('review_destination');
    }
    const route = destinationFor(destination, config.coverageRevision, input.startsAt);
    return { ...route, original, menu: null };
  }
  const version = (await tx.query<{ version: number }>(
    'SELECT version FROM costing_state WHERE id=1 FOR SHARE')).rows[0]?.version ?? 0;
  if (version !== input.expectedMenuVersion) refuse('review_menu');
  const items = await loadCartItems(tx, input.cart, true, 'website');
  // The scheduled catalog can be republished while its version is still zero.
  const menu = hash(items.sort((a,b) => a.id.localeCompare(b.id)));
  if (input.kind === 'delivery') {
    return { ...destinationFor(input.destination, config.coverageRevision, input.startsAt), menu };
  }
  const scheduled: Schedule = {
    kind: 'pickup', startsAt: input.startsAt, address: restaurantAddress
  };
  return { scheduled, assessed: coverageSnapshot({ municipality: null, area: null }, 'pickup'), menu };
}

function sign(key: string, input: Selection, menu: string | null, expiresAt: string) {
  return createHmac('sha256', key).update(JSON.stringify([input, menu, expiresAt])).digest('hex');
}

export async function offers(tx: DbClient, input: Selection, config: Credentials, now: DateTime<true>) {
  const { scheduled, menu } = await review(tx, input, now, config, false);
  const requested = localTime(input.startsAt);
  const candidates = await availableScheduledTimes(tx, {
    ...scheduled, date: requested.toISODate(), requestedAt: input.startsAt
  }, now);
  const times = candidates.flatMap(({ startsAt, recommended }) => startsAt ? [{ startsAt, recommended }] : []);
  const distance = (time: Option) => Math.abs(Date.parse(time.startsAt) - requested.toMillis());
  const recommended = (time: Option) => time.recommended && distance(time) <= 60 * 60_000;
  const expiresAt = now.plus({ minutes: 5 }).toUTC().toISO()!;
  function present(time: Option) {
    const { startsAt } = time;
    const endsAt = scheduled.kind === 'delivery'
      ? DateTime.fromISO(startsAt).plus({ minutes: policy.arrivalMinutes }).toUTC().toISO() : startsAt;
    const revision = sign(config.key, { ...input, startsAt }, menu, expiresAt);
    return { startsAt, endsAt, recommended: recommended(time), offer: { revision, expiresAt } };
  }
  const exact = times.find(time => time.startsAt === input.startsAt);
  const alternatives = times.filter(time => time !== exact)
    .sort((a,b) => Number(recommended(b)) - Number(recommended(a)) || distance(a) - distance(b))
    .slice(0, 2).map(present);
  return { requested: exact ? present(exact) : null, alternatives };
}

export async function reserve(tx: DbClient, runtime: Runtime, commitment: Commitment,
                              config: Credentials, now: DateTime<true>) {
  const { operationId, offer, holdUntil, ...selection } = { holdUntil: undefined as string | undefined, ...commitment };
  if (holdUntil && Date.parse(holdUntil) <= now.toMillis()) refuse('expired_hold');
  const input = availability.parse(selection);
  if (Date.parse(offer.expiresAt) <= now.toMillis()) refuse('expired_offer');
  const result = await review(tx, input, now, config, true);
  if (sign(config.key, input, result.menu, offer.expiresAt) !== offer.revision) refuse('review_order');
  const { scheduled, assessed } = result;
  const key = 'web:' + hash(operationId);
  const at = now.toUTC().toISO()!;
  if ('original' in result && result.original) {
    const { bookingId, phone, publicId } = result.original;
    const prepared = await prepareScheduledCheckout(tx, scheduled, phone, key, now);
    if (prepared.prior) refuse('operation_conflict');
    // Cancellation released both the driver reservation and inventory.
    const lines = await tx.query(`SELECT i.slug, l.quantity FROM order_line_items l
      JOIN menu_items i ON i.id=l.menu_item_id WHERE l.order_id=$1`, [bookingId]);
    await checkStock(tx, lines.rows, now.toJSDate());
    await replaceScheduledCheckout(tx, prepared, bookingId, phone, key, { orderId: bookingId, publicId });
    await tx.query(`UPDATE scheduled_cancellations SET disposition='rescheduled' WHERE order_id=$1`, [bookingId]);
    await tx.query(`UPDATE orders SET status='confirmed',cancelled_at=NULL,cancellation_reason=NULL,
                    updated_at=$2 WHERE id=$1`, [bookingId, at]);
    if ('bookingId' in input && input.destination) {
      await tx.query('UPDATE website_bookings SET destination=$1::jsonb WHERE order_id=$2',
        [JSON.stringify(input.destination), bookingId]);
    }
    await runtime.paymentEvents.queueWebsiteReplacement(tx, bookingId, now);
    return receipt(tx, { customerId: input.customerId, bookingId }, now);
  }
  if (!('kind' in input)) refuse('replacement_unavailable');
  const deliveryCoverage = input.kind === 'pickup' ? {
    ...assessed, pickupArrival: {
      estimatedAt: input.startsAt, localTime: localTime(input.startsAt).toFormat('HH:mm'), timeZone: ZONE
    }
  } : {
    ...assessed, method: 'delivery' as const,
    dispatchLocation: { ...scheduled.point, source: 'customer_confirmed', sourceAddress: scheduled.address,
      revision: key, updatedAt: at },
    locationConfirmation: { status: 'confirmed', at, pointRevision: key }
  };
  const created = await runtime.orders.createWebsite(tx, {
    holdUntil,
    phone: input.phone, displayName: input.displayName, idempotencyKey: key, cart: input.cart,
    fulfillmentType: input.kind, windowId: 'scheduled', deliveryAddress: scheduled.address,
    deliveryCoverage, fullPrepayment: true, expectedTotalCop: input.expectedTotalCop,
    expectedMenuVersion: input.expectedMenuVersion, scheduled
  });
  await tx.query(`INSERT INTO website_bookings(order_id, customer_key, destination) VALUES ($1,$2,$3::jsonb)`,
    [created.orderId, hash(input.customerId), input.kind === 'delivery' ? JSON.stringify(input.destination) : null]);
  return receipt(tx, { customerId: input.customerId, bookingId: created.orderId }, now);
}

export async function cancel(tx: DbClient, input: Cancellation, now: DateTime<true>) {
  await receipt(tx, input, now, true);
  const requestedAt = input.requestedAt ? DateTime.fromISO(input.requestedAt, { zone: 'utc' }) : now;
  await cancelScheduled(tx, input.bookingId, now, 'website', requestedAt);
  return receipt(tx, { customerId: input.customerId, bookingId: input.bookingId }, now);
}
