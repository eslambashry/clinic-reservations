import { createHmac, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../../shared/config/configuration';
import { DomainError, ExternalProviderError } from '../../../shared/core/errors/domain-errors';
import {
  GatewayTransactionInquiry,
  InitiatedCardPayment,
  InitiatedMobileWalletPayment,
  InitiateMobileWalletPaymentInput,
  InitiatePaymentInput,
  ParsedWebhookEvent,
  PaymentGatewayPort,
} from '../application/ports/payment-gateway.port';

/** Dashboard API: sessions and order lookup. */
const API_HOST = { test: 'https://test-api.kashier.io', live: 'https://api.kashier.io' } as const;
/** Payment API ("FEP"): refunds. */
const FEP_HOST = { test: 'https://test-fep.kashier.io', live: 'https://fep.kashier.io' } as const;

const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Every field this adapter acts on must be covered by the signature. Kashier
 * lists the signed keys inside the payload itself, so without this check a
 * sender could list only harmless ones and put anything in the rest.
 */
const REQUIRED_SIGNED_KEYS = ['amount', 'currency', 'merchantOrderId', 'status', 'transactionId'] as const;

/**
 * Key names go into the signed string unencoded. Kashier signs other strings
 * with the same key (the redirect query, which the payer's browser sees), so a
 * "key" containing `=` or `&` could reproduce one of those as a webhook.
 */
const SIGNED_KEY_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

/** Transactions that give a payment back. */
const RETURN_OPERATIONS = new Set(['refund', 'partial_refund', 'void', 'reversal']);

const FAILED_ORDER_STATUSES = new Set(['FAILED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'REVERSED']);

interface KashierOrder {
  orderId?: string;
  merchantOrderId?: string;
  status?: string;
  order?: { amount?: number | string; currency?: string };
  transactions?: KashierTransaction[];
}

interface KashierTransaction {
  operation?: string;
  status?: string;
  transactionId?: string;
  amount?: number | string;
  currency?: string;
  transactionResponseCode?: string;
}

/**
 * File 12 Part 58: `PaymentGatewayPort` on Kashier **Payment Sessions**
 * (https://developers.kashier.io/docs/accept-payments/payment-sessions).
 * Card payment, order lookup and refund were run in Kashier's sandbox on
 * 2026-12-24; the rest follows the published docs.
 *
 * - One session per `PaymentAttempt`, with the attempt UUID as Kashier's
 *   `order`. The card number, wallet PIN and OTP are entered only on Kashier's
 *   page. `sessionUrl` must reach the client exactly as returned: the part
 *   after `#` is the session's client secret (so it is never logged either).
 * - `maxFailureAttempts: 1` with `failureRedirect` keeps one session = one
 *   attempt = one outcome, which is what `MarkOnlinePaymentFailedUseCase` and
 *   reconciliation assume. The patient retries from the app.
 * - `expireAt` is the hold's own deadline and Kashier enforces it. The
 *   late-payment path is still the guarantee.
 * - Mobile wallet: the hosted page asks for the wallet number itself and a
 *   session has no field to pre-fill it, so `walletMobileNumber` is not sent.
 * - Money is in major units (`"100.00"`, `11179.51`), unlike Paymob's cents.
 *
 * Two different credentials: the **Payment API Key** (`api-key` header, and the
 * webhook HMAC) and the **Secret Key** (raw `Authorization` header, no Bearer).
 */
@Injectable()
export class KashierPaymentGatewayAdapter implements PaymentGatewayPort {
  private readonly logger = new Logger(KashierPaymentGatewayAdapter.name);
  private readonly config: AppConfig['kashier'];

  constructor(@Inject(ConfigService) configService: ConfigService) {
    this.config = configService.get<AppConfig['kashier']>('kashier') as AppConfig['kashier'];
  }

  initiateCardPayment(input: InitiatePaymentInput): Promise<InitiatedCardPayment> {
    return this.createSession(input, 'card');
  }

  initiateMobileWalletPayment(input: InitiateMobileWalletPaymentInput): Promise<InitiatedMobileWalletPayment> {
    return this.createSession(input, 'wallet');
  }

  /**
   * `hmac` is the `x-kashier-signature` header: hex HMAC-SHA256, keyed with the
   * Payment API Key, over `key=value` pairs of `data` for each entry in
   * `data.signatureKeys`, sorted, with only the values URL-encoded (RFC 3986).
   */
  verifyWebhookSignature(rawBody: Record<string, unknown>, hmac: string | undefined): boolean {
    // The route is public and open even when Kashier isn't set up, so an unconfigured key is a rejection, not a 500.
    const { apiKey } = this.config;
    const data = asRecord(rawBody.data);
    const keys = data?.signatureKeys;
    if (!apiKey || !hmac || !data || !Array.isArray(keys) || !keys.every((key) => typeof key === 'string' && SIGNED_KEY_NAME.test(key))) {
      return false;
    }
    if (!REQUIRED_SIGNED_KEYS.every((key) => keys.includes(key) && isScalar(data[key]))) {
      return false;
    }

    const payload = [...new Set(keys as string[])]
      .sort()
      .filter((key) => data[key] !== undefined)
      .map((key) => (data[key] === null ? key : `${key}=${encodeRfc3986(String(data[key]))}`))
      .join('&');
    const computed = createHmac('sha256', apiKey).update(payload).digest();
    const received = Buffer.from(hmac, 'hex');
    return computed.length === received.length && timingSafeEqual(computed, received);
  }

  /**
   * `event` is the operation, not the outcome: a refund also arrives with
   * `status: SUCCESS`, and a failed payment also arrives as `pay`. Only a
   * `pay` that ended in SUCCESS or FAILURE says anything about an attempt;
   * everything else is `ignored` (a PENDING one is followed by another
   * delivery with the same transaction id, or found by reconciliation).
   */
  parseWebhookEvent(rawBody: Record<string, unknown>): ParsedWebhookEvent {
    const data = asRecord(rawBody.data);
    const merchantOrderId = data?.merchantOrderId;
    const transactionId = data?.transactionId;
    if (!data || typeof merchantOrderId !== 'string' || !merchantOrderId || typeof transactionId !== 'string' || !transactionId) {
      throw new DomainError(400, 'WEBHOOK_PAYLOAD_INVALID', 'تعذّر معالجة إشعار الدفع الوارد من بوابة الدفع.');
    }

    const status = String(data.status);
    const success = status === 'SUCCESS';
    return {
      gatewayReference: merchantOrderId,
      gatewayTransactionId: transactionId,
      idempotencyKey: deliveryKey(transactionId, status),
      success,
      ignored: rawBody.event !== 'pay' || (!success && status !== 'FAILURE'),
      failureCode: success ? undefined : stringOr(data.transactionResponseCode, 'GATEWAY_DECLINED'),
      amountCents: toCents(data.amount),
      currency: typeof data.currency === 'string' ? data.currency : undefined,
    };
  }

  /** `CAPTURED` is the only paid state. Anything not clearly paid or failed (`INITIATED` covers Kashier's own "unknown") stays PENDING. */
  async queryTransaction(merchantReference: string): Promise<GatewayTransactionInquiry> {
    const order = await this.findOrder(merchantReference);
    if (!order) {
      return { status: 'NOT_FOUND' };
    }

    const rawBody = order as unknown as Record<string, unknown>;
    if (order.status === 'CAPTURED') {
      const payment = findPay(order, 'SUCCESS');
      const amountCents = toCents(payment?.amount ?? order.order?.amount);
      const currency = payment?.currency ?? order.order?.currency;
      if (!payment?.transactionId || amountCents === undefined || !currency) {
        // Paid, but not provably for how much. An error leaves the intent for the next run;
        // PENDING would let the stale top-up cleanup expire money that was really taken.
        this.logger.error({ merchantReference }, 'Kashier reports a captured order without transaction id, amount or currency');
        throw new ExternalProviderError('Kashier', 502, new Error('Captured order is missing payment details'));
      }
      return {
        status: 'PAID',
        rawBody,
        event: {
          gatewayReference: merchantReference,
          gatewayTransactionId: payment.transactionId,
          idempotencyKey: deliveryKey(payment.transactionId, 'SUCCESS'),
          success: true,
          amountCents,
          currency,
        },
      };
    }

    if (order.status && FAILED_ORDER_STATUSES.has(order.status)) {
      const payment = findPay(order, 'FAILURE');
      return {
        status: 'FAILED',
        rawBody,
        event: {
          gatewayReference: merchantReference,
          gatewayTransactionId: payment?.transactionId ?? merchantReference,
          idempotencyKey: deliveryKey(payment?.transactionId ?? merchantReference, 'FAILURE'),
          success: false,
          failureCode: stringOr(payment?.transactionResponseCode, order.status),
        },
      };
    }

    return { status: 'PENDING', rawBody };
  }

  /**
   * `gatewayReference` is our attempt UUID; Kashier refunds by its own order id, so the order is looked up first.
   *
   * Kashier documents no idempotency key, so that lookup is also what makes a
   * repeat safe: a refund or void already on the order (an earlier call that
   * timed out, or Ops using the dashboard) is reported as done, never sent again.
   * A PENDING refund can still fail, so it is an error until a later run finds it finished.
   */
  async refund(gatewayReference: string, amount: string, gatewayTransactionId?: string): Promise<{ gatewayRefundReference?: string }> {
    const order = await this.findOrder(gatewayReference);
    const payment = order && findPay(order, 'SUCCESS');
    if (!order?.orderId || !payment) {
      throw refundError('No refundable Kashier order for this reference');
    }

    const returns = (order.transactions ?? []).filter((transaction) => RETURN_OPERATIONS.has(transaction.operation?.toLowerCase() ?? ''));
    const done = returns.filter((transaction) => transaction.status === 'SUCCESS');
    if (done.length > 0) {
      // Only whole payments are refunded here, so a smaller one was made by hand and needs a person to finish it.
      const amounts = done.map((transaction) => toCents(transaction.amount));
      const isPartial = amounts.every((cents) => cents !== undefined) && amounts.reduce<number>((sum, cents) => sum + (cents ?? 0), 0) < (toCents(amount) ?? 0);
      if (isPartial) {
        throw refundError('The Kashier order is already partly refunded');
      }
      return { gatewayRefundReference: done[0].transactionId };
    }
    if (returns.some((transaction) => transaction.status === 'PENDING')) {
      throw refundError('The Kashier refund is still pending');
    }

    const targetTransactionId = gatewayTransactionId ?? payment.transactionId;
    const response = await this.request<{ status?: string; transactionId?: string; response?: { status?: string; transactionId?: string } }>(
      'PUT',
      `${this.host(FEP_HOST)}/v3/orders/${encodeURIComponent(order.orderId)}`,
      // Without a target Kashier refunds the order's pay transaction.
      { apiOperation: 'REFUND', transaction: { amount: Number(amount), ...(targetTransactionId ? { targetTransactionId } : {}) } },
    );
    const status = response.response?.status ?? response.status;
    // Documented as SUCCESS; the sandbox answers REFUNDED here and SUCCESS on the outer object.
    if (status !== 'SUCCESS' && status !== 'REFUNDED') {
      throw refundError(`Refund ended as ${status ?? 'an unknown status'}`);
    }
    return { gatewayRefundReference: response.response?.transactionId ?? response.transactionId };
  }

  private async createSession(input: InitiatePaymentInput, method: 'card' | 'wallet'): Promise<InitiatedCardPayment> {
    const apiKey = this.requireConfig('apiKey', 'KASHIER_API_KEY');
    const merchantId = this.requireConfig('merchantId', 'KASHIER_MERCHANT_ID');
    const callbackBaseUrl = this.requireConfig('callbackBaseUrl', 'KASHIER_CALLBACK_BASE_URL').replace(/\/+$/, '');

    const session = await this.request<{ sessionUrl?: string; sessionId?: string }>(
      'POST',
      `${this.host(API_HOST)}/v3/payment/sessions`,
      {
        merchantId,
        order: input.merchantReference,
        amount: Number(input.amount).toFixed(2),
        currency: input.currency,
        expireAt: input.expiresAt.toISOString(),
        maxFailureAttempts: 1,
        failureRedirect: true,
        type: 'one-time',
        paymentType: 'credit',
        display: 'ar',
        allowedMethods: method,
        defaultMethod: method,
        manualCapture: false,
        merchantRedirect: `${callbackBaseUrl}/v1/payments/kashier/return`,
        serverWebhook: `${callbackBaseUrl}/v1/webhooks/payments/kashier`,
        // Required by Kashier. The attempt id, not the patient's: no card is saved, so nothing needs linking.
        customer: { email: input.customer.email || 'na@medsuper.example', reference: input.merchantReference },
      },
      { 'api-key': apiKey },
    );

    if (!session.sessionUrl) {
      throw new ExternalProviderError('Kashier', 502, new Error('Session response missing sessionUrl'));
    }
    return { gatewayReference: input.merchantReference, gatewaySessionId: session.sessionId, redirectUrl: session.sessionUrl };
  }

  /** `search` is a partial match on the merchant order id, so only an exact one counts. */
  private async findOrder(merchantReference: string): Promise<KashierOrder | undefined> {
    const response = await this.request<{ data?: KashierOrder[] }>(
      'GET',
      `${this.host(API_HOST)}/v3/payment/orders?search=${encodeURIComponent(merchantReference)}`,
    );
    if (!Array.isArray(response.data)) {
      throw new ExternalProviderError('Kashier', 502, new Error('Order lookup returned no data array'));
    }
    return response.data.find((order) => order.merchantOrderId === merchantReference);
  }

  private async request<T>(method: 'GET' | 'POST' | 'PUT', url: string, body?: object, headers: Record<string, string> = {}): Promise<T> {
    const secretKey = this.requireConfig('secretKey', 'KASHIER_SECRET_KEY');
    const { pathname } = new URL(url);
    try {
      const response = await fetch(url, {
        method,
        headers: { Authorization: secretKey, 'Content-Type': 'application/json', ...headers },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`Kashier ${pathname} responded ${response.status}: ${text.slice(0, 500)}`);
      }
      return (await response.json()) as T;
    } catch (error) {
      this.logger.error({ err: error, path: pathname }, 'Kashier request failed');
      throw new ExternalProviderError('Kashier', 502, error);
    }
  }

  private host(hosts: typeof API_HOST | typeof FEP_HOST): string {
    return hosts[this.config.mode];
  }

  private requireConfig(key: 'merchantId' | 'apiKey' | 'secretKey' | 'callbackBaseUrl', envVarName: string): string {
    const value = this.config[key];
    if (!value) {
      throw new DomainError(500, 'PAYMENT_GATEWAY_NOT_CONFIGURED', 'بوابة الدفع الإلكتروني غير مُهيّأة حاليًا. تواصل مع الدعم.', {
        missingEnvVar: envVarName,
      });
    }
    return value;
  }
}

/**
 * `webhook_events.idempotency_key`. The status is part of it because Kashier
 * reuses one transaction id as a payment moves on; the prefix because that
 * column is unique across every gateway.
 */
function deliveryKey(transactionId: string, status: string): string {
  return `kashier:${transactionId}:${status}`;
}

function refundError(message: string): ExternalProviderError {
  return new ExternalProviderError('Kashier', 502, new Error(message));
}

function findPay(order: KashierOrder, status: 'SUCCESS' | 'FAILURE'): KashierTransaction | undefined {
  return order.transactions?.find((transaction) => transaction.operation === 'pay' && transaction.status === status);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function isScalar(value: unknown): boolean {
  return typeof value === 'string' || typeof value === 'number';
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' && value ? value : fallback;
}

function toCents(amount: unknown): number | undefined {
  if (amount === undefined || amount === null || amount === '') {
    return undefined;
  }
  const cents = Math.round(Number(amount) * 100);
  return Number.isFinite(cents) ? cents : undefined;
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}
