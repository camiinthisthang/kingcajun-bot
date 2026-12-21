import { readFileSync } from 'node:fs';
import { saveDispatchLocation } from '../admin-dashboard/src/dispatch-location.mjs';
import { financeSnapshot, migrateFinances } from '../admin-dashboard/src/finances.mjs';
import { resolveCancellation } from '../admin-dashboard/src/scheduled-reviews.mjs';
import { changeRun, getRun, listRuns } from '../admin-dashboard/src/kitchen-store.mjs';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { type AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { readScheduledGroups } from '../admin-dashboard/src/scheduled-orders.mjs';
import { publishOpeningMenu } from '../admin-dashboard/src/opening-menu.mjs';
import { createApp } from '../src/app.js';
import { configSchema } from '../src/config.js';
import { createTestDb } from '../src/db/index.js';
import { buildRuntime } from '../src/runtime.js';

const bookingKey = randomUUID(), paymentKey = randomUUID();
const account = 'test-account';
const digest = () => randomBytes(32).toString('hex');
const project = digest();
const clock = (time: string) => vi.setSystemTime(new Date('2099-11-28T' + time + '-05:00'));
const destination = {
  street: 'Calle 1 # 2-3', unit: '101', neighborhood: 'Laureles', area: 'Laureles',
  municipality: 'Medellín', pinConfirmed: true, point: { lat: 6.245, lng: -75.595 },
  coverage: { source: 'boundary', decision: 'inside', revision: 'map-a' }
};

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await cleanup?.();
  cleanup = undefined;
});

async function fixture(enabled = true) {
  vi.useFakeTimers({ toFake: ['Date'] });
  clock('10:00:00');
  const cfg = configSchema.parse({
    NODE_ENV: 'test', BOT_MODE: 'ordering', BOT_AUDIENCE: 'all', WHATSAPP_PROVIDER: 'demo',
    SCHEDULED_ORDERING_ENABLED: true, PAYMENT_PROVIDER: 'cash_on_delivery',
    WEBSITE_BOOKING_KEY: bookingKey, WEBSITE_PAYMENT_KEY: enabled ? paymentKey : undefined,
    WEBSITE_PAYMENT_ACCOUNT: account, WEBSITE_COVERAGE_REVISION: 'map-a'
  });
  const runtime = await buildRuntime(cfg, await createTestDb());
  await runtime.db.transaction(publishOpeningMenu);
  await runtime.orders.loadMenu();
  const server = createApp(cfg, runtime).listen(0, '127.0.0.1');
  cleanup = async () => {
    server.close();
    await runtime.db.close();
  };
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/internal/booking/v1/';
  async function post(path: string, body: unknown, expected: number | number[] = 200, key: string = bookingKey) {
    const response = await fetch(base + path, { method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'x-internal-api-key': key } });
    const text = await response.text();
    expect([expected].flat(), text).toContain(response.status);
    return response.status === 200 ? JSON.parse(text).data : undefined;
  }
  const pickup = {
    customerId: digest(), phone: '+573000000001', displayName: 'Cliente', kind: 'pickup',
    startsAt: '2099-11-28T18:30:00-05:00', expectedTotalCop: 87000,
    expectedMenuVersion: runtime.orders.menuVersion(),
    cart: [{ menuItemId: runtime.orders.menu()[0]!.id, quantity: 1, customization: { spice: 'Suave' } }]
  };
  const order = { ...pickup, destination, kind: 'delivery', expectedTotalCop: 102000 };
  const chat = (hour: number) => runtime.orders.create({
    phone: '+573000000002', idempotencyKey: randomUUID(), cart: order.cart,
    fulfillmentType: 'delivery', windowId: 'scheduled', deliveryAddress: 'Calle 1 # 2-3, Laureles',
    fullPrepayment: true, expectedTotalCop: 102000,
    scheduled: { kind: 'delivery', startsAt: `2099-11-28T${hour}:00:00-05:00`, area: 'Laureles-Estadio',
      address: 'Calle 1 # 2-3, Laureles', point: destination.point, pinConfirmed: true }
  });
  async function commit<T extends object>(input: T) {
    const { requested } = await post('availability', input);
    expect(requested).toBeTruthy();
    return { ...input, offer: requested.offer, operationId: randomUUID() };
  }
  const reserveUnbound = async (input: object, holdUntil?: string) =>
    post('reservations', { ...await commit(input), holdUntil });
  async function reserve<T extends { customerId: string }>(input: T, holdUntil?: string) {
    const hold = await reserveUnbound(input, holdUntil);
    const { bookingId, expiresAt, totalCop } = hold;
    const providerReference = randomUUID();
    await post('checkouts/bind', { account, project, operation: randomUUID(), subject: randomUUID(),
      providerReference, bookingId, expiresAt, totalCop, customerId: input.customerId }, 200, paymentKey);
    return { ...hold, providerReference };
  }
  const read = (bookingId: string) => post('bookings/read', { bookingId, customerId: order.customerId });
  const pay = (body: object, status = 200) => post('payment-results', body, status, paymentKey);
  const cancel = (result: { bookingId: string; revision: string }, status = 200) =>
    post('cancellations', { bookingId: result.bookingId, revision: result.revision,
      customerId: order.customerId, operationId: randomUUID() }, status);
  return { runtime, post, order, pickup, commit, reserve, reserveUnbound, read, pay, cancel, chat };
}

