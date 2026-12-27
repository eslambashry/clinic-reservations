import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, Length, MaxLength } from 'class-validator';
import { EGYPT_GOVERNORATE_CODES } from './egypt-governorates';

/** Trims and collapses whitespace, so a blank or newline-padded value fails its length check instead of being stored. */
export function NormalizeText(): PropertyDecorator {
  return Transform(({ value }) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : value));
}

export class ResidenceDto {
  @ApiProperty({ example: 'DAK', enum: EGYPT_GOVERNORATE_CODES })
  @IsIn(EGYPT_GOVERNORATE_CODES)
  governorate: string;

  @ApiProperty({ example: 'ميت غمر', description: 'City or markaz, as the patient writes it' })
  @NormalizeText()
  @IsString()
  @Length(2, 80)
  city: string;

  @ApiPropertyOptional({ example: 'قرية دنديط', description: 'Village, neighbourhood or area' })
  @IsOptional()
  @NormalizeText()
  @IsString()
  @MaxLength(120)
  area?: string;
}
