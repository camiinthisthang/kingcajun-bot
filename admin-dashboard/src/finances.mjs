import {reviewSchema} from './scheduled-reviews.mjs';
import {KitchenError} from './kitchen-domain.mjs';
import {currentWeek,validDate,bogotaDate} from '../public/reporting-period.js';
export const financeCategories={ingredients:'Ingredientes',packaging:'Empaques',delivery:'Domiciliarios',labor:'Personal',rent:'Arriendo',utilities:'Servicios',equipment:'Equipos',refund:'Devoluciones',other_expense:'Otros gastos',capital:'Aporte de capital',other_income:'Otros ingresos'};
const incomeCategories=new Set(['capital','other_income']);
export async function migrateFinances(db){await db.exec(`${reviewSchema}
 CREATE TABLE IF NOT EXISTS finance_entries (
 id UUID PRIMARY KEY, direction TEXT NOT NULL CHECK(direction IN ('in','out')), category TEXT NOT NULL,
 amount_cop INTEGER NOT NULL CHECK(amount_cop>0), occurred_on DATE NOT NULL, description TEXT NOT NULL,
 reference TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 voided BOOLEAN NOT NULL DEFAULT false, updated_by TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
 CREATE INDEX IF NOT EXISTS finance_entries_date_idx ON finance_entries(occurred_on);`);}
