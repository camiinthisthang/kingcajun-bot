import {randomUUID} from 'node:crypto';
import {DateTime} from 'luxon';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {publishOpeningMenu} from '../admin-dashboard/src/opening-menu.mjs';
import {configSchema} from '../src/config.js';
import {createTestDb} from '../src/db/index.js';
import {buildRuntime} from '../src/runtime.js';

const phone='+573001234567', now=new Date('2026-11-24T10:00:00-05:00');
const nextPoll=new Date(+now+60000);
const send=vi.fn<typeof fetch>();
beforeEach(()=>{
  vi.useFakeTimers({toFake:['Date'],now});
  vi.stubGlobal('fetch',send.mockReset().mockImplementation(async()=>Response.json({messages:[{id:'receipt-id'}]})));
});
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();});

async function fixture(template?:string){
  const cfg=configSchema.parse({NODE_ENV:'test',BOT_MODE:'ordering',SCHEDULED_ORDERING_ENABLED:true,
    WHATSAPP_PROVIDER:'meta',WHATSAPP_TOKEN:'test',WHATSAPP_PHONE_NUMBER_ID:'test',META_APP_SECRET:'test',
    WHATSAPP_PROGRESS_TEMPLATE:template});
  const rt=await buildRuntime(cfg,await createTestDb());
  await rt.db.transaction(publishOpeningMenu);
  await rt.orders.loadMenu();
  const item=rt.orders.menu()[0]!;
  const order=await rt.db.transaction(tx=>rt.orders.createWebsite(tx,{
    phone,idempotencyKey:'web:'+randomUUID(),windowId:'scheduled',fulfillmentType:'pickup',
    cart:[{menuItemId:item.id,quantity:1,customization:{spice:'Suave',sauce:'Salsa de la casa'}}],
    deliveryAddress:'King Cajun',scheduled:{kind:'pickup',address:'King Cajun',startsAt:'2026-11-26T18:30:00-05:00'},
    expectedMenuVersion:rt.orders.menuVersion(),expectedTotalCop:item.price_cop
  }));
  await rt.db.transaction(tx=>rt.paymentEvents.confirmWebsite(tx,{
    orderId:order.orderId,reference:order.reference,amountCop:order.total,
    providerPaymentId:randomUUID(),eventId:randomUUID(),account:'test'
  },DateTime.utc()));
  const receipt=async()=>(await rt.db.query("SELECT * FROM message_outbox WHERE kind='order_confirmation'")).rows[0]!;
  return {...rt,order,receipt};
}

it('sends the approved progress template for a website payment and backs off after a definite rate limit',async()=>{
  const {db,reminders,order,receipt}=await fixture('order_progress');
  try{
    send.mockResolvedValueOnce(new Response(null,{status:429}));
    expect(await reminders.runDue(now)).toEqual({sent:0});
    expect(await receipt()).toMatchObject({status:'pending',attempts:1});
    const payload=JSON.parse(String(send.mock.calls[0]![1]!.body));
    expect(payload).toMatchObject({type:'template',template:{name:'order_progress',language:{code:'es_CO'}}});
    const params=payload.template.components[0].parameters;
    expect(params.map((p:{text:string})=>p.text)).toEqual([order.publicId,expect.stringContaining('Recogida')]);
    expect(params[1].text).not.toMatch(/[\r\n]/);
    await reminders.runDue(now);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await reminders.runDue(nextPoll)).toEqual({sent:1});
    expect(await receipt()).toMatchObject({status:'sent',attempts:2,provider_message_id:'receipt-id',last_error:null});
    await reminders.runDue(nextPoll);
    expect(send).toHaveBeenCalledTimes(2);
  }finally{await db.close();}
});

it('defers without a template until a recent inbound WhatsApp message opens a session',async()=>{
  const {db,reminders,receipt}=await fixture();
  try{
    const inbound=(sentAt:Date)=>db.query(`INSERT INTO webhook_events(id,provider,provider_event_id,payload_json,received_at)
      VALUES(gen_random_uuid(),'whatsapp',$1,$2::jsonb,$3)`,[randomUUID(),JSON.stringify({phone,sentAt}),now.toISOString()]);
    await inbound(new Date(+now-25*3600000));
    await reminders.runDue(now);
    expect(send).not.toHaveBeenCalled();
    expect(await receipt()).toMatchObject({status:'pending',attempts:0});
    await inbound(now);
    expect(await reminders.runDue(nextPoll)).toEqual({sent:1});
    expect(JSON.parse(String(send.mock.calls[0]![1]!.body))).toMatchObject({type:'text',text:{body:(await receipt()).body}});
  }finally{await db.close();}
});

it('never repeats a website notification after an ambiguous delivery',async()=>{
  const {db,reminders,receipt}=await fixture('order_progress');
  try{
    send.mockRejectedValueOnce(Error('lost response'));
    await reminders.runDue(now);
    await reminders.runDue(nextPoll);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await receipt()).toMatchObject({status:'failed',attempts:1});
  }finally{await db.close();}
});
