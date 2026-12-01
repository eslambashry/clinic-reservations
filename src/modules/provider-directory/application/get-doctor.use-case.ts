import { Inject, Injectable } from '@nestjs/common';
import { NotFoundError } from '../../../shared/core/errors/domain-errors';
import { PrismaService } from '../../../shared/kernel/prisma/prisma.service';
import { canBypassVisibility, isProviderEntityVisible } from '../domain/provider-visibility.rules';
import { AffiliationRepository, AffiliationWithBranch } from '../infrastructure/affiliation.repository';
import { DoctorRepository } from '../infrastructure/doctor.repository';

export interface DoctorAffiliationSummary {
  affiliationId: string;
  clinicBranchId: string;
  clinicName: string;
  addressLine1: string;
  city: string;
  consultationFee: string;
  currency: string;
  ianaTimezone: string;
}

/**
 * Flat, camelCase shape for `GET /v1/doctors/{id}` — only fields that
 * actually exist in the schema. `bio`/`degree`/`experienceYears` were added
 * by ADR-005 Part 34.2 (previously null-only placeholders here); no
 * qualifications/fellowships/languages/isOnline columns exist yet.
 * `availableDays` comes from the separate `/slots` endpoint, not here.
 */
export interface DoctorDirectoryReadiness {
  visibleInSearch: boolean;
  visibleInNearbySearch: boolean;
  branches: Array<{
    affiliationId: string;
    affiliationStatus: string;
    clinicId: string;
    clinicStatus: string;
    clinicDeleted: boolean;
    branchId: string;
    branchStatus: string;
    location: { lat: number; lng: number } | null;
  }>;
}

export interface DoctorDetail {
  id: string;
  name: string;
  specialty: string;
  specialtyKey: string;
  rating: number;
  reviewCount: number;
  photoUrl: string | null;
  isVerified: boolean;
  bio: string | null;
  degree: string | null;
  experienceYears: number | null;
  affiliationId: string | null;
  clinicBranchId: string | null;
  clinicName: string | null;
  consultationFee: string | null;
  currency: string | null;
  ianaTimezone: string | null;
  affiliations: DoctorAffiliationSummary[];
  /**
   * Admin-only review fields — the licence number and contact phone are
   * exactly what an admin verifies an application against, and `status` and
   * `submittedAt` say what is being decided and when it was filed. Withheld
   * from public callers: this endpoint also serves patients browsing a
   * VERIFIED doctor, who have no business seeing a provider's personal phone
   * or licence number. Absent (not null) for non-admin callers.
   *
   * `specialtyAr` is the Arabic label; `specialty` stays English so existing
   * consumers are unaffected.
   */
  specialtyAr?: string;
  licenseNumber?: string;
  phone?: string;
  regionCode?: string | null;
  status?: string;
  submittedAt?: string;
  directoryReadiness?: DoctorDirectoryReadiness;
}

/**
 * File 12 Part 32.2/9: anonymous/non-Admin callers only ever see a
 * `VERIFIED` doctor (404 otherwise — never reveal existence, File 11 07.2)
 * and only `ACTIVE` affiliations at `VERIFIED` branches/clinics; an
 * `@OptionalAuth()` Admin caller bypasses both filters to review a pending
 * provider.
 */
@Injectable()
export class GetDoctorUseCase {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(DoctorRepository) private readonly doctors: DoctorRepository,
    @Inject(AffiliationRepository) private readonly affiliations: AffiliationRepository,
  ) {}

  async execute(doctorId: string, callerContextType: string | undefined): Promise<DoctorDetail> {
    const isAdmin = canBypassVisibility(callerContextType);

    const doctor = await this.doctors.findByIdWithUser(this.prisma, doctorId);
    if (!doctor || (!isAdmin && !isProviderEntityVisible({ status: doctor.status, deletedAt: doctor.deleted_at }))) {
      throw new NotFoundError('Doctor', doctorId);
    }

    const allAffiliations = await this.affiliations.findByDoctorId(this.prisma, doctorId, false);
    const searchableAffiliations = allAffiliations.filter((a) =>
      a.status === 'ACTIVE' && a.clinic_branch.status === 'VERIFIED'
      && isProviderEntityVisible({ status: a.clinic_branch.clinic.status, deletedAt: a.clinic_branch.clinic.deleted_at }),
    );
    const visibleAffiliations = isAdmin ? allAffiliations : searchableAffiliations;
    const canAppear = isProviderEntityVisible({ status: doctor.status, deletedAt: doctor.deleted_at });

    const affiliations = visibleAffiliations.map(toAffiliationSummary);
    const primary = affiliations[0] ?? null;
    const name = [doctor.user.first_name, doctor.user.last_name].filter(Boolean).join(' ') || 'Unknown';

    return {
      id: doctor.id,
      name,
      specialty: doctor.specialty.name_ar,
      specialtyKey: doctor.specialty.code,
      rating: Number(doctor.rating_avg),
      reviewCount: doctor.rating_count,
      photoUrl: doctor.photo_url,
      isVerified: doctor.status === 'VERIFIED',
      bio: doctor.bio,
      degree: doctor.degree,
      experienceYears: doctor.experience_years,
      affiliationId: primary?.affiliationId ?? null,
      clinicBranchId: primary?.clinicBranchId ?? null,
      clinicName: primary?.clinicName ?? null,
      consultationFee: primary?.consultationFee ?? null,
      currency: primary?.currency ?? null,
      ianaTimezone: primary?.ianaTimezone ?? null,
      affiliations,
      ...(isAdmin && {
        specialtyAr: doctor.specialty.name_ar,
        licenseNumber: doctor.license_number,
        phone: doctor.user.phone,
        regionCode: doctor.region_code,
        status: doctor.status,
        submittedAt: doctor.created_at.toISOString(),
        directoryReadiness: {
          visibleInSearch: canAppear && searchableAffiliations.length > 0,
          visibleInNearbySearch: canAppear && searchableAffiliations.some((a) => locationFor(a) !== null),
          branches: allAffiliations.map((a) => ({
            affiliationId: a.id,
            affiliationStatus: a.status,
            clinicId: a.clinic_branch.clinic_id,
            clinicStatus: a.clinic_branch.clinic.status,
            clinicDeleted: a.clinic_branch.clinic.deleted_at !== null,
            branchId: a.clinic_branch_id,
            branchStatus: a.clinic_branch.status,
            location: locationFor(a),
          })),
        },
      }),
    };
  }
}

function locationFor(a: AffiliationWithBranch): { lat: number; lng: number } | null {
  const { geo_lat, geo_lng } = a.clinic_branch.address;
  if (geo_lat == null || geo_lng == null) return null;
  return { lat: Number(geo_lat), lng: Number(geo_lng) };
}

function toAffiliationSummary(a: AffiliationWithBranch): DoctorAffiliationSummary {
  return {
    affiliationId: a.id,
    clinicBranchId: a.clinic_branch_id,
    clinicName: a.clinic_branch.clinic.brand_name,
    addressLine1: a.clinic_branch.address.line1,
    city: a.clinic_branch.address.city,
    consultationFee: a.consult_fee.toString(),
    currency: a.currency,
    ianaTimezone: a.clinic_branch.iana_timezone,
  };
}
