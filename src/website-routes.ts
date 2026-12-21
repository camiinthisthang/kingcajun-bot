import type { Express, ErrorRequestHandler } from 'express';
import { DateTime } from 'luxon';
import type { z } from 'zod';
import type { Config } from './config.js';
import type { DbClient } from './db/index.js';
import type { Runtime } from './runtime.js';
import * as schema from './services/website-input.js';
import { cancel, offers, reserve } from './services/website-booking.js';
import { lockSchedule, mutate, readOperation, receipt, refuse } from './services/website-store.js';
import { readWebsitePayment, recordWebsitePayment } from './services/website-payments.js';
import { bindCheckout, checkoutLink, checkoutQuery, findCheckout } from './services/website-checkouts.js';

export function registerWebsiteRoutes(app: Express, cfg: Config, runtime: Runtime,
                                      safeEqual: (a: string, b: string) => boolean) {
  // express.json parser failures may contain the entire request body.
  const invalidBody: ErrorRequestHandler = (error, _req, res, _next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(error.status === 413 ? 413 : 400).json({ error: 'invalid_request' });
  };
  app.use('/internal/booking/v1', invalidBody);
  const key = cfg.WEBSITE_BOOKING_KEY?.trim();
  const paymentKey = cfg.WEBSITE_PAYMENT_KEY?.trim();
  const account = cfg.WEBSITE_PAYMENT_ACCOUNT?.trim();
  const coverageRevision = cfg.WEBSITE_COVERAGE_REVISION?.trim();
  if (!cfg.SCHEDULED_ORDERING_ENABLED || !key || !paymentKey || !account || !coverageRevision) return;
  const reserved = [cfg.ADMIN_API_KEY, cfg.INTERNAL_API_KEY, cfg.BANCOLOMBIA_CALLBACK_API_KEY];
  if (key === paymentKey || [key, paymentKey].some(k => k.length < 32 || reserved.includes(k))) return;
  const config = { key, coverageRevision };

  function route<S extends z.ZodTypeAny>(
    path: string, body: S, access: 'read' | 'change' | 'payment' | 'payment-read',
    run: (tx: DbClient, input: z.output<S>, now: DateTime<true>) => Promise<unknown>
  ) {
    const credential = access === 'payment' || access === 'payment-read' ? paymentKey! : key!;
    app.post('/internal/booking/v1/' + path, async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      if (!safeEqual(req.header('x-internal-api-key') ?? '', credential)) {
        return res.status(401).json({ error: 'unauthorized' });
      }
      const parsed = body.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'invalid_request' });
      try {
        const data = await runtime.db.transaction(async tx => {
          if (access === 'change' || access === 'payment') await lockSchedule(tx);
          return run(tx, parsed.data, DateTime.utc());
        });
        return res.json({ data });
      } catch (cause) {
        const error = cause as { status?: number; reason?: string; code?: string };
        if (error.status && [403,404,409,503].includes(error.status)) {
          return res.status(error.status).json({ error: error.reason ?? 'booking_refused' });
        }
        // The legacy order service raises plain errors on a stale menu, stock
        // or total. Never return SQL or contact details to the caller.
        if (error.code === 'P0001' || (cause instanceof Error && !error.code && cause.constructor === Error)) {
          return res.status(409).json({ error: 'review_order' });
        }
        console.error('Booking operation unavailable', path);
        return res.status(503).json({ error: 'booking_unavailable' });
      }
    });
  }

  route('availability', schema.availability, 'read', (tx, input, now) => {
    runtime.orders.assertWebsiteOrderingReady();
    return offers(tx, input, config, now);
  });
  route('reservations', schema.reservation, 'change', (tx, input, now) =>
    mutate(tx, 'reserve', input, () => reserve(tx, runtime, input, config, now)));
  route('bookings/read', schema.booking, 'read', receipt);
  route('operations/read', schema.operation, 'read', async (tx, input) => {
    const result = await readOperation(tx, input);
    if (!result) refuse('not_found', 404);
    return result.response;
  });
  route('checkouts/bind', checkoutLink, 'payment', (tx, input, now) =>
    bindCheckout(tx, input, account, now));
  route('checkouts/read', checkoutQuery, 'payment', (tx, input) =>
    findCheckout(tx, input, account));
  route('payment-results/read', schema.payment, 'payment-read', (tx, input) => {
    if (input.account !== account) refuse('wrong_account', 403);
    return readWebsitePayment(tx, input);
  });
  route('payment-results', schema.payment, 'payment', (tx, input, now) => {
    if (input.account !== account) refuse('wrong_account', 403);
    return recordWebsitePayment(tx, runtime.paymentEvents, input, now);
  });
  route('cancellations', schema.cancellation, 'change', (tx, input, now) =>
    mutate(tx, 'cancel', input, () => cancel(tx, input, now)));
  route('replacements', schema.reschedule, 'change', (tx, input, now) =>
    mutate(tx, 'replace', input, () => {
      runtime.orders.assertWebsiteOrderingReady();
      return reserve(tx, runtime, input, config, now);
    }));
}
