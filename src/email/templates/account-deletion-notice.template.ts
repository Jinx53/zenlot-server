import {
  emailList,
  emailPanel,
  emailParagraph,
  renderCustomerEmail,
} from './customer-email-card';
import { EmailAttachment } from '../interfaces/email-transport.interface';
import {
  getLocaleForLanguage,
  resolveSupportedEmailLanguage,
  type SupportedEmailLanguage,
} from './language.util';
import { escapeHtml, toHtmlName } from './name.util';

type BuildAccountDeletionNoticeTemplateParams = {
  email: string;
  userName: string;
  language: string;
  gracePeriodDays: number;
  /** The saved deadline that permanent deletion checks. Never recompute it. */
  deleteScheduledFor: Date;
  timeZone: string;
  supportEmail: string;
  now?: Date;
};

type AccountDeletionNoticeTemplate = {
  subject: string;
  html: string;
  replyTo: string;
  attachments: EmailAttachment[];
};

export const buildAccountDeletionNoticeTemplate = ({
  email,
  userName,
  language,
  gracePeriodDays,
  deleteScheduledFor,
  timeZone,
  supportEmail,
  now = new Date(),
}: BuildAccountDeletionNoticeTemplateParams): AccountDeletionNoticeTemplate => {
  const supportedLanguage = resolveSupportedEmailLanguage(language);
  const locale = getLocaleForLanguage(supportedLanguage);

  // Sign-in is refused while an account is scheduled for deletion, so this
  // copy must never tell a signed-out user to sign in to cancel (SCRUM-117).
  // Report exports are refused too, so exporting is not offered here.
  const copyByLanguage = {
    en: {
      subject: 'Action Required: Account Deletion Notice',
      headline: 'Account deletion scheduled',
      dateLabel: 'Scheduled deletion',
      unexpected: 'Didn’t request deletion?',
      greeting: 'Hi',
      scheduledMessage: 'Your Zenlot account is scheduled for deletion.',
      gracePeriodIntro: 'Before that date, you can:',
      restoreBullet:
        'Cancel the deletion in the app, if you are still signed in: Profile → Account Actions → Cancel Deletion.',
      supportBullet: (support: string) =>
        `If you have signed out, email ${support} to cancel.`,
      permanentDeletionMessage: (daysLabel: string) =>
        `After <strong>${daysLabel}</strong>, your account, trades and journals will be <strong>permanently deleted</strong> and cannot be recovered. Attachment files may be removed later by background jobs. Feedback you sent us and some security records may be kept.`,
      calendarMessage: 'A calendar event is attached so you can keep track.',
      securityNotice: (support: string) =>
        `Email ${support} right away and we will help you cancel it.`,
      footerTeam: 'Zenlot Support Team',
      icsSummary: 'Zenlot account deletion',
      icsDescription: (deletionDateDisplay: string, support: string) =>
        `Your Zenlot account is scheduled for deletion on ${deletionDateDisplay}. To cancel, use Profile in the app if you are still signed in, or email ${support} before then.`,
      gracePeriodLabel: (days: number) => `${days} day${days === 1 ? '' : 's'}`,
    },
    fr: {
      subject: 'Action requise : avis de suppression de compte',
      headline: 'Suppression du compte planifiée',
      dateLabel: 'Date prévue de suppression',
      unexpected: 'Vous n’avez pas demandé la suppression ?',
      greeting: 'Bonjour',
      scheduledMessage:
        "La suppression de votre compte Zenlot est planifiee. Il s'agit de l'etape finale et elle aura lieu dans :",
      gracePeriodIntro:
        'Pendant cette <strong>periode de grace</strong>, vous avez encore des options :',
      restoreBullet:
        'Annuler la suppression dans l’application, si vous êtes toujours connecté : Profil → Actions du compte → Annuler la suppression.',
      supportBullet: (support: string) =>
        `Si vous vous êtes déconnecté, écrivez à ${support} pour annuler.`,
      permanentDeletionMessage: (daysLabel: string) =>
        `Après <strong>${daysLabel}</strong>, votre compte, vos transactions et vos journaux seront <strong>définitivement supprimés</strong> et ne pourront pas être récupérés. Les pièces jointes peuvent être retirées plus tard par des tâches en arrière-plan. Les commentaires que vous nous avez envoyés et certains registres de sécurité peuvent être conservés.`,
      calendarMessage:
        'Nous avons egalement joint un evenement calendrier pour la date de suppression planifiee afin de vous aider a la suivre.',
      securityNotice: (support: string) =>
        `Écrivez immédiatement à ${support} et nous vous aiderons à l’annuler.`,
      footerTeam: 'Equipe support Zenlot',
      icsSummary: 'Suppression du compte Zenlot',
      icsDescription: (deletionDateDisplay: string, support: string) =>
        `La suppression de votre compte Zenlot est prévue le ${deletionDateDisplay}. Pour annuler, utilisez Profil dans l’application si vous êtes toujours connecté, ou écrivez à ${support} avant cette date.`,
      gracePeriodLabel: (days: number) =>
        `${days} jour${days === 1 ? '' : 's'}`,
    },
    es: {
      subject: 'Acción requerida: aviso de eliminación de cuenta',
      headline: 'Eliminación de cuenta programada',
      dateLabel: 'Fecha de eliminación prevista',
      unexpected: '¿No solicitaste la eliminación?',
      greeting: 'Hola',
      scheduledMessage:
        'Tu cuenta de Zenlot está programada para su eliminación. Este es el paso final y tendrá lugar en:',
      gracePeriodIntro:
        'Durante este <strong>período de gracia</strong>, todavía tienes opciones:',
      restoreBullet:
        'Cancelar la eliminación en la aplicación, si aún tienes la sesión iniciada: Perfil → Acciones de la cuenta → Cancelar eliminación.',
      supportBullet: (support: string) =>
        `Si cerraste sesión, escribe a ${support} para cancelar.`,
      permanentDeletionMessage: (daysLabel: string) =>
        `Después de <strong>${daysLabel}</strong>, tu cuenta, tus operaciones y tus diarios se <strong>eliminarán de forma permanente</strong> y no podrán recuperarse. Es posible que los archivos adjuntos se borren más tarde mediante tareas en segundo plano. Los comentarios que nos enviaste y algunos registros de seguridad pueden conservarse.`,
      calendarMessage:
        'También hemos adjuntado un evento de calendario para la fecha de eliminación programada, para ayudarte a llevar el control.',
      securityNotice: (support: string) =>
        `Escribe de inmediato a ${support} y te ayudaremos a cancelarla.`,
      footerTeam: 'Equipo de soporte de Zenlot',
      icsSummary: 'Eliminación de cuenta de Zenlot',
      icsDescription: (deletionDateDisplay: string, support: string) =>
        `Tu cuenta de Zenlot está programada para eliminarse el ${deletionDateDisplay}. Para cancelar, usa Perfil en la aplicación si aún tienes la sesión iniciada, o escribe a ${support} antes de esa fecha.`,
      gracePeriodLabel: (days: number) => `${days} día${days === 1 ? '' : 's'}`,
    },
    hi: {
      subject: 'ज़रूरी: अकाउंट डिलीट होने की सूचना',
      headline: 'अकाउंट डिलीट होना तय है',
      dateLabel: 'डिलीट होने की तारीख',
      unexpected: 'डिलीट करने को नहीं कहा था?',
      greeting: 'नमस्ते',
      scheduledMessage: 'आपका Zenlot अकाउंट डिलीट होना तय है।',
      gracePeriodIntro: 'उस तारीख से पहले आप ये कर सकते हैं:',
      restoreBullet:
        'अगर आप अब भी साइन इन हैं, तो ऐप में डिलीट करना रद्द करें: प्रोफ़ाइल → अकाउंट के काम → डिलीट करना रद्द करें।',
      supportBullet: (support: string) =>
        `अगर आप साइन आउट कर चुके हैं, तो रद्द करने के लिए ${support} पर ईमेल करें।`,
      permanentDeletionMessage: (daysLabel: string) =>
        `<strong>${daysLabel}</strong> के बाद आपका अकाउंट, ट्रेड और जर्नल <strong>हमेशा के लिए डिलीट</strong> हो जाएँगे और वापस नहीं आ पाएँगे। अटैचमेंट फ़ाइलें बैकग्राउंड जॉब बाद में हटा सकते हैं। आपके भेजे गए फ़ीडबैक और कुछ सुरक्षा रिकॉर्ड रखे जा सकते हैं।`,
      calendarMessage: 'याद रखने के लिए एक कैलेंडर इवेंट साथ में जोड़ा गया है।',
      securityNotice: (support: string) =>
        `तुरंत ${support} पर ईमेल करें। हम इसे रद्द करने में आपकी मदद करेंगे।`,
      footerTeam: 'Zenlot सपोर्ट टीम',
      icsSummary: 'Zenlot अकाउंट डिलीट होना',
      icsDescription: (deletionDateDisplay: string, support: string) =>
        `आपका Zenlot अकाउंट ${deletionDateDisplay} को डिलीट होना तय है। रद्द करने के लिए, अगर आप अब भी साइन इन हैं तो ऐप में प्रोफ़ाइल पर जाएँ, या उससे पहले ${support} पर ईमेल करें।`,
      gracePeriodLabel: (days: number) => `${days} दिन`,
    },
  } satisfies Record<SupportedEmailLanguage, Record<string, unknown>>;

  const copy = copyByLanguage[supportedLanguage];

  const deletionDateDisplay = deleteScheduledFor.toLocaleString(locale, {
    timeZone,
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });

  const formatIcsDate = (date: Date): string =>
    date
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d{3}Z$/, 'Z');

  // RFC 5545: commas, semicolons and backslashes are special in TEXT values.
  const escapeIcsText = (text: string): string =>
    text.replace(/[\\;,]/g, '\\$&').replace(/\r?\n/g, '\\n');

  const uid = `zenlot-deletion-${Buffer.from(email).toString('hex')}`;
  const eventStart = deleteScheduledFor;
  const eventEnd = new Date(deleteScheduledFor.getTime() + 15 * 60 * 1000);
  const daysLabel = copy.gracePeriodLabel(gracePeriodDays);

  const icsBody = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Zenlot//Account Deletion//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${formatIcsDate(now)}`,
    `DTSTART:${formatIcsDate(eventStart)}`,
    `DTEND:${formatIcsDate(eventEnd)}`,
    `SUMMARY:${copy.icsSummary}`,
    `DESCRIPTION:${escapeIcsText(copy.icsDescription(deletionDateDisplay, supportEmail))}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  const safeSupport = escapeHtml(supportEmail);
  const supportLink = `<a href="mailto:${safeSupport}">${safeSupport}</a>`;

  const html = renderCustomerEmail(
    supportedLanguage,
    'security',
    copy.subject,
    copy.headline,
    [
      emailParagraph(
        `${copy.greeting} <strong>${toHtmlName(userName)}</strong>,`,
      ),
      emailParagraph(copy.scheduledMessage),
      emailPanel(
        copy.dateLabel,
        `${deletionDateDisplay}<br>${daysLabel}`,
        'amber',
      ),
      emailParagraph(copy.gracePeriodIntro),
      emailList([copy.restoreBullet, copy.supportBullet(supportLink)]),
      emailParagraph(copy.permanentDeletionMessage(daysLabel)),
      emailParagraph(copy.calendarMessage),
      emailPanel(copy.unexpected, copy.securityNotice(supportLink), 'amber'),
    ].join(''),
  );

  return {
    subject: copy.subject,
    html,
    replyTo: supportEmail,
    attachments: [
      {
        filename: 'zenlot-account-deletion.ics',
        content: Buffer.from(icsBody).toString('base64'),
        contentType: 'text/calendar; charset=utf-8',
        disposition: 'attachment',
        encoding: 'base64',
      },
    ],
  };
};
