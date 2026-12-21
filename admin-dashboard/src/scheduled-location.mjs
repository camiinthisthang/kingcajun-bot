import {distanceKm, policy, validPoint, schedulingState} from './scheduled-orders.mjs';

// The dashboard can also run against a legacy, unscheduled store. Acquire
// the same scheduler lock as checkout before locking an order or a reminder.
export async function lockLocationSchedule(tx) {
  const schema = (await tx.query(`SELECT to_regclass('scheduled_order_control') IS NOT NULL AS enabled,
    to_regclass('website_bookings') IS NOT NULL AS website`)).rows[0];
  if (schema.enabled) await tx.query('SELECT id FROM scheduled_order_control WHERE id=1 FOR UPDATE');
  return schema;
}

export async function websiteReservation(tx, schema, orderId) {
  if (!schema?.website) return;
  return (await tx.query('SELECT destination FROM website_bookings WHERE order_id=$1', [orderId])).rows[0];
}

// Only the website maintains a second, structured destination. Staff can
// correct its pin without changing the reserved group, address or window.
export async function syncWebsiteLocation(tx, web, order, point) {
  const stop = (await tx.query(`SELECT g.id, g.state, g.service_date::text AS date FROM scheduled_bookings b
    JOIN scheduled_groups g ON g.id=b.group_id WHERE b.order_id=$1 AND b.kind='delivery'`, [order.id])).rows[0];
  if (!stop) return 'La reserva ya no está activa.';
  if (stop.state !== 'planned') return 'La ruta ya salió. Contacta al equipo para coordinar el cambio.';
  if (!validPoint(point) || !web.destination || !point.sourceAddress || point.sourceAddress !== order.delivery_address) {
    return 'El punto o la zona requieren revisar la ruta con el equipo antes de cambiar la dirección.';
  }
  const state = await schedulingState(tx, stop.date, point.updatedAt);
  const group = state.groups.find(g => g.id === stop.id);
  if (!group?.points.some(pin => pin.order_id === order.id)) return 'La reserva ya no está activa.';
  const others = group.points.filter(pin => pin.order_id !== order.id);
  if (others.some(pin => !validPoint(pin) || distanceKm(pin, point) > policy.nearbyKm)) {
    return 'La nueva ubicación queda fuera del recorrido previsto. Contacta al equipo para coordinar el cambio.';
  }
  const destination = {
    ...web.destination, point: {lat:point.lat, lng:point.lng},
    coverage: {...web.destination.coverage, source:'staff'}
  };
  await tx.query('UPDATE website_bookings SET destination=$2::jsonb WHERE order_id=$1',
    [order.id, JSON.stringify(destination)]);
  await tx.query('UPDATE scheduled_bookings SET lat=$2,lng=$3 WHERE order_id=$1',
    [order.id, point.lat, point.lng]);
}
