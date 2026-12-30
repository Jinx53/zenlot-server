import { buildAccountDeletionNoticeTemplate } from './index';

// SCRUM-117: sign-in is refused while an account is scheduled for deletion, so
// neither the email nor the calendar event may tell users to sign in to cancel.
const build = (language: string) => {
  const message = buildAccountDeletionNoticeTemplate({
    email: 'trader@example.test',
    userName: 'Test Trader',
    language,
    gracePeriodDays: 30,
    deleteScheduledFor: new Date('2027-01-29T12:00:00Z'),
    timeZone: 'UTC',
    supportEmail: 'support@zenlot.net',
    // The email is built two minutes after the deadline was saved.
    now: new Date('2026-12-30T12:02:00Z'),
  });
  const ics = Buffer.from(message.attachments[0].content, 'base64').toString(
    'utf8',
  );
  return { html: message.html, ics };
};

const link = '<a href="mailto:support@zenlot.net">support@zenlot.net</a>';

describe('account deletion notice', () => {
  it.each([
    {
      language: 'en',
      restore:
        'Cancel the deletion in the app, if you are still signed in: Profile → Account Actions → Cancel Deletion.',
      support: `If you have signed out, email ${link} to cancel.`,
      security: `Email ${link} right away and we will help you cancel it.`,
      calendar:
        'To cancel\\, use Profile in the app if you are still signed in\\, or email support@zenlot.net before then.',
      misleading: /sign in (to|before|right)|export/i,
    },
    {
      language: 'fr',
      restore:
        'Annuler la suppression dans l’application, si vous êtes toujours connecté : Profil → Actions du compte → Annuler la suppression.',
      support: `Si vous vous êtes déconnecté, écrivez à ${link} pour annuler.`,
      security: `Écrivez immédiatement à ${link} et nous vous aiderons à l’annuler.`,
      calendar:
        'Pour annuler\\, utilisez Profil dans l’application si vous êtes toujours connecté\\, ou écrivez à support@zenlot.net avant cette date.',
      misleading: /connectez-vous|en vous connectant|export/i,
    },
    {
      language: 'es',
      restore:
        'Cancelar la eliminación en la aplicación, si aún tienes la sesión iniciada: Perfil → Acciones de la cuenta → Cancelar eliminación.',
      support: `Si cerraste sesión, escribe a ${link} para cancelar.`,
      security: `Escribe de inmediato a ${link} y te ayudaremos a cancelarla.`,
      calendar:
        'Para cancelar\\, usa Perfil en la aplicación si aún tienes la sesión iniciada\\, o escribe a support@zenlot.net antes de esa fecha.',
      misleading: /inicia sesión|iniciando sesión|export/i,
    },
    {
      language: 'hi',
      restore:
        'अगर आप अब भी साइन इन हैं, तो ऐप में डिलीट करना रद्द करें: प्रोफ़ाइल → अकाउंट के काम → डिलीट करना रद्द करें।',
      support: `अगर आप साइन आउट कर चुके हैं, तो रद्द करने के लिए ${link} पर ईमेल करें।`,
      security: `तुरंत ${link} पर ईमेल करें। हम इसे रद्द करने में आपकी मदद करेंगे।`,
      calendar:
        'रद्द करने के लिए\\, अगर आप अब भी साइन इन हैं तो ऐप में प्रोफ़ाइल पर जाएँ\\, या उससे पहले support@zenlot.net पर ईमेल करें।',
      misleading: /साइन इन कर|एक्सपोर्ट/,
    },
  ])(
    'gives cancel steps that work while sign-in is blocked ($language)',
    ({ language, restore, support, security, calendar, misleading }) => {
      const { html, ics } = build(language);

      expect(html).toContain(restore);
      expect(html).toContain(support);
      expect(html).toContain(security);
      expect(ics).toContain(calendar);
      expect(html).not.toMatch(misleading);
      expect(ics).not.toMatch(misleading);
    },
  );

  it.each([
    {
      language: 'en',
      deleted: 'your account, trades and journals will be',
      kept: 'Feedback you sent us and some security records may be kept.',
      blanket: 'all associated data',
    },
    {
      language: 'fr',
      deleted: 'votre compte, vos transactions et vos journaux seront',
      kept: 'Les commentaires que vous nous avez envoyés et certains registres de sécurité peuvent être conservés.',
      blanket: 'toutes les donn',
    },
    {
      language: 'es',
      deleted: 'tu cuenta, tus operaciones y tus diarios se',
      kept: 'Los comentarios que nos enviaste y algunos registros de seguridad pueden conservarse.',
      blanket: 'todos los datos',
    },
    {
      language: 'hi',
      deleted: 'आपका अकाउंट, ट्रेड और जर्नल',
      kept: 'आपके भेजे गए फ़ीडबैक और कुछ सुरक्षा रिकॉर्ड रखे जा सकते हैं।',
      blanket: 'सारा डेटा',
    },
  ])(
    'does not claim that everything is deleted ($language)',
    ({ language, deleted, kept, blanket }) => {
      const { html } = build(language);

      expect(html).toContain(deleted);
      expect(html).toContain(kept);
      expect(html).not.toContain(blanket);
    },
  );

  it('shows the saved deadline, not one counted from when the email is built', () => {
    const { html, ics } = build('en');

    expect(html).toContain('January 29, 2027 at 12:00 PM UTC');
    expect(ics).toContain('DTSTART:20270129T120000Z');
    expect(ics).toContain('DTEND:20270129T121500Z');
    expect(ics).toContain('DTSTAMP:20261230T120200Z');
  });
});
