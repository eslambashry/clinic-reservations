import { Controller, Get, Query, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Response } from 'express';
import { Public } from '../../../shared/core/auth/public.decorator';

/** Two fixed pages: nothing from the query string is ever echoed (no XSS surface). */
const renderPage = (heading: string, message: string): string => `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>صحتين بلس: الدفع</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         font-family: system-ui, -apple-system, "Segoe UI", Tahoma, sans-serif; background: #f5f7fa; color: #1f2937; }
  main { max-width: 360px; margin: 16px; padding: 32px 24px; background: #fff; border-radius: 16px;
         box-shadow: 0 4px 24px rgba(0, 0, 0, .06); text-align: center; }
  h1 { font-size: 20px; margin: 0 0 12px; }
  p { font-size: 15px; line-height: 1.7; margin: 0; color: #4b5563; }
</style>
</head>
<body>
<main>
  <h1>${heading}</h1>
  <p>${message}</p>
</main>
</body>
</html>`;

const CONFIRMING_PAGE = renderPage('جارٍ تأكيد الدفع', 'ارجع إلى تطبيق صحتين بلس لمعرفة حالة الحجز.');
const NOT_COMPLETED_PAGE = renderPage('لم تكتمل عملية الدفع', 'ارجع إلى تطبيق صحتين بلس لمعرفة حالة الحجز أو إعادة المحاولة.');

/**
 * File 12 Part 57: Paymob's "Transaction response callback" — where the
 * patient's browser (the app's WebView) lands after paying on Paymob's
 * hosted card/wallet page: `GET /v1/payments/paymob/return?success=…&id=…`.
 *
 * This is NOT a payment confirmation and must never become one: anyone can
 * type `success=true` into a URL. The appointment is confirmed only by the
 * HMAC-verified server-to-server webhook (`POST /v1/webhooks/payments/paymob`)
 * or the reconciliation job. The app detects this URL in its WebView, closes
 * it, and reads the real state from `GET /v1/appointments/{holdId}/payments`.
 * `success=false` only picks the page's wording.
 *
 * Writes the HTML with `@Res()` so `ResponseInterceptor` doesn't wrap it in
 * the JSON success envelope.
 */
@ApiExcludeController()
@Public()
@Controller('payments/paymob')
export class PaymobReturnController {
  @Get('return')
  returnPage(@Query('success') success: unknown, @Res() res: Response): void {
    res
      .status(200)
      .type('html')
      .set({
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
        'Referrer-Policy': 'no-referrer',
        'X-Robots-Tag': 'noindex',
      })
      .send(success === 'false' ? NOT_COMPLETED_PAGE : CONFIRMING_PAGE);
  }
}
