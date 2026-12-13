import { Body, Controller, Delete, Get, Header, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { RoleContextType } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsInt, IsOptional, IsString, IsUUID, Length, Max, Min } from 'class-validator';
import { CurrentUser } from '../../../shared/core/auth/current-user.decorator';
import { AccessTokenPayload } from '../../../shared/core/auth/jwt-payload.interface';
import { Roles } from '../../../shared/core/auth/roles.decorator';
import { DoctorPatientMedicalHistoryService } from '../application/doctor-patient-medical-history.service';

const NO_CACHE = 'private, no-store';
class MedicalHistoryPageQuery {
  @IsOptional()
  @IsUUID('4')
  cursor?: string;
}

class MedicalHistoryWriteDto {
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString()
  @Length(1, 120)
  title: string;

  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString()
  @Length(1, 4000)
  notes: string;
}

class MedicalHistoryUpdateDto extends MedicalHistoryWriteDto {
  @IsInt()
  @Min(1)
  @Max(2147483646)
  version: number;
}

class MedicalHistoryDeleteQuery {
  @Transform(({ value }) => typeof value === 'string' && /^[1-9]\d{0,9}$/.test(value) ? Number(value) : value)
  @IsInt()
  @Min(1)
  @Max(2147483646)
  version: number;
}

@ApiTags('doctor-medical-history')
@ApiBearerAuth()
@Roles(RoleContextType.DOCTOR)
@Controller('doctors/me/patients/:patientId/medical-history')
export class DoctorPatientMedicalHistoryController {
  constructor(
    @Inject(DoctorPatientMedicalHistoryService) private readonly history: DoctorPatientMedicalHistoryService,
  ) {}

  @Get()
  @Header('Cache-Control', NO_CACHE)
  list(@Param('patientId', ParseUUIDPipe) patientId: string, @Query() query: MedicalHistoryPageQuery, @CurrentUser() actor: AccessTokenPayload) {
    return this.history.list(actor, patientId, query.cursor);
  }

  @Post()
  @Header('Cache-Control', NO_CACHE)
  add(@Param('patientId', ParseUUIDPipe) patientId: string, @Body() dto: MedicalHistoryWriteDto, @CurrentUser() actor: AccessTokenPayload) {
    return this.history.create(actor, patientId, { title: dto.title, notes: dto.notes });
  }

  @Patch(':id')
  @Header('Cache-Control', NO_CACHE)
  update(
    @Param('patientId', ParseUUIDPipe) patientId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MedicalHistoryUpdateDto,
    @CurrentUser() actor: AccessTokenPayload,
  ) {
    return this.history.update(actor, patientId, id, dto.version, { title: dto.title, notes: dto.notes });
  }

  @Delete(':id')
  @HttpCode(204)
  @Header('Cache-Control', NO_CACHE)
  remove(
    @Param('patientId', ParseUUIDPipe) patientId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: MedicalHistoryDeleteQuery,
    @CurrentUser() actor: AccessTokenPayload,
  ) {
    return this.history.remove(actor, patientId, id, query.version);
  }
}
