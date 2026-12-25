export const PAYMENT_GATEWAY = Symbol('PAYMENT_GATEWAY');
/** File 12 Part 58: Kashier, a second implementation of the same port. Pick between them through `OnlinePaymentGateways`. */
export const KASHIER_GATEWAY = Symbol('KASHIER_GATEWAY');

/**
 * File 12 Part 50 / DEC-001: the Paymob port — `CARD` and, since File 12
 * Part 57 (2026-12-07), `MOBILE_WALLET` again. Mirrors the `OtpSenderPort` shape (File 12 Part
 * 04) — use-cases depend on this interface only. The bound implementation
 * (`PaymobPaymentGatewayAdapter`) is a real integration against Paymob's
 * Accept API; it fails at call time with `PAYMENT_GATEWAY_NOT_CONFIGURED`
 * if the env vars are unset, never with a fake success.
 *
 * `FAWRY` is NOT on this port: it goes through the direct FawryPay
 * integration (`FawryGatewayPort`, `fawry-gateway.port.ts`).
 * `PaymentIntent.method` is the routing discriminator that
 * `InitiateOnlinePaymentUseCase`, the cancel/late-refund use-cases, and
 * `ProcessPaymentWebhookUseCase` use to pick the port.
 *
 * The request/webhook shapes below (`InitiatePaymentInput`,
 * `ParsedWebhookEvent`, `PaymentCustomerInfo`, …) are gateway-agnostic and
 * shared with `FawryGatewayPort`.
 */
export interface PaymentCustomerInfo {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
}

export type PaymentBillingInfo = Pick<PaymentCustomerInfo, 'firstName' | 'lastName' | 'email'>;

export interface PaymentPhoneInfo {
  phone: string;
}

export interface InitiatePaymentInput {
  /**
   * Our own per-attempt reference (never the intent's id — a retried
   * payment gets a fresh attempt, and therefore a fresh, unambiguous
   * correlation key), sent to the gateway as its "merchant order id" so a
   * later webhook can be correlated back to this exact attempt without
   * trusting any client-supplied identifier. Paymob gets the attempt's UUID
   * (`PaymentAttempt.id`); Fawry gets the numeric
   * `PaymentAttempt.fawry_merchant_ref_num` as a decimal string, because
   * Fawry documents `merchantRefNum` as an Integer (File 12 Part 55).
   */
  merchantReference: string;
  /** Decimal string, e.g. "200.00" — converted to integer cents internally (Paymob's API is cents-denominated). */
  amount: string;
  currency: string;
  customer: PaymentCustomerInfo;
  /**
   * File 12 Part 51: the SAME deadline the caller is using internally
   * (`AppointmentHold.expires_at` for an appointment payment, or the
   * top-up's own window) — computed once by the caller and reused here,
   * never recalculated independently. Passed through to the gateway on a
   * best-effort basis: Paymob's officially documented `expiration` field
   * (seconds, confirmed on the modern Intention API) is NOT confirmed by
   * current official documentation to bound a Fawry/mobile-wallet
   * reference's validity on the legacy Accept flow this adapter uses (see
   * `PaymobPaymentGatewayAdapter`'s doc comment) — so this can only ever be
   * an additional, unverified layer. The internal hold-expiry ->
   * cancel-intent -> late-payment-refund mechanism remains the sole
   * guaranteed source of truth regardless of what this achieves upstream.
   */
  expiresAt: Date;
}

export interface InitiatedCardPayment {
  /** The gateway's own transaction id — stored as `PaymentAttempt.gateway_reference`, and how a later webhook is correlated back to this attempt. */
  gatewayReference: string;
  /** Kashier's payment session id — support/troubleshooting only. */
  gatewaySessionId?: string;
  /** Hosted iframe URL — the client embeds/redirects to this; card data never touches our backend. */
  redirectUrl: string;
}

/** File 12 Part 57: Paymob mobile wallet (Vodafone/Etisalat/Orange Cash through one aggregator integration — Paymob picks the wallet from the number). */
export interface InitiateMobileWalletPaymentInput extends InitiatePaymentInput {
  /** The wallet-linked mobile number — never a PIN/OTP; the wallet's own page handles approval, this backend never sees a wallet credential. */
  walletMobileNumber: string;
}

