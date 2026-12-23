import { createHmac, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DomainError, ExternalProviderError } from '../../../shared/core/errors/domain-errors';
import { AppConfig } from '../../../shared/config/configuration';
import {
  GatewayTransactionInquiry,
  InitiatedCardPayment,
  InitiatedMobileWalletPayment,
  InitiateMobileWalletPaymentInput,
  InitiatePaymentInput,
  ParsedWebhookEvent,
  PaymentGatewayPort,
} from '../application/ports/payment-gateway.port';

const PAYMOB_BASE_URL = 'https://accept.paymob.com';

/**
 * File 12 Part 50 / DEC-001: real implementation of `PaymentGatewayPort`
 * against Paymob's legacy "Accept" flow (`auth token → order → payment key
 * → pay/iframe`) — still a live, documented Paymob surface, but File 12
 * Part 51 found that Paymob's OWN currently-published integration guide and
 * Postman collections (github.com/PaymobAccept/API-Postman-Collections)
 * only cover the newer **Intention API** (`POST /v1/intention/`) now — the
 * legacy flow this adapter uses doesn't appear anywhere in that repo
 * anymore. This adapter was written against the legacy flow before that was
 * verified; it still works (Paymob has not announced its removal) but is no
 * longer the officially showcased integration path. Migrating to the
 * Intention API is a deliberately separate decision, NOT folded into this
 * expiration fix — see Part 51.2: it changes the Fawry/mobile-wallet UX
 * (Kiosk/Wallet methods are chosen inside Paymob's own hosted Unified
 * Checkout page under that API, rather than this adapter receiving a bare
 * `bill_reference`/`redirect_url` back in a JSON response the way it does
 * today), which is a product-facing change this task's scope doesn't cover.
 *
 * **`expiration` field / Part 51 finding:** Paymob's Intention API
 * documents `expiration` (integer seconds, default **and max 3,110,400s /
 * 36 days**) as controlling exactly when "the intention expires and the
 * payment link becomes invalid" — confirmed verbatim in Paymob's own
 * Postman collection description for `PUT /v1/intention/{client_secret}`.
 * That is the mechanism this task asked about, and it is real — but it
 * belongs to the Intention API, not this adapter's legacy `payment_keys`
 * endpoint. This adapter's `payment_keys.expiration` field (used below) is
 * NOT documented anywhere current for what it actually bounds once a
 * `/pay` call turns it into a Fawry bill or a wallet redirect — sending the
 * caller's real `expiresAt` here instead of an arbitrary constant is a
 * strictly-safe improvement (it can only tighten an already-undocumented
 * window, never loosen it) but is NOT a confirmed external-expiration
 * guarantee. Do not treat it as one — the hold-expiry → cancel-intent →
 * late-payment-refund chain (`ExpireHoldsUseCase` /
 * `HandleLatePaymentAfterExpiryUseCase`) is the only guaranteed control and
 * must never be weakened on the assumption this field is doing more than
 * it's documented to do.
 *
 * Card details never reach this backend: `initiateCardPayment` returns a
 * hosted iframe URL — the client embeds/redirects to Paymob's own page.
 *
 * **Card and mobile wallet** (File 12 Part 57, 2026-12-07, reverting Part
 * 55's move of wallets to Fawry MWALLET). Fawry reference codes stay on the
 * direct FawryPay integration (`FawryPaymentGatewayAdapter`).
 *
 * Every call throws `PAYMENT_GATEWAY_NOT_CONFIGURED` (not a silent no-op)
 * when the required `PAYMOB_*` env vars are unset — DEC-001 is still `Open`
 * (File 10 Part 10), so this adapter is real code that simply cannot run
 * yet in an environment without real Paymob credentials.
 */
@Injectable()
export class PaymobPaymentGatewayAdapter implements PaymentGatewayPort {
  private readonly logger = new Logger(PaymobPaymentGatewayAdapter.name);
  private readonly config: AppConfig['paymob'];

  constructor(@Inject(ConfigService) configService: ConfigService) {
    this.config = configService.get<AppConfig['paymob']>('paymob') as AppConfig['paymob'];
  }

