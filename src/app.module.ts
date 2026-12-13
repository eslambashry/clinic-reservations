import { Module } from '@nestjs/common';
import { HealthModule } from './health/health.module';
import { IdentityAuthModule } from './modules/identity-auth/identity-auth.module';
import { LaboratoryModule } from './modules/laboratory/laboratory.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { PharmacyFulfillmentModule } from './modules/pharmacy-fulfillment/pharmacy-fulfillment.module';
import { PrescriptionsModule } from './modules/prescriptions/prescriptions.module';
import { ProviderDirectoryModule } from './modules/provider-directory/provider-directory.module';
import { ReviewsModule } from './modules/reviews/reviews.module';
import { DoctorRequestsModule } from './modules/doctor-requests/doctor-requests.module';
import { SchedulingAppointmentsModule } from './modules/scheduling-appointments/scheduling-appointments.module';
import { EncounterEmrModule } from './modules/encounter-emr/encounter-emr.module';
import { AppConfigModule } from './shared/config/config.module';
import { CoreModule } from './shared/core/core.module';
import { PolicyConfigModule } from './shared/kernel/policy-config/policy-config.module';
import { PrismaModule } from './shared/kernel/prisma/prisma.module';
import { RedisModule } from './shared/kernel/redis/redis.module';
import { SmsModule } from './shared/kernel/sms/sms.module';
import { MediaStorageModule } from './shared/kernel/storage/media-storage.module';
import { WebhookEventModule } from './shared/core/webhooks/webhook-event.module';

/**
 * Root module shared by both process entrypoints (`main.ts` — API,
 * `worker.ts` — background jobs, via `WorkerModule`), per File 12 Part 06.
 * Domain modules get added here one at a time as each is built, following
 * File 12 Part 10's phase order — Identity (Phase 1), Provider Directory
 * (Phase 2), Availability (Phase 3).
 */
@Module({
  imports: [
    AppConfigModule,
    PrismaModule,
    RedisModule,
    MediaStorageModule,
    SmsModule,
    PolicyConfigModule,
    WebhookEventModule,
    CoreModule,
    HealthModule,
    IdentityAuthModule,
    ProviderDirectoryModule,
    SchedulingAppointmentsModule,
    EncounterEmrModule,
    PrescriptionsModule,
    PharmacyFulfillmentModule,
    LaboratoryModule,
    NotificationsModule,
    ReviewsModule,
    DoctorRequestsModule,
  ],
})
export class AppModule {}
