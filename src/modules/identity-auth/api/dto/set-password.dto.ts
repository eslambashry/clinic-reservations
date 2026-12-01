import { IsStrongPassword } from '../../../../shared/core/validation/is-strong-password.decorator';

import { IsOptional, IsString, MaxLength } from 'class-validator';

export class SetPasswordDto {
  @IsOptional()
  @IsString()
  @MaxLength(72)
  current_password?: string;

  @IsStrongPassword()
  password: string;
}
