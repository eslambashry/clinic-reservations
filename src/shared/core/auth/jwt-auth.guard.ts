import { CanActivate, ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { PrismaService } from '../../kernel/prisma/prisma.service';
import { UnauthenticatedError } from '../errors/domain-errors';
import { AccessTokenPayload } from './jwt-payload.interface';
import { IS_OPTIONAL_AUTH_KEY } from './optional-auth.decorator';
import { IS_PUBLIC_KEY } from './public.decorator';

/**
 * Applied globally (File 11 Part 23: fail-closed by default). Verifies the
 * `Authorization: Bearer <jwt>` header and attaches the decoded claims to
 * `request.user` for `RbacGuard`/`@CurrentUser()` to read. Endpoints marked
 * `@Public()` (OTP request/verify, login, health check) skip verification
 * entirely. Endpoints marked `@OptionalAuth()` (File 12 Part 32.9) verify a
 * token if one is present but never throw if it's missing/invalid.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  // Explicit `@Inject` on both — see the identical note on
  // `CorrelationIdMiddleware` (`tsx`-only metadata-reflection quirk; here it
  // was `Reflector`, a framework class, that resolved `undefined`).
  constructor(
    @Inject(JwtService) private readonly jwt: JwtService,
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const isOptional = this.reflector.getAllAndOverride<boolean>(IS_OPTIONAL_AUTH_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    const request = context.switchToHttp().getRequest<Request & { user?: AccessTokenPayload }>();
    const token = this.extractToken(request);

    if (!token) {
      if (isOptional) {
        return true;
      }
      throw new UnauthenticatedError();
    }

    let payload: AccessTokenPayload;
    try {
      payload = await this.jwt.verifyAsync<AccessTokenPayload>(token);
    } catch (error) {
      if (isOptional) {
        return true;
      }
      if (error instanceof Error && error.name === 'TokenExpiredError') {
        throw new UnauthenticatedError('TOKEN_EXPIRED', 'انتهت صلاحية جلستك. سجّل الدخول مرة أخرى للمتابعة.');
      }
      throw new UnauthenticatedError('UNAUTHENTICATED', 'جلستك غير صالحة. سجّل الدخول مرة أخرى.');
    }

    // Deletion revokes refresh tokens, but a signed access token keeps its
    // original expiry. Verify the account still exists and is not deleted
    // before attaching its claims; this applies to tokens issued pre-delete.
    // Leave infrastructure errors outside JWT error mapping so an outage does
    // not look like invalid credentials or force healthy sessions to log out.
    const account = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: { deleted_at: true },
    });
    if (!account || account.deleted_at) {
      if (isOptional) return true;
      throw new UnauthenticatedError();
    }
    request.user = payload;
    return true;
  }

  private extractToken(request: Request): string | undefined {
    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ')) {
      return undefined;
    }
    return header.slice('Bearer '.length);
  }
}
