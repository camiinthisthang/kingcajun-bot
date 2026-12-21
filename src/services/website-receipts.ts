import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {z} from 'zod';
import type {DbClient} from '../db/index.js';
import {whatsappRecipient} from '../lib/whatsapp-recipient.js';
import type {WhatsAppProvider} from '../providers/whatsapp.js';

type Receipt = {id: string; phone_e164: string; public_id: string};
const leaseMs = 60_000;
const retryDelay = "LEAST(30,power(2,LEAST(attempts-1,5))) * interval '1 minute'";
const uncertain = 'Envío sin confirmar. Se espera el estado de WhatsApp antes de volver a enviar.';
const retry = 'WhatsApp rechazó el envío. Se reprogramó la confirmación.';
const rejected = 'WhatsApp no pudo entregar la confirmación. Revisa el contacto y la plantilla.';

// A lost database acknowledgement is safe to retry under the same attempt.
// Keep this outside the provider call so an outage never repeats the POST.
async function persistResult(db: DbClient, sql: string, args: unknown[]) {
  for (const delay of [100,400]) {
    try { return await db.query(sql,args); }
    catch { await wait(delay); }
  }
  return db.query(sql,args);
}

// Only the process holding this attempt may cross the dispatch boundary. A
// process that dies before that boundary leaves a safely reclaimable lease.
// A legacy sending row lacks the marker, so its outcome is always uncertain.
export async function recoverWebsiteReceipts(db: DbClient, now: Date) {
  await db.query(`UPDATE message_outbox m SET
      status=CASE WHEN website_attempt IS NOT NULL AND website_dispatched_at IS NULL
        THEN 'pending' ELSE 'failed' END,
      last_error=CASE WHEN website_attempt IS NOT NULL AND website_dispatched_at IS NULL
        THEN NULL ELSE $2 END
    WHERE m.status='sending' AND m.kind='order_confirmation'
      AND COALESCE(m.website_dispatched_at,m.website_claimed_at,m.due_at)<=$1
      AND EXISTS (SELECT 1 FROM payments p WHERE p.order_id=m.order_id AND p.provider='bold')`,
    [new Date(+now-leaseMs).toISOString(),uncertain]);
}

export async function deliverWebsiteReceipt(
  db: DbClient, provider: WhatsAppProvider, receipt: Receipt, now: Date,
  sessionOpen: boolean, missingTemplate: boolean
) {
  const at = now.toISOString();
  if (!provider.sendProgress || missingTemplate) {
    await db.query(`UPDATE message_outbox SET due_at=$2,last_error=$3
      WHERE id=$1 AND status='pending' AND due_at<=$4`,
      [receipt.id,new Date(+now+60000).toISOString(),'Falta configurar la plantilla de seguimiento de WhatsApp.',at]);
    return false;
  }

  const attempt = randomUUID();
  const claim = (await db.query<{body:string}>(`UPDATE message_outbox m
    SET status='sending', website_attempt=$2, website_claimed_at=$3, website_window_id=o.delivery_window_id,
        website_dispatched_at=NULL, provider_message_id=NULL, sent_at=NULL
    FROM orders o JOIN delivery_windows w ON w.id=o.delivery_window_id
    JOIN customers c ON c.id=o.customer_id
    WHERE m.id=$1 AND m.status='pending' AND m.due_at<=$3
      AND c.phone_e164=$4 AND o.public_id=$5
      AND (m.website_window_id IS NULL OR m.website_window_id=o.delivery_window_id)
      AND m.kind='order_confirmation' AND m.delivery_confirmed_at IS NULL
      AND m.order_id=o.id AND m.customer_id=o.customer_id AND o.status='confirmed'
      AND w.starts_at>$3 RETURNING m.body`,[receipt.id,attempt,at,receipt.phone_e164,receipt.public_id])).rows[0];
  if (!claim) return false;

  const text = claim.body.replace(receipt.public_id,'').replace(/\s+/g,' ').trim();
  const dispatch = await db.query(`UPDATE message_outbox
    SET website_dispatched_at=$2,attempts=attempts+1
    WHERE website_attempt=$1 AND status='sending' AND website_dispatched_at IS NULL
    RETURNING id`,[attempt,at]);
  if (!dispatch.rowCount) return false;
  let result;
  try {
    result = await provider.sendProgress(receipt.phone_e164,claim.body,[receipt.public_id,text],sessionOpen,attempt);
  } catch (error) {
    const failure = error as {retrySafe?:boolean; code?:string; retryAfterMs?:number} | null;
    const safe = failure?.retrySafe === true || failure?.code === 'template_missing';
    const retryAfter = new Date(+now+(failure?.retryAfterMs ?? 0)).toISOString();
    await persistResult(db,`UPDATE message_outbox SET status=$2,last_error=$4,
        due_at=GREATEST($3::timestamptz+${retryDelay},$5::timestamptz)
      WHERE website_attempt=$1 AND status='sending'`,
      [attempt,safe?'pending':'failed',at,safe?retry:uncertain,retryAfter]);
    return false;
  }
  // An authenticated status can arrive before the HTTP response. Never let
  // that response overwrite a terminal delivery, retry, or cancellation.
  const stored = await persistResult(db,`UPDATE message_outbox
    SET status='sent',provider_message_id=$2,sent_at=$3,last_error=NULL
    WHERE website_attempt=$1 AND provider_message_id IS NULL AND status IN ('sending','failed')`,
    [attempt,result.messageId,at]);
  return stored.rowCount === 1;
}

