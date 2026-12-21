# Shared website bookings

The website backend calls the bot over HTTPS. The bot owns availability, holds, order numbers, payment records and kitchen tickets. The website keeps guest sessions private, checks the map boundary, displays the review screen and initiates Bold checkout. The payment integration verifies Bold notifications before forwarding a result here. This API never initiates a charge or sends a refund.

## Enable in a test environment

1. Use an isolated database with the current scheduled menu. Set `BOT_MODE=ordering`, `SCHEDULED_ORDERING_ENABLED=true` and `POS_RUNTIME_ENABLED=false`. Start the bot before the dashboard to apply the additive tables and refresh the capacity guard. Keep the website routes disabled until both callers are ready.
2. Configure two distinct random server secrets of at least 32 characters. Share `WEBSITE_BOOKING_KEY` only with the website backend and `WEBSITE_PAYMENT_KEY` only with the verifier. Keep both separate from the bot, bank and admin keys. Neither secret belongs in browser code, source control or logs.
3. Set `WEBSITE_PAYMENT_ACCOUNT` to the verifier's expected merchant and environment identifier. Set `WEBSITE_COVERAGE_REVISION` to the boundary version approved for that environment. If any of the four settings is missing, the routes stay unmounted.
4. Check the WhatsApp audience and configure an approved `WHATSAPP_PROGRESS_TEMPLATE` with order reference and status text. A paid order queues one confirmation for an eligible recipient. If a template is required and missing, the worker defers sending. Keep the bot as the sole sender for website confirmations.

Enable status delivery to the existing authenticated WhatsApp webhook. The sender attaches a random attempt ID to each website confirmation. Verify that the provider echoes it as `biz_opaque_callback_data` on the configured number. If the HTTP response disappears, a matching status can finish the original send. A known provider message ID also permits reconciliation without the callback field.

The worker reclaims abandoned attempts before dispatch and retries definite transient failures with backoff. After dispatch, an interrupted attempt waits for provider evidence. If none arrives, check the provider delivery history for that order before contacting the customer. The bot records the uncertainty under `message_outbox.last_error`.

Use JSON `POST` under `/internal/booking/v1/` with the corresponding secret in `x-internal-api-key`. The verifier uses the payment key for `checkouts/bind`, `checkouts/read`, `payment-results` and `payment-results/read`. All other internal operations require the booking key. Success returns `{ "data": ... }`. No login is required for customers. The backend derives a stable opaque `customerId` from the protected guest session. Never accept a customer ID, coverage decision or payment assertion directly from a browser. A phone number is only contact information.

## Make a reservation

Read `GET /api/v1/menu` for `menu_version`, item IDs or slugs, and prices. Send the reviewed order to `availability`. These fields follow the [strict request schemas](../src/services/website-input.ts).

```json
{
  "customerId": "guest_2a84ed762cf0421a",
  "kind": "delivery",
  "phone": "+573000000001",
  "displayName": "Cliente",
  "startsAt": "2099-11-28T18:30:00-05:00",
  "expectedMenuVersion": 0,
  "expectedTotalCop": 102000,
  "cart": [
    { "menuItemId": "opening_personal-shrimp", "quantity": 1, "customization": { "spice": "Suave" } }
  ],
  "destination": {
    "street": "Calle 1 # 2-3",
    "unit": "101",
    "neighborhood": "Laureles",
    "municipality": "Medellín",
    "area": "Laureles",
    "point": { "lat": 6.245, "lng": -75.595 },
    "pinConfirmed": true,
    "coverage": { "decision": "inside", "revision": "map-a", "source": "boundary" }
  }
}
```

Use the current Bogotá service week, live menu values and approved pin. The example date belongs to the test fixture. Use `source: "staff"` only after an authorized review. The bot also checks named areas and regional coordinate bounds. The precise polygon check belongs to the website backend. For pickup, omit `destination` and the COP 15,000 fee. Send `Suave` or `Medio` for preparations that require heat.

- `availability` returns `requested` or null and up to two `alternatives`. An option contains `startsAt`, `endsAt`, `recommended` and `offer` with a revision and expiry. Times are ISO instants. Pickup has a single promised time. A five-minute offer reserves nothing.
- `reservations` accepts the same fields with the explicitly chosen `startsAt`, its `offer` and a new durable `operationId`. It rechecks availability, destination, menu, stock and total in one transaction. Use UUIDs for operations. Keep the same ID and body on retry.
- The receipt contains `bookingId`, public `KC-` number, `paymentReference`, exact promise, line items, fee, total, destination, hold expiry, status and revision. Before starting Bold checkout, confirm the current booking is still awaiting payment with time remaining. The hold lasts at most 15 minutes. Include the original ISO deadline in `holdUntil` on `reservations` so delays cannot extend the checkout.
- `operations/read` takes `customerId` and `operationId`. It returns the original result of a committed change. A missing result can still be in flight. Reconcile automatically using the same operation, never a second charge.
- `bookings/read` takes `customerId` and `bookingId`. It returns current status and revision. Stored historic delivery windows retain their original end times.

## Record a payment

Set `account` to the mode and merchant identifier joined with a colon, e.g. `test:restaurant`. Use the same project ID throughout.