export interface InitiatedMobileWalletPayment {
  gatewayReference: string;
  gatewaySessionId?: string;
  /** Paymob-hosted page where the patient approves the payment (the wallet PIN/OTP is entered there, never in our app). */
  redirectUrl: string;
}

export interface ParsedWebhookEvent {
  /**
   * The merchant reference the gateway echoes back — the join key to our
   * own records: `PaymentAttempt.gateway_reference` for Paymob, and
   * `PaymentAttempt.fawry_merchant_ref_num` for Fawry (or, for a Fawry
   * attempt created before File 12 Part 55, its legacy UUID
   * `gateway_reference`). See `FindPaymentByGatewayReferenceUseCase`.
   */
  gatewayReference: string;
  /** The gateway's own transaction id (Paymob's `obj.id`) — stable across a retried delivery of the same event (distinct from `gatewayReference`, which identifies the attempt, not the delivery). Saved on the paid attempt, and what a refund targets. */
  gatewayTransactionId: string;
  /** `webhook_events.idempotency_key`; defaults to `gatewayTransactionId`. Kashier sets its own because it reuses one transaction id while a payment changes status. */
  idempotencyKey?: string;
  success: boolean;
  /** A verified delivery that says nothing about whether the attempt was paid (a refund, or a payment still pending): acknowledged, never recorded or acted on. */
  ignored?: boolean;
  failureCode?: string;
  /** Amount the gateway says it collected, in minor units (Paymob `amount_cents`). Webhook handlers verify it against the intent before crediting anything. */
  amountCents?: number;
  /** Currency the gateway says it collected (ISO code). Verified against the intent like `amountCents`. */
  currency?: string;
}

/** Result of asking the gateway what became of a merchant reference (reconciliation, not webhook). */
export type GatewayInquiryStatus = 'PAID' | 'FAILED' | 'PENDING' | 'NOT_FOUND';

export interface GatewayTransactionInquiry {
  status: GatewayInquiryStatus;
  /** Present for PAID/FAILED: shaped exactly like a parsed webhook so the SAME processing path (amount/currency checks, idempotency) is reused. */
  event?: ParsedWebhookEvent;
  /** Raw gateway transaction object (stored as the webhook_events payload). */
  rawBody?: Record<string, unknown>;
}

export interface PaymentGatewayPort {
  initiateCardPayment(input: InitiatePaymentInput): Promise<InitiatedCardPayment>;
  initiateMobileWalletPayment(input: InitiateMobileWalletPaymentInput): Promise<InitiatedMobileWalletPayment>;

  /**
   * File 11 Part 06 / this task's security requirements: never trust a
   * frontend-reported success flag — every capture is gated on this passing
   * first. `hmac` is whatever the gateway sent (a query param for Paymob, the
   * `x-kashier-signature` header for Kashier);
   * `rawBody` is the untouched webhook payload.
   */
  verifyWebhookSignature(rawBody: Record<string, unknown>, hmac: string | undefined): boolean;
  parseWebhookEvent(rawBody: Record<string, unknown>): ParsedWebhookEvent;

  /** Transaction inquiry by our merchant reference (the attempt UUID); returns NOT_FOUND rather than throwing when the gateway has no transaction. */
  queryTransaction(merchantReference: string): Promise<GatewayTransactionInquiry>;

  /**
   * Gives a captured payment back to the method that paid it (File 12 Part 59).
   * `gatewayReference` is our merchant reference (the attempt UUID);
   * `gatewayTransactionId` is the gateway's own id when we recorded it.
   * `amount` is a decimal string in the intent's currency.
   *
   * Must be safe to repeat: the worker calls it again after a timeout or a
   * crash, so an implementation has to check whether the money already went
   * back before asking for it, and resolve only once the gateway accepted.
   */
  refund(gatewayReference: string, amount: string, gatewayTransactionId?: string): Promise<{ gatewayRefundReference?: string }>;
}
