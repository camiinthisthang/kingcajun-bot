import {reviewSchema,refundsFor} from './scheduled-reviews.mjs';
import {randomUUID,createHash} from 'node:crypto';
import {DateTime} from 'luxon';
import {parseProjectFiles} from '@trigramco/ontolang';
import {compileModel,executeStory} from '@trigramco/ontolang/runtime';
import {source} from './scheduled-model.mjs';

export const ZONE='America/Bogota';
export const policy={notice:60,deliveryFeeCop:15000,holdMinutes:15,driverMinutes:60,arrivalMinutes:20,night:12,group:3,nearbyKm:2};
export function compileScheduling(text=source){return {model:compileModel(parseProjectFiles('scheduled-orders',{'project.onto':text})),revision:createHash('sha256').update(text).digest('hex')};}
const compiled=compileScheduling();
const fail=message=>{throw Object.assign(Error(message),{status:409});};
export function schedulingDecision(fields,workflow=compiled){
 const before={instances:[{id:'bot',type:'OrderBot',fields:{}},{id:'booking',type:'Booking',fields:{...fields,status:'proposed'}}],now:new Date().toISOString()};
 const input={story:'OrderBot reserves Booking',actor:'bot',object:'booking'};
 const result=executeStory(workflow.model,before,input);
 return {before,input,result,revision:workflow.revision};
}
// Use the same predicates for availability, dispatch and the database guard.
// Only internal aliases, clock expressions and policy values enter these SQL fragments.
const occupiedSql=(alias,clock='now()')=>`(${alias}.status IN ('confirmed','fulfilled','payment_review') OR (${alias}.status='awaiting_payment' AND ${alias}.payment_expires_at>${clock}))`;
const deliverySql=alias=>`COALESCE(${alias}.delivery_coverage->>'method',${alias}.delivery_coverage->>'preference',${alias}.fulfillment_type) NOT IN ('pickup','own_courier')`;
// Older trips retain their longer reserved intervals, even if the policy changes.
const driverEndSql=alias=>`GREATEST(${alias}.ends_at,${alias}.starts_at+interval '${policy.driverMinutes} minutes')`;

