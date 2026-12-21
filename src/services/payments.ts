import { randomUUID } from 'node:crypto';
import { DateTime } from 'luxon';
import type { Db, DbClient } from '../db/index.js';
import type { Config } from '../config.js';
import type { PaymentConfirmation } from '../types.js';
import type { DeliveryCoverage } from './delivery-coverage.js';
import { canUseBot } from '../lib/bot-access.js';
import { cop, deadlineLabel, windowLabel } from '../lib/format.js';

type WebsiteConfirmation = Pick<PaymentConfirmation, 'reference' | 'amountCop' | 'eventId' | 'providerPaymentId'> & {
  orderId: string;
  account: string;
  reviewRequired?: boolean;
};

type PaymentOrder = {
  payment_id: string;
  provider: string;
  amount_cop: number;
  payment_status: string;
  order_id: string;
  public_id: string;
  order_status: string;
  total_cop: number;
  payment_expires_at: string;
  fulfillment_type: string;
  delivery_address: string;
  delivery_coverage: DeliveryCoverage | null;
  reminder_confirmation_required: boolean;
  customer_id: string;
  phone_e164: string;
  starts_at: string;
  ends_at: string;
};

const paymentOrderSql = `
  SELECT p.id::text AS payment_id, p.provider, p.amount_cop, p.status AS payment_status,
         o.id::text AS order_id, o.public_id, o.status AS order_status, o.total_cop,
         o.payment_expires_at, o.fulfillment_type, o.delivery_address, o.delivery_coverage, o.reminder_confirmation_required,
         c.id::text AS customer_id, c.phone_e164, w.starts_at, w.ends_at
  FROM payments p JOIN orders o ON o.id = p.order_id JOIN customers c ON c.id = o.customer_id
  JOIN delivery_windows w ON w.id = o.delivery_window_id
`;

export class PaymentService {
  constructor(private readonly db: Db, private readonly cfg: Config) {}

  async confirm(event: PaymentConfirmation) {
    return this.db.transaction(async (tx) => {
      const claimed = await tx.query(`
        INSERT INTO webhook_events (id, provider, provider_event_id, payload_json, received_at)
        VALUES ($1, 'bancolombia', $2, $3::jsonb, $4)
        ON CONFLICT(provider, provider_event_id) DO NOTHING
        RETURNING id
      `, [randomUUID(), event.eventId, JSON.stringify(event.raw), DateTime.utc().toISO()]);
      if (!claimed.rowCount) return { duplicate: true as const };

      const result = await this.apply(tx, event);
      await tx.query(`UPDATE webhook_events SET processed_at = $1 WHERE provider = 'bancolombia' AND provider_event_id = $2`,
        [DateTime.utc().toISO(), event.eventId]);
      return result;
    });
  }

  // The website handler verifies and claims the Bold event in this same transaction.
  async confirmWebsite(tx: DbClient, input: WebsiteConfirmation, now: DateTime) {
    const { orderId, account, ...payment } = input;
    return this.apply(tx, {
      ...payment,
      status: 'confirmed',
      raw: { source: 'bold', account, ...payment, currency: 'COP' }
    }, { orderId, now, reviewRequired: input.reviewRequired });
  }

  async queueWebsiteReplacement(tx: DbClient, bookingId: string, now: DateTime) {
    const row = (await tx.query<PaymentOrder>(`${paymentOrderSql}
      WHERE o.id=$1 AND p.reference=o.payment_reference AND p.provider='bold'
        AND p.status='confirmed' AND o.status='confirmed' FOR UPDATE OF o,p
    `, [bookingId])).rows[0];
    if (!row) throw Object.assign(new Error('No se pudo confirmar la reprogramación.'), { status: 409 });
    await this.queueMessages(tx, row, now, 'replacement');
  }

