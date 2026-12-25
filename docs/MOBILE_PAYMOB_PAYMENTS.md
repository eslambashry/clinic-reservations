# Mobile app: paying for an appointment with Paymob (card and mobile wallet)

**Date:** 2026-12-07. Backend change: File 12 Part 57.

## What changed

| | Before | Now |
|---|---|---|
| Card (`CARD`) | Paymob | Paymob (unchanged) |
| Mobile wallet (`MOBILE_WALLET`) | Disabled (before that: Fawry, no page to open) | **Paymob**, with a page to open like card |
| Fawry code (`FAWRY`) | Disabled | Still disabled |
| After paying | No way to know which appointment to check | The response now has **`appointmentId`** to poll |
| Page after paying | Paymob's own result page | MedSuper page at **`/v1/payments/paymob/return`** that the app detects |

> **2026-12-23 (File 12 Part 58):** the server can use **Kashier** instead of Paymob. The API is the same and the app needs no change: `redirectUrl` then opens Kashier's page, which ends on the same `/v1/payments/paymob/return`. For a mobile wallet, the patient enters the wallet number again on Kashier's page. Don't allow-list Paymob's domain in the WebView, and never edit or log `redirectUrl`.

Card and wallet now work the same way: open `redirectUrl`, wait for the return page, then poll the appointment.

**Unchanged:**
- The in-app MedSuper wallet is retired (2026-12-23): new app builds have no wallet, no top-up and no `INTERNAL_WALLET` payment.
- The patient pays the **service fee** only, which is `amount` in the response.

## 1. Start the payment

`POST /v1/appointments/{holdId}/payments` (PATIENT, `Authorization: Bearer <accessToken>`).

**Card**
```json
{
  "method": "CARD",
  "customer": { "phone": "+201012345678" },
  "billingData": { "firstName": "Sara", "lastName": "Ahmed", "email": "sara@example.com" }
}
```

**Mobile wallet** (Vodafone Cash, Etisalat Cash, Orange Cash)
```json
{
  "method": "MOBILE_WALLET",
  "customer": { "phone": "+201012345678" },
  "walletMobileNumber": "01012345678"
}
```

| Field | `CARD` | `MOBILE_WALLET` | Notes |
|---|---|---|---|
| `method` | required | required | `CARD` or `MOBILE_WALLET`. `FAWRY` returns `400`. |
| `customer.phone` | required | required | Patient's phone |
| `billingData` | **required** | optional | `firstName`, `lastName`, `email` |
| `walletMobileNumber` | — | **required** | The number the wallet is registered on: `01XXXXXXXXX` or `+201XXXXXXXXX`. Paymob detects which wallet it is. **Never ask for the wallet PIN/OTP in the app**; the patient enters it on Paymob's page. |
| `walletProvider` | — | optional, ignored | Old field. Safe to stop sending. |
| `paymentAmount` | not allowed | not allowed | Returns `400`. Partial payment is disabled. |

**Response** `200`
```json
{
  "success": true,
  "data": {
    "paymentIntentId": "uuid",
    "appointmentId": "uuid",
    "method": "MOBILE_WALLET",
    "redirectUrl": "https://accept.paymob.com/...",
    "expiresAt": "2026-12-07T10:15:00.000Z",
    "amount": "12.00",
    "currency": "EGP"
  }
}
```
- **`appointmentId` (new):** use it to check the result (step 3).
- **`amount`:** what will actually be charged. Show this value.
- **`expiresAt`:** the deadline to finish paying. Card has 5 minutes, wallet has 10. After that the hold is released and the patient has to book again.
- **`Idempotency-Key` header:** optional but recommended. Resending the same key returns the same response, so a double tap doesn't create two payments. **For a real retry after a failure, use a new key.**

## 2. Open Paymob's page

1. Open `redirectUrl` in an **in-app WebView**, not an external browser, so the app can watch which URL the page goes to.
   - **Card:** the card form.
   - **Wallet:** a Paymob page where the patient confirms with their wallet (PIN/OTP).
2. Watch every navigation. When the URL starts with:
   ```
   {API_BASE_URL}/v1/payments/paymob/return
   ```
   for example `https://medsuper-api-69168697113.europe-west1.run.app/v1/payments/paymob/return?success=true&...`, close the WebView yourself and go to step 3.
3. The query string has `success=true|false`. **Use it only to pick the message on screen, never to confirm the booking.** Anyone can edit a URL.
   - `success=false`: show "the payment didn't go through" with a "try again" button (step 4).
   - Anything else: show "confirming your payment…" and poll (step 3).