function evidence(result: { bookingId: string; providerReference: string; paymentReference: string; totalCop: number }) {
  return { project, providerReference: result.providerReference, bookingId: result.bookingId, account, eventId: randomUUID(), providerPaymentId: randomUUID(),
    reference: result.paymentReference, amountCop: result.totalCop, currency: 'COP', status: 'confirmed' };
}

it('requires both independent service credentials before mounting bookings', async () => {
  const { post, order } = await fixture(false);
  await post('availability', order, 404);
});

it('accepts over 100 combo add-ons at the reviewed price when stock permits', async () => {
  const { pickup, reserve } = await fixture();
  const cart = [...pickup.cart, {menuItemId:'opening_king-addon', quantity:101, customization:{spice:'Suave'}}];
  const expectedTotalCop = 87000 + 101 * 250000;
  const receipt = await reserve({ ...pickup, cart, expectedTotalCop });
  expect(receipt.totalCop).toBe(expectedTotalCop);
  expect(receipt.lines).toContainEqual(expect.objectContaining({quantity:101, unitPriceCop:250000}));
});

it('binds the exact time, price, pin and guest to one recoverable reservation', async () => {
  const { runtime, post, order, commit, read } = await fixture();
  await post('availability', order, 401, paymentKey);
  await post('availability', { ...order, destination: {
    ...destination, coverage: { ...destination.coverage, revision: 'retired' }
  } }, 409);
  await post('availability', { ...order, destination: { ...destination, pinConfirmed: false } }, 400);
  await post('availability', { ...order, destination: { ...destination, area: 'Robledo' } }, 409);
  await post('availability', { ...order, destination: { ...destination, point: {lat: 0, lng: 0} } }, 409);
  const input = { ...order, startsAt: '2099-11-28T18:37:00-05:00' };
  const request = await commit(input);
  await post('reservations', { ...request, startsAt: order.startsAt }, 409);
  await post('reservations', { ...request, destination: { ...destination, unit: '205' } }, 409);
  await post('reservations', { ...request, expectedTotalCop: 1 }, 409);
  const [first, second] = await Promise.all([post('reservations', request), post('reservations', request)]);
  expect(first).toEqual(second);
  expect(first).toMatchObject({ status: 'awaiting_payment', totalCop: 102000, deliveryFeeCop: 15000,
    publicId: expect.stringMatching(/^KC-/), startsAt: '2099-11-28T23:37:00.000Z',
    endsAt: '2099-11-28T23:57:00.000Z', expiresAt: '2099-11-28T15:15:00.000Z' });
  const { customerId, operationId } = request;
  await post('reservations', { ...request, expectedTotalCop: 87000 }, 409);
  await post('reservations', { ...request, operationId: randomUUID() }, 409);
  await post('operations/read', { operationId, customerId: randomUUID() }, 404);
  await post('bookings/read', { bookingId: first.bookingId, customerId: randomUUID() }, 404);
  const suggestions = await post('availability', order);
  expect(suggestions.requested.startsAt).toContain('23:30');
  expect(suggestions.alternatives).toHaveLength(2);
  expect(suggestions.alternatives[0]).toMatchObject({ startsAt: first.startsAt, recommended: true });
  clock('10:16:00');
  expect(await post('operations/read', { customerId, operationId })).toEqual(first);
  expect(await post('reservations', request)).toEqual(first);
  expect((await read(first.bookingId)).status).toBe('expired');
  await runtime.reminders.runDue();
  expect((await runtime.db.query('SELECT status FROM orders')).rows).toEqual([{status:'expired'}]);
});

it('rolls back stale catalog reviews, expired offers and wrong totals', async () => {
  const { runtime, post, order, commit } = await fixture();
  await post('reservations', await commit({ ...order, expectedTotalCop: 1 }), 409);
  const old = await commit(order);
  clock('10:05:00');
  await post('reservations', old, 409);
  const current = await commit(order);
  await runtime.db.query('UPDATE menu_items SET price_cop=price_cop+1 WHERE id=$1',[order.cart[0]!.menuItemId]);
  await post('reservations', current, 409);
  expect((await runtime.db.query('SELECT id FROM orders')).rowCount).toBe(0);
  expect((await runtime.db.query('SELECT id FROM scheduled_groups')).rowCount).toBe(0);
});

