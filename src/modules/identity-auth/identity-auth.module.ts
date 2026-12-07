import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../shared/config/configuration';
import { AuthCoreModule } from '../../shared/core/auth/auth-core.module';
import { IdentityAuthController } from './api/identity-auth.controller';
import { AcceptLegalUseCase } from './application/accept-legal.use-case';
import { ConfirmAccountDeletionUseCase } from './application/confirm-account-deletion.use-case';
import { RequestAccountDeletionOtpUseCase } from './application/request-account-deletion-otp.use-case';
import { DeleteAccountUseCase } from './application/delete-account.use-case';
import { LegalController } from './api/legal.controller';
import { ForgotPasswordUseCase } from './application/forgot-password.use-case';
import { GetActiveRoleMembershipUseCase } from './application/get-active-role-membership.use-case';
import { GrantRoleMembershipUseCase } from './application/grant-role-membership.use-case';
import { GetCurrentUserUseCase } from './application/get-current-user.use-case';
import { GetUserContactInfoUseCase } from './application/get-user-contact-info.use-case';
import { GetUserSummaryUseCase } from './application/get-user-summary.use-case';
import { LoginWithPasswordUseCase } from './application/login-with-password.use-case';
import { LogoutUseCase } from './application/logout.use-case';
import { ListActiveAdminUserIdsUseCase } from './application/list-active-admin-user-ids.use-case';
import { ListStaffByContextUseCase } from './application/list-staff-by-context.use-case';
import { ListUserDeviceTokensUseCase } from './application/list-user-device-tokens.use-case';
import { OTP_PROVIDER } from './application/ports/otp-provider.port';
import { ProvisionStaffUserUseCase } from './application/provision-staff-user.use-case';
import { PruneDeviceTokensUseCase } from './application/prune-device-tokens.use-case';
import { RefreshTokenUseCase } from './application/refresh-token.use-case';
import { RegisterDeviceUseCase } from './application/register-device.use-case';
import { UnregisterDeviceUseCase } from './application/unregister-device.use-case';
import { RequestOtpUseCase } from './application/request-otp.use-case';
import { ResetPasswordUseCase } from './application/reset-password.use-case';
import { RevokeStaffMembershipUseCase } from './application/revoke-staff-membership.use-case';
import { SetPasswordUseCase } from './application/set-password.use-case';
import { SwitchContextUseCase } from './application/switch-context.use-case';
import { UpdateCurrentUserUseCase } from './application/update-current-user.use-case';
import { UpdateStaffMembershipUseCase } from './application/update-staff-membership.use-case';
import { UpdateUserProfileUseCase } from './application/update-user-profile.use-case';
import { VerifyOtpUseCase } from './application/verify-otp.use-case';
import { VerifyResetCodeUseCase } from './application/verify-reset-code.use-case';
import { BeOnOtpSender } from './infrastructure/beon-otp-sender';
import { DeviceRepository } from './infrastructure/device.repository';
import { AuthlieOtpProvider } from './infrastructure/authlie-otp-provider';
import { LoggingOtpProvider } from './infrastructure/logging-otp-provider';
import { OtpRequestRepository } from './infrastructure/otp-request.repository';
import { PermissionRepository } from './infrastructure/permission.repository';
import { PhoneRateLimiterService } from './infrastructure/phone-rate-limiter.service';
import { RefreshTokenRepository } from './infrastructure/refresh-token.repository';
import { RoleMembershipRepository } from './infrastructure/role-membership.repository';
import { TokenService } from './infrastructure/token.service';
import { UserRepository } from './infrastructure/user.repository';

