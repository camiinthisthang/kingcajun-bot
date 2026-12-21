import {createHmac,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';
import {createApp} from '../src/app.js';
import {recordWebsiteReceiptStatus} from '../src/services/website-receipts.js';
import {DateTime} from 'luxon';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {publishOpeningMenu} from '../admin-dashboard/src/opening-menu.mjs';
import {configSchema} from '../src/config.js';
import {createTestDb} from '../src/db/index.js';
import {buildRuntime} from '../src/runtime.js';

const phone='+573001234567', now=new Date('2026-11-24T10:00:00-05:00');
const nextPoll=new Date(+now+60000);
const localFetch=globalThis.fetch;
const send=vi.fn<typeof fetch>();
beforeEach(()=>{
  vi.useFakeTimers({toFake:['Date'],now});
  vi.stubGlobal('fetch',send.mockReset().mockImplementation(async()=>Response.json({messages:[{id:'receipt-id'}]})));
});
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();});

async function fixture(template?:string,provider:'meta'|'360dialog'='meta'){
  const cfg=configSchema.parse({NODE_ENV:'test',BOT_MODE:'ordering',SCHEDULED_ORDERING_ENABLED:true,
    WHATSAPP_PROVIDER:provider,D360_API_KEY:'test',D360_WEBHOOK_SECRET:randomUUID(),WHATSAPP_TOKEN:'test',WHATSAPP_PHONE_NUMBER_ID:'test',META_APP_SECRET:'test',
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
  return {...rt,order,receipt,cfg};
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

const callback = (index=0):string =>
  JSON.parse(String(send.mock.calls[index]![1]!.body)).biz_opaque_callback_data;
const statusEvent=(attempt?:string,status='delivered',id='receipt-id')=>({
  id,recipient_id:phone.slice(1),status,timestamp:String(+now/1000),biz_opaque_callback_data:attempt
});

it.each(['meta','360dialog'] as const)('recovers a lost %s send response through the authenticated webhook',async provider=>{
  const rt=await fixture('order_progress',provider);
  const {cfg,db,reminders,receipt}=rt;
  const server=createApp(cfg,rt).listen(0,'127.0.0.1');
  try{
    await once(server,'listening');
    const url='http://127.0.0.1:'+(server.address() as AddressInfo).port+'/webhooks/whatsapp';
    const post=async(event:object,sender='test',authenticate=true)=>{
      const body=JSON.stringify({entry:[{changes:[{field:'messages',
        value:{metadata:{phone_number_id:sender},statuses:[event]}}]}]});
      const headers:Record<string,string>={'content-type':'application/json'};
      if(authenticate){
        if(provider==='meta')headers['x-hub-signature-256']='sha256='+createHmac('sha256',cfg.META_APP_SECRET).update(body).digest('hex');
        else headers['x-webhook-secret']=cfg.D360_WEBHOOK_SECRET;
      }
      const response=await localFetch(url,{method:'POST',body,headers});
      expect(response.status).toBe(authenticate?200:401);
    };
    send.mockRejectedValueOnce(Error('connection interrupted'));
    await reminders.runDue(now);
    const token=callback();
    expect(token).toBe((await receipt()).website_attempt);
    expect(token).not.toContain(phone.slice(1));
    const event=statusEvent(token);
    await post(event,'test',false);
    await post(event,'another-sender');
    await post({...event,recipient_id:'573000000002'});
    await post(statusEvent(randomUUID()));
    await post(statusEvent());
    expect(await receipt()).toMatchObject({status:'failed',provider_message_id:null});
    await post({...event,status:'sent'});
    expect(await receipt()).toMatchObject({status:'sent',provider_message_id:'receipt-id',last_error:null});
    await post(event);
    await post({...event,status:'failed',errors:[{code:130429}]});
    await post(event);
    await reminders.runDue(nextPoll);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await receipt()).toMatchObject({status:'sent',delivery_confirmed_at:now.toISOString(),last_error:null});
  }finally{
    server.close();
    await db.close();
  }
});

it('reclaims a stale unsent lease but waits for status after the dispatch boundary',async()=>{
  const {db,reminders,order,receipt}=await fixture('order_progress');
  try{
    const attempt=randomUUID();
    await db.query(`UPDATE message_outbox SET status='sending',website_attempt=$1,website_claimed_at=$2
      WHERE order_id=$3 AND kind='order_confirmation'`,[attempt,now.toISOString(),order.orderId]);
    await reminders.runDue(now);
    expect(send).not.toHaveBeenCalled();
    await reminders.runDue(nextPoll);
    expect(send).toHaveBeenCalledTimes(1);
    const token=callback();
    expect(token).not.toEqual(attempt);
    // Crash between the provider returning an ID and committing that ID.
    await db.query(`UPDATE message_outbox SET status='sending',provider_message_id=NULL,sent_at=NULL
      WHERE website_attempt=$1`,[token]);
    await reminders.runDue(new Date(+nextPoll+60000));
    expect(await receipt()).toMatchObject({status:'failed',attempts:1});
    await recordWebsiteReceiptStatus(db,statusEvent(attempt));
    expect(await receipt()).toHaveProperty('status','failed');
    await recordWebsiteReceiptStatus(db,statusEvent(token));
    expect(await receipt()).toMatchObject({status:'sent',attempts:1,provider_message_id:'receipt-id'});
    expect(send).toHaveBeenCalledTimes(1);
  }finally{await db.close();}
});

it('honors a verified transient failure before the send returns, then ignores stale and duplicate events',async()=>{
  const {db,reminders,receipt}=await fixture('order_progress');
  try{
    send.mockImplementationOnce(async()=>{
      await recordWebsiteReceiptStatus(db,{...statusEvent(callback(),'failed','first'),errors:[{code:130429}]});
      return Response.json({messages:[{id:'first'}]});
    });
    await reminders.runDue(now);
    const original=callback();
    const failed={...statusEvent(original,'failed','first'),errors:[{code:130429}]};
    expect(await receipt()).toMatchObject({status:'pending',attempts:1,due_at:nextPoll.toISOString()});
    await recordWebsiteReceiptStatus(db,failed,nextPoll);
    await reminders.runDue(now);
    expect(send).toHaveBeenCalledTimes(1);
    await reminders.runDue(nextPoll);
    expect(callback(1)).not.toEqual(original);
    await recordWebsiteReceiptStatus(db,failed);
    await recordWebsiteReceiptStatus(db,{...failed,id:'receipt-id'});
    await recordWebsiteReceiptStatus(db,statusEvent(undefined,'read'));
    expect(await receipt()).toMatchObject({status:'sent',attempts:2,provider_message_id:'receipt-id',delivery_confirmed_at:now.toISOString()});
    expect(send).toHaveBeenCalledTimes(2);
  }finally{await db.close();}
});

it('cancels a pending retry when late delivery evidence arrives, without reviving a cancelled receipt',async()=>{
  const {db,reminders,receipt}=await fixture('order_progress');
  try{
    await reminders.runDue(now);
    const failed={...statusEvent(callback(),'failed'),errors:[{is_transient:true}]};
    await recordWebsiteReceiptStatus(db,failed);
    expect(await receipt()).toHaveProperty('status','pending');
    await recordWebsiteReceiptStatus(db,statusEvent(callback()));
    await reminders.runDue(nextPoll);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await receipt()).toHaveProperty('status','sent');
    await db.query("UPDATE message_outbox SET status='cancelled',delivery_confirmed_at=NULL WHERE website_attempt=$1",[callback()]);
    await recordWebsiteReceiptStatus(db,failed);
    await recordWebsiteReceiptStatus(db,statusEvent(callback()));
    expect(await receipt()).toHaveProperty('status','cancelled');
  }finally{await db.close();}
});

it('uses the provider holdoff and retries only the result write during a database interruption',async()=>{
  const {db,reminders,receipt}=await fixture('order_progress');
  try{
    send.mockResolvedValueOnce(new Response(null,{status:429,headers:{'retry-after':'180'}}));
    await reminders.runDue(now);
    await reminders.runDue(nextPoll);
    expect(send).toHaveBeenCalledTimes(1);
    const query=db.query.bind(db);
    let fail=true;
    vi.spyOn(db,'query').mockImplementation(async(sql,params)=>{
      if(fail&&sql.includes("status='sent',provider_message_id=$2,sent_at=$3,last_error=NULL")){
        fail=false;
        throw Error('temporary outage');
      }
      return query(sql,params);
    });
    await reminders.runDue(new Date(+now+180000));
    expect(fail).toBe(false);
    expect(await receipt()).toMatchObject({status:'sent',attempts:2});
    expect(send).toHaveBeenCalledTimes(2);
  }finally{await db.close();}
});

it('ignores an old delivery failure after a replacement changed the promised window',async()=>{
  const {db,reminders,receipt}=await fixture('order_progress');
  try{
    await reminders.runDue(now);
    await db.query("UPDATE message_outbox SET website_window_id=gen_random_uuid() WHERE website_attempt=$1",[callback()]);
    await recordWebsiteReceiptStatus(db,{...statusEvent(callback(),'failed'),errors:[{code:130429}]});
    await reminders.runDue(nextPoll);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await receipt()).toHaveProperty('status','sent');
  }finally{await db.close();}
});