it('requires the original checkout and project even on replay and across equal-priced bookings', async () => {
  const { runtime, pickup, reserve, reserveUnbound, pay, read } = await fixture();
  const first = await reserve(pickup);
  const second = await reserve({ ...pickup, customerId: digest() });
  const unbound = await reserveUnbound({ ...pickup, customerId: digest() });
  const event = evidence(first);
  await pay({ ...event, project: undefined }, 400);
  await pay({ ...event, providerReference: undefined }, 400);
  await pay({ ...event, project: digest() }, 409);
  for (const other of [second, unbound]) {
    await pay({ ...event, bookingId: other.bookingId, reference: other.paymentReference }, 409);
  }
  expect((await runtime.db.query('SELECT 1 FROM website_payment_results')).rowCount).toBe(0);
  expect((await read(first.bookingId)).status).toBe('awaiting_payment');
  const result = await pay(event);
  expect(result.outcome).toBe('confirmed');
  await pay({ ...event, eventId: randomUUID(), providerReference: second.providerReference }, 409);
  await pay({ ...event, eventId: randomUUID(), project: digest() }, 409);
  expect(await pay(event)).toEqual(result);
});

it('keeps an exact payment requiring review out of confirmations, including duplicate callbacks', async () => {
  const { runtime, reserve, order, pay, read, post } = await fixture();
  const hold = await reserve(order);
  const event = { ...evidence(hold), reviewRequired: true };
  expect(await pay(event)).toMatchObject({outcome:'review', capacityHeld:true});
  expect((await pay({ ...event, eventId: randomUUID(), reviewRequired: false })).outcome).toBe('review');
  expect(await post('payment-results/read', event, 200, paymentKey)).toEqual({payment:event, bookingId:hold.bookingId, outcome:'review', capacityHeld:true});
  expect((await read(hold.bookingId)).status).toBe('payment_review');
  expect((await runtime.db.query("SELECT id FROM message_outbox WHERE kind='order_confirmation'")).rowCount).toBe(0);
  expect((await runtime.db.query('SELECT review_reason FROM website_payment_results')).rows)
    .toEqual([{ review_reason: 'payment_review' }]);
});

it('confirms a verified payment once, keeps duplicate money in review and protects the receipt', async () => {
  const { runtime, post, order, reserve, read, pay } = await fixture();
  const hold = await reserve(order);
  const event = evidence(hold);
  await post('payment-results', event, 401);
  await pay({ ...event, account: 'other-account' }, 403);
  await pay({ ...event, currency: 'USD' }, 400);
  await pay({ ...event, reference: 'wrong' }, 409);
  expect((await read(hold.bookingId)).status).toBe('awaiting_payment');
  const paid = await pay(event);
  expect(paid).toEqual({ bookingId: hold.bookingId, outcome: 'confirmed' });
  await runtime.db.exec(readFileSync('admin-dashboard/kitchen-migrations.sql','utf8'));
  const runs = await listRuns(runtime.db);
  const run = runs.find((r: {date:string}) => r.date === '2099-11-28');
  const kitchen = await getRun(runtime.db, run.id);
  expect(kitchen.document.orders.find((o: {sourceOrderId:string}) => o.sourceOrderId === hold.bookingId))
    .toMatchObject({ totalCop: hold.subtotalCop, deliveryCoverage: { method: 'delivery' } });
  expect(await pay(event)).toEqual(paid);
  expect(await pay({ ...event, eventId: randomUUID() })).toEqual(paid);
  await pay({ ...event, amountCop: 1000 }, 409);
  expect((await pay(evidence(hold))).outcome).toBe('review');
  expect(await read(hold.bookingId)).toMatchObject({ status: 'confirmed', refundStatus: null });
  expect((await runtime.db.query("SELECT id FROM message_outbox WHERE kind='order_confirmation'")).rowCount).toBe(1);
  expect((await runtime.db.query('SELECT * FROM website_payment_results')).rowCount).toBe(2);
});

it('reads only an exact committed payment event without replaying, holding or confirming it', async () => {
  const { runtime, post, pickup, reserve, pay } = await fixture();
  const hold = await reserve(pickup);
  const first = evidence(hold), second = evidence(hold);
  const read = (event: object, status = 200) => post('payment-results/read', event, status, paymentKey);
  await post('payment-results/read', first, 401);
  await read(first, 404);
  const paid = await pay(first);
  await read(second, 404);
  const additional = await pay(second);
  expect(additional).toEqual({bookingId:hold.bookingId, outcome:'review', capacityHeld:false});
  for (const [report,result] of [[first,paid],[second,additional]]) {
    expect(await read(report)).toEqual({...result,payment:report});
    expect(await read(report)).toEqual({...result,payment:report});
  }
  await read({...first, account:'other-account'},403);
  await read({...first, currency:'USD'},400);
  for (const mismatch of [
    {providerPaymentId:second.providerPaymentId}, {eventId:second.eventId}, {project:digest()},
    {providerReference:digest().slice(0,43)}, {reference:'other'}, {bookingId:randomUUID()},
    {amountCop:first.amountCop+1}, {reviewRequired:true}
  ]) await read({...first, ...mismatch},404);
  expect((await runtime.db.query("SELECT id FROM webhook_events WHERE provider='bold'")).rowCount).toBe(2);
  expect((await runtime.db.query('SELECT * FROM website_payment_results')).rowCount).toBe(2);
  expect((await runtime.db.query("SELECT id FROM message_outbox WHERE kind='order_confirmation'")).rowCount).toBe(1);
});

