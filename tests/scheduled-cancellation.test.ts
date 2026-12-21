import { DateTime } from 'luxon';
import { cancelWebsiteBooking } from '../src/services/scheduled-cancellation.js';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { requestBankMailCheck } from '../admin-dashboard/src/bank-mail.mjs';
import { schedulingState } from '../admin-dashboard/src/scheduled-orders.mjs';
import { publishOpeningMenu } from '../admin-dashboard/src/opening-menu.mjs';
import { applyStaffConfirmation } from '../admin-dashboard/src/staff-confirmations.mjs';
import { recordStaffPayment } from '../admin-dashboard/src/staff-payments.mjs';
import { configSchema } from '../src/config.js';
import { createTestDb } from '../src/db/index.js';
import { buildRuntime } from '../src/runtime.js';
import { OrderService, type CreateOrderInput, type CreatedOrder } from '../src/services/orders.js';
import { staffResumeHandler } from '../src/services/staff-resume.js';

const phone = '+573001234567';
const startsAt = '2026-11-28T18:00:00-05:00';
const cutoff = Date.parse(startsAt) - 6 * 3_600_000;
const cfg = configSchema.parse({
  NODE_ENV: 'test', BOT_MODE: 'ordering', BOT_AUDIENCE: 'all', WHATSAPP_PROVIDER: 'demo',
  SCHEDULED_ORDERING_ENABLED: true, BANK_MAIL_ENABLED: true, PAYMENT_PROVIDER: 'cash_on_delivery',
  NEW_ORDERS_PAUSED: true, NEW_ORDERS_PAUSE_REASON: 'grand_opening',
  MANUAL_TRANSFER_INSTRUCTIONS: 'Instrucciones de transferencia'
});
let rt: Awaited<ReturnType<typeof buildRuntime>>;

beforeEach(async () => {
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(cutoff - 3 * 3_600_000);
  rt = await buildRuntime(cfg, await createTestDb());
  await rt.db.exec(readFileSync('admin-dashboard/kitchen-migrations.sql','utf8'));
  await rt.db.transaction(publishOpeningMenu);
  await rt.orders.loadMenu();
});
afterEach(async () => {
  vi.useRealTimers();
  await rt.db.close();
});

function input(kind: 'delivery' | 'pickup'): CreateOrderInput {
  const address = kind === 'pickup' ? 'King Cajun' : 'Calle 10, El Poblado, Medellín';
  const product = rt.orders.menu().find(i => i.sku === 'KC-20261122-personal-shrimp')!;
  return {
    phone, idempotencyKey: randomUUID(), cart: [{menuItemId:product.id,quantity:1,customization:{spice:'Suave'}}],
    fulfillmentType:kind, windowId:'scheduled', deliveryAddress:address, fullPrepayment:true,
    scheduled:{kind,startsAt,address,...(kind === 'delivery' ?
      {area:'El Poblado',point:{lat:6.21,lng:-75.57},pinConfirmed:true} : {})},
    deliveryCoverage:{method:kind,status:'inside',needsReview:false,preference:null,policyVersion:'test',label:'El Poblado'},
    expectedTotalCop:kind === 'pickup' ? 87000 : 102000, expectedMenuVersion:rt.orders.menuVersion()
  };
}

const event = (text: string) => ({phone,text,eventId:randomUUID(),sentAt:new Date().toISOString()});
const website = (kind: 'delivery'|'pickup') => rt.db.transaction(tx =>
  rt.orders.createWebsite(tx,{...input(kind),idempotencyKey:'web:'+randomUUID()}));
const confirmWebsite = (order:CreatedOrder) => rt.db.transaction(tx => rt.paymentEvents.confirmWebsite(tx,{
  orderId:order.orderId, account:'test-account', eventId:randomUUID(), providerPaymentId:randomUUID(),
  reference:order.reference, amountCop:order.total
}, DateTime.utc()));
const cancel = (order: CreatedOrder, now: DateTime = DateTime.utc()) => rt.db.transaction(tx =>
  cancelWebsiteBooking(tx,order.orderId,now,now));
const pay = (order: CreatedOrder) => rt.db.transaction(tx =>
  recordStaffPayment(tx,order.orderId,event('CONFIRMADO'),{
    totalPaidCop:order.total, previousPaidCop:0, basis:'test', keys:[], evidenceIds:[], summary:'test'
  }));
const state = async (order: CreatedOrder) => (await rt.db.query(`
  SELECT o.status, o.refund_status, c.disposition, p.provider, p.status AS payment
  FROM orders o JOIN payments p ON p.order_id=o.id
  LEFT JOIN scheduled_cancellations c ON c.order_id=o.id WHERE o.id=$1`, [order.orderId])).rows;