export async function migrateScheduledOrders(db){await db.exec(`
 CREATE TABLE IF NOT EXISTS scheduled_order_control(id INTEGER PRIMARY KEY CHECK(id=1));
 INSERT INTO scheduled_order_control VALUES(1) ON CONFLICT DO NOTHING;
 CREATE TABLE IF NOT EXISTS scheduled_groups(id UUID PRIMARY KEY,service_date DATE NOT NULL,starts_at TIMESTAMPTZ NOT NULL,ends_at TIMESTAMPTZ NOT NULL,driver INTEGER NOT NULL CHECK(driver IN (1,2)),area TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'planned' CHECK(state IN ('planned','out','returned')),departed_at TIMESTAMPTZ,returned_at TIMESTAMPTZ);
 CREATE TABLE IF NOT EXISTS scheduled_bookings(order_id UUID PRIMARY KEY REFERENCES orders(id),group_id UUID REFERENCES scheduled_groups(id),checkout_key TEXT UNIQUE NOT NULL,phone TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('delivery','pickup')),starts_at TIMESTAMPTZ NOT NULL,lat DOUBLE PRECISION,lng DOUBLE PRECISION,address TEXT NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now());
 CREATE TABLE IF NOT EXISTS scheduled_checkouts(key TEXT PRIMARY KEY,phone TEXT NOT NULL,response JSONB NOT NULL);
 CREATE TABLE IF NOT EXISTS scheduled_chats(phone TEXT PRIMARY KEY,context JSONB NOT NULL,updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
 CREATE TABLE IF NOT EXISTS scheduled_executions(id BIGSERIAL PRIMARY KEY,reference TEXT NOT NULL,revision TEXT NOT NULL,input JSONB NOT NULL,before_snapshot JSONB NOT NULL,after_snapshot JSONB NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now());
 ${reviewSchema}
 ALTER TABLE delivery_windows ADD COLUMN IF NOT EXISTS scheduled_kind TEXT;
 CREATE OR REPLACE FUNCTION guard_scheduled_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
 DECLARE day DATE; used INTEGER; booking RECORD; other_group RECORD;
 BEGIN
  IF NOT (${deliverySql('NEW')}) THEN RETURN NEW; END IF;
  IF NOT ${occupiedSql('NEW')} THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND OLD.delivery_window_id=NEW.delivery_window_id AND ${deliverySql('OLD')} AND ${occupiedSql('OLD')} THEN RETURN NEW; END IF;
  SELECT (starts_at AT TIME ZONE 'America/Bogota')::date INTO day FROM delivery_windows WHERE id=NEW.delivery_window_id;
  IF day<'2026-11-26' THEN RETURN NEW; END IF;
  PERFORM id FROM scheduled_order_control WHERE id=1 FOR UPDATE;
  SELECT count(*) INTO used FROM orders o JOIN delivery_windows w ON w.id=o.delivery_window_id WHERE o.id<>NEW.id AND (w.starts_at AT TIME ZONE 'America/Bogota')::date=day AND ${deliverySql('o')} AND ${occupiedSql('o')};
  IF used>=${policy.night} THEN RAISE EXCEPTION 'La fecha ya tiene ${policy.night} domicilios. No se puede confirmar otro pago sin reorganizar los pedidos.'; END IF;
  SELECT g.* INTO booking FROM scheduled_bookings b JOIN scheduled_groups g ON g.id=b.group_id WHERE b.order_id=NEW.id;
  IF FOUND THEN
   IF booking.state<>'planned' THEN RAISE EXCEPTION 'La ruta ya salió. Reprograma antes de confirmar este pago.'; END IF;
   SELECT count(*) INTO used FROM scheduled_bookings b JOIN orders o ON o.id=b.order_id WHERE b.group_id=booking.id AND o.id<>NEW.id AND ${deliverySql('o')} AND ${occupiedSql('o')};
   IF used>=${policy.group} THEN RAISE EXCEPTION 'El grupo ya tiene ${policy.group} pedidos. Reprograma antes de confirmar este pago.'; END IF;
   FOR other_group IN SELECT g.* FROM scheduled_groups g WHERE g.id<>booking.id AND g.driver=booking.driver AND g.starts_at<${driverEndSql('booking')} AND ${driverEndSql('g')}>booking.starts_at LOOP
    IF other_group.state='out' OR EXISTS(SELECT 1 FROM scheduled_bookings b JOIN orders o ON o.id=b.order_id WHERE b.group_id=other_group.id AND ${deliverySql('o')} AND ${occupiedSql('o')}) THEN RAISE EXCEPTION 'El conductor ya tiene otra ruta. Reprograma antes de confirmar este pago.'; END IF;
   END LOOP;
  END IF;
  RETURN NEW;
 END $$;
 DROP TRIGGER IF EXISTS scheduled_capacity_guard ON orders;
 CREATE TRIGGER scheduled_capacity_guard BEFORE INSERT OR UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION guard_scheduled_capacity();
 `);}