it('records each excess receipt separately without blocking the original cancellation or duplicating cash flow', async () => {
  const { runtime: { db }, reserve, order, read, pay, cancel } = await fixture();
  await db.exec(readFileSync('admin-dashboard/migrations.sql','utf8'));
  await migrateFinances(db);
  const hold = await reserve(order);
  const original = evidence(hold);
  const first = { ...evidence(hold), amountCop: 9700 };
  const second = { ...evidence(hold), amountCop: 3200 };
  const finance = () => financeSnapshot(db, {period:'all'});
  const resolve = (body: object, id = hold.publicId) => resolveCancellation(db, id, body, 'operador');
  const refund = (event: typeof first) => ({action:'recordMovementRefund', reference:randomUUID(),
    providerPaymentId:event.providerPaymentId, amountCop:event.amountCop});
  const a = refund(first), b = refund(second);
  const standard = { action:'recordRefund', amountCop:hold.totalCop, reference:randomUUID() };
  await pay(original);
  await pay(first);
  await pay(second);
  const pending = await finance();
  expect(pending.totals).toMatchObject({orderPaymentsCop:hold.totalCop, inCop:hold.totalCop+12900, outCop:0});
  expect(pending.refunds).toHaveLength(2);
  expect(pending.refunds).toEqual(expect.arrayContaining([first,second].map(event => expect.objectContaining({
    public_id:hold.publicId, provider_payment_id:event.providerPaymentId, received_cop:event.amountCop
  }))));
  await expect(resolve(refund(original))).rejects.toMatchObject({status:409});
  await expect(resolve(a,'KC-other')).rejects.toMatchObject({status:409});
  await expect(resolve({...a,amountCop:b.amountCop})).rejects.toMatchObject({status:409});
  await resolve(a);
  await resolve(a);
  await expect(resolve({...a,reference:randomUUID()})).rejects.toMatchObject({status:409});
  await expect(resolve({...b,reference:a.reference})).rejects.toMatchObject({status:409});
  expect(await pay(first)).toMatchObject({outcome:'review'});
  expect(await read(hold.bookingId)).toMatchObject({status:'confirmed',refundStatus:null});
  expect(await cancel(await read(hold.bookingId))).toMatchObject({status:'cancelled',disposition:'refund_pending'});
  const pendingBoth = await readScheduledGroups(db,'2099-11-28');
  expect(pendingBoth.refunds).toMatchObject([
    {public_id:hold.publicId,total_cop:hold.totalCop,provider_payment_id:null},
    {public_id:hold.publicId,total_cop:b.amountCop,provider_payment_id:b.providerPaymentId,review_reason:'additional_payment'}
  ]);
  await expect(resolve({...standard,reference:a.reference})).rejects.toMatchObject({status:409});
  await resolve(standard);
  await expect(resolve({...b,reference:standard.reference})).rejects.toMatchObject({status:409});
  expect((await finance()).refunds).toMatchObject([{received_cop:b.amountCop}]);
  await resolve(b);
  expect(await read(hold.bookingId)).toMatchObject({status:'cancelled',refundStatus:'refunded'});
  const settled = await finance();
  expect(settled.refunds).toEqual([]);
  expect(settled.totals).toMatchObject({orderPaymentsCop:hold.totalCop, inCop:hold.totalCop+12900,
    outCop:hold.totalCop+12900, netCop:0});
  expect(settled.records).toHaveLength(6);
  expect((await db.query('SELECT provider_payment_id FROM payments WHERE order_id=$1',[hold.bookingId])).rows)
    .toEqual([{provider_payment_id:original.providerPaymentId}]);
  expect((await db.query('SELECT refund_json FROM website_payment_results WHERE provider_payment_id=$1',
    [a.providerPaymentId])).rows).toMatchObject([{refund_json:{actor:'operador',reference:a.reference,amountCop:a.amountCop}}]);
});