const messages = async (kind: string) => (await rt.db.query<{body:string}>(
  'SELECT body FROM message_outbox WHERE kind=$1',[kind])).rows.map(r => r.body).join('\n');

it('honors the exact six-hour cutoff on a website order, releases capacity and replays the same decision', async () => {
  const order = await website('delivery');
  await confirmWebsite(order);
  await rt.db.query("INSERT INTO scheduled_chats(phone,context) VALUES($1,'{\"step\":\"cart\"}')",[phone]);
  expect((await schedulingState(rt.db,'2026-11-28')).nightly).toBe(1);
  vi.setSystemTime(cutoff);
  expect(await cancel(order)).toBe('refund_pending');
  expect((await schedulingState(rt.db,'2026-11-28')).nightly).toBe(0);
  expect(await state(order)).toEqual([{status:'cancelled',refund_status:'pending',disposition:'refund_pending',
    provider:'bold',payment:'confirmed'}]);
  expect((await rt.db.query("SELECT status FROM message_outbox WHERE kind='reminder_6h'")).rows).toEqual([{status:'cancelled'}]);
  expect((await rt.db.query("SELECT context->>'step' AS step FROM scheduled_chats")).rows).toEqual([{step:'cart'}]);
  vi.setSystemTime(cutoff+1);
  expect(await cancel(order)).toBe('refund_pending');
  expect((await rt.db.query('SELECT * FROM scheduled_cancellations')).rows).toHaveLength(1);
});

it('keeps payment for one replacement inside six hours and rejects a second entitlement', async () => {
  const order = await website('delivery');
  await confirmWebsite(order);
  vi.setSystemTime(cutoff+1);
  expect(await cancel(order)).toBe('reschedule');
  expect(await state(order)).toMatchObject([{status:'cancelled',refund_status:null,disposition:'reschedule',payment:'confirmed'}]);
  await rt.db.query("UPDATE scheduled_cancellations SET disposition='rescheduled' WHERE order_id=$1",[order.orderId]);
  await rt.db.query("UPDATE orders SET status='confirmed',cancelled_at=NULL WHERE id=$1",[order.orderId]);
  await expect(cancel(order)).rejects.toMatchObject({status:409});
  expect(await state(order)).toMatchObject([{status:'confirmed',disposition:'rescheduled'}]);
});

it('cancels an unpaid pickup but leaves paid pickup active for staff review', async () => {
  const unpaid = await website('pickup');
  const paid = await website('pickup');
  await confirmWebsite(paid);
  expect(await cancel(unpaid)).toBe('cancelled');
  expect(await state(unpaid)).toMatchObject([{status:'cancelled',refund_status:null,disposition:'cancelled'}]);
  expect(await cancel(paid)).toBe('pickup_review');
  expect(await state(paid)).toMatchObject([{status:'confirmed',refund_status:null,disposition:'pickup_review'}]);
  expect(await cancel(paid)).toBe('pickup_review');
});

it('refuses expired holds, inaccessible orders and deliveries already in progress', async () => {
  const order = await website('delivery');
  await expect(rt.orders.cancel(order.publicId,'+573001234568')).rejects.toThrow('No encontré');
  await expect(cancel(order,DateTime.fromISO(order.expiresAt).toUTC())).rejects.toMatchObject({status:409});
  await confirmWebsite(order);
  await expect(cancel(order,DateTime.fromISO(startsAt).toUTC())).rejects.toMatchObject({status:409});
  await rt.db.query("UPDATE scheduled_groups SET state='out'");
  await expect(cancel(order)).rejects.toMatchObject({status:409});
  await rt.db.query("UPDATE scheduled_groups SET state='planned'");
  for (const status of ['payment_review','fulfilled','expired']) {
    await rt.db.query('UPDATE orders SET status=$1 WHERE id=$2',[status,order.orderId]);
    await expect(cancel(order)).rejects.toMatchObject({status:409});
  }
  expect((await rt.db.query('SELECT * FROM scheduled_cancellations')).rows).toHaveLength(0);
});