const statusEvent = z.object({
  id: z.string().min(1).max(512).regex(/^[^\u0000-\u001f]+$/),
  status: z.enum(['sent','delivered','read','failed']),
  recipient_id: z.string(),
  timestamp: z.string().regex(/^\d{1,11}$/),
  biz_opaque_callback_data: z.string().uuid().optional(),
  errors: z.array(z.object({code:z.number().int().optional(),is_transient:z.boolean().optional()})).optional()
});

// Called only after provider authentication and phone-number-ID checks. The
// random token carries no customer data. Without a token we can only reconcile
// an already acknowledged message using its exact provider ID.
export async function recordWebsiteReceiptStatus(db: DbClient, raw: unknown, now = new Date()) {
  const parsed = statusEvent.safeParse(raw);
  if (!parsed.success) return;
  const event = parsed.data;
  const recipient = whatsappRecipient(event.recipient_id);
  const at = new Date(Number(event.timestamp)*1000);
  if (!recipient || +at > +now+60000) return;
  // Most callbacks belong to ordinary chat. Only run website reconciliation
  // for a tagged attempt or a previously acknowledged website message.
  if (!event.biz_opaque_callback_data) {
    const known = await db.query(`SELECT 1 FROM message_outbox
      WHERE provider_message_id=$1 AND website_dispatched_at IS NOT NULL LIMIT 1`,[event.id]);
    if (!known.rowCount) return;
  }
  const delivered = event.status==='delivered' || event.status==='read';
  const failed = event.status==='failed';
  const transient = failed && event.errors?.some(e =>
    e.is_transient===true || [130429,131000,131016,131056].includes(e.code ?? -1))===true;
  const next = transient ? 'pending' : failed ? 'failed' : 'sent';
  // Ignore replays of a refusal and never roll back a delivery. A positive
  // delivery arriving during backoff takes precedence over the queued retry.
  await db.query(`UPDATE message_outbox m SET
      status=$4, provider_message_id=$3,
      sent_at=CASE WHEN $4='sent' THEN COALESCE(m.sent_at,$5::timestamptz) ELSE m.sent_at END,
      delivery_confirmed_at=CASE WHEN $6 THEN $5::timestamptz ELSE NULL END,
      due_at=CASE WHEN $4='pending' THEN $7::timestamptz
        + ${retryDelay} ELSE m.due_at END,
      last_error=$8
    FROM customers c
    WHERE c.phone_e164=$2 AND c.id=m.customer_id
      AND m.kind='order_confirmation' AND m.status<>'cancelled'
      AND m.website_dispatched_at IS NOT NULL AND m.delivery_confirmed_at IS NULL
      AND ($4<>'pending' OR EXISTS (
        SELECT 1 FROM orders o WHERE o.id=m.order_id AND o.customer_id=c.id
          AND o.status='confirmed' AND o.delivery_window_id=m.website_window_id FOR UPDATE
      ))
      AND (m.website_attempt=$1::uuid OR ($1::uuid IS NULL AND m.provider_message_id=$3))
      AND (m.provider_message_id IS NULL OR m.provider_message_id=$3)
      AND (m.provider_message_id IS NULL OR m.status='sent' OR $6)`,
    [event.biz_opaque_callback_data ?? null,recipient,event.id,next,at.toISOString(),
      delivered,now.toISOString(),transient?retry:failed?rejected:null]);
}
