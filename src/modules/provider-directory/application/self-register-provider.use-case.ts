import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../../audit/application/audit.service';
import { GrantRoleMembershipUseCase } from '../../identity-auth/application/grant-role-membership.use-case';
import { ListActiveAdminUserIdsUseCase } from '../../identity-auth/application/list-active-admin-user-ids.use-case';
import { RoleContextType } from '@prisma/client';
import { UpdateUserProfileUseCase } from '../../identity-auth/application/update-user-profile.use-case';
import { AccessTokenPayload } from '../../../shared/core/auth/jwt-payload.interface';
import { MEDIA_CONSTANTS, PROVIDER_REGISTRATION_CONSTANTS } from '../../../shared/config/constants';
import { BusinessRuleError, DomainError, NotFoundError } from '../../../shared/core/errors/domain-errors';
import { OutboxService } from '../../../shared/core/outbox/outbox.service';
import { assertValidMediaFiles } from '../../../shared/kernel/storage/media-file-validator';
import { MEDIA_STORAGE, MediaStoragePort } from '../../../shared/kernel/storage/media-storage.port';
import { parseDataUri } from '../../../shared/kernel/storage/data-uri.util';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { isValidScheduleWindow } from '../../scheduling-appointments/domain/slot-generation.rules';
import { ScheduleTemplateRepository } from '../../scheduling-appointments/infrastructure/schedule-template.repository';
import { AddressRepository } from '../infrastructure/address.repository';
import { AffiliationRepository } from '../infrastructure/affiliation.repository';
import { ClinicRepository } from '../infrastructure/clinic.repository';
import { ClinicBranchRepository } from '../infrastructure/clinic-branch.repository';
import { DoctorRepository } from '../infrastructure/doctor.repository';
import { SpecialtyRepository } from '../infrastructure/specialty.repository';
import { SubmitProviderRegistrationDto } from '../api/dto/submit-provider-registration.dto';
import { translateCreateDoctorError } from './create-doctor.use-case';

/** `full_name` arrives as one free-text string; `User` splits it first/last (File 12 Part 32.1). First token is the first name, the rest (if any) is the last name. */
function splitFullName(fullName: string): { firstName: string; lastName?: string } {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  const [firstName, ...rest] = parts;
  return { firstName, lastName: rest.length > 0 ? rest.join(' ') : undefined };
}

/**
 * ADR-005 (`docs/decisions/ADR-005-PROVIDER-SELF-REGISTRATION.md`, FILE_12
 * Part 34): the same `Clinic`/`Address`/`ClinicBranch`/`Doctor`/
 * `DoctorClinicAffiliation` rows an Admin would create via the individual
 * Admin-only endpoints (`ClinicsController`/`DoctorsController`/etc.), all
 * starting in their existing `PENDING` default status — this is an
 * additional *authenticated intake channel*, not a new trust level. Nothing
 * here grants a role membership or bypasses the Admin `verify` step.
 */
export interface SelfRegisterProviderResult {
  doctorId: string;
  clinicId: string;
  clinicBranchId: string;
  affiliationId: string;
  status: string;
  notPersisted: string[];
}

/**
 * ADR-005: fields the frontend already sends that still have no persisted
 * destination — echoed back, never silently dropped. `full_name`/`email`/
 * `degree`/`experience_years`/`bio` used to be here too until Part 34.2
 * added `Doctor.degree`/`bio`/`experience_years` and wired `full_name`/
 * `email` through `UpdateUserProfileUseCase` onto `User`.
 * `documents` stays here — verification-document upload stays Admin-only
 * (Part 32.7). `specialty_label`/`city_label` are display-only duplicates of
 * `specialty`/`city` and were never meant to be persisted. `working_days`
 * moved off this list — it's now persisted as real `ScheduleTemplate` rows
 * tied to the affiliation this registration creates (see `execute()`).
 * `photo_data_uri` moved off this list once `DEC-009` resolved (ImageKit).
 */
export const SELF_REGISTRATION_NOT_PERSISTED_FIELDS = [
  'specialty_label',
  'documents',
  'city_label',
] as const;

