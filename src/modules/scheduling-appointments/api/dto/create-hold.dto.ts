import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsDefined, IsObject, IsOptional, IsString, IsUUID, Length, Matches, ValidateNested } from 'class-validator';
import { NormalizeText, ResidenceDto } from '../../../../shared/core/residence/residence.dto';

const EGYPT_E164_PATTERN = /^\+201[0125]\d{8}$/;

/** The person the visit is for, when the account holder books for someone else (File 12 Part 61). */
export class BookedForDto {
  @ApiProperty({ example: 'فاطمة أحمد' })
  @NormalizeText()
  @IsString()
  @Length(2, 100)
  fullName: string;

  @ApiProperty({ example: '+201001234567', description: "Contact number for the visit; the booker's own number is accepted" })
  @Matches(EGYPT_E164_PATTERN, { message: 'phone must be a valid Egyptian mobile number, e.g. +201001234567' })
  phone: string;

  @ApiProperty({ type: ResidenceDto })
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => ResidenceDto)
  residence: ResidenceDto;
}

/** File 10 §2.3: `patientId` is always the account holder and must equal the caller — validated in the use-case (403 otherwise), not here. */
export class CreateHoldDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  doctorClinicAffiliationId: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  slotId: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  patientId: string;

  @ApiPropertyOptional({ type: BookedForDto, description: 'Omit when the account holder is the patient' })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => BookedForDto)
  bookedFor?: BookedForDto;
}
