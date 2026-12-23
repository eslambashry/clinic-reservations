import { Controller, Get, Inject, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RoleContextType } from '@prisma/client';
import { CurrentUser } from '../../../shared/core/auth/current-user.decorator';
import { AccessTokenPayload } from '../../../shared/core/auth/jwt-payload.interface';
import { Roles } from '../../../shared/core/auth/roles.decorator';
import { ListMyPaymentsResult, ListMyPaymentsUseCase } from '../application/list-my-payments.use-case';
import { ListMyPaymentsQueryDto } from './dto/list-my-payments-query.dto';

/** The patient's own service-fee payments and refunds (File 12 Part 59). Read-only; always scoped to the caller. */
@ApiTags('payments')
@ApiBearerAuth()
@Roles(RoleContextType.PATIENT)
@Controller('payments')
export class MyPaymentsController {
  constructor(@Inject(ListMyPaymentsUseCase) private readonly listMyPayments: ListMyPaymentsUseCase) {}

  @Get('mine')
  @ApiOperation({ summary: 'My service-fee payments and their refunds, newest first' })
  list(@Query() query: ListMyPaymentsQueryDto, @CurrentUser() user: AccessTokenPayload): Promise<ListMyPaymentsResult> {
    return this.listMyPayments.execute({ userId: user.sub, cursor: query.cursor, limit: query.limit ?? 20 });
  }
}