  async initiateCardPayment(input: InitiatePaymentInput): Promise<InitiatedCardPayment> {
    const integrationId = this.requireConfig('integrationIdCard', 'PAYMOB_INTEGRATION_ID_CARD');
    const iframeId = this.requireConfig('iframeId', 'PAYMOB_IFRAME_ID');

    const paymentKey = await this.requestPaymentKey(input, integrationId);
    return {
      gatewayReference: input.merchantReference,
      redirectUrl: `${PAYMOB_BASE_URL}/api/acceptance/iframes/${iframeId}?payment_token=${paymentKey}`,
    };
  }

  /**
   * File 12 Part 57: restores the pre-Part-55 Paymob wallet flow (payment key
   * on the wallet integration, then `/api/acceptance/payments/pay` with
   * `subtype: 'WALLET'`). Paymob picks Vodafone/Etisalat/Orange Cash from
   * the number and returns a hosted page where the patient approves.
   */
  async initiateMobileWalletPayment(input: InitiateMobileWalletPaymentInput): Promise<InitiatedMobileWalletPayment> {
    const integrationId = this.requireConfig('integrationIdWallet', 'PAYMOB_INTEGRATION_ID_WALLET');
    const paymentKey = await this.requestPaymentKey(input, integrationId);

    const pay = await this.request<{ redirect_url?: string }>('/api/acceptance/payments/pay', {
      source: { identifier: toLocalEgyptMobile(input.walletMobileNumber), subtype: 'WALLET' },
      payment_token: paymentKey,
    });

    if (!pay.redirect_url) {
      throw new ExternalProviderError('Paymob', 502, new Error('Wallet pay response missing redirect_url'));
    }

    return { gatewayReference: input.merchantReference, redirectUrl: pay.redirect_url };
  }

  /**
   * File 11 Part 06 security requirement: never trust an unverified
   * webhook. Field order and HMAC-SHA512 algorithm per Paymob's documented
   * "Transaction Processed Callback" HMAC calculation
   * (developers.paymob.com/paymob-docs/developers/webhook-callbacks-and-hmac) —
   * re-verify this exact field list against Paymob's current docs before
   * go-live, since it's the one part of this adapter that must match a
   * third party's contract byte-for-byte.
   */
  verifyWebhookSignature(rawBody: Record<string, unknown>, hmac: string | undefined): boolean {
    const secret = this.requireConfig('hmacSecret', 'PAYMOB_HMAC_SECRET');
    if (!hmac) {
      return false;
    }

    const obj = (rawBody.obj ?? rawBody) as Record<string, any>;
    const concatenated = HMAC_FIELD_ORDER.map((path) => stringifyForHmac(readPath(obj, path))).join('');
    const computed = createHmac('sha512', secret).update(concatenated).digest('hex');

    const computedBuf = Buffer.from(computed, 'hex');
    const receivedBuf = Buffer.from(hmac, 'hex');
    return computedBuf.length === receivedBuf.length && timingSafeEqual(computedBuf, receivedBuf);
  }

  parseWebhookEvent(rawBody: Record<string, unknown>): ParsedWebhookEvent {
    const obj = (rawBody.obj ?? rawBody) as Record<string, any>;
    const merchantOrderId = obj.order?.merchant_order_id as string | undefined;
    if (!merchantOrderId) {
      throw new DomainError(400, 'WEBHOOK_PAYLOAD_INVALID', 'تعذّر معالجة إشعار الدفع الوارد من بوابة الدفع.');
    }

    return {
      gatewayReference: merchantOrderId,
      gatewayTransactionId: String(obj.id),
      success: obj.success === true && obj.error_occured !== true,
      failureCode: obj.success === true ? undefined : ((obj.data?.txn_response_code as string) ?? 'GATEWAY_DECLINED'),
      amountCents: obj.amount_cents === undefined || obj.amount_cents === null ? undefined : Number(obj.amount_cents),
      currency: typeof obj.currency === 'string' ? obj.currency : undefined,
    };
  }