export function localTime(value){return DateTime.fromISO(value,{zone:ZONE}).setZone(ZONE);}
export function serviceTime(kind,start,now=DateTime.now()){
 const at=localTime(start),today=now.setZone(ZONE),minutes=at.hour*60+at.minute;
 if(!at.isValid||at.toISODate()<'2026-11-26'||at.startOf('week').toISODate()!==today.startOf('week').toISODate())return false;
 if(at.second!==0||at.millisecond!==0)return false;
 if(kind==='delivery')return at.weekday>=6&&minutes>=18*60&&minutes<=22*60-policy.arrivalMinutes;
 return kind==='pickup'&&at.weekday>=4&&minutes>=(at.weekday<=5?17*60+30:16*60+30)&&minutes<=22*60;
}
export function serviceDates(kind,now=DateTime.now()){
 const today=now.setZone(ZONE).startOf('day'),days=[];
 for(let i=0;i<7;i++){const day=today.plus({days:i});if(day.startOf('week').toISODate()!==today.startOf('week').toISODate())break;
 if(day.toISODate()>='2026-11-26'&&day.weekday>=(kind==='delivery'?6:4))days.push(day.toISODate());}
 return days;
}
export function distanceKm(a,b){const rad=x=>x*Math.PI/180,dLat=rad(b.lat-a.lat),dLng=rad(b.lng-a.lng);return 6371*2*Math.asin(Math.min(1,Math.sqrt(Math.sin(dLat/2)**2+Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(dLng/2)**2)));}
export function validPoint(p){return Number.isFinite(p?.lat)&&Number.isFinite(p?.lng)&&p.lat>=6.10&&p.lat<=6.35&&p.lng>=-75.68&&p.lng<=-75.48;}
export function normalizeScheduledArea(value){
 return typeof value==='string'?value.toLocaleLowerCase('es-CO').normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]+/g,' ').trim():'';
}
const occupied=occupiedSql('o','$2');
// The website reserves the web: checkout namespace, including replacements.
const locationFields = `(b.kind='delivery' AND b.checkout_key LIKE 'web:%') AS requires_pin, o.delivery_address,
  o.delivery_coverage->'locationConfirmation'->>'status' AS location_status,
  o.delivery_coverage->'dispatchLocation' AS saved_pin`;
