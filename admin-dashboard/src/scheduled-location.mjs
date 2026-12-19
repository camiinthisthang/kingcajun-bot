import {distanceKm, normalizeScheduledArea, policy, validPoint, schedulingState} from './scheduled-orders.mjs';

// The dashboard can also run against a legacy, unscheduled store. Acquire
// the same scheduler lock as checkout before locking an order or a reminder.
export async function lockLocationSchedule(tx) {
  const schema = (await tx.query(`SELECT to_regclass('scheduled_order_control') IS NOT NULL AS enabled,
    to_regclass('website_bookings') IS NOT NULL AS website`)).rows[0];
  if (schema.enabled) await tx.query('SELECT id FROM scheduled_order_control WHERE id=1 FOR UPDATE');
  return schema;
}

// Any change requiring a different group must be resolved before changing
// the saved address. A correction must never alter a promised window.
export async function syncScheduledLocation(tx, schema, order, {point, address, area, staff = false}, now) {
  if (!schema?.enabled) return;
  const stop = (await tx.query(`SELECT g.id, g.area, g.state, g.service_date::text AS date FROM scheduled_bookings b
    JOIN scheduled_groups g ON g.id=b.group_id WHERE b.order_id=$1 AND b.kind='delivery'`, [order.id])).rows[0];
  if (!stop) return;
  if (stop.state !== 'planned') return 'La ruta ya salió. Contacta al equipo para coordinar el cambio.';
  if (!validPoint(point) || !address || (area && normalizeScheduledArea(area) !== normalizeScheduledArea(stop.area))) {
    return 'El punto o la zona requieren revisar la ruta con el equipo antes de cambiar la dirección.';
  }
  const state = await schedulingState(tx, stop.date, now.toISOString());
  const group = state.groups.find(g => g.id === stop.id);
  if (!group?.points.some(pin => pin.order_id === order.id)) return 'La reserva ya no está activa.';
  const others = group.points.filter(pin => pin.order_id !== order.id);
  if (others.some(pin => !validPoint(pin) || distanceKm(pin, point) > policy.nearbyKm)) {
    return 'La nueva ubicación queda fuera del recorrido previsto. Contacta al equipo para coordinar el cambio.';
  }
  const web = schema.website && (await tx.query('SELECT destination FROM website_bookings WHERE order_id=$1', [order.id])).rows[0];
  if (web) {
    // Free text cannot replace a structured, boundary-checked web destination.
    if (!staff || !web.destination || address !== order.delivery_address) {
      return 'El equipo debe verificar la nueva ubicación de tu pedido web antes de cambiar el punto.';
    }
    const destination = {
      ...web.destination, point: {lat:point.lat, lng:point.lng},
      coverage: {...web.destination.coverage, source:'staff'}
    };
    await tx.query('UPDATE website_bookings SET destination=$2::jsonb WHERE order_id=$1',
      [order.id, JSON.stringify(destination)]);
  }
  await tx.query('UPDATE scheduled_bookings SET address=$2,lat=$3,lng=$4 WHERE order_id=$1',
    [order.id, address, point.lat, point.lng]);
}