it('keeps a full chat batch available when website confirmations are backlogged',async()=>{
  const {db,reminders}=await fixture();
  try{
    await db.query(`INSERT INTO message_outbox(id,customer_id,order_id,kind,body,due_at,created_at)
      SELECT gen_random_uuid(),customer_id,order_id,kind,body,due_at,created_at
      FROM message_outbox CROSS JOIN generate_series(1,19) WHERE kind='order_confirmation'`);
    await db.query(`INSERT INTO message_outbox(id,customer_id,order_id,kind,body,due_at,created_at)
      SELECT gen_random_uuid(),customer_id,id,'deposit_confirmation','chat',$1,$1
      FROM orders CROSS JOIN generate_series(1,20)`,[nextPoll.toISOString()]);
    expect(await reminders.runDue(nextPoll)).toEqual({sent:20});
    expect((await db.query("SELECT id FROM message_outbox WHERE kind='deposit_confirmation' AND status='sent'")).rowCount).toBe(20);
    expect((await db.query("SELECT id FROM message_outbox WHERE kind='order_confirmation' AND status='pending' AND due_at>$1",[nextPoll.toISOString()])).rowCount).toBe(20);
  }finally{await db.close();}
});

it('continues WhatsApp reminders during a stalled website poll and recovers after it fails',async()=>{
  const {db,reminders,receipt}=await fixture('order_progress');
  let resume!:()=>void, entered!:()=>void;
  const paused=new Promise<void>(resolve=>{entered=resolve;});
  const release=new Promise<void>(resolve=>{resume=resolve;});
  try{
    const query=db.query.bind(db);
    const spy=vi.spyOn(db,'query').mockImplementation(async(sql,params)=>{
      if(sql.includes('COALESCE(m.website_dispatched_at,m.website_claimed_at')){
        entered();
        await release;
        throw Error('website recovery unavailable');
      }
      return query(sql,params);
    });
    const chat=vi.spyOn(reminders,'runChatDue');
    const first=reminders.runDue(now);
    await paused;
    await chat.mock.results[0]!.value;
    await db.query("UPDATE message_outbox SET due_at=$1 WHERE kind='reminder_6h'",[nextPoll.toISOString()]);
    expect(await reminders.runDue(nextPoll)).toEqual({sent:1});
    expect((await db.query("SELECT status FROM message_outbox WHERE kind='reminder_6h'")).rows).toEqual([{status:'sent'}]);
    resume();
    expect(await first).toEqual({sent:0});
    expect(await receipt()).toMatchObject({status:'pending',attempts:0});
    spy.mockRestore();
    expect(await reminders.runDue(nextPoll)).toEqual({sent:1});
    expect(await receipt()).toHaveProperty('status','sent');
  }finally{resume();await db.close();}
});

