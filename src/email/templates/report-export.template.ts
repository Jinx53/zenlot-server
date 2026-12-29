import {
  emailButton,
  emailList,
  emailPanel,
  emailParagraph,
  renderCustomerEmail,
} from './customer-email-card';
import {
  getLocaleForLanguage,
  resolveSupportedEmailLanguage,
  type SupportedEmailLanguage,
} from './language.util';
import { escapeHtml, toHtmlName } from './name.util';

export interface ReportExportEmailDetails {
  fname: string;
  /** Localized names of the sheets in the file. */
  reportNames: string[];
  /** Inclusive local dates, YYYY-MM-DD. */
  fromDate: string;
  toDate: string;
  language: string;
  supportEmail: string;
}

type Template = { subject: string; html: string };

const formatDay = (ymd: string, language: SupportedEmailLanguage) =>
  new Intl.DateTimeFormat(getLocaleForLanguage(language), {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(new Date(`${ymd}T00:00:00Z`));

const formatMoment = (
  instant: Date,
  timeZone: string,
  language: SupportedEmailLanguage,
) =>
  new Intl.DateTimeFormat(getLocaleForLanguage(language), {
    timeZone,
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(instant);

const READY_COPY = {
  en: {
    subject: 'Your Zenlot report is ready',
    headline: 'Your report is ready',
    greeting: 'Hi',
    intro: 'Your Excel export is ready to download.',
    range: 'Date range',
    includes: 'Sheets in the file:',
    button: 'Download your report',
    expiry: (when: string) =>
      `This link works for 24 hours, until <strong>${when}</strong>. After that the file is deleted, and you can request a new export in the app.`,
    fallback:
      'If the button doesn’t open, copy and paste this link into your browser:',
    privacyLabel: 'Keep this link to yourself',
    privacy:
      'Anyone with the link can download your trading records until it expires. If you didn’t request this export, you can ignore this email, and contact',
  },
  fr: {
    subject: 'Votre rapport Zenlot est prêt',
    headline: 'Votre rapport est prêt',
    greeting: 'Bonjour',
    intro: 'Votre export Excel est prêt à être téléchargé.',
    range: 'Période',
    includes: 'Feuilles du fichier :',
    button: 'Télécharger votre rapport',
    expiry: (when: string) =>
      `Ce lien fonctionne pendant 24 heures, jusqu’au <strong>${when}</strong>. Ensuite, le fichier est supprimé et vous pouvez demander un nouvel export dans l’application.`,
    fallback:
      'Si le bouton ne fonctionne pas, copiez ce lien dans votre navigateur :',
    privacyLabel: 'Gardez ce lien pour vous',
    privacy:
      'Toute personne disposant du lien peut télécharger votre historique de trading jusqu’à son expiration. Si vous n’avez pas demandé cet export, ignorez cet e-mail et contactez',
  },
  es: {
    subject: 'Tu informe de Zenlot está listo',
    headline: 'Tu informe está listo',
    greeting: 'Hola',
    intro: 'Tu exportación de Excel está lista para descargar.',
    range: 'Período',
    includes: 'Hojas del archivo:',
    button: 'Descargar tu informe',
    expiry: (when: string) =>
      `Este enlace funciona durante 24 horas, hasta el <strong>${when}</strong>. Después, el archivo se elimina y puedes pedir una nueva exportación en la app.`,
    fallback: 'Si el botón no funciona, copia este enlace en tu navegador:',
    privacyLabel: 'No compartas este enlace',
    privacy:
      'Cualquier persona con el enlace puede descargar tu historial de trading hasta que caduque. Si no pediste esta exportación, ignora este correo y escríbenos a',
  },
  hi: {
    subject: 'आपकी Zenlot रिपोर्ट तैयार है',
    headline: 'आपकी रिपोर्ट तैयार है',
    greeting: 'नमस्ते',
    intro: 'आपका Excel एक्सपोर्ट डाउनलोड के लिए तैयार है।',
    range: 'तारीख की रेंज',
    includes: 'फ़ाइल में शीट:',
    button: 'अपनी रिपोर्ट डाउनलोड करें',
    expiry: (when: string) =>
      `यह लिंक 24 घंटे, <strong>${when}</strong> तक काम करेगा। इसके बाद फ़ाइल डिलीट हो जाएगी, और आप ऐप में नया एक्सपोर्ट माँग सकते हैं।`,
    fallback:
      'अगर बटन न खुले, तो यह लिंक कॉपी करके अपने ब्राउज़र में पेस्ट करें:',
    privacyLabel: 'यह लिंक किसी से शेयर न करें',
    privacy:
      'लिंक एक्सपायर होने तक जिसके पास भी यह लिंक है, वह आपके ट्रेडिंग रिकॉर्ड डाउनलोड कर सकता है। अगर आपने यह एक्सपोर्ट नहीं माँगा था, तो इस ईमेल को अनदेखा करें और संपर्क करें:',
  },
} satisfies Record<SupportedEmailLanguage, Record<string, unknown>>;

/** The emailed 24-hour download link for a finished export (SCRUM-101). */
export function buildReportExportReadyTemplate(
  details: ReportExportEmailDetails & {
    downloadUrl: string;
    expiresAt: Date;
    timeZone: string;
  },
): Template {
  const language = resolveSupportedEmailLanguage(details.language);
  const copy = READY_COPY[language];
  const url = escapeHtml(details.downloadUrl);
  const support = escapeHtml(details.supportEmail);
  const range = `${formatDay(details.fromDate, language)} – ${formatDay(details.toDate, language)}`;
  const html = renderCustomerEmail(
    language,
    'reports',
    copy.subject,
    copy.headline,
    [
      emailParagraph(
        `${copy.greeting} <strong>${toHtmlName(details.fname)}</strong>,`,
      ),
      emailParagraph(copy.intro),
      emailParagraph(`<strong>${copy.range}:</strong> ${escapeHtml(range)}`),
      emailParagraph(copy.includes),
      emailList(details.reportNames.map(escapeHtml)),
      emailButton(copy.button, url),
      emailParagraph(
        copy.expiry(
          escapeHtml(
            formatMoment(details.expiresAt, details.timeZone, language),
          ),
        ),
      ),
      emailParagraph(
        `${copy.fallback}<br><a href="${url}" style="overflow-wrap:anywhere;word-break:break-word;color:#1857a7;">${url}</a>`,
      ),
      emailPanel(
        copy.privacyLabel,
        `${copy.privacy} <a href="mailto:${support}">${support}</a>.`,
        'amber',
      ),
    ].join(''),
  );
  return { subject: copy.subject, html };
}

const PROBLEM_COPY = {
  en: {
    subject: 'We couldn’t create your Zenlot report',
    headline: 'Your report wasn’t created',
    greeting: 'Hi',
    tooLarge: (rows: string, max: string) =>
      `Your export would have about ${rows} rows, more than the ${max} rows one file can hold.`,
    tooLargeContent:
      'Your export has more notes and journal text than one file can hold.',
    tooLargeBytes: (mb: string) =>
      `Your file would be larger than ${mb} MB, the most one export can hold.`,
    tooLargeFix:
      'Try a shorter date range, or leave out Trade history or Journal, which are usually the largest. You can also split the period into a few smaller exports.',
    failed: 'Something went wrong on our side while creating your file.',
    failedFix:
      'Nothing was sent and nothing changed in your account. Please try again from Profile, then Export reports.',
    button: 'Open Zenlot',
    help: 'Need a hand? Contact',
  },
  fr: {
    subject: 'Nous n’avons pas pu créer votre rapport Zenlot',
    headline: 'Votre rapport n’a pas été créé',
    greeting: 'Bonjour',
    tooLarge: (rows: string, max: string) =>
      `Votre export compterait environ ${rows} lignes, soit plus que les ${max} lignes qu’un fichier peut contenir.`,
    tooLargeContent:
      'Votre export contient plus de notes et de texte de journal qu’un fichier peut en contenir.',
    tooLargeBytes: (mb: string) =>
      `Votre fichier dépasserait ${mb} Mo, la taille maximale d’un export.`,
    tooLargeFix:
      'Essayez une période plus courte, ou retirez l’historique des trades ou le journal, qui sont souvent les plus volumineux. Vous pouvez aussi découper la période en plusieurs exports.',
    failed:
      'Un problème est survenu de notre côté pendant la création de votre fichier.',
    failedFix:
      'Rien n’a été envoyé et votre compte n’a pas changé. Réessayez depuis Profil, puis Exporter les rapports.',
    button: 'Ouvrir Zenlot',
    help: 'Besoin d’aide ? Contactez',
  },
  es: {
    subject: 'No pudimos crear tu informe de Zenlot',
    headline: 'Tu informe no se creó',
    greeting: 'Hola',
    tooLarge: (rows: string, max: string) =>
      `Tu exportación tendría unas ${rows} filas, más de las ${max} filas que admite un archivo.`,
    tooLargeContent:
      'Tu exportación tiene más notas y texto del diario de lo que admite un archivo.',
    tooLargeBytes: (mb: string) =>
      `Tu archivo superaría los ${mb} MB, el máximo que admite una exportación.`,
    tooLargeFix:
      'Prueba con un período más corto, o quita el historial de operaciones o el diario, que suelen ser los más grandes. También puedes dividir el período en varias exportaciones.',
    failed: 'Algo falló de nuestro lado al crear tu archivo.',
    failedFix:
      'No se envió nada y tu cuenta no cambió. Inténtalo de nuevo desde Perfil, luego Exportar informes.',
    button: 'Abrir Zenlot',
    help: '¿Necesitas ayuda? Escríbenos a',
  },
  hi: {
    subject: 'हम आपकी Zenlot रिपोर्ट नहीं बना पाए',
    headline: 'आपकी रिपोर्ट नहीं बनी',
    greeting: 'नमस्ते',
    tooLarge: (rows: string, max: string) =>
      `आपके एक्सपोर्ट में लगभग ${rows} रो होतीं, जो एक फ़ाइल की ${max} रो की सीमा से ज़्यादा है।`,
    tooLargeContent:
      'आपके एक्सपोर्ट में इतने नोट्स और जर्नल टेक्स्ट हैं जितने एक फ़ाइल में नहीं आ सकते।',
    tooLargeBytes: (mb: string) =>
      `आपकी फ़ाइल ${mb} MB से बड़ी हो जाती, जो एक एक्सपोर्ट की सबसे बड़ी सीमा है।`,
    tooLargeFix:
      'छोटी तारीख की रेंज चुनें, या ट्रेड हिस्ट्री या जर्नल हटा दें, जो आमतौर पर सबसे बड़े होते हैं। आप अवधि को कुछ छोटे एक्सपोर्ट में भी बाँट सकते हैं।',
    failed: 'आपकी फ़ाइल बनाते समय हमारी तरफ़ से कुछ गड़बड़ हो गई।',
    failedFix:
      'कुछ भी नहीं भेजा गया और आपके अकाउंट में कुछ नहीं बदला। कृपया प्रोफ़ाइल, फिर रिपोर्ट एक्सपोर्ट करें से दोबारा कोशिश करें।',
    button: 'Zenlot खोलें',
    help: 'मदद चाहिए? संपर्क करें:',
  },
} satisfies Record<SupportedEmailLanguage, Record<string, unknown>>;

/**
 * Tells the trader an export they were waiting for won't arrive, and what to
 * do next, so nobody waits for a link that never comes.
 */
export function buildReportExportProblemTemplate(
  details: Pick<
    ReportExportEmailDetails,
    'fname' | 'language' | 'supportEmail'
  > & {
    reason: 'too_large' | 'failed';
    limitKind?: 'rows' | 'text' | 'bytes';
    rowCount?: number;
    maxRows?: number;
    maxBytes?: number;
    appUrl: string;
  },
): Template {
  const language = resolveSupportedEmailLanguage(details.language);
  const copy = PROBLEM_COPY[language];
  const locale = getLocaleForLanguage(language);
  const n = (v: number | undefined) =>
    new Intl.NumberFormat(locale).format(v ?? 0);
  const support = escapeHtml(details.supportEmail);
  const body =
    details.reason === 'too_large'
      ? [
          emailParagraph(
            details.limitKind === 'bytes'
              ? copy.tooLargeBytes(
                  n(Math.round((details.maxBytes ?? 0) / (1024 * 1024))),
                )
              : details.limitKind === 'text' || details.rowCount === undefined
                ? copy.tooLargeContent
                : copy.tooLarge(n(details.rowCount), n(details.maxRows)),
          ),
          emailParagraph(copy.tooLargeFix),
        ]
      : [emailParagraph(copy.failed), emailParagraph(copy.failedFix)];
  const html = renderCustomerEmail(
    language,
    'reports',
    copy.subject,
    copy.headline,
    [
      emailParagraph(
        `${copy.greeting} <strong>${toHtmlName(details.fname)}</strong>,`,
      ),
      ...body,
      emailButton(copy.button, escapeHtml(details.appUrl)),
      emailParagraph(
        `${copy.help} <a href="mailto:${support}">${support}</a>.`,
      ),
    ].join(''),
  );
  return { subject: copy.subject, html };
}