it('leaves cancellation text in an active WhatsApp draft with the original handler', async () => {
  const order = await rt.orders.create(input('delivery'));
  await pay(order);
  await rt.db.query("INSERT INTO scheduled_chats(phone,context) VALUES($1,'{\"step\":\"method\"}')",[phone]);
  for (const text of ['CANCELAR', 'CANCELAR ' + order.publicId]) {
    await rt.conversations.handle(event(text));
    expect(await state(order)).toMatchObject([{status:'confirmed',disposition:null}]);
    expect((await rt.db.query("SELECT context->>'step' AS step FROM scheduled_chats")).rows).toEqual([{step:'method'}]);
  }
  await rt.conversations.handle(event('CANCELAR PEDIDO NUEVO'));
  expect((await rt.db.query("SELECT phone FROM scheduled_chats")).rows).toEqual([]);
  expect(await state(order)).toMatchObject([{status:'confirmed',disposition:null}]);
  await expect(rt.orders.cancel(order.publicId,phone)).rejects.toThrow('12 horas');
  await expect(cancel(order)).rejects.toThrow('WhatsApp');
});

it('preserves the customer and chat, rejects phone-only cancellation and prevents manual collection of Bold holds', async () => {
  await rt.db.query("INSERT INTO customers(id,phone_e164,display_name,created_at,updated_at) VALUES(gen_random_uuid(),$1,'Chat',now(),now())",[phone]);
  await rt.db.query("INSERT INTO conversations(phone_e164,state,context_json,updated_at) VALUES($1,'REVIEWING','{\"draft\":true}',now())",[phone]);
  const order = await rt.db.transaction(tx => rt.orders.createWebsite(tx,{
    ...input('delivery'), idempotencyKey:'web:'+randomUUID(), displayName:'Website', fullPrepayment:false
  }));
  expect(order).toMatchObject({fullPayment:true,deposit:0,total:102000});
  expect(Date.parse(order.expiresAt)-Date.now()).toBe(15*60000);
  expect((await rt.db.query('SELECT display_name FROM customers WHERE phone_e164=$1',[phone])).rows).toEqual([{display_name:'Chat'}]);
  expect((await rt.db.query('SELECT state,context_json FROM conversations WHERE phone_e164=$1',[phone])).rows)
    .toEqual([{state:'REVIEWING',context_json:{draft:true}}]);
  await expect(rt.orders.cancel(order.publicId,phone)).rejects.toThrow('recibo');
  await expect(pay(order)).rejects.toMatchObject({status:409});
  for (const text of ['Tu pedido está confirmado','CONFIRMADO 102.000']) {
    expect(await applyStaffConfirmation(rt.db,event(text))).toMatchObject({outcome:'needs_review',orderId:order.orderId});
  }
  expect(await requestBankMailCheck(rt.db,{phone,publicId:order.publicId,receiptId:randomUUID()})).toEqual({status:'not_applicable'});
  expect(await applyStaffConfirmation(rt.db,event('SIGUE'),new Date(),{resumeChat:staffResumeHandler(cfg)}))
    .toMatchObject({outcome:'applied',orderId:order.orderId});
  expect(await messages('staff_resume')).toContain('Bold');
  expect(await messages('staff_resume')).not.toContain(cfg.MANUAL_TRANSFER_INSTRUCTIONS);
  expect(await messages('staff_order_confirmation')).toBe('');
  expect(await state(order)).toEqual([{status:'awaiting_payment',refund_status:null,disposition:null,provider:'bold',payment:'pending'}]);
});

it('keeps the legacy 12-hour deadline for deliveries outside the scheduled workflow', async () => {
  const orders = new OrderService(rt.db,{...cfg,NEW_ORDERS_PAUSED:false},rt.paymentProvider);
  const window = (await orders.availableWindows())[0];
  const order = await orders.create({
    ...input('delivery'), windowId:window.id, scheduled:undefined, expectedTotalCop:87000
  });
  const legacyCutoff = Date.parse(window.starts_at)-12*3_600_000;
  await expect(orders.cancel(order.publicId,phone,new Date(legacyCutoff+1))).rejects.toThrow('12 horas');
  await expect(orders.cancel(order.publicId,phone,new Date(legacyCutoff))).resolves.toMatchObject({alreadyCancelled:false});
  expect(await state(order)).toMatchObject([{status:'cancelled',disposition:null}]);
});

it('rechecks the combo-only add-on and rolls back a failed website checkout including its route', async () => {
  const cart = ['king','king-addon'].map(name => ({
    menuItemId:rt.orders.menu().find(item => item.sku === 'KC-20261122-'+name)!.id,
    quantity:1, customization:{spice:'Suave'}
  }));
  await expect(rt.db.transaction(tx => rt.orders.createWebsite(tx,{
    ...input('delivery'), idempotencyKey:'web:'+randomUUID(), cart, expectedTotalCop:517000
  }))).rejects.toThrow('adicional para un combo');
  expect((await rt.db.query('SELECT id FROM scheduled_groups')).rows).toEqual([]);
  expect((await rt.db.query('SELECT id FROM orders')).rows).toEqual([]);
});