/**
 * File 11 Part 03: owns `users`, `role_memberships`, `otp_requests`,
 * `refresh_tokens`, `devices` — no other module reaches into these tables
 * directly (File 12 Part 05); they call through use-cases exported below.
 * `UpdateUserProfileUseCase` is the first cross-module case this needed —
 * Provider Directory's self-registration flow enriching the caller's own
 * `User` row (ADR-005 Part 34.2) — and takes `tx` explicitly so it commits
 * atomically with the caller's own transaction, mirroring how `payments`
 * consumes Provider Directory's `GetAffiliationBillingInfoUseCase`.
 * File 12 Part 39 adds `GetActiveRoleMembershipUseCase` — a generic,
 * `contextType`-parameterized lookup `pharmacy-fulfillment` uses to resolve
 * which branch a `PHARMACY_STAFF` caller belongs to. 2026-08-29 adds
 * `GetUserSummaryUseCase` — a plain, tx-scoped `id -> {firstName, lastName,
 * phoneMasked}` lookup, the same shape need `pharmacy-fulfillment`'s
 * order-detail response now has for its patient/doctor projections.
 * 2026-09-03 adds `GrantRoleMembershipUseCase` — same tx-scoped pattern,
 * called by `provider-directory`'s `VerifyDoctorUseCase` so Admin
 * verification actually grants a real DOCTOR role_membership, not just a
 * `Doctor.status` flip (self-registration alone never grants one).
 * Also adds the generic owner-scoped staff-provisioning trio —
 * `ProvisionStaffUserUseCase` (create/reactivate), `ListStaffByContextUseCase`
 * (read), `UpdateStaffMembershipUseCase`/`RevokeStaffMembershipUseCase`
 * (ownership-scoped mutate) — first used by `provider-directory`'s clinic
 * assistant endpoints (`role_code='CLINIC_STAFF'`, `contextId=doctor.id`),
 * but intentionally not doctor-specific, same reusability reasoning as
 * `GetActiveRoleMembershipUseCase`. `laboratory`/`pharmacy-fulfillment` reuse
 * the same `ListStaffByContextUseCase` (role `LAB_STAFF`/`PHARMACY_STAFF`,
 * `contextId=branchId`) to resolve dashboard-notification recipients for a
 * new order. `ListActiveAdminUserIdsUseCase` is the `ADMIN` equivalent for
 * `provider-directory`'s self-registration notification — `ADMIN` has no
 * `context_id` to scope by, so it can't reuse `ListStaffByContextUseCase`.
 */
@Module({
  imports: [AuthCoreModule],
  controllers: [IdentityAuthController, LegalController],
  providers: [
    AcceptLegalUseCase,
    DeleteAccountUseCase,
    RequestAccountDeletionOtpUseCase,
    ConfirmAccountDeletionUseCase,
    RequestOtpUseCase,
    VerifyOtpUseCase,
    RefreshTokenUseCase,
    LogoutUseCase,
    GetCurrentUserUseCase,
    SetPasswordUseCase,
    LoginWithPasswordUseCase,
    ForgotPasswordUseCase,
    ResetPasswordUseCase,
    VerifyResetCodeUseCase,
    UpdateUserProfileUseCase,
    UpdateCurrentUserUseCase,
    SwitchContextUseCase,
    GetActiveRoleMembershipUseCase,
    GetUserSummaryUseCase,
    GrantRoleMembershipUseCase,
    ProvisionStaffUserUseCase,
    ListStaffByContextUseCase,
    ListActiveAdminUserIdsUseCase,
    UpdateStaffMembershipUseCase,
    RevokeStaffMembershipUseCase,
    RegisterDeviceUseCase,
    UnregisterDeviceUseCase,
    ListUserDeviceTokensUseCase,
    PruneDeviceTokensUseCase,
    GetUserContactInfoUseCase,
    UserRepository,
    OtpRequestRepository,
    RoleMembershipRepository,
    RefreshTokenRepository,
    PermissionRepository,
    DeviceRepository,
    TokenService,
    PhoneRateLimiterService,
<<<<<<< HEAD
    // File 12 Part 56: `OTP_PROVIDER` picks the provider; production boot
    // already refuses anything but `authlie` (`env.validation.ts`).
    {
      provide: OTP_PROVIDER,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        config.get<AppConfig['otp']>('otp')?.provider === 'authlie' ? new AuthlieOtpProvider(config) : new LoggingOtpProvider(),
=======
    BeOnOtpSender,
    // File 12 Part 54: only a configured SMS sender is allowed in production.
    {
      provide: OTP_SENDER,
      inject: [ConfigService, SmsMisrClient, BeOnOtpSender],
      useFactory: (config: ConfigService, smsMisr: SmsMisrClient, beOn: BeOnOtpSender) => {
        const provider = config.get<AppConfig['sms']>('sms')?.provider;
        if (provider === 'beon') return beOn;
        if (provider === 'smsmisr') return new SmsMisrOtpSender(smsMisr);
        return new LoggingOtpSender();
      },
>>>>>>> 7637126fa96caea61b67696e1b7c25dd064f10ad
    },
  ],
  exports: [
    UpdateUserProfileUseCase,
    GetActiveRoleMembershipUseCase,
    GetUserSummaryUseCase,
    GrantRoleMembershipUseCase,
    ProvisionStaffUserUseCase,
    ListStaffByContextUseCase,
    ListActiveAdminUserIdsUseCase,
    UpdateStaffMembershipUseCase,
    RevokeStaffMembershipUseCase,
    ListUserDeviceTokensUseCase,
    PruneDeviceTokensUseCase,
    GetUserContactInfoUseCase,
    UserRepository,
    RoleMembershipRepository,
  ],
})
export class IdentityAuthModule {}