export function financePeriod(query,now=new Date()){
 if(query.period==='all')return {from:null,to:null};
 const week=currentWeek(now),from=query.from||week.from,to=query.to||week.to;
 if(!validDate(from)||!validDate(to)||from>to)throw new KitchenError('Revisa el rango de fechas.');
 return {from,to};
}
export async function addFinanceEntry(db,input,actor){
 const {id,category,amountCop,date}=input;
 if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id||'')||!Object.hasOwn(financeCategories,category)||!Number.isSafeInteger(amountCop)||amountCop<=0||amountCop>2000000000||!validDate(date)||date>bogotaDate())throw new KitchenError('Revisa la fecha, categoría y monto en pesos enteros. Solo registra movimientos ya realizados.');
 const description=typeof input.description==='string'?input.description.trim():'';
 const reference=typeof input.reference==='string'?input.reference.trim():'';
 if(!description||description.length>500||reference.length>150)throw new KitchenError('Escribe un concepto de hasta 500 caracteres y una referencia de hasta 150.');
 const direction=incomeCategories.has(category)?'in':'out';
 const values=[id,direction,category,amountCop,date,description,reference,actor];
 await db.query('INSERT INTO finance_entries(id,direction,category,amount_cop,occurred_on,description,reference,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(id) DO NOTHING',values);
 const row=(await db.query('SELECT *,occurred_on::text AS date FROM finance_entries WHERE id=$1',[id])).rows[0];
 if(row.category!==category||row.amount_cop!==amountCop||row.date!==date||row.description!==description||row.reference!==reference)throw new KitchenError('Este guardado ya existe con otros datos. Abre un movimiento nuevo.',409);
 return {id:row.id,saved:true};
}
export async function voidFinanceEntry(db,id,voided,actor){
 if(typeof voided!=='boolean'||! /^[0-9a-f-]{36}$/i.test(id))throw new KitchenError('Movimiento inválido.');
 const row=await db.query('UPDATE finance_entries SET voided=$2,updated_by=$3,updated_at=now() WHERE id=$1 RETURNING id',[id,voided,actor]);
 if(!row.rowCount)throw new KitchenError('Movimiento no encontrado.',404);
 return {id,voided};
}
export async function financeSnapshot(db,query={},now=new Date()){
 const period=financePeriod(query,now);
 const records=(await db.query(`SELECT * FROM (
 SELECT 'payment:'||p.id::text AS id,'payment' AS source,'in' AS direction,'orders' AS category,p.amount_cop,
 (COALESCE(p.confirmed_at,p.created_at) AT TIME ZONE 'America/Bogota')::date::text AS date,
 COALESCE(c.display_name,'Cliente WhatsApp') AS description,o.public_id AS reference,false AS voided,
 p.confirmed_at IS NULL AS date_estimated,o.status AS order_status
 FROM payments p JOIN orders o ON o.id=p.order_id JOIN customers c ON c.id=o.customer_id WHERE p.status='confirmed'
   AND NOT EXISTS (SELECT 1 FROM website_payment_results m WHERE m.order_id=p.order_id
     AND m.outcome='review' AND m.provider_payment_id=p.provider_payment_id)
 UNION ALL
 SELECT 'review:'||m.provider_payment_id,'review','in','review',m.amount_cop,
  (m.recorded_at AT TIME ZONE 'America/Bogota')::date::text,
  'Pago web · '||m.provider_payment_id,o.public_id,false,false,o.status
 FROM website_payment_results m JOIN orders o ON o.id=m.order_id WHERE m.outcome='review'
 UNION ALL
 SELECT 'refund:'||(r.proof->>'reference'),'receipt','out','refund',(r.proof->>'amountCop')::integer,
   ((r.proof->>'at')::timestamptz AT TIME ZONE 'America/Bogota')::date::text,
   r.description||' · '||(r.proof->>'reference'),o.public_id,false,false,o.status
 FROM (
   SELECT order_id,refund_json AS proof,'Devolución del pedido' AS description
   FROM scheduled_cancellations WHERE refund_json IS NOT NULL
   UNION ALL
   SELECT order_id,refund_json,'Devolución del pago '||provider_payment_id
   FROM website_payment_results WHERE refund_json IS NOT NULL
 ) r JOIN orders o ON o.id=r.order_id
 UNION ALL SELECT 'marketing:'||id::text,'marketing','out','marketing',amount_cop,(spent_at AT TIME ZONE 'America/Bogota')::date::text,campaign_name,COALESCE(notes,''),false,false,NULL FROM marketing_spend
 UNION ALL SELECT id::text,'manual',direction,category,amount_cop,occurred_on::text,description,reference,voided,false,NULL FROM finance_entries
 ) entries WHERE ($1::date IS NULL OR date::date>=$1::date) AND ($2::date IS NULL OR date::date<=$2::date) ORDER BY date DESC,id`,[period.from,period.to])).rows;
 const totals={inCop:0,outCop:0,orderPaymentsCop:0,otherIncomeCop:0,netCop:0,voidedCount:0,estimatedDateCount:0};
 const categories=new Map(),days=new Map();
 for(const row of records){if(row.voided){totals.voidedCount++;continue;}const amount=Number(row.amount_cop);totals[row.direction==='in'?'inCop':'outCop']+=amount;if(row.source==='payment')totals.orderPaymentsCop+=amount;else if(row.direction==='in')totals.otherIncomeCop+=amount;if(row.date_estimated)totals.estimatedDateCount++;
  categories.set(row.category,(categories.get(row.category)||0)+amount);
  const day=days.get(row.date)||{date:row.date,inCop:0,outCop:0};day[row.direction==='in'?'inCop':'outCop']+=amount;days.set(row.date,day);
 }
 totals.netCop=totals.inCop-totals.outCop;
 const refunds=(await db.query(`SELECT o.public_id,
     (w.starts_at AT TIME ZONE 'America/Bogota')::date::text AS service_date,
     r.received_cop,r.provider_payment_id,r.review_reason
   FROM (
     SELECT m.order_id,m.amount_cop AS received_cop,m.provider_payment_id,m.review_reason
     FROM website_payment_results m WHERE m.outcome='review' AND m.refund_json IS NULL
     UNION ALL
     SELECT o.id,COALESCE((SELECT sum(amount_cop) FROM payments WHERE order_id=o.id AND status='confirmed'),0)::int,NULL,NULL
     FROM orders o WHERE o.refund_status='pending'
       AND (NOT EXISTS(SELECT 1 FROM website_payment_results m WHERE m.order_id=o.id AND m.outcome='review')
         OR EXISTS(SELECT 1 FROM scheduled_cancellations c WHERE c.order_id=o.id
           AND c.disposition='refund_pending' AND c.refund_json IS NULL))
   ) r JOIN orders o ON o.id=r.order_id JOIN delivery_windows w ON w.id=o.delivery_window_id
   ORDER BY o.created_at DESC,r.provider_payment_id NULLS FIRST`)).rows;
 return {period,totals,categories:[...categories].map(([key,amountCop])=>({key,label:financeCategories[key]||({orders:'Cobros de pedidos',review:'Pagos web sin aplicar',marketing:'Marketing'})[key],amountCop})),daily:[...days.values()].sort((a,b)=>a.date.localeCompare(b.date)),records,refunds};
}
