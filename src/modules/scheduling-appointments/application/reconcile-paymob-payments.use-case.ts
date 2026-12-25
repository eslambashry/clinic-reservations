import { Inject, Injectable, Logger } from '@nestjs/common';
import { PAYMENT_CONSTANTS } from '../../../shared/config/constants';
import {
  FindStalePendingOnlinePaymentsUseCase,
  StalePendingOnlinePayment,
  UnresolvedOnlineAttempt,
} from '../../payments/application/find-stale-pending-online-payments.use-case';
import { OnlinePaymentGateways } from '../../payments/application/online-payment-gateways';
import { ProcessPaymentWebhookUseCase } from './process-payment-webhook.use-case';

export type ReconcileOutcome = 'PAID' | 'FAILED' | 'PENDING' | 'NOT_FOUND' | 'SKIPPED' | 'ERROR';

const BATCH_SIZE = 200;

/** The gateway is down: stop instead of waiting out a timeout for every remaining payment. */
const MAX_CONSECUTIVE_ERRORS = 5;

/** The run that starts in the first minutes of each hour looks back the full `RECONCILE_MAX_AGE_HOURS` for closed intents too. */
const HOURLY_RUN_MINUTES = 5;

/**
 * Safety net for lost/late Paymob and Kashier webhooks: for online CARD/MOBILE_WALLET payments with an attempt of unknown outcome,
 * asks the gateway the attempt was sent to (`queryTransaction`) what happened and feeds a PAID/FAILED answer through
 * `ProcessPaymentWebhookUseCase.processVerifiedEvent` - the SAME path as the webhook (amount/currency
 * check, `webhook_events` idempotency keyed by the gateway's transaction id, hold/late-payment handling).
 * Racing a real webhook is safe: whichever inserts the `webhook_events` row first wins; the other is a no-op.
 * Never throws per item - a gateway error leaves the intent untouched for the next run.
 *
 * File 12 Part 60: an appointment payment is also checked after its intent left `CREATED`. A card hold lasts
 * 5 minutes, so by the first check the expiry sweep has usually cancelled the intent; looking only at `CREATED`
 * would never find (or refund) money taken while the webhook was lost. A `CAPTURED` one can hide a second paid
 * attempt. An abandoned checkout stays unresolved for good, so these are checked on every run only while
 * recent, then hourly.
 */
@Injectable()
export class ReconcilePaymobPaymentsUseCase {
  private readonly logger = new Logger(ReconcilePaymobPaymentsUseCase.name);

  constructor(
    @Inject(FindStalePendingOnlinePaymentsUseCase) private readonly findStale: FindStalePendingOnlinePaymentsUseCase,
    @Inject(OnlinePaymentGateways) private readonly gateways: OnlinePaymentGateways,
    @Inject(ProcessPaymentWebhookUseCase) private readonly processWebhook: ProcessPaymentWebhookUseCase,
  ) {}

  async execute(now: Date = new Date()): Promise<{ checked: number; paid: number; failed: number }> {
    const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 60 * 60 * 1000);
    const olderThan = new Date(now.getTime() - PAYMENT_CONSTANTS.RECONCILE_AFTER_MINUTES * 60 * 1000);
    const closedLookbackHours =
      now.getUTCMinutes() < HOURLY_RUN_MINUTES ? PAYMENT_CONSTANTS.RECONCILE_MAX_AGE_HOURS : PAYMENT_CONSTANTS.RECONCILE_CLOSED_RECENT_HOURS;

    const pending = await this.findStale.execute({
      payableTypes: ['WALLET_TOPUP', 'APPOINTMENT'],
      statuses: ['CREATED'],
      olderThan,
      newerThan: hoursAgo(PAYMENT_CONSTANTS.RECONCILE_MAX_AGE_HOURS),
      requireInitiatedAttempt: true,
      limit: BATCH_SIZE,
    });
    const closed = await this.findStale.execute({
      payableTypes: ['APPOINTMENT'],
      statuses: ['CANCELLED', 'CAPTURED', 'REFUNDED'],
      olderThan,
      newerThan: hoursAgo(closedLookbackHours),
      requireInitiatedAttempt: true,
      limit: BATCH_SIZE,
    });
    if (pending.length === BATCH_SIZE || closed.length === BATCH_SIZE) {
      this.logger.error({ pending: pending.length, closed: closed.length }, 'Payment reconciliation reached its batch limit; older payments were not checked in this run');
    }

    const summary = { checked: 0, paid: 0, failed: 0 };
    let consecutiveErrors = 0;
    for (const item of [...pending, ...closed]) {
      const outcome = await this.reconcileOne(item);
      summary.checked += 1;
      if (outcome === 'PAID') summary.paid += 1;
      if (outcome === 'FAILED') summary.failed += 1;
      consecutiveErrors = outcome === 'ERROR' ? consecutiveErrors + 1 : 0;
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        this.logger.error({ consecutiveErrors }, 'Payment reconciliation stopped early: the gateway keeps failing; will retry next run');
        break;
      }
    }
    return summary;
  }

  /** Reconciles one intent; also used by the stale top-up cleanup before it expires anything. */
  reconcileOne(item: StalePendingOnlinePayment): Promise<ReconcileOutcome> {
    return this.reconcileAttempts(item.paymentIntentId, item.unresolvedAttempts);
  }

  /**
   * One outcome for all the attempts: `PAID` if any was paid, otherwise `ERROR` if any could not be
   * checked (callers must not treat the payment as unpaid), otherwise the latest attempt's.
   */
  async reconcileAttempts(paymentIntentId: string, attempts: UnresolvedOnlineAttempt[]): Promise<ReconcileOutcome> {
    const outcomes: ReconcileOutcome[] = [];
    for (const attempt of attempts) {
      outcomes.push(await this.reconcileAttempt(paymentIntentId, attempt));
    }
    if (outcomes.includes('PAID')) return 'PAID';
    if (outcomes.includes('ERROR')) return 'ERROR';
    return outcomes[0] ?? 'SKIPPED';
  }

  private async reconcileAttempt(paymentIntentId: string, attempt: UnresolvedOnlineAttempt): Promise<ReconcileOutcome> {
    const { gateway } = attempt;
    try {
      const inquiry = await this.gateways.get(gateway).queryTransaction(attempt.gatewayReference ?? attempt.id);
      if ((inquiry.status === 'PAID' || inquiry.status === 'FAILED') && inquiry.event) {
        await this.processWebhook.processVerifiedEvent(gateway, inquiry.rawBody ?? {}, inquiry.event);
      }
      return inquiry.status;
    } catch (error) {
      this.logger.warn({ err: error, gateway, paymentIntentId }, 'Payment reconciliation failed for an attempt; will retry next run');
      return 'ERROR';
    }
  }
}