1. Bind the verified booking to the accepted checkout through `checkouts/bind`. Supply `customerId`, `bookingId`, `project`, `account`, payment `subject`, checkout `operation`, Bold `providerReference`, `totalCop` and `expiresAt`. The first successful binding is immutable.
2. Read that binding through `checkouts/read` with `project`, `account` and either `operation` or `providerReference`. The binding survives expiry for reconciliation.
3. The verifier sends `payment-results` with `account`, `project`, `providerReference`, `reviewRequired` (true sends the movement to staff review), `eventId`, `providerPaymentId`, `bookingId`, `reference` (the receipt's `paymentReference`), `currency` (`COP`), `amountCop` (positive integer) and `status` (`confirmed`). Keep this endpoint private. It expects the verifier to authenticate the original Bold webhook.
4. To recover a lost reply, send the same request to `payment-results/read` with the payment key. This read-only operation returns the stored decision and its exact `payment` event. A missing or mismatched movement returns 404. Keep the report pending until the precise receipt can be verified. The booking status alone cannot confirm a payment.

For website payments, `providerPaymentId` is the opaque Onto receipt ID assigned to one verified transfer in this project. Onto maps duplicate Bold notices and voucher lookups for the same account and transfer to the same ID. Staff can match that ID to the website settlement, then use `providerReference` as the Bold checkout reference in the merchant dashboard. `eventId` identifies the report, derived from the account and the receipt ID.

The response contains `bookingId` and `outcome`. Only `confirmed` clears a live hold. Repeating a notification or payment returns its recorded outcome. `review` preserves mismatched, additional, cancelled or late payment evidence for reconciliation. An expired or cancelled order stays released. Review records are stored in `website_payment_results` and the associated events in `webhook_events`.

A review response includes `capacityHeld`. A payment flagged before expiry keeps the original place until the dashboard records the resolution. A late movement, cancellation or additional payment never acquires a new place. Record any completed returns in the dashboard using one distinct provider receipt per movement. A return of an additional movement leaves the original order and payment intact.

## Cancel or reschedule

These operations apply only to website orders. The existing WhatsApp conversation, cancellation commands and deadlines stay in place. A matching WhatsApp number alone cannot cancel a website purchase.

Send `cancellations` with `customerId`, `bookingId`, the current `revision`, a fresh `operationId` and `requestedAt`. The trusted website backend records this ISO timestamp when it accepts the cancellation. Preserve it across retries. The scheduler uses it for the six-hour cutoff and checks dispatch and order state at processing time. Older clients that omit it use the scheduler's clock. Read the returned disposition.

| Disposition | Handling |
| --- | --- |
| `cancelled` | An unpaid hold is released. |
| `refund_pending` | Paid delivery cancelled at least six hours before the promised start. Staff processes the full refund. |
| `pickup_review` | Paid pickup stays confirmed until staff decides. The pickup list flags the request. |
| `reschedule` | Later cancellation before dispatch releases the delivery and preserves one replacement. |
| `rescheduled` | Same paid order, new delivery day. No second charge or renewed refund eligibility. |

For a replacement, request `availability` with `customerId`, `bookingId`, current `revision` and `startsAt`. Choose a later service date using the original address. Send those fields with the selected time, its `offer` and a fresh `operationId` to `replacements`. Unavailable capacity or stock leaves the credit intact. If a delivery credit predates a map change, supply the same stop with a fresh coverage decision in the optional `destination` field of both `availability` and `replacements`. A stale decision leaves the credit intact.

## Recovery and verification

A `400` indicates invalid input. `401` and `403` indicate authentication or account errors. `404` means the operation or booking is unavailable to this caller, or the routes are disabled. A `409` requires checking the current receipt, availability or review data. After a timeout or `503`, reconcile and retry with backoff using the original identity. The website must not silently substitute another time.

Run `npm run build` and `npm test -- tests/website-booking.test.ts tests/website-outbox.test.ts tests/website-kitchen-isolation.test.ts tests/scheduled-orders.test.ts tests/scheduled-cancellation.test.ts tests/bank-callbacks.test.ts`. The tests use disposable databases and local transports. Before enabling real orders, verify a hosted test checkout, a verified Bold event, receipt delivery, dashboard reconciliation and cancellations on the restaurant's deployed version.

## Restaurant dashboard

Start the scheduled bot before the dashboard so the cancellation records and booking tables are available. Both use the same database.

- In **Cocina**, existing WhatsApp kitchen days keep their start and freeze rules. On a mixed day, a paid web ticket arriving after cooking starts appears under **Pedidos web pagados · preparar por separado**. Prepare it separately. The active batch and packing checklist keep their original quantities. Check that web promises fit the kitchen hours before opening orders. On web-only days the first scheduled cutoff opens preparation. Review changes to quantities and packing for later tickets.
- In **Grupos de domicilios**, the route spans the driver's reservation. Each stop shows the customer's actual promised window and map link. For website orders, a staff pin edit updates the receipt and grouping together. A correction that would split the group or change a route already in progress requires coordination with the team.
- In **Recogidas**, staff record preparation, the cancellation decision and the reason. **Devoluciones pendientes** records a provider reference after the restaurant returns the funds. The dashboard itself cannot move money.