it('records the amount actually received on late and mismatched payments and releases only the held review', async () => {
  const { runtime: { db }, reserve, order, read, pay } = await fixture();
  await db.exec(readFileSync('admin-dashboard/migrations.sql','utf8'));
  await migrateFinances(db);
  const expired = await reserve(order);
  clock('10:15:00');
  const held = await reserve(order);
  const late = evidence(expired);
  const mismatch = { ...evidence(held), amountCop: 500 };
  for (const event of [late,mismatch]) await pay(event);
  const before = await financeSnapshot(db,{period:'all'});
  expect(before.totals).toMatchObject({orderPaymentsCop:0,inCop:late.amountCop+500});
  expect(before.refunds).toHaveLength(2);
  const groups = () => readScheduledGroups(db,'2099-11-28');
  expect((await groups()).nightly).toBe(1);
  for (const [booking, event] of [[expired,late], [held,mismatch]] as const) {
    await resolveCancellation(db,booking.publicId,{action:'recordMovementRefund', amountCop:event.amountCop,
      providerPaymentId:event.providerPaymentId,reference:randomUUID()},'operador');
    expect((await groups()).nightly).toBe(booking === expired ? 1 : 0);
    expect(await read(booking.bookingId)).toMatchObject({
      status:booking === expired ? 'expired' : 'cancelled',refundStatus:'refunded'
    });
    expect((await pay(event)).outcome).toBe('review');
  }
  expect((await groups()).refunds).toEqual([]);
  expect((await financeSnapshot(db,{period:'all'})).totals.netCop).toBe(0);
});

it('does not displace a new hold when payment arrives late, and flags an underpayment', async () => {
  const { runtime, reserve, order, pay, read } = await fixture();
  const hold = await reserve(order);
  clock('10:15:00');
  const next = await reserve(order);
  expect((await pay(evidence(hold))).outcome).toBe('review');
  expect(await read(hold.bookingId)).toMatchObject({ status: 'expired', refundStatus: 'pending' });
  expect((await pay({ ...evidence(next), amountCop: 999 })).outcome).toBe('review');
  expect((await read(next.bookingId)).status).toBe('payment_review');
  expect((await runtime.db.query("SELECT id FROM message_outbox WHERE kind='order_confirmation'")).rowCount).toBe(0);
});

it('uses the website acceptance time across a delayed cancellation and a replay', async () => {
  const { post, order, reserve, read, pay } = await fixture();
  const first = await reserve(order);
  await pay(evidence(first));
  const { bookingId, revision } = await read(first.bookingId);
  const input = { customerId: order.customerId, operationId: randomUUID(), bookingId, revision };
  clock('12:32:00');
  for (const time of ['09:00:00','12:50:00']) {
    await post('cancellations', { ...input, requestedAt: `2099-11-28T${time}-05:00` }, 409);
  }
  const request = { ...input, requestedAt: '2099-11-28T12:30:00.000-05:00' };
  const cancelled = await post('cancellations', request);
  expect(cancelled).toMatchObject({status:'cancelled',disposition:'refund_pending'});
  clock('13:00:00');
  expect(await post('cancellations', request)).toEqual(cancelled);
  await post('cancellations', { ...request, requestedAt:'2099-11-28T12:30:00.001-05:00' }, 409);
});

it('preserves the six-hour cutoff and a single paid replacement without granting a new refund', async () => {
  const { runtime, post, order, reserve, commit, read, pay, cancel } = await fixture();
  const first = await reserve(order);
  clock('10:01:00');
  const second = await reserve(order);
  await pay(evidence(first));
  await pay(evidence(second));
  await runtime.db.exec(readFileSync('admin-dashboard/kitchen-migrations.sql','utf8'));
  const runs = await listRuns(runtime.db);
  const saturday = runs.find((r: {date:string}) => r.date === '2099-11-28');
  await getRun(runtime.db, saturday.id);
  await cancel(first, 409);
  clock('12:30:00');
  expect(await cancel(await read(first.bookingId))).toMatchObject({ status: 'cancelled', disposition: 'refund_pending' });
  clock('12:30:00.001');
  const credit = await cancel(await read(second.bookingId));
  expect(credit).toMatchObject({ status: 'cancelled', disposition: 'reschedule', refundStatus: null });
  const input = { customerId: order.customerId, bookingId: credit.bookingId,
    revision: credit.revision, startsAt: '2099-11-29T19:15:00-05:00' };
  await post('availability', { ...input, startsAt: '2099-11-28T20:00:00-05:00' }, 409);
  const request = await commit(input);
  await post('replacements', { ...request, startsAt: '2099-11-29T20:15:00-05:00' }, 409);
  expect((await read(second.bookingId)).disposition).toBe('reschedule');
  const slug = runtime.orders.menu()[0]!.slug;
  await runtime.db.query(`INSERT INTO menu_stock(slug,received_quantity) VALUES ($1,0)
    ON CONFLICT(slug) DO UPDATE SET received_quantity=0`, [slug]);
  await post('replacements', request, 409);
  expect((await read(second.bookingId)).disposition).toBe('reschedule');
  await runtime.db.query('UPDATE menu_stock SET received_quantity=1 WHERE slug=$1', [slug]);
  const updated = await post('replacements', request);
  expect(updated).toMatchObject({ status: 'confirmed', disposition: 'rescheduled', bookingId: second.bookingId,
    publicId: second.publicId, paymentStatus: 'confirmed', startsAt: '2099-11-30T00:15:00.000Z' });
  expect(await post('replacements', request)).toEqual(updated);
  const messages = await runtime.db.query<{ kind: string; body: string }>(
    "SELECT kind,body FROM message_outbox WHERE order_id=$1 AND status='pending' ORDER BY kind", [updated.bookingId]);
  expect(messages.rows.map(m => m.kind)).toEqual(['order_confirmation','reminder_24h','reminder_6h']);
  expect(messages.rows[0]!.body).toContain('reprogramado');
  const oldRun = await getRun(runtime.db, saturday.id);
  expect(oldRun.document.orders.find((o: {sourceOrderId:string}) => o.sourceOrderId === second.bookingId))
    .toMatchObject({ cancelled: true });
  const sunday = (await listRuns(runtime.db)).find((r: {date:string}) => r.date === '2099-11-29');
  const newRun = await getRun(runtime.db, sunday.id);
  expect(newRun.document.orders.filter((o: {sourceOrderId:string}) => o.sourceOrderId === second.bookingId)).toHaveLength(1);
  await cancel(updated, 409);
  expect((await runtime.db.query('SELECT id FROM payments')).rowCount).toBe(2);
});

