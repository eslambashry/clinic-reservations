import { Controller, Get, Header, Redirect } from '@nestjs/common';
import { ApiTemporaryRedirectResponse } from '@nestjs/swagger';
import { Public } from '../../../shared/core/auth/public.decorator';
import { LEGAL_VERSION } from '../domain/legal.constants';

const page = (title: string, body: string): string =>
  `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{font-family:system-ui,Tahoma,sans-serif;max-width:760px;margin:0 auto;padding:24px;line-height:1.9;color:#1f2937}h1{font-size:1.6rem}h2{font-size:1.15rem;margin-top:1.6rem}small{color:#6b7280}</style></head><body><h1>${title}</h1><small>الإصدار ${LEGAL_VERSION}</small>${body}</body></html>`;

const PUBLIC_SITE_AR = 'https://www.mirvantech.com/ar';

const TERMS = page(
  'الشروط والأحكام',
  `<h2>1. القبول</h2><p>باستخدامك التطبيق وتسجيلك فيه فإنك توافق على هذه الشروط وعلى سياسة الخصوصية.</p>
<h2>2. طبيعة الخدمة</h2><p>التطبيق منصة لحجز المواعيد والتواصل مع مقدمي الخدمات الصحية، ولا يُغني عن الاستشارة الطبية الطارئة. في الحالات الطارئة اتصل بالإسعاف.</p>
<h2>3. الحساب</h2><p>أنت مسؤول عن صحة بياناتك وسرية وسائل الدخول. يجب أن يكون عمرك 18 عامًا أو أكثر أو أن تستخدم التطبيق بإشراف ولي الأمر.</p>
<h2>4. الأطباء ومقدمو الخدمة</h2><p>يلتزم الطبيب بصحة بيانات الترخيص والتخصص، وبالتقيد بأخلاقيات المهنة والقوانين المنظمة.</p>
<h2>5. الحجز والإلغاء والدفع</h2><p>تسري سياسات الإلغاء والاسترداد المعروضة وقت الحجز.</p>
<h2>6. الاستخدام المقبول</h2><p>يُمنع إساءة استخدام التطبيق أو انتحال الهوية أو إدخال بيانات غير صحيحة.</p>
<h2>7. إنهاء الحساب</h2><p>يحق لك حذف حسابك في أي وقت، ويحق لنا تعليق الحسابات المخالفة.</p>
<h2>8. التعديل</h2><p>قد نحدّث هذه الشروط، وسنطلب موافقتك مجددًا عند أي تغيير جوهري.</p>`,
);

/** Legacy public paths remain compatible while the website owns the active policy and request flow. */
@Controller('legal')
export class LegalController {
  @Public()
  @Get('privacy')
  @Redirect(`${PUBLIC_SITE_AR}/privacy`, 307)
  @ApiTemporaryRedirectResponse({ description: 'Canonical privacy policy on the public website' })
  privacy(): void {}

  @Public()
  @Get('terms')
  @Header('Content-Type', 'text/html; charset=utf-8')
  terms(): string {
    return TERMS;
  }

  @Public()
  @Get('delete-account')
  @Redirect(`${PUBLIC_SITE_AR}/delete-account`, 307)
  @ApiTemporaryRedirectResponse({ description: 'Canonical account-deletion request on the public website' })
  deleteAccount(): void {}
}
