import { resolveSupportedLanguage } from '../utils/locale.util';
import type { SupportedLanguage } from '../utils/locale.util';
import { escapeHtml } from '../email/templates/name.util';

export type ExportPageKind = 'expired' | 'invalid' | 'unavailable';

const COPY: Record<
  SupportedLanguage,
  Record<ExportPageKind, { title: string; body: string }> & {
    button: string;
    steps: string;
  }
> = {
  en: {
    expired: {
      title: 'This download link has expired',
      body: 'Export links work for 24 hours. After that the file is deleted to keep your trading records private.',
    },
    invalid: {
      title: 'This download link isn’t valid',
      body: 'The link may be incomplete. Open it straight from the email, or request a new export.',
    },
    unavailable: {
      title: 'Your file isn’t available right now',
      body: 'We couldn’t reach your file. Try the link from the email again in a few minutes.',
    },
    steps:
      'To get a fresh file, open Zenlot and go to Profile, then Export reports.',
    button: 'Request a new export',
  },
  fr: {
    expired: {
      title: 'Ce lien de téléchargement a expiré',
      body: 'Les liens d’export fonctionnent pendant 24 heures. Ensuite, le fichier est supprimé pour protéger votre historique de trading.',
    },
    invalid: {
      title: 'Ce lien de téléchargement n’est pas valide',
      body: 'Le lien est peut-être incomplet. Ouvrez-le directement depuis l’e-mail, ou demandez un nouvel export.',
    },
    unavailable: {
      title: 'Votre fichier n’est pas disponible pour le moment',
      body: 'Nous n’avons pas pu accéder à votre fichier. Réessayez le lien de l’e-mail dans quelques minutes.',
    },
    steps:
      'Pour obtenir un nouveau fichier, ouvrez Zenlot puis Profil, Exporter les rapports.',
    button: 'Demander un nouvel export',
  },
  es: {
    expired: {
      title: 'Este enlace de descarga caducó',
      body: 'Los enlaces de exportación funcionan durante 24 horas. Después, el archivo se elimina para proteger tu historial de trading.',
    },
    invalid: {
      title: 'Este enlace de descarga no es válido',
      body: 'Puede que el enlace esté incompleto. Ábrelo directamente desde el correo o pide una nueva exportación.',
    },
    unavailable: {
      title: 'Tu archivo no está disponible ahora',
      body: 'No pudimos acceder a tu archivo. Vuelve a probar el enlace del correo en unos minutos.',
    },
    steps:
      'Para obtener un archivo nuevo, abre Zenlot y ve a Perfil, luego Exportar informes.',
    button: 'Pedir una nueva exportación',
  },
  hi: {
    expired: {
      title: 'यह डाउनलोड लिंक एक्सपायर हो गया है',
      body: 'एक्सपोर्ट लिंक 24 घंटे तक काम करते हैं। इसके बाद आपके ट्रेडिंग रिकॉर्ड को प्राइवेट रखने के लिए फ़ाइल डिलीट कर दी जाती है।',
    },
    invalid: {
      title: 'यह डाउनलोड लिंक मान्य नहीं है',
      body: 'हो सकता है लिंक अधूरा हो। इसे सीधे ईमेल से खोलें, या नया एक्सपोर्ट माँगें।',
    },
    unavailable: {
      title: 'आपकी फ़ाइल अभी उपलब्ध नहीं है',
      body: 'हम आपकी फ़ाइल तक नहीं पहुँच पाए। कुछ मिनट बाद ईमेल वाला लिंक फिर से आज़माएँ।',
    },
    steps:
      'नई फ़ाइल पाने के लिए Zenlot खोलें और प्रोफ़ाइल, फिर रिपोर्ट एक्सपोर्ट करें पर जाएँ।',
    button: 'नया एक्सपोर्ट माँगें',
  },
};

/** Language from the export, else the browser's first Accept-Language tag. */
export function pageLanguage(
  exportLanguage: string | null | undefined,
  acceptLanguage: string | undefined,
): SupportedLanguage {
  if (exportLanguage) return resolveSupportedLanguage(exportLanguage);
  return resolveSupportedLanguage(acceptLanguage?.split(',')[0]);
}

/**
 * The page an emailed export link shows when it can't download: expired,
 * not valid, or storage briefly unreachable. Each offers a way to get a new
 * export (SCRUM-101).
 */
export function renderExportPage(
  kind: ExportPageKind,
  language: SupportedLanguage,
  appUrl: string,
): string {
  const copy = COPY[language];
  const { title, body } = copy[kind];
  const url = escapeHtml(appUrl);
  return `<!doctype html>
<html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head>
<body style="margin:0;background:#f7f9fc;font-family:Arial,sans-serif;color:#172943;">
<main style="max-width:520px;margin:48px auto;padding:28px 24px;background:#fff;border:1px solid #dce4ef;border-top:4px solid #1a73e8;border-radius:12px;">
<p style="margin:0 0 18px;font-size:22px;font-weight:bold;">Zenlot</p>
<h1 style="margin:0 0 14px;font-size:24px;line-height:32px;">${title}</h1>
<p style="margin:0 0 14px;font-size:16px;line-height:24px;color:#3e4d64;">${body}</p>
${
  kind === 'unavailable'
    ? ''
    : `<p style="margin:0 0 20px;font-size:16px;line-height:24px;color:#3e4d64;">${copy.steps}</p>
<p style="margin:0;"><a href="${url}" style="display:inline-block;background:#155fcc;color:#fff;border-radius:7px;padding:12px 19px;font-size:16px;font-weight:bold;text-decoration:none;">${copy.button}</a></p>`
}
</main></body></html>`;
}