it('rejects a stale hold, caps the deadline, and never extends a committed reservation on recovery', async () => {
  const { runtime, post, pickup, read, commit } = await fixture();
  const request = await commit(pickup);
  await post('reservations', { ...request, holdUntil: '2099-11-28T10:00:00-05:00' }, 409);
  await post('reservations', { ...request, holdUntil: 'invalid' }, 400);
  expect((await runtime.db.query('SELECT id FROM orders')).rowCount).toBe(0);
  const extended = { ...request, holdUntil: '2099-11-28T10:45:00-05:00' };
  const hold = await post('reservations', extended);
  expect(hold.expiresAt).toBe('2099-11-28T15:15:00.000Z');
  clock('10:14:59.999');
  expect((await read(hold.bookingId)).status).toBe('awaiting_payment');
  await post('reservations', { ...extended, holdUntil: '2099-11-28T10:30:00-05:00' }, 409);
  clock('10:15:00');
  expect(await post('reservations', extended)).toEqual(hold);
  expect((await read(hold.bookingId)).status).toBe('expired');
  expect((await runtime.db.query('SELECT order_id FROM scheduled_bookings')).rowCount).toBe(1);
});

it('releases a shortened website hold to WhatsApp at the exact deadline and protects the new booking from a late payment', async () => {
  const { runtime, order, read, reserve, chat, pay, post } = await fixture();
  const groups = () => readScheduledGroups(runtime.db, '2099-11-28');
  for (let i = 0; i < 11; i++) await chat(18 + Math.floor(i / 3));
  const selected = { ...order, startsAt:'2099-11-28T21:00:00-05:00' };
  const web = await reserve(selected, '2099-11-28T10:02:00-05:00');
  expect(web.expiresAt).toBe('2099-11-28T15:02:00.000Z');
  clock('10:01:59.999');
  await expect(chat(21)).rejects.toThrow('horario');
  expect((await groups()).nightly).toBe(12);
  clock('10:02:00');
  expect((await groups()).nightly).toBe(11);
  const whatsapp = await chat(21);
  expect(await pay(evidence(web))).toMatchObject({outcome:'review',capacityHeld:false});
  expect(await read(web.bookingId)).toMatchObject({status:'expired',refundStatus:'pending'});
  const after = await groups();
  expect(after.nightly).toBe(12);
  const ids = after.groups.flatMap((group: {orders:{public_id:string}[]}) => group.orders.map(o => o.public_id));
  expect(ids).toContain(whatsapp.publicId);
  expect(ids).not.toContain(web.publicId);
  expect(await post('availability', selected)).toMatchObject({requested:null,alternatives:[]});
});

