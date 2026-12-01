import { Inject, Injectable } from '@nestjs/common';
import * as argon2 from '@node-rs/argon2';
import { Prisma, RoleContextType, UserStatus } from '@prisma/client';
import { ConflictError, NotFoundError } from '../../../shared/core/errors/domain-errors';
import { generateStaffPassword } from '../domain/staff-password.util';
import { canOwnerManageIdentity } from '../domain/staff-identity.rules';
import { RoleMembershipRepository } from '../infrastructure/role-membership.repository';
import { UserRepository } from '../infrastructure/user.repository';
import { StaffMember } from './list-staff-by-context.use-case';

export interface UpdatedStaffMember extends StaffMember {
  generatedPassword?: string;
}

export interface UpdateStaffMembershipInput {
  roleMembershipId: string;
  roleCode: string;
  contextType: RoleContextType;
  contextId: string;
  displayName?: string;
  status?: UserStatus;
  password?: string;
  resetPassword?: boolean;
  title?: string;
  subtitle?: string;
}

/**
 * Ownership-scoped staff update (display name / ACTIVE-SUSPENDED status).
 * `contextId` is part of the lookup itself (`findByIdForContext`), so an
 * owner supplying another owner's `roleMembershipId` gets `NotFoundError`
 * (404) — never a 403 that would confirm the id exists at all (IDOR
 * prevention, same convention as the public doctor-detail 404-for-PENDING
 * behavior).
 */
@Injectable()
export class UpdateStaffMembershipUseCase {
  constructor(
    @Inject(UserRepository) private readonly users: UserRepository,
    @Inject(RoleMembershipRepository) private readonly roleMemberships: RoleMembershipRepository,
  ) {}

  async execute(tx: Prisma.TransactionClient, input: UpdateStaffMembershipInput): Promise<UpdatedStaffMember> {
    const membership = await this.roleMemberships.findByIdForContext(tx, {
      id: input.roleMembershipId,
      roleCode: input.roleCode,
      contextType: input.contextType,
      contextId: input.contextId,
    });
    if (!membership) {
      throw new NotFoundError('Assistant', input.roleMembershipId);
    }

    let user = membership.user;
    await this.users.lockForAuthMutation(tx, user.id);
    const history = await this.roleMemberships.findAllByUser(tx, user.id);
    if (!canOwnerManageIdentity(history, { role_code: input.roleCode, context_type: input.contextType, context_id: input.contextId })) {
      throw new ConflictError('STAFF_IDENTITY_CONFLICT', 'يجب استخدام حساب موظف مستقل عن الحسابات الشخصية والجهات الأخرى.');
    }
    // Recheck ownership after waiting on the identity lock (a revoke may have
    // committed while the original lookup was in flight).
    if (!(await this.roleMemberships.findByIdForContext(tx, { id: input.roleMembershipId, roleCode: input.roleCode, contextType: input.contextType, contextId: input.contextId }))) {
      throw new NotFoundError('Assistant', input.roleMembershipId);
    }
    if (input.displayName !== undefined) {
      user = await this.users.updateProfile(tx, user.id, { firstName: input.displayName });
    }
    if (input.status !== undefined) {
      user = await this.users.setStatus(tx, user.id, input.status);
    }

    const replacement = input.resetPassword ? generateStaffPassword() : input.password;
    if (replacement !== undefined) {
      const passwordHash = await argon2.hash(replacement);
      user = await this.users.setPassword(tx, user.id, passwordHash);
      if (input.resetPassword || input.contextType === RoleContextType.LAB_STAFF) {
        await this.users.invalidatePasswordSessions(tx, user.id);
      }
    }

    if (input.title !== undefined || input.subtitle !== undefined) {
      await this.roleMemberships.setTitleSubtitle(tx, membership.id, {
        title: input.title ?? membership.title ?? undefined,
        subtitle: input.subtitle ?? membership.subtitle ?? undefined,
      });
    }

    return {
      roleMembershipId: membership.id,
      userId: user.id,
      phone: user.phone,
      displayName: user.first_name,
      title: input.title ?? membership.title,
      subtitle: input.subtitle ?? membership.subtitle,
      clinicBranchIds: [],
      status: user.status,
      createdAt: membership.created_at,
      generatedPassword: replacement,
    };
  }
}