  /**
   * Reconciliation inquiry (legacy Accept flow): auth token, then
   * `POST /api/ecommerce/orders/transaction_inquiry` keyed by our
   * `merchant_order_id`. The response is the transaction object (same shape
   * as the webhook's `obj`), so it is run through `parseWebhookEvent`.
   * ASSUMPTIONS TO VERIFY with Paymob: endpoint path/body, that a 404 means
   * "no transaction yet", and which transaction is returned when an order has several.
   */
  async queryTransaction(merchantReference: string): Promise<GatewayTransactionInquiry> {
    const authToken = await this.getAuthToken();
    const transaction = await this.fetchTransactionByMerchantReference(authToken, merchantReference);

    if (!transaction || transaction.id === undefined || transaction.id === null) {
      return { status: 'NOT_FOUND' };
    }
    if (transaction.pending === true) {
      return { status: 'PENDING', rawBody: transaction };
    }

    const parsed = this.parseWebhookEvent({ obj: { ...transaction, order: { ...(transaction.order ?? {}), merchant_order_id: merchantReference } } });
    return { status: parsed.success ? 'PAID' : 'FAILED', event: parsed, rawBody: transaction };
  }

  /**
   * File 12 Part 59. Paymob's refund endpoint is keyed by its own transaction
   * id. The transaction is always read first: it says whether the payment
   * really succeeded and whether it was already refunded or voided (an earlier
   * call that timed out, or Ops on the Paymob dashboard), which is what makes
   * a repeat safe.
   * ASSUMPTIONS TO VERIFY with a real test-mode refund, for card AND wallet:
   * the `refunded_amount_cents`/`is_refunded`/`is_voided` fields, and that an
   * accepted refund answers `success: true`.
   */
  async refund(gatewayReference: string, amount: string, gatewayTransactionId?: string): Promise<{ gatewayRefundReference?: string }> {
    const amountCents = toAmountCents(amount);
    const authToken = await this.getAuthToken();
    const transaction = gatewayTransactionId
      ? await this.fetchTransactionById(authToken, gatewayTransactionId)
      : await this.fetchTransactionByMerchantReference(authToken, gatewayReference);

    if (!transaction || transaction.id === undefined || transaction.id === null) {
      throw refundError(`No Paymob transaction found for ${gatewayReference}`);
    }
    if (isAlreadyReturned(transaction, amountCents)) {
      return { gatewayRefundReference: String(transaction.id) };
    }
    if (transaction.success !== true || transaction.pending === true) {
      throw refundError(`Paymob transaction ${transaction.id} is not a successful payment`);
    }

    const response = await this.request<{ id?: number; success?: boolean; pending?: boolean }>(
      '/api/acceptance/void_refund/refund',
      { transaction_id: String(transaction.id), amount_cents: amountCents },
      authToken,
    );
    if (response.success !== true || response.pending === true) {
      throw refundError(`Paymob did not accept the refund of transaction ${transaction.id}`);
    }
    return { gatewayRefundReference: response.id?.toString() };
  }

