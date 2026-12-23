import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { DoctorPatientMedicalHistoryController } from './api/doctor-patient-medical-history.controller';
import { DoctorPatientMedicalHistoryService } from './application/doctor-patient-medical-history.service';
import { MedicalHistoryCrypto } from './infrastructure/medical-history-crypto';

@Module({
  imports: [AuditModule],
  controllers: [DoctorPatientMedicalHistoryController],
  providers: [DoctorPatientMedicalHistoryService, MedicalHistoryCrypto],
})
export class EncounterEmrModule {}
