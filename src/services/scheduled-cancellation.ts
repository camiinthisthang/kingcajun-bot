import { stopOrderMessages } from '../../admin-dashboard/src/scheduled-reviews.mjs';
import type { DateTime } from 'luxon';
import type { DbClient } from '../db/index.js';

export type CancellationDisposition = 'cancelled' | 'refund_pending' | 'reschedule' | 'pickup_review';
type Channel = 'whatsapp' | 'website';
type Booking = {
  status: string;
  created_at: string;
  payment_expires_at: string;
  refund_status: string | null;
  total_cop: number;
  paid_cop: number;
  website: boolean;
  starts_at: string;
  kind: 'delivery' | 'pickup';
  route_state: string | null;
  disposition: CancellationDisposition | 'rescheduled' | null;
};

export function cancellationConflict(message: string): never {
  throw Object.assign(new Error(message), {status:409});
}

export function requireCancellationChannel(website: boolean, channel: Channel): void {
  if (website && channel === 'whatsapp') {
    cancellationConflict('Para gestionar este pedido, abre el recibo de tu compra en la página web.');
  }
  if (!website && channel === 'website') {
    cancellationConflict('Este pedido se gestiona por WhatsApp.');
  }
}

// The caller verifies ownership and locks scheduled_order_control before any
// order rows. Dispatch and replacement take that same lock.
export async function cancelScheduled(
  tx: DbClient, orderId: string, now: DateTime, channel: Channel, requestedAt: DateTime = now
): Promise<CancellationDisposition> {
  const booking = (await tx.query<Booking>(`
    SELECT o.status, o.created_at, o.payment_expires_at, o.refund_status, o.total_cop, b.kind, b.starts_at,
           g.state AS route_state, c.disposition,
           EXISTS (SELECT 1 FROM payments p WHERE p.order_id=o.id AND p.provider='bold') AS website,
           (SELECT COALESCE(sum(p.amount_cop),0)::int FROM payments p
             WHERE p.order_id=o.id AND p.status='confirmed') AS paid_cop
    FROM orders o JOIN scheduled_bookings b ON b.order_id=o.id
    LEFT JOIN scheduled_groups g ON g.id=b.group_id
    LEFT JOIN scheduled_cancellations c ON c.order_id=o.id
    WHERE o.id=$1 FOR UPDATE OF o
  `, [orderId])).rows[0];
  if (!booking) cancellationConflict('No encontré esta reserva.');
  requireCancellationChannel(booking.website, channel);

  if (booking.disposition === 'rescheduled') {
    cancellationConflict('Este pedido ya se reprogramó. El equipo puede ayudarte a revisar tu caso.');
  }
  // Replays must preserve the original six-hour decision, including when a
  // later request crosses the cutoff or another order takes the released seat.
  if (booking.status === 'cancelled' && booking.disposition && booking.disposition !== 'pickup_review') {
    return booking.disposition;
  }
  if (!['awaiting_payment','confirmed'].includes(booking.status)) {
    cancellationConflict('Este pedido ya no se puede cancelar automáticamente.');
  }
  if (booking.status === 'awaiting_payment' && Date.parse(booking.payment_expires_at) <= now.toMillis()) {
    cancellationConflict('La reserva ya venció.');
  }
  const remaining = Date.parse(booking.starts_at) - now.toMillis();
  if (remaining <= 0 || (booking.kind === 'delivery' && booking.route_state !== 'planned')) {
    cancellationConflict('La hora del pedido ya llegó o la ruta ya salió. Contacta al equipo.');
  }
  if (booking.disposition === 'pickup_review') return booking.disposition;
  if (booking.disposition) cancellationConflict('El equipo debe revisar la solicitud anterior de este pedido.');
  // An additional payment can already have an open refund on an active order.
  if (booking.refund_status || (booking.paid_cop > 0 && booking.paid_cop !== booking.total_cop)) {
    cancellationConflict('El equipo debe revisar el monto recibido antes de cancelar este pedido.');
  }

  // Only the refund cutoff uses the time accepted by the website. Dispatch,
  // elapsed windows and updates above still use the scheduler's current state.
  if (channel === 'website' && (!requestedAt.isValid || requestedAt > now || requestedAt.toMillis() < Date.parse(booking.created_at))) {
    cancellationConflict('No pudimos validar la fecha de la solicitud.');
  }
  const notice = Date.parse(booking.starts_at) - requestedAt.toMillis();
  const disposition = !booking.paid_cop ? 'cancelled'
    : booking.kind === 'pickup' ? 'pickup_review'
    : notice >= 6 * 3_600_000 ? 'refund_pending' : 'reschedule';
  const at = now.toUTC().toISO();
  await tx.query('INSERT INTO scheduled_cancellations(order_id,disposition,created_at) VALUES($1,$2,$3)',
    [orderId, disposition, requestedAt.toUTC().toISO()]);
  // Paid pickups remain confirmed until staff resolves the request.
  if (disposition === 'pickup_review') return disposition;

  const reason = channel === 'website' ? 'Cancelado por el cliente en la web' : 'Cancelado por el cliente vía WhatsApp';
  await tx.query(`UPDATE orders SET status='cancelled', cancelled_at=$2, updated_at=$2,
      cancellation_reason=$3, refund_status=$4 WHERE id=$1`,
    [orderId, at, reason, disposition === 'refund_pending' ? 'pending' : null]);
  await stopOrderMessages(tx, orderId);
  return disposition;
}
