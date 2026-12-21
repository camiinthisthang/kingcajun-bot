import { DateTime } from 'luxon';
import { z } from 'zod';

const label = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\u0000-\u001f]+$/);
const identifier = z.string().min(16).max(160).regex(/^[a-zA-Z0-9._:-]+$/);
const customer = { customerId: identifier };
const change = { ...customer, operationId: identifier };
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const selection = {
  ...customer,
  startsAt: z.string().datetime({ offset: true }).refine(value => {
    const time = DateTime.fromISO(value);
    return time.isValid && time.second === 0 && time.millisecond === 0;
  }).transform(value => DateTime.fromISO(value).toUTC().toISO()!)
};
const destination = z.object({
  street: label(200), unit: label(100), neighborhood: label(100),
  municipality: label(60), area: label(80),
  point: z.object({ lat: z.number().finite(), lng: z.number().finite() }).strict(),
  pinConfirmed: z.literal(true),
  coverage: z.object({
    decision: z.literal('inside'), revision: label(100), source: z.enum(['boundary', 'staff'])
  }).strict()
}).strict();
const cartLine = z.object({
  menuItemId: label(120), quantity: z.number().int().positive().max(2147483647),
  customization: z.object({ sauce: z.literal('Salsa de la casa').optional(), spice: z.enum(['Suave','Medio']).optional() }).strict().optional()
}).strict();
const order = {
  ...selection, phone: z.string().regex(/^\+[1-9]\d{7,14}$/), displayName: label(100),
  cart: z.array(cartLine).min(1).max(100), expectedMenuVersion: z.number().int().nonnegative(),
  expectedTotalCop: z.number().int().positive().max(2147483647)
};
const delivery = z.object({ ...order, kind: z.literal('delivery'), destination }).strict();
const pickup = z.object({ ...order, kind: z.literal('pickup') }).strict();
export const checkout = z.discriminatedUnion('kind', [delivery, pickup]);
export const booking = z.object({ ...customer, bookingId: z.string().uuid() }).strict();
const owned = booking.extend({ revision: digest });
const replacement = owned.extend({ startsAt: selection.startsAt, destination: destination.optional() });
export const availability = z.union([checkout, replacement]);
const commit = {
  operationId: identifier,
  offer: z.object({ revision: digest, expiresAt: z.string().datetime() }).strict()
};
const hold = { ...commit, holdUntil: z.string().datetime({ offset:true }).optional() };
export const reservation = z.discriminatedUnion('kind', [delivery.extend(hold), pickup.extend(hold)]);
export const reschedule = replacement.extend(commit);
export const cancellation = owned.extend({
  operationId: identifier,
  requestedAt: z.string().datetime({ offset: true }).optional()
});
export type Cancellation = z.infer<typeof cancellation>;
export const operation = z.object(change).strict();
export const checkoutScope = { account: label(120), project: digest };
export const providerReference = z.string().regex(/^[a-zA-Z0-9_-]{1,60}$/);
export const payment = z.object({
  ...checkoutScope, providerReference,
  bookingId: z.string().uuid(), reference: label(80),
  eventId: label(200), providerPaymentId: label(200), status: z.literal('confirmed'),
  currency: z.literal('COP'), amountCop: z.number().int().positive().max(2147483647),
  reviewRequired: z.boolean().optional()
}).strict();

export type Destination = z.infer<typeof destination>;
export type Selection = z.infer<typeof availability>;
export type Owned = z.infer<typeof owned>;
export type Operation = z.infer<typeof operation>;
export type Commitment = z.infer<typeof reservation> | z.infer<typeof reschedule>;