@Injectable()
export class SelfRegisterProviderUseCase {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SpecialtyRepository) private readonly specialties: SpecialtyRepository,
    @Inject(ClinicRepository) private readonly clinics: ClinicRepository,
    @Inject(AddressRepository) private readonly addresses: AddressRepository,
    @Inject(ClinicBranchRepository) private readonly branches: ClinicBranchRepository,
    @Inject(DoctorRepository) private readonly doctors: DoctorRepository,
    @Inject(AffiliationRepository) private readonly affiliations: AffiliationRepository,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(UpdateUserProfileUseCase) private readonly updateUserProfile: UpdateUserProfileUseCase,
    @Inject(MEDIA_STORAGE) private readonly mediaStorage: MediaStoragePort,
    @Inject(ScheduleTemplateRepository) private readonly scheduleTemplates: ScheduleTemplateRepository,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(ListActiveAdminUserIdsUseCase) private readonly listActiveAdminUserIds: ListActiveAdminUserIdsUseCase,
    @Inject(GrantRoleMembershipUseCase) private readonly grantRoleMembership: GrantRoleMembershipUseCase,
  ) {}

  async execute(dto: SubmitProviderRegistrationDto, actor: AccessTokenPayload): Promise<SelfRegisterProviderResult> {
    const { clinic_lat: lat, clinic_lng: lng } = dto;
    const hasPin = lat != null || lng != null;
    if (hasPin && (lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)
      || Math.abs(lat) > 90 || Math.abs(lng) > 180)) {
      throw new BusinessRuleError('INVALID_CLINIC_LOCATION', 'أدخل إحداثيات صحيحة لموقع العيادة.');
    }

    // Uploaded ahead of the transaction (same reasoning as `UploadPrescriptionUseCase`) — and before any DB write, so a malformed photo fails the whole submission before anything is created, rather than leaving a half-registered doctor with no photo.
    const photoUrl = await this.uploadPhotoIfPresent(dto.photo_data_uri, actor.sub);

    return this.prisma.$transaction(async (tx) => {
      const specialty = await this.specialties.findByCode(tx, dto.specialty);
      if (!specialty) {
        throw new NotFoundError('Specialty', dto.specialty);
      }

      const clinic = await this.clinics.create(tx, {
        legalName: dto.clinic_name,
        brandName: dto.clinic_name,
      });

      const address = await this.addresses.create(tx, {
        line1: dto.clinic_address,
        city: dto.city,
        regionCode: dto.region_code,
        countryCode: PROVIDER_REGISTRATION_CONSTANTS.DEFAULT_COUNTRY_CODE,
        ...(hasPin && { geoLat: lat, geoLng: lng }),
      });

      const branch = await this.branches.create(tx, {
        clinicId: clinic.id,
        addressId: address.id,
        phone: dto.phone,
        ianaTimezone: PROVIDER_REGISTRATION_CONSTANTS.DEFAULT_IANA_TIMEZONE,
      });

      // Never trust a client-supplied user id — the applicant is always the caller (ADR-005).
      let doctor;
      try {
        doctor = await this.doctors.create(tx, {
          userId: actor.sub,
          specialtyCode: dto.specialty,
          licenseNumber: dto.license_number,
          regionCode: dto.region_code,
          degree: dto.degree,
          bio: dto.bio,
          experienceYears: dto.experience_years,
          photoUrl,
        });
      } catch (error) {
        throw translateCreateDoctorError(error, actor.sub);
      }

      // One role per account: from the moment the application is submitted the
      // applicant is a DOCTOR (doctor row stays PENDING until Admin verify), and
      // is no longer a PATIENT — not even while waiting for approval.
      await this.grantRoleMembership.execute(tx, {
        userId: actor.sub,
        roleCode: 'DOCTOR',
        contextType: RoleContextType.DOCTOR,
      });

      if (dto.full_name !== undefined || dto.email !== undefined) {
        const { firstName, lastName } = dto.full_name !== undefined ? splitFullName(dto.full_name) : { firstName: undefined, lastName: undefined };
        await this.updateUserProfile.execute(tx, {
          userId: actor.sub,
          firstName,
          lastName,
          email: dto.email,
        });
      }

      const affiliation = await this.affiliations.create(tx, {
        doctorId: doctor.id,
        clinicBranchId: branch.id,
        consultFee: dto.consultation_fee.toString(),
        currency: PROVIDER_REGISTRATION_CONSTANTS.DEFAULT_CURRENCY,
      });

      const createdScheduleTemplateIds: string[] = [];
      if (dto.working_days && dto.working_days.length > 0) {
        for (const workingDay of dto.working_days) {
          if (!isValidScheduleWindow(workingDay.startTime, workingDay.endTime)) {
            throw new BusinessRuleError('INVALID_SCHEDULE_WINDOW', 'وقت النهاية يجب أن يكون بعد وقت البداية.', {
              startTime: workingDay.startTime,
              endTime: workingDay.endTime,
            });
          }

          const template = await this.scheduleTemplates.create(tx, {
            doctorClinicAffiliationId: affiliation.id,
            weekday: workingDay.weekday,
            startTime: workingDay.startTime,
            endTime: workingDay.endTime,
            slotDurationMinutes: workingDay.slotDurationMinutes,
            bufferMinutes: workingDay.bufferMinutes,
          });
          createdScheduleTemplateIds.push(template.id);
        }
      }

      await this.audit.record(tx, {
        actorUserId: actor.sub,
        actorRoleMembershipId: actor.roleMembershipId,
        action: 'provider_directory.self_registration.submit',
        resourceType: 'doctor',
        resourceId: doctor.id,
      });

      for (const scheduleTemplateId of createdScheduleTemplateIds) {
        await this.audit.record(tx, {
          actorUserId: actor.sub,
          actorRoleMembershipId: actor.roleMembershipId,
          action: 'provider_directory.self_registration.schedule_template.create',
          resourceType: 'schedule_template',
          resourceId: scheduleTemplateId,
        });
      }

      // One event per ADMIN — same one-event-per-recipient fan-out
      // `ConfirmAppointmentUseCase` uses for assistants, so the dispatch
      // pipeline needs no multi-recipient support.
      const adminUserIds = await this.listActiveAdminUserIds.execute();
      for (const adminUserId of adminUserIds) {
        await this.outbox.emit(tx, 'NewProviderRegistrationForAdmin', {
          doctorId: doctor.id,
          clinicId: clinic.id,
          adminUserId,
          // Carried on the event so the notification can name the applicant.
          // A notification row stores its rendered text, so anything not
          // captured here is unrecoverable at read time — and "a doctor
          // applied" alone tells an admin nothing about which one.
          doctorName: dto.full_name ?? null,
          specialtyLabel: specialty.name_ar,
          doctorPhone: dto.phone,
        });
      }

      return {
        doctorId: doctor.id,
        clinicId: clinic.id,
        clinicBranchId: branch.id,
        affiliationId: affiliation.id,
        status: doctor.status,
        notPersisted: [...SELF_REGISTRATION_NOT_PERSISTED_FIELDS],
      };
    });
  }

  /**
   * `photo_data_uri` arrives as a JSON string (`data:<mime>;base64,<payload>`),
   * not `multipart/form-data` — a deliberate exception to Step 5's general
   * upload flow, for the same reason Part 34.2 chose `snake_case` property
   * names on this DTO: matching the request shape the Flutter frontend
   * already sends, not forcing an unrelated frontend rewrite. ImageKit's SDK
   * accepts a decoded buffer just as well as a multipart file, so the same
   * `MediaStoragePort`/`assertValidMediaFiles` pipeline still applies. Public
   * (not private) — a doctor's photo is meant to be shown on their public
   * search/profile page (File 11 05.4).
   */
  private async uploadPhotoIfPresent(photoDataUri: string | undefined, userId: string): Promise<string | undefined> {
    if (!photoDataUri) {
      return undefined;
    }

    const file = parseDataUri(photoDataUri, 'profile-photo');
    if (!file) {
      throw new DomainError(400, 'INVALID_PHOTO_DATA_URI', 'صيغة الصورة المُرسَلة غير صحيحة. أعد رفع الصورة.');
    }

    assertValidMediaFiles([file], {
      allowedMimeTypes: MEDIA_CONSTANTS.IMAGE_MIME_TYPES,
      maxFileSizeBytes: MEDIA_CONSTANTS.MAX_IMAGE_SIZE_BYTES,
      maxFileCount: 1,
    });

    const stored = await this.mediaStorage.upload(file, { folder: `doctor-profiles/${userId}`, isPrivate: false });
    return stored.url;
  }
}
