import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished } from 'vitest';
import { migrateScheduledOrders, schedulingState } from '../admin-dashboard/src/scheduled-orders.mjs';
import { configSchema } from '../src/config.js';
import { createTestDb } from '../src/db/index.js';
import { PaymentService } from '../src/services/payments.js';

const date = '2099-01-03';
const amount = 102000;

async function fixture() {
  const db = await createTestDb();
  onTestFinished(() => db.close());
  await migrateScheduledOrders(db);
  const service = new PaymentService(db, configSchema.parse({ NODE_ENV: 'test', BOT_MODE: 'ordering' }));
  const customer = randomUUID(), window = randomUUID();
  await db.query(`INSERT INTO customers(id,phone_e164,created_at,updated_at)
    VALUES ($1,'+573000000000',now(),now())`, [customer]);
  await db.query(`INSERT INTO delivery_windows(id,fulfillment_type,starts_at,ends_at,order_cutoff_at,capacity,created_at)
    VALUES ($1,'delivery',$2,$3,$4,12,now())`,
    [window, date + 'T18:30:00-05:00', date + 'T18:50:00-05:00', date + 'T17:30:00-05:00']);

  async function order(status = 'awaiting_payment', elapsed = false, provider = 'bancolombia') {
    const id = randomUUID(), reference = randomUUID();
    await db.query(`INSERT INTO orders(id,public_id,customer_id,delivery_window_id,fulfillment_type,delivery_address,
        status,subtotal_cop,total_cop,payment_reference,payment_expires_at,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'delivery','El Poblado',$5,$6,$6,$7,
        now() + CASE WHEN $8 THEN interval '-1 minute' ELSE interval '15 minutes' END,now(),now())`,
      [id, 'KC-' + id, customer, window, status, amount, reference, elapsed]);
    await db.query(`INSERT INTO payments(id,order_id,provider,reference,amount_cop,status,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,'pending',now(),now())`, [randomUUID(), id, provider, reference, amount]);
    return { eventId: randomUUID(), providerPaymentId: randomUUID(), reference, amountCop: amount,
      status: 'confirmed' as const, raw: { reference } };
  }
  async function result(reference: string) {
    return (await db.query(`SELECT o.status,o.refund_status,p.status AS payment,p.provider_payment_id,
        p.raw_payload_json AS proof FROM orders o JOIN payments p ON p.order_id=o.id
        WHERE p.reference=$1`, [reference])).rows[0];
  }
  return { db, service, order, result };
}

it('records late and cancelled bank credits after all released places have been filled', async () => {
  const { db, service, order, result } = await fixture();
  const unswept = await order('awaiting_payment', true);
  const expired = await order('expired', true);
  const cancelled = await order('cancelled');
  for (let i = 0; i < 12; i++) await order('confirmed');

  expect(await service.confirm(unswept)).toMatchObject({ late: true });
  expect(await service.confirm(unswept)).toMatchObject({ duplicate: true });
  expect(await result(unswept.reference)).toMatchObject({
    status: 'expired', payment: 'confirmed', refund_status: 'pending', provider_payment_id: unswept.providerPaymentId
  });
  expect(await service.confirm({ ...expired, amountCop: amount - 1 })).toMatchObject({ late: true, mismatch: true });
  expect(await result(expired.reference)).toMatchObject({
    status: 'expired', payment: 'amount_mismatch', refund_status: 'pending', proof: { reportedAmountCop: amount - 1 }
  });
  expect(await service.confirm(cancelled)).toMatchObject({ cancelled: true });
  expect(await result(cancelled.reference)).toMatchObject({
    status: 'cancelled', payment: 'confirmed', refund_status: 'pending', provider_payment_id: cancelled.providerPaymentId
  });
  expect((await schedulingState(db, date)).nightly).toBe(12);
  expect((await db.query('SELECT id FROM message_outbox')).rowCount).toBe(0);
  expect((await db.query("SELECT id FROM webhook_events WHERE provider='bancolombia' AND processed_at IS NOT NULL")).rowCount).toBe(3);
});

it('deduplicates bank events and preserves the bank callback payload and live review capacity', async () => {
  const { db, service, order, result } = await fixture();
  const paid = await order();
  expect(await service.confirm(paid)).toMatchObject({ confirmed: true });
  expect(await service.confirm(paid)).toMatchObject({ duplicate: true });
  expect(await service.confirm({ ...paid, eventId: randomUUID() })).toMatchObject({ duplicate: true });
  expect(await result(paid.reference)).toMatchObject({ status: 'confirmed', payment: 'confirmed', refund_status: null });
  const mismatch = { ...await order(), amountCop: amount + 1 };
  expect(await service.confirm(mismatch)).toMatchObject({ mismatch: true });
  expect(await result(mismatch.reference)).toMatchObject({
    status: 'payment_review', payment: 'amount_mismatch', proof: mismatch.raw
  });
  await service.confirm({ ...mismatch, eventId: randomUUID(), status: 'failed' });
  expect(await result(mismatch.reference)).toMatchObject({ status:'payment_review', payment:'failed', proof:mismatch.raw });
  expect((await schedulingState(db, date)).nightly).toBe(2);
  expect((await db.query('SELECT kind FROM message_outbox ORDER BY due_at')).rows)
    .toEqual([{ kind: 'reminder_24h' }, { kind: 'reminder_6h' }]);
  expect((await db.query("SELECT id FROM webhook_events WHERE provider='bancolombia' AND processed_at IS NOT NULL")).rowCount).toBe(4);
});

it('rejects a bank callback for a Bold payment without claiming the event', async () => {
  const { db, service, order, result } = await fixture();
  const website = await order('awaiting_payment', false, 'bold');
  await expect(service.confirm(website)).rejects.toThrow('Referencia de pago desconocida');
  expect(await result(website.reference)).toMatchObject({ status: 'awaiting_payment', payment: 'pending' });
  expect((await db.query('SELECT id FROM webhook_events')).rowCount).toBe(0);
});