4. If the patient closes the WebView themselves (back button), also go to step 3. The payment may have succeeded before they closed it.

## 3. Check the result

`GET /v1/appointments/{appointmentId}`

| Response | Meaning | What the app does |
|---|---|---|
| `404` | Payment not confirmed yet | Keep polling |
| `200` with `"status": "CONFIRMED"` | **Paid and booked** | Booking success screen |

- **Polling:** every 2–3 seconds, for up to about 60 seconds. Confirmation usually arrives within seconds of paying.
- **No answer after 60 seconds:** show "your payment is being confirmed; we'll notify you". A background check with Paymob confirms late payments automatically.
- **Push notifications** (`AppointmentConfirmed`, `PaymentCaptured`, `PaymentFailed`) can update the screen sooner, but polling is the source of truth.
- **If the payment arrives after `expiresAt`:** the hold was already released, so no appointment is created. The amount is **refunded automatically to the same card or mobile wallet** (File 12 Part 59). The patient gets a `PaymentAutoRefunded` push when the refund starts and `RefundIssued` when it is done, and sees it in `GET /v1/payments/mine`.

## 4. Retry

Before `expiresAt`, call the same `POST /v1/appointments/{holdId}/payments` again on the same hold, with a new `Idempotency-Key` and **the same `method`**. You get a new `redirectUrl`, and the `appointmentId` stays the same. To change the method (card ↔ wallet), start a new hold: a retry keeps the first attempt's method on record.

## 5. Errors

Messages come back in Arabic in `error.message`. Show them as-is.

| HTTP | `error.code` | When | Suggested UX |
|---|---|---|---|
| 400 | `VALIDATION_ERROR` | Missing or invalid field, e.g. a wallet number that isn't Egyptian, or `paymentAmount` sent | Show the field error |
| 400 | `PAYMENT_BILLING_DATA_REQUIRED` | `CARD` without `billingData` | Programming error, always send it for card |
| 404 | `RESOURCE_NOT_FOUND` | Hold not found or belongs to another patient | Start a new booking |
| 410 | `HOLD_EXPIRED` | Hold expired or already used | Start a new booking |
| 422 | `PAYMENT_INTENT_NOT_RETRYABLE` | Retry on a payment that already finished | Poll the appointment instead |
| 502 | `GATEWAY_UNAVAILABLE` | Paymob didn't respond, or rejected the wallet number | "Payment couldn't be started. Check the number or try another method." Retrying is allowed. |
| 500 | `PAYMENT_GATEWAY_NOT_CONFIGURED` | Paymob isn't set up on this server | Generic error, report it to the backend |

## 6. Testing

- **Paymob test mode:** use Paymob's published test cards and wallet numbers (Paymob dashboard → Documentation).
- **Transactions:** each one appears in the Paymob dashboard under **Transactions** as `Card` or `Wallet`.
- **Wallet number:** if Paymob rejects one in test, that's a test-mode limitation. Use Paymob's test wallet number.

## Payments list and refunds (2026-12-23)

`GET /v1/payments/mine?cursor&limit` (PATIENT) returns the service fees the patient paid, newest first:

```json
{
  "payments": [
    {
      "id": "…",
      "amount": "25.00",
      "currency": "EGP",
      "method": "CARD",
      "status": "REFUND_PENDING",
      "paidAt": "2026-12-20T10:00:00.000Z",
      "appointmentId": null,
      "doctorName": null,
      "appointmentStartAt": null,
      "refund": {
        "amount": "25.00",
        "reason": "HOLD_EXPIRED_BEFORE_PAYMENT_CONFIRMED",
        "destination": "ORIGINAL_METHOD",
        "requestedAt": "2026-12-20T10:00:00.000Z",
        "completedAt": null
      }
    }
  ],
  "nextCursor": null
}
```

- `status`: `PAID`, `REFUND_PENDING` or `REFUNDED`.
- `refund.reason`: `HOLD_EXPIRED_BEFORE_PAYMENT_CONFIRMED`, `DOCTOR_CANCELLED`, or `APPOINTMENT_CANCELLED` on older rows.
- `refund.destination`: `ORIGINAL_METHOD`, `APP_BALANCE` (older refunds) or `null` (not recorded).
- When a doctor cancels, `POST /v1/appointments/{id}/cancel` returns the fee in `refundAmount`. When the patient cancels it returns `0`.
