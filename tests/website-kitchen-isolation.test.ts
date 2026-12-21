import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { changeRun, getRun, listRuns } from '../admin-dashboard/src/kitchen-store.mjs';
import { publishOpeningMenu } from '../admin-dashboard/src/opening-menu.mjs';
import { packingCountPlan } from '../admin-dashboard/public/kitchen-presentation.js';
import { configSchema } from '../src/config.js';
import { createTestDb } from '../src/db/index.js';
import { buildRuntime } from '../src/runtime.js';

it('keeps WhatsApp kitchen deadlines and measured quantities intact on a shared day', async () => {
  const day = '2099-11-28';
  const at = (time: string) => new Date(day + 'T' + time + ':00-05:00');
  vi.useFakeTimers({toFake:['Date'], now:at('10:00')});
  const db = await createTestDb();
  try {
    const { orders } = await buildRuntime(configSchema.parse({
      NODE_ENV:'test', BOT_MODE:'ordering', BOT_AUDIENCE:'all', WHATSAPP_PROVIDER:'demo',
      SCHEDULED_ORDERING_ENABLED:true, PAYMENT_PROVIDER:'cash_on_delivery'
    }), db);
    await db.exec(readFileSync('admin-dashboard/kitchen-migrations.sql','utf8'));
    await db.transaction(publishOpeningMenu);
    await orders.loadMenu();
    const reserve = (time: string, website = false) => {
      const input = {
        scheduled:{ kind:'pickup' as const, startsAt:at(time).toISOString(), address:'King Cajun' },
        phone:'+573000000001', fulfillmentType:'pickup' as const, deliveryAddress:'King Cajun',
        windowId:'scheduled', fullPrepayment:true, expectedMenuVersion:orders.menuVersion(),
        expectedTotalCop:87000, cart:[{menuItemId:orders.menu()[0]!.id,quantity:1,customization:{spice:'Suave'}}]
      };
      return website
        ? db.transaction(tx => orders.createWebsite(tx,{...input,idempotencyKey:'web:'+randomUUID()}))
        : orders.create({...input,idempotencyKey:randomUUID()});
    };
    const confirm = async (id: string) => {
      await db.query("UPDATE payments SET status='confirmed' WHERE order_id=$1", [id]);
      await db.query("UPDATE orders SET status='confirmed' WHERE id=$1", [id]);
    };
    const chat = await reserve('19:00');
    await confirm(chat.orderId);
    const laterChat = await reserve('19:30');
    const { id } = (await listRuns(db)).find((r: {date:string}) => r.date === day);
    const original = await getRun(db,id);
    expect(original.document.freezeAfter).toBe(at('18:30').toISOString());
    expect(original.document.orders[0]).not.toHaveProperty('readyAt');

    const early = await reserve('18:45',true);
    await confirm(early.orderId);
    const late = await reserve('21:00',true);
    const mixed = await getRun(db,id);
    expect(mixed.document.freezeAfter).toBe(original.document.freezeAfter);
    expect(mixed.document.cutoff).toBe(original.document.cutoff);
    expect(mixed.document.orders).toContainEqual(expect.objectContaining({
      sourceOrderId:early.orderId,readyAt:at('18:45').toISOString()
    }));
    const start = {version:mixed.version,action:{type:'start'}};
    await expect(changeRun(db,id,start,at('18:30'))).rejects.toMatchObject({status:409});
    const cooking = await changeRun(db,id,start,at('18:31'));
    const prepared = await changeRun(db,id,{version:cooking.version,
      action:{type:'prep',ingredientId:'opening_shrimp',raw:30}},at('18:32'));
    await confirm(late.orderId);
    const updated = await getRun(db,id,at('18:33'));
    expect(updated.document.sync.issues).toEqual([]);
    expect(updated.document.needsSourceReview).toBeFalsy();
    expect(updated.document.sync.separatePrep).toMatchObject([
      {reference:late.publicId,readyAt:at('21:00').toISOString(),totalCop:87000,
        lines:[{quantity:1,name:'Combo personal — 15 langostinos'}]}
    ]);
    expect(updated.document.orders).toEqual(prepared.document.orders);
    expect(updated.document.prep).toEqual(prepared.document.prep);
    expect(updated.document.packed).toEqual(prepared.document.packed);

    let version = updated.version;
    for (const item of updated.document.totals) {
      if (item.prep) continue;
      const result = await changeRun(db,id,{version,
        action:{type:'prep',ingredientId:item.id,raw:item.quantity}},at('18:34'));
      version = result.version;
    }
    const bag = updated.document.bags.find((b: {orderId:string}) => b.orderId === chat.orderId);
    const checks = bag.requirements.map((item: {id:string;packQuantity:number}) => ({
      ingredientId:item.id, confirmed:true, actual:item.packQuantity,
      countedPieces:packingCountPlan(item,bag.lines,updated.document.ingredients)?.count
    }));
    const packed = await changeRun(db,id,{version,action:{type:'pack',bagKey:bag.key,checks,
      labelChecked:true,sauceChecked:true,heatChecked:true}},at('18:35'));
    expect(packed.document.packed[bag.key]).toBeTruthy();
    expect(packed.document.sync.separatePrep).toEqual(updated.document.sync.separatePrep);

    await confirm(laterChat.orderId);
    const review = await getRun(db,id,at('18:36'));
    expect(review.document.sync.issues).toEqual([expect.objectContaining({reference:laterChat.publicId})]);
    expect(review.document.sync.separatePrep).toHaveLength(1);
    await expect(changeRun(db,id,{version:review.version,
      action:{type:'reopen',bagKey:bag.key,reason:'Revisar'}},at('18:37'))).rejects.toMatchObject({status:409});
  } finally {
    vi.useRealTimers();
    await db.close();
  }
});