function dispatchPoint(row) {
  if (['needs_correction','awaiting_customer'].includes(row.location_status)) return null;
  const pin = row.saved_pin;
  if (pin && (!validPoint(pin) || pin.sourceAddress !== row.delivery_address)) return null;
  if (row.requires_pin && (!pin || !['confirmed','staff_verified'].includes(row.location_status)
    || pin.lat !== row.lat || pin.lng !== row.lng)) return null;
  // WhatsApp staff and reminder corrections historically updated the order
  // alone. Use that pin for the map and distance checks without rewriting it.
  if (!row.requires_pin && pin) return pin;
  return row.delivery_address === row.address && validPoint(row) ? row : null;
}
export async function schedulingState(db,date,now=new Date().toISOString()){
 const bookings=(await db.query(`SELECT b.*,o.status,${locationFields},
   CASE WHEN b.address<>o.delivery_address THEN o.delivery_coverage->>'label' END AS corrected_area
   FROM scheduled_bookings b JOIN orders o ON o.id=b.order_id WHERE (b.starts_at AT TIME ZONE 'America/Bogota')::date=$1::date AND (b.kind='pickup' OR ${deliverySql('o')}) AND ${occupied}`,[date,now])).rows.map(row=>{
   const point=dispatchPoint(row);
   const {saved_pin,requires_pin,delivery_address,location_status,...booking}=row;
   return {...booking,address:delivery_address,lat:point?.lat??null,lng:point?.lng??null};
 });
 const groups=(await db.query(`SELECT id,service_date,starts_at,${driverEndSql('g')} AS ends_at,driver,area,state,departed_at,returned_at FROM scheduled_groups g WHERE service_date=$1::date ORDER BY starts_at,id`,[date])).rows.map(g=>({...g,points:bookings.filter(b=>b.group_id===g.id)})).filter(g=>g.points.length||g.state==='out');
 // Count ALL delivery orders, including staff/legacy ones. Pickup never consumes a driver or nightly place.
 const nightly=Number((await db.query(`SELECT count(*)::int count FROM orders o JOIN delivery_windows w ON w.id=o.delivery_window_id WHERE (w.starts_at AT TIME ZONE 'America/Bogota')::date=$1::date AND ${deliverySql('o')} AND ${occupied}`,[date,now])).rows[0].count);
 return {groups,nightly};
}
function candidate(state,input,now){
 const start=localTime(input.startsAt),end=start.plus({minutes:policy.driverMinutes}),notice=Math.floor(start.diff(now,'minutes').minutes);
 const area=normalizeScheduledArea(input.area),pinConfirmed=input.pinConfirmed===true&&validPoint(input.point)&&!!area;
 const sameSlot=input.kind==='delivery'?state.groups.filter(g=>+new Date(g.starts_at)===start.toMillis()&&normalizeScheduledArea(g.area)===area):[];
 const group=pinConfirmed?sameSlot.find(g=>g.state==='planned'&&g.points.length<policy.group&&g.points.every(p=>
   (!p.corrected_area||normalizeScheduledArea(p.corrected_area)===area)&&validPoint(p)&&distanceKm(p,input.point)<=policy.nearbyKm)):undefined;
 // A distant destination may need its own driver. A full group at this
 // area and minute cannot be bypassed by opening a new one for a fourth order.
 const full=sameSlot.find(g=>g.points.length>=policy.group);
 const driver=group?.driver??[1,2].find(d=>!state.groups.some(g=>g.driver===d&&+new Date(g.starts_at)<end.toMillis()&&+new Date(g.ends_at)>start.toMillis()));
 const fields={channel:input.kind,noticeMinutes:notice,serviceOpen:serviceTime(input.kind,input.startsAt,now),pinConfirmed,nightlyCount:state.nightly+1,groupCount:((group??full)?.points.length??0)+1,driverFree:!!driver};
 const decision=schedulingDecision(fields);
 return {group,driver,start,end,decision,available:decision.result.committed};
}
export async function availableScheduledTimes(db,input,now=DateTime.now()){
 if(!serviceDates(input.kind,now).includes(input.date))return [];
 const state=await schedulingState(db,input.date,now.toUTC().toISO());
 const first=input.kind==='delivery'?18*60:localTime(input.date).weekday<=5?17*60+30:16*60+30;
 const last=input.kind==='delivery'?22*60-policy.arrivalMinutes:22*60;
 const minutes=[];for(let m=first;m<=last;m+=15)minutes.push(m);if(!minutes.includes(last))minutes.push(last);
 const starts=new Set(minutes.map(m=>localTime(input.date).set({hour:Math.floor(m/60),minute:m%60}).toUTC().toISO()));
 for(const g of state.groups)starts.add(new Date(g.starts_at).toISOString());
 if(input.requestedAt&&localTime(input.requestedAt).toISODate()===input.date)starts.add(localTime(input.requestedAt).toUTC().toISO());
 const options=[...starts].map(startsAt=>({startsAt,...candidate(state,{...input,startsAt},now)})).filter(c=>c.available);
 // Existing nearby groups first; the rest remain selectable, never silently move a customer's time.
 return options.sort((a,b)=>Number(!!b.group)-Number(!!a.group)||a.start.toMillis()-b.start.toMillis()).map(c=>({startsAt:c.startsAt,recommended:!!c.group,groupId:c.group?.id??null}));
}
export async function prepareScheduledCheckout(tx,input,phone,key,now=DateTime.now()){
 await tx.query('SELECT id FROM scheduled_order_control WHERE id=1 FOR UPDATE');
 // A replacement keeps its order ID, but only its current checkout key can replay.
 const prior=(await tx.query(`SELECT c.phone,c.response,${occupied} AS active
  FROM scheduled_checkouts c LEFT JOIN scheduled_bookings b ON b.checkout_key=c.key
  LEFT JOIN orders o ON o.id=b.order_id WHERE c.key=$1`,[key,now.toUTC().toISO()])).rows[0];
 if(prior){
  if(prior.phone!==phone)fail('Identificador de pedido inválido.');
  if(!prior.active)throw Object.assign(Error('Esa reserva venció. Elige un horario disponible para crear una nueva.'),{code:'reservation_expired',status:409});
  return {prior:prior.response};
 }
 if(!key||!['pickup','delivery'].includes(input.kind))fail('Revisa tu pedido.');
 if(input.kind==='delivery'&&(!normalizeScheduledArea(input.area)||!input.address||input.pinConfirmed!==true||!validPoint(input.point)))fail('Confirma primero la dirección y el punto exacto.');
 const start=localTime(input.startsAt);
 if(!start.isValid)fail('Revisa la fecha y hora de tu pedido.');
 const state=await schedulingState(tx,start.toISODate(),now.toUTC().toISO()),c=candidate(state,input,now);
 if(!c.available)fail('Ese horario ya no está disponible. Elige otro horario: necesitamos 60 minutos de anticipación y respetamos los cupos de los conductores.');
 let groupId=null;
 if(input.kind==='delivery'){
  groupId=c.group?.id??randomUUID();
  if(!c.group)await tx.query("INSERT INTO scheduled_groups(id,service_date,starts_at,ends_at,driver,area) VALUES($1,$2,$3,$4,$5,$6)",[groupId,start.toISODate(),start.toUTC().toISO(),c.end.toUTC().toISO(),c.driver,input.area.trim()]);
 }
 const windowId=randomUUID(),end=start.plus({minutes:input.kind==='delivery'?policy.arrivalMinutes:1});
 // Internal per-order windows are hidden from the legacy public checkout.
 await tx.query("INSERT INTO delivery_windows(id,fulfillment_type,starts_at,ends_at,order_opens_at,order_cutoff_at,capacity,status,created_at,scheduled_kind) VALUES($1,'delivery',$2,$3,$4,$5,1,'closed',now(),$6)",[windowId,start.toUTC().toISO(),end.toUTC().toISO(),start.startOf('week').toUTC().toISO(),start.minus({minutes:policy.notice}).toUTC().toISO(),input.kind]);
 return {windowId,groupId,decision:c.decision,start:start.toUTC().toISO(),input};
}
export async function finishScheduledCheckout(tx,prepared,orderId,phone,key,response){
 await saveScheduledCheckout(tx,prepared,orderId,phone,key,response,false);
}

