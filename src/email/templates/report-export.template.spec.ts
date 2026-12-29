import {
  buildReportExportProblemTemplate,
  buildReportExportReadyTemplate,
} from './report-export.template';

const base = {
  fname: 'Ot',
  reportNames: ['Trade history', 'Journal'],
  fromDate: '2026-12-01',
  toDate: '2026-12-31',
  supportEmail: 'support@zenlot.net',
  downloadUrl: 'https://api.zenlot.net/export/v1/download?token=a.1.b&x=1',
  expiresAt: new Date('2027-01-02T15:00:00Z'),
  timeZone: 'America/Toronto',
};

describe('report export emails', () => {
  it('sends the link, the range, the sheets and the 24-hour expiry', () => {
    const { subject, html } = buildReportExportReadyTemplate({
      ...base,
      language: 'en',
    });
    expect(subject).toBe('Your Zenlot report is ready');
    expect(html).toContain(
      'href="https://api.zenlot.net/export/v1/download?token=a.1.b&amp;x=1"',
    );
    expect(html).toContain('<li style="padding:0 0 5px;">Trade history</li>');
    expect(html).toContain('Dec 1, 2026 – Dec 31, 2026');
    // 15:00 UTC is 10:00 in Toronto.
    expect(html).toContain('Jan 2, 2027, 10:00');
    expect(html).toContain('YOUR REPORTS');
  });

  it('has copy for every supported language', () => {
    for (const [language, subject] of [
      ['fr', 'Votre rapport Zenlot est prêt'],
      ['es', 'Tu informe de Zenlot está listo'],
      ['hi', 'आपकी Zenlot रिपोर्ट तैयार है'],
      ['de', 'Your Zenlot report is ready'],
    ]) {
      expect(
        buildReportExportReadyTemplate({ ...base, language }).subject,
      ).toBe(subject);
    }
  });

  it('escapes names', () => {
    const { html } = buildReportExportReadyTemplate({
      ...base,
      fname: '<b>x</b>',
      reportNames: ['<i>'],
      language: 'en',
    });
    expect(html).not.toContain('<b>x</b>');
    expect(html).not.toContain('<li style="padding:0 0 5px;"><i></li>');
  });

  it('explains a too-large export with the numbers and how to shrink it', () => {
    const { subject, html } = buildReportExportProblemTemplate({
      fname: 'Ot',
      language: 'en',
      supportEmail: 'support@zenlot.net',
      reason: 'too_large',
      rowCount: 62000,
      maxRows: 50000,
      appUrl: 'https://zenlot.net/open?next=export',
    });
    expect(subject).toBe('We couldn’t create your Zenlot report');
    expect(html).toContain('about 62,000 rows, more than the 50,000 rows');
    expect(html).toContain('shorter date range');
    expect(html).toContain('href="https://zenlot.net/open?next=export"');
  });

  it('names the real limit when size or note text stopped the export', () => {
    const bytes = buildReportExportProblemTemplate({
      fname: 'Ot',
      language: 'fr',
      supportEmail: 'support@zenlot.net',
      reason: 'too_large',
      limitKind: 'bytes',
      maxRows: 50000,
      maxBytes: 20 * 1024 * 1024,
      appUrl: 'https://zenlot.net/open?next=export',
    }).html;
    expect(bytes).toContain('dépasserait 20 Mo');
    expect(bytes).not.toContain('lignes');
    const text = buildReportExportProblemTemplate({
      fname: 'Ot',
      language: 'en',
      supportEmail: 'support@zenlot.net',
      reason: 'too_large',
      limitKind: 'text',
      maxRows: 50000,
      appUrl: 'https://zenlot.net/open?next=export',
    }).html;
    expect(text).toContain('more notes and journal text');
  });

  it('explains a failed export', () => {
    const { html } = buildReportExportProblemTemplate({
      fname: 'Ot',
      language: 'es',
      supportEmail: 'support@zenlot.net',
      reason: 'failed',
      appUrl: 'https://zenlot.net/open?next=export',
    });
    expect(html).toContain('Algo falló de nuestro lado');
  });
});
