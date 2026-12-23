import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';

import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../../shared/config/configuration';

type Note = { title: string; notes: string };
type Identity = { id: string; doctor_id: string; patient_id: string };

const FORMAT = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;

@Injectable()
export class MedicalHistoryCrypto {
  constructor(@Inject(ConfigService) private readonly config: ConfigService<AppConfig>) {}

  private requireKey(): Buffer {
    const raw = this.config.get('medicalHistory', { infer: true })?.encryptionKey ?? '';
    if (!/^[A-Za-z0-9+/]{43}=$/.test(raw)) throw new ServiceUnavailableException();
    const key = Buffer.from(raw, 'base64');
    if (key.length !== 32 || key.toString('base64') !== raw) throw new ServiceUnavailableException();
    return key;
  }

  ready(): void {
    if (!this.config.get('medicalHistory', { infer: true })?.enabled) throw new ServiceUnavailableException();
    this.requireKey();
  }

  private aad(row: Identity): Buffer {
    return Buffer.from(`doctor-medical-history:v1:${row.doctor_id}:${row.patient_id}:${row.id}`);
  }

  seal(row: Identity, note: Note): Buffer {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.requireKey(), iv);
    cipher.setAAD(this.aad(row));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(note), 'utf8'), cipher.final()]);
    return Buffer.concat([Buffer.from([FORMAT]), iv, cipher.getAuthTag(), ciphertext]);
  }

  open(row: Identity, payload: Buffer): Note {
    try {
      if (payload[0] !== FORMAT || payload.length <= 1 + IV_BYTES + TAG_BYTES) throw new Error();
      const decrypt = createDecipheriv('aes-256-gcm', this.requireKey(), payload.subarray(1, 1 + IV_BYTES));
      decrypt.setAAD(this.aad(row));
      decrypt.setAuthTag(payload.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES));
      const raw = JSON.parse(Buffer.concat([decrypt.update(payload.subarray(1 + IV_BYTES + TAG_BYTES)), decrypt.final()]).toString('utf8')) as Partial<Note>;
      if (typeof raw.title !== 'string' || typeof raw.notes !== 'string') throw new Error();
      return { title: raw.title, notes: raw.notes };
    } catch {
      // Do not attach ciphertext, key, or lower-level exception to logs.
      throw new ServiceUnavailableException();
    }
  }
}