  private async apply(tx: DbClient, event: PaymentConfirmation, website?: { orderId: string; now: DateTime; reviewRequired?: boolean }) {
    const row = (await tx.query<PaymentOrder>(`${paymentOrderSql}
      WHERE p.reference=$1 FOR UPDATE OF o,p`, [event.reference])).rows[0];
    if (!row || (website ? row.provider !== 'bold' || row.order_id !== website.orderId : row.provider === 'bold')) {
      throw new Error('Referencia de pago desconocida');
    }
    if (row.provider === 'cash_on_delivery') throw new Error('Este pedido se paga contra entrega; no admite confirmaciones bancarias anticipadas');
    if (row.payment_status === 'confirmed') return { duplicate: true as const, order: row };

    const now = website?.now ?? DateTime.utc();
    const at = now.toISO();
    if (event.status === 'failed') {
      if (row.order_status === 'cancelled') return { duplicate: false as const, cancelled: true as const, order: row };
      if (row.order_status !== 'expired' || row.payment_status !== 'amount_mismatch') {
        await tx.query(`UPDATE payments SET status='failed', provider_payment_id=$1, raw_payload_json=$2::jsonb, updated_at=$3 WHERE id=$4`,
          [event.providerPaymentId, JSON.stringify(event.raw), at, row.payment_id]);
      }
      return { duplicate: false as const, failed: true as const, order: row };
    }

    const mismatch = event.amountCop !== row.amount_cop || (!!website && event.amountCop !== row.total_cop);
    const cancelled = row.order_status === 'cancelled';
    const expired = row.order_status === 'expired' ||
      (row.order_status === 'awaiting_payment' && Date.parse(row.payment_expires_at) <= now.toMillis());
    const payload = mismatch && (website || expired) ? { reportedAmountCop: event.amountCop, event: event.raw } : event.raw;
    await tx.query(`
      UPDATE payments SET status=$1, provider_payment_id=$2, raw_payload_json=$3::jsonb, confirmed_at=$4, updated_at=$5
      WHERE id=$6
    `, [mismatch ? 'amount_mismatch' : 'confirmed', event.providerPaymentId, JSON.stringify(payload), mismatch ? null : at, at, row.payment_id]);

    // An elapsed hold has already released capacity even if the expiry sweep hasn't run.
    // payment_review consumes a slot, so it is only safe for a still-held booking.
    if (expired || cancelled) {
      await tx.query(`UPDATE orders SET status=$1, refund_status='pending', updated_at=$2 WHERE id=$3`,
        [cancelled ? 'cancelled' : 'expired', at, row.order_id]);
      return { duplicate: false, late: expired || undefined, cancelled: cancelled || undefined,
        mismatch: mismatch || undefined, order: row } as const;
    }
    if (mismatch || website?.reviewRequired || row.order_status !== 'awaiting_payment') {
      if (row.order_status === 'awaiting_payment') {
        await tx.query(`UPDATE orders SET status='payment_review', updated_at=$1 WHERE id=$2`, [at, row.order_id]);
      }
      return { duplicate: false, mismatch: mismatch || undefined, late: (!mismatch && !website?.reviewRequired) || undefined, order: row } as const;
    }

    await tx.query(`UPDATE orders SET status='confirmed', updated_at=$1 WHERE id=$2`, [at, row.order_id]);
    await this.queueMessages(tx, row, now, website ? 'website' : 'bank');
    return { duplicate: false as const, confirmed: true as const, order: row };
  }

  private async queueMessages(tx: DbClient, row: PaymentOrder, now: DateTime, source: 'bank' | 'website' | 'replacement') {
    if (source !== 'bank') {
      if (this.cfg.BOT_MODE !== 'ordering' || !canUseBot(this.cfg, row.phone_e164)) return;
      const pickup = (row.delivery_coverage?.method ?? row.delivery_coverage?.preference ?? row.fulfillment_type) === 'pickup';
      const promise = pickup
        ? `Recogida: ${deadlineLabel(row.starts_at, this.cfg.BUSINESS_TIMEZONE)}`
        : `Domicilio: ${windowLabel(row.starts_at, row.ends_at, this.cfg.BUSINESS_TIMEZONE)}`;
      const notice = source === 'replacement'
        ? `📅 Pedido ${row.public_id} reprogramado.`
        : `✅ Pago recibido y pedido ${row.public_id} confirmado.`;
      const body = `${notice}\n\n${promise}\n📍 ${row.delivery_address}\nTotal pagado: ${cop(row.total_cop)}`;
      await this.enqueue(tx, row, 'order_confirmation', body, now, now);
    }

    const start = DateTime.fromISO(row.starts_at);
    for (const hours of [24, 6]) {
      const due = start.minus({ hours });
      if (due > now) {
        const body = `⏰ Recordatorio de ${this.cfg.BUSINESS_NAME}: tu pedido ${row.public_id} es ${windowLabel(row.starts_at, row.ends_at, this.cfg.BUSINESS_TIMEZONE)}. Entrega en ${row.delivery_address}.`;
        await this.enqueue(tx, row, `reminder_${hours}h`, body, due, now);
      }
    }
  }

  private async enqueue(tx: DbClient, order: PaymentOrder, kind: string, body: string, due: DateTime, now: DateTime) {
    // The order lock serializes writers. Keep sent receipts and cancelled reminders
    // as history when the same paid order moves to a different service time.
    await tx.query(`
      INSERT INTO message_outbox (id, customer_id, order_id, kind, body, due_at, status, created_at)
      SELECT $1, $2, $3, $4, $5, $6, 'pending', $7
      WHERE NOT EXISTS (
        SELECT 1 FROM message_outbox WHERE order_id=$3 AND kind=$4 AND status<>'cancelled'
          AND (status='pending' OR CASE WHEN kind='order_confirmation' THEN body=$5 ELSE due_at=$6 END)
      )
    `, [randomUUID(), order.customer_id, order.order_id, kind, body, due.toUTC().toISO(), now.toISO()]);
  }
}