// Prepare, replace and restore the order's active status in one transaction.
// Reassign while cancelled so the trigger sees the new group when capacity is
// reacquired. Keep the previous window, checkout receipt and execution history.
export async function replaceScheduledCheckout(tx,prepared,orderId,phone,key,response){
 const changed=await tx.query(`UPDATE orders o SET delivery_window_id=$2,updated_at=now(),
    delivery_coverage=COALESCE(o.delivery_coverage,'{}'::jsonb) ||
      jsonb_build_object('replacedWindowId',o.delivery_window_id)
  FROM customers c WHERE o.id=$1 AND o.status='cancelled' AND o.customer_id=c.id AND c.phone_e164=$3
  RETURNING o.id`,[orderId,prepared.windowId,phone]);
 if(!changed.rows.length)fail('El pedido no está disponible para reprogramar.');
 await saveScheduledCheckout(tx,prepared,orderId,phone,key,response,true);
}

async function saveScheduledCheckout(tx,prepared,orderId,phone,key,response,replace){
 const {input,decision}=prepared;
 const onConflict=replace?`ON CONFLICT(order_id) DO UPDATE SET
  group_id=EXCLUDED.group_id,checkout_key=EXCLUDED.checkout_key,phone=EXCLUDED.phone,
  kind=EXCLUDED.kind,starts_at=EXCLUDED.starts_at,lat=EXCLUDED.lat,lng=EXCLUDED.lng,address=EXCLUDED.address`:'';
 await tx.query(`INSERT INTO scheduled_bookings(order_id,group_id,checkout_key,phone,kind,starts_at,lat,lng,address)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ${onConflict}`,
  [orderId,prepared.groupId,key,phone,input.kind,prepared.start,input.point?.lat??null,input.point?.lng??null,input.address]);
 await tx.query('INSERT INTO scheduled_checkouts(key,phone,response) VALUES($1,$2,$3::jsonb)',[key,phone,JSON.stringify(response)]);
 await tx.query('INSERT INTO scheduled_executions(reference,revision,input,before_snapshot,after_snapshot) VALUES($1,$2,$3::jsonb,$4::jsonb,$5::jsonb)',[orderId,decision.revision,JSON.stringify(decision.input),JSON.stringify(decision.before),JSON.stringify(decision.result.snapshot)]);
}
const dispatchFields = `b.lat,b.lng,b.address,${locationFields}`;