it('shares the final nightly slot with WhatsApp and still accepts a pickup at capacity', async () => {
  const { runtime, post, order, pickup, commit, reserve, read, pay, cancel, chat } = await fixture();
  for (let i = 0; i < 11; i++) await chat(18 + Math.floor(i / 3));
  const request = await commit({ ...order, startsAt: '2099-11-28T21:00:00-05:00' });
  const [web, whatsapp] = await Promise.all([
    post('reservations', request, [200, 409]),
    chat(21).catch(error => { expect(error.message).toContain('horario'); return undefined; })
  ]);
  expect([web, whatsapp].filter(Boolean)).toHaveLength(1);
  expect((await runtime.db.query('SELECT * FROM scheduled_bookings')).rowCount).toEqual(12);
  const hold = await reserve(pickup);
  expect(hold).toMatchObject({ totalCop: 87000, deliveryFeeCop: 0, endsAt: hold.startsAt });
  await pay(evidence(hold));
  expect(await cancel(await read(hold.bookingId))).toMatchObject({ status: 'confirmed', disposition: 'pickup_review' });
  const dashboard = await readScheduledGroups(runtime.db, '2099-11-28');
  expect(dashboard.nightly).toBe(12);
  expect(dashboard.pickups).toMatchObject([{ public_id: hold.publicId, disposition: 'pickup_review' }]);
});

it('binds one verifier operation to owned terms and recovers it after expiry only within the same project', async () => {
  const { post, order, reserveUnbound: reserve } = await fixture();
  const customerId = 'a'.repeat(64);
  const project = 'b'.repeat(64);
  const hold = await reserve({...order, customerId});
  const operation = randomUUID(), providerReference = randomUUID();
  const { bookingId, expiresAt, totalCop, paymentReference } = hold;
  const data = { project, account, customerId, bookingId, operation, subject:randomUUID(), providerReference, totalCop, expiresAt };
  const byReference = { account, project, providerReference };
  const byOperation = { account, project, operation };
  const bind = (body: object, code: number | number[] = 200) => post('checkouts/bind', body, code, paymentKey);
  const lookup = (body: object, code = 200) => post('checkouts/read', body, code, paymentKey);
  await post('checkouts/bind', data, 401);
  await bind({...data, account:'other'}, 403);
  await bind({...data, customerId:'c'.repeat(64)}, 409);
  await bind({...data, totalCop:totalCop+100}, 409);
  await bind({...data, expiresAt:new Date(Date.parse(expiresAt)+1000).toISOString()}, 409);
  await lookup(byReference,404);
  const link = await bind(data);
  expect(link).toMatchObject({ bookingId, project, account, paymentReference, providerReference, operation, totalCop, expiresAt });
  expect(link).not.toHaveProperty('customerId');
  expect(await bind(data)).toEqual(link);
  await bind({...data, subject:randomUUID()},409);
  await bind({...data, providerReference:randomUUID()},409);
  await bind({...data, operation:randomUUID()},409);
  await post('checkouts/read', byReference, 401);
  await lookup({...byReference,account:'other'},403);
  await lookup({...byOperation,project:'c'.repeat(64)},404);
  await lookup({...byReference,project:'c'.repeat(64)},404);
  expect(await lookup(byOperation)).toEqual(link);
  const second = await reserve({...order, customerId, startsAt:'2099-11-28T20:00:00-05:00'});
  await bind({...data, bookingId:second.bookingId},409);
  clock('10:16:00');
  await bind({...data, bookingId:second.bookingId, operation:randomUUID(), subject:randomUUID(), providerReference:randomUUID()},409);
  expect(await lookup(byReference)).toMatchObject({paymentReference, providerReference, operation, bookingId, expiresAt});
});

it('imports later paid tickets once and lets the kitchen resolve the batch review', async () => {
  const { runtime, pickup, reserve, pay } = await fixture();
  const { db } = runtime;
  await db.exec(readFileSync('admin-dashboard/kitchen-migrations.sql','utf8'));
  const first = await reserve(pickup);
  await pay(evidence(first));
  clock('17:28:00');
  const second = await reserve({ ...pickup, startsAt:'2099-11-28T20:45:00-05:00' });
  const runs = await listRuns(db);
  const run = runs.find((r: {date:string}) => r.date === '2099-11-28');
  clock('17:31:00');
  const start = await changeRun(db, run.id, { version:run.version, action:{type:'start'} });
  expect(start.document.phase).toBe('cooking');
  const batch = start.document.totals.find((i: {method:string})=> i.method==='batch');
  if (batch) {
    await changeRun(db, run.id, { version:start.version,
      action:{ type:'prep', ingredientId:batch.id, raw:batch.quantity, cooked:100 } });
  }
  await pay(evidence(second));
  const sync = await getRun(db, run.id);
  expect(sync.document.orders).toHaveLength(2);
  expect(sync.document.orders[1]).toMatchObject({ reference:second.publicId, readyAt:second.startsAt });
  expect(sync.document.sync.issues).toEqual([]);
  expect(sync.document.needsSourceReview).toBe(true);
  if (batch) expect(sync.document.prep[batch.id]).toBeUndefined();
  const reviewed = await changeRun(db,run.id,{ version:sync.version,
    action:{type:'acknowledgeSource',reason:'Revisamos el lote adicional y las bolsas.'} });
  expect(reviewed.document.needsSourceReview).toBe(false);
  expect((await getRun(db,run.id)).document.orders).toHaveLength(2);
});

