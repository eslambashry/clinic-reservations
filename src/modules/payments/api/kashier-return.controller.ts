import { Controller, Get, Query, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Response } from 'express';
import { Public } from '../../../shared/core/auth/public.decorator';

/**
 * File 12 Part 58: Kashier's `merchantRedirect` —
 * `GET /v1/payments/kashier/return?paymentStatus=SUCCESS&…`.
 *
 * Forwards to the existing Paymob return page instead of serving its own:
 * app builds released before Kashier close their WebView only on
 * `/v1/payments/paymob/return`, so they keep working without an update. Only a
 * yes/no hint is carried over; the rest of Kashier's query (masked card, order
 * ids) is dropped. The redirect is a relative path, so it cannot leave this host.
 *
 * Like that page, this is NOT a payment confirmation and must never become one:
 * only the signed webhook or reconciliation confirms a payment.
 */
@ApiExcludeController()
@Public()
@Controller('payments/kashier')
export class KashierReturnController {
  @Get('return')
  forward(@Query('paymentStatus') paymentStatus: unknown, @Res() res: Response): void {
    res
      .set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
      .redirect(302, `/v1/payments/paymob/return?success=${paymentStatus === 'SUCCESS'}`);
  }
}