export async function readScheduledGroups(db,date){
 const now=new Date().toISOString(),{groups,nightly}=await schedulingState(db,date,now);
 const rows=(await db.query(`SELECT b.group_id,b.kind,b.starts_at,o.public_id,o.status,
  o.total_cop,${dispatchFields},c.display_name,c.phone_e164,
  (SELECT ends_at FROM delivery_windows WHERE id=o.delivery_window_id) AS promised_end,
  (SELECT disposition FROM scheduled_cancellations WHERE order_id=o.id) AS disposition,
  (SELECT json_agg(json_build_object('name',l.item_name_snapshot,'quantity',l.quantity)) FROM order_line_items l WHERE l.order_id=o.id) AS items FROM scheduled_bookings b JOIN orders o ON o.id=b.order_id JOIN customers c ON c.id=o.customer_id WHERE (b.starts_at AT TIME ZONE 'America/Bogota')::date=$1::date AND (b.kind='pickup' OR ${deliverySql('o')}) AND ${occupied}`,[date,now])).rows;
 const orders=rows.map(row=>{
   const point=dispatchPoint(row);
   const {saved_pin,address,requires_pin,...order}=row;
   return {...order,lat:point?.lat??null,lng:point?.lng??null,requiresPin:requires_pin,pinConfirmed:!!point};
 });
 const refunds=await refundsFor(db,date);
 return {date,nightly,limit:policy.night,refunds,pickups:orders.filter(o=>o.kind==='pickup'),groups:groups.map(g=>({...g,orders:orders.filter(o=>o.group_id===g.id)}))};
}
export async function transitionScheduledGroup(db,id,action,actor,ready=false){
 if(!actor?.id||!actor.roles?.includes('Dispatcher'))throw Object.assign(Error('Solo el equipo autorizado puede despachar.'),{status:403});
 return db.transaction(async tx=>{
  await tx.query('SELECT id FROM scheduled_order_control WHERE id=1 FOR UPDATE');
  const g=(await tx.query('SELECT * FROM scheduled_groups WHERE id=$1 FOR UPDATE',[id])).rows[0];if(!g)fail('Grupo no encontrado.');
  if(!['dispatch','return'].includes(action))fail('Acción inválida.');
  const busy=(await tx.query("SELECT id FROM scheduled_groups WHERE driver=$1 AND state='out' AND id<>$2",[g.driver,id])).rowCount>0;
  const now=new Date();
  const orders=(await tx.query(`SELECT o.status,o.total_cop,${dispatchFields},(SELECT COALESCE(sum(p.amount_cop),0) FROM payments p WHERE p.order_id=o.id AND p.status='confirmed') AS paid FROM scheduled_bookings b JOIN orders o ON o.id=b.order_id WHERE b.group_id=$1 AND ${deliverySql('o')} AND ${occupied}`,[id,now.toISOString()])).rows;
  const fields={status:g.state,driverAvailable:!busy,departureDue:new Date(g.starts_at)<=now,ordersReady:ready===true&&orders.length>0&&orders.every(o=>(!o.requires_pin||dispatchPoint(o))&&o.status==='confirmed'&&Number(o.paid)>=o.total_cop)};
  const before={instances:[{id:actor.id,type:'Person',fields:{name:actor.name??actor.id},holdings:['Dispatcher']},{id:g.id,type:'Trip',fields}],now:now.toISOString()};
  const input={story:action==='dispatch'?'Dispatcher dispatches Trip':'Dispatcher returns Trip',actor:actor.id,object:g.id};
  const result=executeStory(compiled.model,before,input);
  if(!result.committed)fail('No se puede despachar: revisa la hora, el pago, la ubicación, la preparación y que el conductor haya regresado.');
  await tx.query(action==='dispatch'?"UPDATE scheduled_groups SET state='out',departed_at=now() WHERE id=$1":"UPDATE scheduled_groups SET state='returned',returned_at=now() WHERE id=$1",[id]);
  await tx.query('INSERT INTO scheduled_executions(reference,revision,input,before_snapshot,after_snapshot) VALUES($1,$2,$3::jsonb,$4::jsonb,$5::jsonb)',[id,compiled.revision,JSON.stringify(input),JSON.stringify(before),JSON.stringify(result.snapshot)]);
  return {id,state:action==='dispatch'?'out':'returned'};
 });
}