it('keeps corrected pins, actual legacy windows, receipts and the driver group consistent', async () => {
  const { runtime, order, reserve, read, pay } = await fixture();
  const { db } = runtime;
  const first = await reserve(order);
  await pay(evidence(first));
  clock('10:01:00');
  const second = await reserve({...order, customerId:digest()});
  await pay(evidence(second));
  await db.query(`UPDATE delivery_windows SET ends_at=starts_at+interval '40 minutes'
     WHERE id=(SELECT delivery_window_id FROM orders WHERE id=$1)`, [first.bookingId]);
  const previous = (await db.query<{revision:string}>(`SELECT delivery_coverage->'dispatchLocation'->>'revision' AS revision
    FROM orders WHERE id=$1`, [first.bookingId])).rows[0]!;
  const correction = { lat:6.246, lng:-75.595 };
  const input = { ...correction, verified:true, expectedAddress:first.address,
    expectedRevision:previous.revision, mutationId:randomUUID() };
  await expect(saveDispatchLocation(db,first.publicId,{...input,lat:6.29},'staff')).rejects.toThrow('recorrido');
  expect((await read(first.bookingId)).destination.point).toEqual(destination.point);
  await saveDispatchLocation(db,first.publicId,input,'staff');
  await saveDispatchLocation(db,first.publicId,input,'staff');
  const receipt = await read(first.bookingId);
  expect(receipt.destination).toMatchObject({point:correction,coverage:{source:'staff'}});
  expect(Date.parse(receipt.endsAt)-Date.parse(receipt.startsAt)).toBe(40*60_000);
  const grouped = await readScheduledGroups(db,'2099-11-28');
  expect(grouped.groups[0].orders.find((row:{public_id:string})=>row.public_id===first.publicId))
    .toMatchObject({...correction, promised_end:receipt.endsAt, pinConfirmed:true});
  expect(grouped.groups[0].points.find((row:{order_id:string})=>row.order_id===first.bookingId)).toMatchObject(correction);
});

it('records staff decisions for paid pickups, preserving the actual refund receipt once', async () => {
  const {runtime, pickup, reserve, read, pay, cancel} = await fixture();
  const {db} = runtime;
  for (const refund of [true,false]) {
    const hold = await reserve({...pickup, startsAt:refund?pickup.startsAt:'2099-11-28T20:30:00-05:00'});
    const decide = (input:object) => resolveCancellation(db,hold.publicId,input,'staff');
    await pay(evidence(hold));
    const decision = {action:'decidePickup', refund, prepared:!refund, amountCop:hold.totalCop, reason:'Estado de cocina verificado'};
    await expect(decide(decision)).rejects.toThrow('pedido');
    await cancel(await read(hold.bookingId));
    await expect(decide({...decision,amountCop:1})).rejects.toThrow('pedido');
    await decide(decision);
    await decide(decision);
    await expect(decide({...decision, refund:!refund})).rejects.toThrow('pedido');
    expect(await read(hold.bookingId)).toMatchObject({
      status:'cancelled', refundStatus:refund?'pending':null, disposition:refund?'refund_pending':'cancelled'
    });
    const proof = {action:'recordRefund',reference:randomUUID(),amountCop:hold.totalCop};
    if (!refund) {
      await expect(decide(proof)).rejects.toThrow('referencia');
      continue;
    }
    expect((await readScheduledGroups(db,'2099-11-28')).refunds).toMatchObject([{ public_id:hold.publicId }]);
    await decide(proof);
    await decide(proof);
    await expect(decide({...proof, reference:randomUUID()})).rejects.toThrow('pedido');
    expect((await read(hold.bookingId)).refundStatus).toBe('refunded');
    expect((await readScheduledGroups(db,'2099-11-28')).refunds).toEqual([]);
  }
});

it('accepts fresh coverage for a replacement at the same stop without spending credit on an old decision', async () => {
  const {runtime, order, post, reserve, read, pay, cancel, commit} = await fixture();
  const held = await reserve(order);
  await pay(evidence(held));
  clock('13:00:00');
  await cancel(await read(held.bookingId));
  await runtime.db.query(`UPDATE website_bookings SET destination=jsonb_set(destination,'{coverage,revision}','"old-map"')
    WHERE order_id=$1`, [held.bookingId]);
  const credit = await read(held.bookingId);
  const request = {customerId:order.customerId, bookingId:held.bookingId,
    revision:credit.revision, startsAt:'2099-11-29T19:00:00-05:00'};
  await post('availability',request,409);
  await post('availability',{...request,destination:{...destination,unit:'202'}},409);
  expect((await read(held.bookingId)).disposition).toBe('reschedule');
  const result = await post('replacements',await commit({...request,destination}));
  expect(result).toMatchObject({disposition:'rescheduled',destination:{coverage:{revision:'map-a'}}});
});
