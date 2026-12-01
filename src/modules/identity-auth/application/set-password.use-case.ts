import { Inject, Injectable } from '@nestjs/common';
import * as argon2 from '@node-rs/argon2';
import { DomainError, UnauthenticatedError } from '../../../shared/core/errors/domain-errors';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { RefreshTokenRepository } from '../infrastructure/refresh-token.repository';
import { UserRepository } from '../infrastructure/user.repository';

export interface SetPasswordInput {
  userId: string;
  password: string;
  staffSession?: { id?: string; currentPassword?: string };
}

export type SetPasswordResult = void;

@Injectable()
export class SetPasswordUseCase {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(UserRepository) private readonly users: UserRepository,
    @Inject(RefreshTokenRepository) private readonly refreshTokens: RefreshTokenRepository,
  ) {}

  async execute(input: SetPasswordInput): Promise<SetPasswordResult> {
    if (!input.staffSession) {
      const passwordHash = await argon2.hash(input.password);
      await this.prisma.$transaction(async (tx) => {
        await this.users.setPassword(tx, input.userId, passwordHash);
      });
      return;
    }

    const { id: sessionId, currentPassword } = input.staffSession;
    if (!currentPassword) {
      throw new DomainError(422, 'CURRENT_PASSWORD_REQUIRED', 'أدخل كلمة المرور الحالية.');
    }
    await this.prisma.$transaction(async (tx) => {
      await this.users.lockForAuthMutation(tx, input.userId);
      if (!sessionId || !(await this.refreshTokens.lockLiveSession(tx, input.userId, sessionId))) {
        throw new UnauthenticatedError();
      }
      const user = await this.users.findById(tx, input.userId);
      if (user?.status !== 'ACTIVE' || user.deleted_at) {
        throw new UnauthenticatedError();
      }
      if (!user.password_hash || !(await argon2.verify(user.password_hash, currentPassword))) {
        throw new DomainError(401, 'WRONG_PASSWORD', 'كلمة المرور الحالية غير صحيحة.');
      }

      const passwordHash = await argon2.hash(input.password);
      await this.users.setPassword(tx, input.userId, passwordHash);
      await this.users.invalidatePasswordSessions(tx, input.userId, sessionId);
    });
  }
}
