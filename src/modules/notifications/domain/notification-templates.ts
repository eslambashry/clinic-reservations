import { NotificationTier } from '@prisma/client';

/**
 * File 11 Part 19's event -> tier/channel table, made executable. Arabic
 * only (no `locale` column/field exists anywhere in this codebase yet —
 * every other user-facing string in this API is Arabic-only, File 12 Part
 * 12's `error-messages.ar.ts` precedent — so a partial i18n system here
 * would be inventing a capability nothing else in the app has).
 *
 * Deliberately scoped to the events already wired with a `payerUserId`/
 * `patientId` field in their outbox payload (File 12 Part 53) — an event
 * with no entry here is left in its existing "quiet backlog" state
 * (`OutboxWorker`'s documented behavior for "no handler registered yet"),
 * not silently guessed at. Known not-yet-wired: `AppointmentReminder` (no
 * job emits it yet — needs a new time-based cron, a separate feature),
 * `SubstitutionProposed`, `DeliveryStatusChanged`, `PharmacyOrder*`.
 */

export type NotificationChannel = 'PUSH';

export interface RenderedNotification {
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

export interface NotificationTemplate {
  tier: NotificationTier;
  channels: NotificationChannel[];
  /** `undefined` means the payload didn't carry a recipient — the dispatcher treats this as nothing-to-do, not an error (defensive; every wired event below does carry one). */
  extractUserId(payload: Record<string, any>): string | undefined;
  render(payload: Record<string, any>): RenderedNotification;
}

function money(amount: unknown, currency: unknown = 'EGP'): string {
  return `${amount} ${currency}`;
}

/** The patient's number at the clinic (File 12 Part 62); absent on events written before it existed. */
function visitNumberText(p: Record<string, any>): string {
  return Number.isInteger(p.visitNumber) ? ` رقمك في الكشف: ${p.visitNumber}.` : '';
}

export const NOTIFICATION_TEMPLATES: Readonly<Record<string, NotificationTemplate>> = {
  AppointmentConfirmed: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.patientId,
    render: (p) => ({
      title: 'تم تأكيد الموعد',
      body: `تم تأكيد موعدك بنجاح.${visitNumberText(p)} يمكنك مراجعة التفاصيل داخل التطبيق.`,
      data: { appointmentId: p.appointmentId },
    }),
  },
  DoctorReviewed: {
    tier: 'INFORMATIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.doctorUserId,
    render: (p) => ({
      title: 'تقييم جديد',
      body: `حصلت على تقييم جديد: ${p.rating} من 5.`,
      data: { reviewId: p.reviewId },
    }),
  },
  AppointmentCancelled: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.patientId,
    render: (p) => ({
      title: 'تم إلغاء الموعد',
      body: 'تم إلغاء موعدك. راجع التطبيق لإعادة الحجز إذا رغبت.',
      data: { appointmentId: p.appointmentId },
    }),
  },
  // The clinic moved it, not the patient. A new event name on purpose: registering a handler for
  // `AppointmentRescheduledByProvider` would re-queue every old skipped event (`OutboxWorker.registerHandler`).
  AppointmentRescheduledForPatient: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.patientId,
    render: (p) => ({
      title: 'تم تغيير موعدك',
      body: `غيّرت العيادة موعدك إلى وقت آخر.${visitNumberText(p)} راجع الوقت الجديد داخل التطبيق.`,
      data: { appointmentId: p.appointmentId },
    }),
  },
  PrescriptionUploaded: {
    tier: 'INFORMATIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.patientId,
    render: (p) => ({
      title: 'تم استلام الروشتة',
      body: 'تم استلام روشتتك وهي الآن قيد المراجعة.',
      data: { prescriptionId: p.prescriptionId },
    }),
  },
  LabOrderRequested: {
    tier: 'INFORMATIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.patientId,
    render: (p) => ({
      title: 'تم استلام طلب التحليل',
      body: 'تم استلام طلبك وهو الآن قيد المراجعة.',
      data: { labOrderId: p.labOrderId },
    }),
  },
  PrescriptionAccepted: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.patientId,
    render: (p) => ({
      title: 'تم قبول الروشتة',
      body: 'تم قبول روشتتك من الصيدلي ويمكنك استكمال الطلب الآن.',
      data: { prescriptionId: p.prescriptionId },
    }),
  },
  PrescriptionRejected: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.patientId,
    render: (p) => ({
      title: 'تم رفض الروشتة',
      body: 'تم رفض روشتتك. راجع التفاصيل داخل التطبيق.',
      data: { prescriptionId: p.prescriptionId },
    }),
  },
  PharmacyOrderAccepted: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.patientId,
    render: (p) => ({
      title: 'جارٍ مراجعة طلبك',
      body: 'استلمت الصيدلية طلبك وجارٍ تجهيز التسعير الآن.',
      data: { pharmacyOrderId: p.pharmacyOrderId },
    }),
  },
  PharmacyOrderQuoted: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.patientId,
    render: (p) => ({
      title: 'تم قبول طلبك',
      body: `حددت الصيدلية سعر طلبك بمبلغ ${money(p.totalPrice, p.currency)}، وستتابع تجهيزه.`,
      data: { pharmacyOrderId: p.pharmacyOrderId },
    }),
  },
  PharmacyOrderRejected: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.patientId,
    render: (p) => ({
      title: 'تم رفض طلبك',
      body: 'رفضت الصيدلية طلبك. راجع التفاصيل داخل التطبيق.',
      data: { pharmacyOrderId: p.pharmacyOrderId },
    }),
  },
  ProviderPrescriptionCreated: {
    tier: 'TRANSACTIONAL', channels: ['PUSH'], extractUserId: (p) => p.patientId,
    render: (p) => ({ title: 'أصدر طبيبك روشتة', body: 'أصدر طبيبك روشتة جديدة. يمكنك مراجعة تفاصيلها داخل التطبيق.', data: { prescriptionId: p.prescriptionId } }),
  },
  ProviderPrescriptionPendingApproval: {
    tier: 'TRANSACTIONAL', channels: ['PUSH'], extractUserId: (p) => p.doctorUserId,
    render: (p) => ({ title: 'روشتة بانتظار اعتمادك', body: 'أعدّ مساعد العيادة روشتة وتحتاج إلى مراجعتك واعتمادها قبل تفعيلها.', data: { prescriptionId: p.prescriptionId } }),
  },
  ProviderPrescriptionApproved: {
    tier: 'TRANSACTIONAL', channels: ['PUSH'], extractUserId: (p) => p.patientId,
    render: (p) => ({ title: 'تم اعتماد الروشتة', body: 'اعتمد طبيبك الروشتة وأصبحت متاحة لمتابعة طلب الدواء.', data: { prescriptionId: p.prescriptionId } }),
  },
  ProviderPrescriptionRejected: {
    tier: 'TRANSACTIONAL', channels: ['PUSH'], extractUserId: (p) => p.createdByUserId,
    render: (p) => ({ title: 'لم يتم اعتماد الروشتة', body: 'راجع الطبيب الروشتة وأعادها للمراجعة. افتح التطبيق لمراجعة التفاصيل.', data: { prescriptionId: p.prescriptionId } }),
  },
  ProviderPrescriptionStatusChanged: {
    tier: 'TRANSACTIONAL', channels: ['PUSH'], extractUserId: (p) => p.recipientUserId,
    render: (p) => ({ title: 'تحديث على الروشتة', body: 'تغيّرت حالة الروشتة التي أعددتها. افتح التطبيق لمراجعة الحالة الحالية.', data: { prescriptionId: p.prescriptionId, status: p.status } }),
  },
  ProviderPharmacyOrderCreated: {
    tier: 'TRANSACTIONAL', channels: ['PUSH'], extractUserId: (p) => p.patientId,
    render: (p) => ({ title: 'تم إرسال طلب الدواء', body: 'أرسل طبيبك طلب الدواء إلى الصيدلية، ويمكنك متابعة حالته داخل التطبيق.', data: { pharmacyOrderId: p.pharmacyOrderId } }),
  },
  ProviderPharmacyOrderStatusChanged: {
    tier: 'TRANSACTIONAL', channels: ['PUSH'], extractUserId: (p) => p.recipientUserId,
    render: (p) => {
      const statusText = p.status === 'READY_FOR_PICKUP'
        ? { title: 'طلب الدواء جاهز', body: 'طلب الدواء جاهز للاستلام من الصيدلية.' }
        : p.status === 'OUT_FOR_DELIVERY' && p.fulfillmentType === 'CLINIC_HANDOVER'
          ? { title: 'طلب الدواء في الطريق إلى العيادة', body: 'خرج طلب الدواء من الصيدلية للتوصيل إلى العيادة المرتبطة بالموعد.' }
          : p.status === 'OUT_FOR_DELIVERY' && p.fulfillmentType === 'DELIVERY'
            ? { title: 'طلب الدواء في الطريق إليك', body: 'خرج طلب الدواء من الصيدلية للتوصيل إلى المريض.' }
            : p.status === 'FULFILLED'
              ? { title: 'اكتمل طلب الدواء', body: 'أُغلِق طلب الدواء في سجل الصيدلية. راجع التفاصيل داخل التطبيق.' }
              : { title: 'تحديث على طلب الدواء', body: 'تغيّرت حالة طلب الدواء. افتح التطبيق لمراجعة الحالة الحالية.' };
      return { ...statusText, data: { pharmacyOrderId: p.pharmacyOrderId, status: p.status, fulfillmentType: p.fulfillmentType } };
    },
  },
  PharmacyOrderOnWayToClinicForStaff: {
    tier: 'TRANSACTIONAL', channels: ['PUSH'], extractUserId: (p) => p.clinicStaffUserId,
    render: (p) => ({
      title: 'طلب دواء في الطريق إلى العيادة',
      body: 'خرج طلب دواء مرتبط بموعد في فرعك من الصيدلية. راجع الموعد داخل التطبيق.',
      data: { appointmentId: p.appointmentId },
    }),
  },
  PaymentCaptured: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.payerUserId,
    render: (p) => ({
      title: 'تم تأكيد الدفع',
      body: `تم دفع رسوم الخدمة بمبلغ ${money(p.amount, p.currency)} بنجاح.`,
      data: { paymentIntentId: p.paymentIntentId, payableType: p.payableType, payableId: p.payableId },
    }),
  },
  PaymentFailed: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.payerUserId,
    render: (p) => ({
      title: 'فشلت عملية الدفع',
      body: 'لم تكتمل عملية الدفع. أعد المحاولة قبل انتهاء مهلة الحجز.',
      data: { paymentIntentId: p.paymentIntentId, payableType: p.payableType, payableId: p.payableId },
    }),
  },
  RefundIssued: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.payerUserId,
    render: (p) => ({
      title: 'تم رد رسوم الخدمة',
      body:
        p.destination === 'ORIGINAL_METHOD'
          ? `تم رد ${money(p.refundAmount, p.currency)} إلى وسيلة الدفع التي استخدمتها. قد يستغرق ظهور المبلغ عدة أيام عمل.`
          : `تم رد ${money(p.refundAmount, p.currency)}. يمكنك متابعة المبلغ من صفحة المدفوعات.`,
      data: { paymentIntentId: p.paymentIntentId },
    }),
  },
  PaymentAutoRefunded: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.payerUserId,
    render: (p) => ({
      title: 'لم يكتمل الحجز وسنرد المبلغ',
      body: 'وصلت دفعتك بعد انتهاء مهلة الحجز، فلم يتأكد الموعد. سنرد المبلغ بالكامل إلى وسيلة الدفع نفسها، وسنبلغك عند تنفيذ ذلك.',
      data: { paymentIntentId: p.paymentIntentId },
    }),
  },
  WithdrawalCompleted: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.userId,
    render: (p) => ({
      title: 'تم تنفيذ طلب السحب',
      body: `تم تحويل ${p.amount} إلى حسابك. يمكنك الاطلاع على إثبات التحويل من صفحة المدفوعات.`,
      data: { withdrawalId: p.withdrawalId },
    }),
  },
  WithdrawalRejected: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.userId,
    render: (p) => ({
      title: 'تم رفض طلب السحب',
      body: `تم رفض طلب سحب ${p.amount} ولا يزال المبلغ مستحقًا لك. السبب: ${p.reason}`,
      data: { withdrawalId: p.withdrawalId },
    }),
  },
  WalletToppedUp: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.userId,
    render: (p) => ({
      title: 'تم شحن المحفظة',
      body: `تم شحن محفظتك بمبلغ ${p.amount} EGP. الرصيد الحالي: ${p.newBalance} EGP.`,
      data: { walletId: p.walletId },
    }),
  },
  LabResultReady: {
    tier: 'INFORMATIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.patientId,
    render: (p) => ({
      title: 'النتيجة جاهزة',
      body: 'نتيجة التحليل جاهزة. يمكنك الاطلاع عليها الآن داخل التطبيق.',
      data: { labOrderId: p.labOrderId },
    }),
  },
  LabResultReadyForProvider: {
    tier: 'INFORMATIONAL', channels: ['PUSH'], extractUserId: (p) => p.recipientUserId,
    render: (p) => ({ title: 'نتيجة تحليل المريض جاهزة', body: 'أصدر المعمل نتيجة التحليل. افتح التطبيق لمراجعة حالة الطلب.', data: { labOrderId: p.labOrderId } }),
  },
  ProviderLabOrderCreated: {
    tier: 'TRANSACTIONAL', channels: ['PUSH'], extractUserId: (p) => p.patientId,
    render: (p) => ({ title: 'طلب طبيبك تحاليل', body: 'أرسل طبيبك طلب تحاليل إلى المعمل. يمكنك متابعة حالته داخل التطبيق.', data: { labOrderId: p.labOrderId } }),
  },
  LabOrderStatusChanged: {
    tier: 'TRANSACTIONAL', channels: ['PUSH'], extractUserId: (p) => p.recipientUserId,
    render: (p) => ({ title: 'تحديث على طلب التحاليل', body: 'تغيّرت حالة طلب التحاليل. افتح التطبيق لمراجعة الحالة الحالية.', data: { labOrderId: p.labOrderId, status: p.status } }),
  },
  CriticalLabResult: {
    tier: 'SAFETY_CRITICAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.patientId,
    render: (p) => ({
      title: 'نتيجة تحتاج انتباه فوري',
      body: 'توجد نتيجة تحليل تحتاج مراجعة عاجلة. تواصل مع طبيبك في أقرب وقت.',
      data: { labOrderId: p.labOrderId, resultId: p.resultId },
    }),
  },

  // --- Doctor-facing (recipient is the doctor's own User, not the patient) ---
  NewAppointmentBookedForDoctor: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.doctorUserId,
    render: (p) => ({
      title: 'حجز موعد جديد',
      body: 'حجز مريض موعدًا جديدًا معك. راجع التفاصيل داخل التطبيق.',
      data: { appointmentId: p.appointmentId },
    }),
  },
  AppointmentCancelledForDoctor: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.doctorUserId,
    render: (p) => ({
      title: 'تم إلغاء موعد',
      body: 'ألغى أحد المرضى موعده معك.',
      data: { appointmentId: p.appointmentId },
    }),
  },
  AppointmentRescheduledForDoctor: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.doctorUserId,
    render: (p) => ({
      title: 'تم تغيير موعد',
      body: 'غيّر أحد المرضى موعده معك إلى وقت آخر.',
      data: { appointmentId: p.appointmentId },
    }),
  },

  AppointmentRescheduledByStaffForDoctor: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.doctorUserId,
    render: (p) => ({
      title: 'تم تغيير موعد',
      body: 'غيّر مساعد العيادة موعد أحد مرضاك إلى وقت آخر.',
      data: { appointmentId: p.appointmentId },
    }),
  },

  // --- Assistant-facing (recipient is one CLINIC_STAFF assistant at the
  // branch the appointment belongs to — dispatched once per assistant, see
  // the emit call sites for the fan-out). Phrased around the branch/queue,
  // not "معك", since it's their assigned branch's queue, not their own
  // patient relationship. ---
  NewAppointmentBookedForAssistant: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.assistantUserId,
    render: (p) => ({
      title: 'حجز موعد جديد',
      body: 'تم حجز موعد جديد في فرعك. راجع التفاصيل داخل التطبيق.',
      data: { appointmentId: p.appointmentId },
    }),
  },
  AppointmentCancelledForAssistant: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.assistantUserId,
    render: (p) => ({
      title: 'تم إلغاء موعد',
      body: 'تم إلغاء أحد مواعيد فرعك.',
      data: { appointmentId: p.appointmentId },
    }),
  },
  AppointmentRescheduledForAssistant: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.assistantUserId,
    render: (p) => ({
      title: 'تم تغيير موعد',
      body: 'تم تغيير موعد أحد مرضى فرعك إلى وقت آخر.',
      data: { appointmentId: p.appointmentId },
    }),
  },

  // --- Dashboard/staff-facing (recipient is one staff/admin User resolved
  // by role_membership, not the patient/doctor who triggered the event) —
  // same one-event-per-recipient fan-out convention as the assistant
  // templates above; see the emit call sites in each owning module's
  // create-order/self-register use-case. ---
  NewLabOrderForStaff: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.labStaffUserId,
    render: (p) => ({
      title: 'طلب تحليل جديد',
      body: 'وصل طلب تحليل جديد إلى فرعك. راجع الطلب داخل لوحة التحكم.',
      data: { labOrderId: p.labOrderId },
    }),
  },
  NewPharmacyOrderForStaff: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.pharmacyStaffUserId,
    render: (p) => ({
      title: 'طلب صيدلية جديد',
      body: 'وصل طلب جديد إلى فرعك. راجع الطلب داخل لوحة التحكم.',
      data: { pharmacyOrderId: p.pharmacyOrderId },
    }),
  },
  NewDoctorRequestForAdmin: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.adminUserId,
    render: (p) => {
      const doctorName = typeof p.doctorName === 'string' && p.doctorName.trim() !== '' ? p.doctorName.trim() : null;
      const clinicName = typeof p.clinicName === 'string' && p.clinicName.trim() !== '' ? p.clinicName.trim() : null;
      const subject = doctorName ?? clinicName;
      return {
        title: 'طلب إضافة دكتور جديد',
        body: subject
          ? `طلب مريض إضافة "${subject}" إلى المنصة، وبانتظار مراجعتك.`
          : 'طلب مريض إضافة دكتور جديد إلى المنصة، وبانتظار مراجعتك.',
        data: { doctorRequestId: p.doctorRequestId, doctorName, clinicName, specialty: p.specialty ?? null },
      };
    },
  },
  NewWithdrawalRequestForAdmin: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.adminUserId,
    render: (p) => ({
      title: 'طلب سحب جديد',
      body: `طلب مريض تحويل ${money(p.amount, p.currency)}. راجع الطلب وحوّل المبلغ من لوحة التحكم.`,
      data: { withdrawalId: p.withdrawalId },
    }),
  },
  DoctorRequestStatusChanged: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.patientId,
    render: (p) => {
      const text =
        p.status === 'DOCTOR_ADDED'
          ? { title: 'تمت إضافة الدكتور', body: 'تمت إضافة الدكتور الذي طلبته إلى المنصة، يمكنك الآن البحث عنه وحجز موعد.' }
          : p.status === 'REJECTED'
            ? { title: 'تعذّر إضافة الدكتور', body: 'تعذّر إضافة الدكتور الذي طلبته. افتح التطبيق لمراجعة التفاصيل.' }
            : p.status === 'IN_REVIEW'
              ? { title: 'طلبك قيد المراجعة', body: 'بدأنا مراجعة طلب إضافة الدكتور.' }
              : { title: 'تحديث على طلبك', body: 'تغيّرت حالة طلب إضافة الدكتور. افتح التطبيق لمراجعتها.' };
      return { ...text, data: { doctorRequestId: p.doctorRequestId, status: p.status } };
    },
  },
  NewProviderRegistrationForAdmin: {
    tier: 'TRANSACTIONAL',
    channels: ['PUSH'],
    extractUserId: (p) => p.adminUserId,
    // The inbox row names the applicant; the lock screen must not.
    render: (p) => {
      // Falls back to the generic wording only when the applicant gave no
      // name — `full_name` is optional on the registration DTO.
      const name = typeof p.doctorName === 'string' && p.doctorName.trim() !== '' ? p.doctorName.trim() : null;
      const specialty = typeof p.specialtyLabel === 'string' ? p.specialtyLabel : null;
      return {
        title: 'طلب توثيق طبيب جديد',
        body: name
          ? `تقدّم ${name} بطلب انضمام${specialty ? ` في تخصص ${specialty}` : ''}، وبانتظار مراجعتك.`
          : 'قدّم طبيب جديد طلب تسجيل وهو الآن في انتظار المراجعة.',
        data: {
          doctorId: p.doctorId,
          clinicId: p.clinicId,
          // Lets the bell render the same detail line the old
          // `/doctors?status=PENDING` lookup used to supply.
          doctorName: name,
          specialtyLabel: specialty,
          doctorPhone: p.doctorPhone ?? null,
        },
      };
    },
  },
};