it('leaves expiry of unrelated chat orders to the existing order service',async()=>{
  const {db,reminders,order}=await fixture();
  try{
    await db.query(`INSERT INTO orders(id,public_id,customer_id,delivery_window_id,fulfillment_type,delivery_address,
        status,subtotal_cop,total_cop,payment_reference,payment_expires_at,created_at,updated_at)
      SELECT gen_random_uuid(),'KC-CHAT',customer_id,delivery_window_id,fulfillment_type,delivery_address,
        'awaiting_payment',subtotal_cop,total_cop,'chat-hold',$1,created_at,updated_at FROM orders WHERE id=$2`,
      [now.toISOString(),order.orderId]);
    await reminders.runDue(nextPoll);
    expect((await db.query("SELECT status FROM orders WHERE public_id='KC-CHAT'")).rows).toEqual([{status:'awaiting_payment'}]);
  }finally{await db.close();}
});

it('processes incoming chat and ordinary delivery reports before requesting a failed website status again',async()=>{
  const rt=await fixture('order_progress','360dialog');
  const {cfg,db,reminders,receipt}=rt;
  const server=createApp(cfg,rt).listen(0,'127.0.0.1');
  try{
    await once(server,'listening');
    await reminders.runDue(now);
    const event=statusEvent(callback());
    const query=db.query.bind(db);
    const spy=vi.spyOn(db,'query').mockImplementation(async(sql,params)=>{
      if(sql.includes('m.website_attempt=$1::uuid'))throw Error('status unavailable');
      return query(sql,params);
    });
    const body=JSON.stringify({entry:[{changes:[{field:'messages',value:{
      metadata:{phone_number_id:'test'},statuses:[event,statusEvent(undefined,'delivered','chat-id')],
      messages:[{id:'inbound-chat',from:phone.slice(1),type:'text',text:{body:'hola'}}]
    }}]}]});
    const post=()=>localFetch('http://127.0.0.1:'+(server.address() as AddressInfo).port+'/webhooks/whatsapp',{
      method:'POST',headers:{'content-type':'application/json','x-webhook-secret':cfg.D360_WEBHOOK_SECRET},body
    });
    expect((await post()).status).toBe(503);
    expect((await db.query("SELECT 1 FROM whatsapp_delivery_receipts WHERE provider_message_id='chat-id'")).rowCount).toBe(1);
    const inbound=()=>db.query("SELECT 1 FROM webhook_events WHERE provider='whatsapp' AND provider_event_id='inbound-chat'");
    expect((await inbound()).rowCount).toBe(1);
    spy.mockRestore();
    expect((await post()).status).toBe(200);
    expect(await receipt()).toHaveProperty('delivery_confirmed_at',now.toISOString());
    expect((await inbound()).rowCount).toBe(1);
  }finally{server.close();await db.close();}
});
