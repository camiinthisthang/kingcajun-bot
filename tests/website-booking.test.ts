import { readFileSync } from 'node:fs';
import { getRun, listRuns } from '../admin-dashboard/src/kitchen-store.mjs';
import { randomUUID } from 'node:crypto';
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
    customerId: randomUUID(), phone: '+573000000001', displayName: 'Cliente', kind: 'pickup',
    startsAt: '2099-11-28T18:30:00-05:00', expectedTotalCop: 87000,
    expectedMenuVersion: runtime.orders.menuVersion(),
    cart: [{ menuItemId: runtime.orders.menu()[0]!.id, quantity: 1, customization: { spice: 'Suave' } }]
  };
  const order = { ...pickup, destination, kind: 'delivery', expectedTotalCop: 102000 };
  async function commit<T extends object>(input: T) {
    const { requested } = await post('availability', input);
    expect(requested).toBeTruthy();
    return { ...input, offer: requested.offer, operationId: randomUUID() };
  }
  const reserve = async (input: object) => post('reservations', await commit(input));
  const read = (bookingId: string) => post('bookings/read', { bookingId, customerId: order.customerId });
  const pay = (body: object, status = 200) => post('payment-results', body, status, paymentKey);
  const cancel = (result: { bookingId: string; revision: string }, status = 200) =>
    post('cancellations', { bookingId: result.bookingId, revision: result.revision,
      customerId: order.customerId, operationId: randomUUID() }, status);
  return { runtime, post, order, pickup, commit, reserve, read, pay, cancel };
}

function evidence(result: { bookingId: string; paymentReference: string; totalCop: number }) {
  return { bookingId: result.bookingId, account, eventId: randomUUID(), providerPaymentId: randomUUID(),
    reference: result.paymentReference, amountCop: result.totalCop, currency: 'COP', status: 'confirmed' };
}

it('requires both independent service credentials before mounting bookings', async () => {
  const { post, order } = await fixture(false);
  await post('availability', order, 404);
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
  expect(await read(hold.bookingId)).toMatchObject({ status: 'confirmed', refundStatus: 'pending' });
  expect((await runtime.db.query("SELECT id FROM message_outbox WHERE kind='order_confirmation'")).rowCount).toBe(1);
  expect((await runtime.db.query('SELECT * FROM website_payment_results')).rowCount).toBe(2);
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

it('shares the final nightly slot with WhatsApp and still accepts a pickup at capacity', async () => {
  const { runtime, post, order, pickup, commit, reserve, read, pay, cancel } = await fixture();
  const chat = (hour: number) => runtime.orders.create({
    phone: '+573000000002', idempotencyKey: randomUUID(), cart: order.cart,
    fulfillmentType: 'delivery', windowId: 'scheduled', deliveryAddress: 'Calle 1 # 2-3, Laureles',
    fullPrepayment: true, expectedTotalCop: 102000,
    scheduled: { kind: 'delivery', startsAt: `2099-11-28T${hour}:00:00-05:00`, area: 'Laureles-Estadio',
      address: 'Calle 1 # 2-3, Laureles', point: destination.point, pinConfirmed: true }
  });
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