  /** `null` when Paymob has no transaction for this merchant reference yet. */
  private async fetchTransactionByMerchantReference(authToken: string, merchantReference: string): Promise<Record<string, any> | null> {
    return this.fetchTransaction(`${PAYMOB_BASE_URL}/api/ecommerce/orders/transaction_inquiry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ auth_token: authToken, merchant_order_id: merchantReference }),
    });
  }

  private async fetchTransactionById(authToken: string, transactionId: string): Promise<Record<string, any> | null> {
    return this.fetchTransaction(`${PAYMOB_BASE_URL}/api/acceptance/transactions/${encodeURIComponent(transactionId)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${authToken}` },
    });
  }

  private async fetchTransaction(url: string, init: RequestInit): Promise<Record<string, any> | null> {
    try {
      const response = await fetch(url, init);
      if (response.status === 404) {
        return null;
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`Paymob transaction lookup responded ${response.status}: ${text}`);
      }
      return (await response.json()) as Record<string, any>;
    } catch (error) {
      this.logger.error({ err: error }, 'Paymob transaction inquiry failed');
      throw new ExternalProviderError('Paymob', 502, error);
    }
  }

  private async requestPaymentKey(input: InitiatePaymentInput, integrationId: string): Promise<string> {
    const authToken = await this.getAuthToken();
    const amountCents = toAmountCents(input.amount);

    const order = await this.request<{ id: number }>(
      '/api/ecommerce/orders',
      {
        auth_token: authToken,
        delivery_needed: false,
        amount_cents: amountCents,
        currency: input.currency,
        merchant_order_id: input.merchantReference,
        items: [],
      },
    );

    const [firstName, ...rest] = input.customer.firstName.split(' ');
    const paymentKeyResponse = await this.request<{ token: string }>('/api/acceptance/payment_keys', {
      auth_token: authToken,
      amount_cents: amountCents,
      currency: input.currency,
      order_id: order.id,
      integration_id: integrationId,
      // File 12 Part 51: the same `expiresAt` the caller already computed
      // for the appointment hold / top-up window — see this class's doc
      // comment for exactly what this field is (and isn't) confirmed to do.
      expiration: secondsUntil(input.expiresAt),
      billing_data: {
        first_name: firstName || 'N/A',
        last_name: input.customer.lastName || rest.join(' ') || 'N/A',
        email: input.customer.email || 'na@medsuper.example',
        phone_number: input.customer.phone,
        apartment: 'NA',
        floor: 'NA',
        street: 'NA',
        building: 'NA',
        city: 'NA',
        country: 'EG',
        state: 'NA',
        postal_code: 'NA',
      },
    });

    return paymentKeyResponse.token;
  }

  private async getAuthToken(): Promise<string> {
    const apiKey = this.requireConfig('apiKey', 'PAYMOB_API_KEY');
    const response = await this.request<{ token: string }>('/api/auth/tokens', { api_key: apiKey }, null, false);
    return response.token;
  }

  private async request<T>(path: string, body: Record<string, unknown>, authToken?: string | null, includeAuth = true): Promise<T> {
    try {
      const response = await fetch(`${PAYMOB_BASE_URL}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(includeAuth && authToken ? { ...body, auth_token: authToken } : body),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`Paymob ${path} responded ${response.status}: ${text}`);
      }

      return (await response.json()) as T;
    } catch (error) {
      this.logger.error({ err: error, path }, 'Paymob request failed');
      throw new ExternalProviderError('Paymob', 502, error);
    }
  }

  private requireConfig<K extends keyof AppConfig['paymob']>(key: K, envVarName: string): string {
    const value = this.config[key];
    if (!value) {
      throw new DomainError(
        500,
        'PAYMENT_GATEWAY_NOT_CONFIGURED',
        'بوابة الدفع الإلكتروني غير مُهيّأة حاليًا. تواصل مع الدعم.',
        { missingEnvVar: envVarName },
      );
    }
    return value;
  }
}

/** Paymob's documented field order for the transaction-processed-callback HMAC — see class-level doc comment. */
const HMAC_FIELD_ORDER = [
  'amount_cents',
  'created_at',
  'currency',
  'error_occured',
  'has_parent_transaction',
  'id',
  'integration_id',
  'is_3d_secure',
  'is_auth',
  'is_capture',
  'is_refunded',
  'is_standalone_payment',
  'is_voided',
  'order.id',
  'owner',
  'pending',
  'source_data.pan',
  'source_data.sub_type',
  'source_data.type',
  'success',
] as const;

function readPath(obj: Record<string, any>, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => (acc as Record<string, unknown> | undefined)?.[key], obj);
}

function stringifyForHmac(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }
  return String(value);
}

function toAmountCents(amount: string): number {
  return Math.round(parseFloat(amount) * 100);
}

/** File 12 Part 51: clamped so a slow request (network latency between computing `expiresAt` and this call) never sends a zero/negative value Paymob would reject outright. */
function secondsUntil(expiresAt: Date): number {
  return Math.max(60, Math.round((expiresAt.getTime() - Date.now()) / 1000));
}

/** Paymob's wallet `identifier` is the local number (`01XXXXXXXXX`); the DTO also accepts `+201XXXXXXXXX`. */
export function toLocalEgyptMobile(phone: string): string {
  return phone.startsWith('+20') ? `0${phone.slice(3)}` : phone;
}

/** Whether the money already went back: refunded in full, voided, or the lookup answered with the refund transaction itself. */
function isAlreadyReturned(transaction: Record<string, any>, amountCents: number): boolean {
  if (transaction.is_voided === true || (transaction.is_refund === true && transaction.success === true)) {
    return true;
  }
  const refundedCents = transaction.refunded_amount_cents;
  return refundedCents === undefined || refundedCents === null ? transaction.is_refunded === true : Number(refundedCents) >= amountCents;
}

function refundError(message: string): ExternalProviderError {
  return new ExternalProviderError('Paymob', 502, new Error(message));
}
