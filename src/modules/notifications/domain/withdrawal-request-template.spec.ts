import { NOTIFICATION_TEMPLATES } from './notification-templates';

describe('NewWithdrawalRequestForAdmin template', () => {
  it('goes to the admin, shows the amount and links only the request', () => {
    const template = NOTIFICATION_TEMPLATES.NewWithdrawalRequestForAdmin;
    const payload = { adminUserId: 'admin-1', withdrawalId: 'w-1', amount: '40.00', currency: 'EGP' };
    expect(template.extractUserId(payload)).toBe('admin-1');
    const rendered = template.render(payload);
    expect(rendered.body).toContain('40.00 EGP');
    expect(rendered.data).toEqual({ withdrawalId: 'w-1' });
  });
});
