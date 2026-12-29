import type { SupportedLanguage } from '../../utils/locale.util';
import type { ExportReport } from '../export.constants';

/**
 * Sheet names and column headings in the trader's language. Sheet names stay
 * under Excel's 31-character limit and avoid the characters it forbids.
 */
export interface SheetStrings {
  sheets: Record<ExportReport, string>;
  yes: string;
  no: string;
  sides: { buy: string; sell: string };
  statuses: {
    open: string;
    closed: string;
    closed_in_profit: string;
    closed_in_loss: string;
    reached_tp: string;
    reached_sl: string;
  };
  sources: { manual: string; file_import: string };
  notRecorded: string;
  trade: {
    opened: string;
    closed: string;
    symbol: string;
    side: string;
    lot: string;
    entry: string;
    stopLoss: string;
    takeProfit: string;
    closePrice: string;
    status: string;
    pips: string;
    rr: string;
    pnl: string;
    currency: string;
    source: string;
    tags: string;
    note: string;
    reflection: string;
  };
  journal: {
    created: string;
    updated: string;
    symbol: string;
    title: string;
    linkedTrade: string;
    tags: string;
    favorite: string;
    pinned: string;
    archived: string;
    note: string;
    reflection: string;
  };
  calendar: {
    date: string;
    currency: string;
    closedTrades: string;
    wins: string;
    losses: string;
    breakEven: string;
    netPnl: string;
    pnlNotRecorded: string;
  };
  analytics: {
    summaryTitle: string;
    bySymbolTitle: string;
    currency: string;
    symbol: string;
    closedTrades: string;
    wins: string;
    losses: string;
    winRate: string;
    netPnl: string;
    grossProfit: string;
    grossLoss: string;
    profitFactor: string;
    averageWin: string;
    averageLoss: string;
    largestWin: string;
    largestLoss: string;
    averageR: string;
    pnlNotRecorded: string;
    empty: string;
  };
  /** Shown in an empty sheet so it doesn't look broken. */
  emptySheet: string;
}

const en: SheetStrings = {
  sheets: {
    trade_history: 'Trade history',
    journal: 'Journal',
    calendar: 'Calendar',
    analytics: 'Analytics',
  },
  yes: 'Yes',
  no: 'No',
  sides: { buy: 'Buy', sell: 'Sell' },
  statuses: {
    open: 'Open',
    closed: 'Closed',
    closed_in_profit: 'Closed in profit',
    closed_in_loss: 'Closed in loss',
    reached_tp: 'Take profit hit',
    reached_sl: 'Stop loss hit',
  },
  sources: { manual: 'Manual', file_import: 'MT4 import' },
  notRecorded: 'Not recorded',
  trade: {
    opened: 'Opened',
    closed: 'Closed',
    symbol: 'Symbol',
    side: 'Side',
    lot: 'Lot size',
    entry: 'Entry',
    stopLoss: 'Stop loss',
    takeProfit: 'Take profit',
    closePrice: 'Close price',
    status: 'Status',
    pips: 'Pips',
    rr: 'R:R',
    pnl: 'P/L',
    currency: 'Currency',
    source: 'Source',
    tags: 'Tags',
    note: 'Note',
    reflection: 'Reflection',
  },
  journal: {
    created: 'Created',
    updated: 'Updated',
    symbol: 'Symbol',
    title: 'Title',
    linkedTrade: 'Linked to a trade',
    tags: 'Tags',
    favorite: 'Favorite',
    pinned: 'Pinned',
    archived: 'Archived',
    note: 'Note',
    reflection: 'Reflection',
  },
  calendar: {
    date: 'Date',
    currency: 'Currency',
    closedTrades: 'Closed trades',
    wins: 'Wins',
    losses: 'Losses',
    breakEven: 'Break-even',
    netPnl: 'Net P/L',
    pnlNotRecorded: 'P/L not recorded',
  },
  analytics: {
    summaryTitle: 'Summary',
    bySymbolTitle: 'By symbol',
    currency: 'Currency',
    symbol: 'Symbol',
    closedTrades: 'Closed trades',
    wins: 'Wins',
    losses: 'Losses',
    winRate: 'Win rate',
    netPnl: 'Net P/L',
    grossProfit: 'Gross profit',
    grossLoss: 'Gross loss',
    profitFactor: 'Profit factor',
    averageWin: 'Average win',
    averageLoss: 'Average loss',
    largestWin: 'Largest win',
    largestLoss: 'Largest loss',
    averageR: 'Average R:R',
    pnlNotRecorded: 'P/L not recorded',
    empty: 'No closed trades in this date range.',
  },
  emptySheet: 'Nothing recorded in this date range.',
};

const fr: SheetStrings = {
  sheets: {
    trade_history: 'Historique des trades',
    journal: 'Journal',
    calendar: 'Calendrier',
    analytics: 'Statistiques',
  },
  yes: 'Oui',
  no: 'Non',
  sides: { buy: 'Achat', sell: 'Vente' },
  statuses: {
    open: 'Ouvert',
    closed: 'Clôturé',
    closed_in_profit: 'Clôturé en gain',
    closed_in_loss: 'Clôturé en perte',
    reached_tp: 'Take profit atteint',
    reached_sl: 'Stop loss atteint',
  },
  sources: { manual: 'Manuel', file_import: 'Import MT4' },
  notRecorded: 'Non enregistré',
  trade: {
    opened: 'Ouverture',
    closed: 'Clôture',
    symbol: 'Symbole',
    side: 'Sens',
    lot: 'Taille du lot',
    entry: 'Entrée',
    stopLoss: 'Stop loss',
    takeProfit: 'Take profit',
    closePrice: 'Prix de clôture',
    status: 'Statut',
    pips: 'Pips',
    rr: 'R:R',
    pnl: 'P/L',
    currency: 'Devise',
    source: 'Source',
    tags: 'Tags',
    note: 'Note',
    reflection: 'Réflexion',
  },
  journal: {
    created: 'Création',
    updated: 'Modification',
    symbol: 'Symbole',
    title: 'Titre',
    linkedTrade: 'Lié à un trade',
    tags: 'Tags',
    favorite: 'Favori',
    pinned: 'Épinglé',
    archived: 'Archivé',
    note: 'Note',
    reflection: 'Réflexion',
  },
  calendar: {
    date: 'Date',
    currency: 'Devise',
    closedTrades: 'Trades clôturés',
    wins: 'Gagnants',
    losses: 'Perdants',
    breakEven: 'À l’équilibre',
    netPnl: 'P/L net',
    pnlNotRecorded: 'P/L non enregistré',
  },
  analytics: {
    summaryTitle: 'Résumé',
    bySymbolTitle: 'Par symbole',
    currency: 'Devise',
    symbol: 'Symbole',
    closedTrades: 'Trades clôturés',
    wins: 'Gagnants',
    losses: 'Perdants',
    winRate: 'Taux de réussite',
    netPnl: 'P/L net',
    grossProfit: 'Gains bruts',
    grossLoss: 'Pertes brutes',
    profitFactor: 'Facteur de profit',
    averageWin: 'Gain moyen',
    averageLoss: 'Perte moyenne',
    largestWin: 'Plus gros gain',
    largestLoss: 'Plus grosse perte',
    averageR: 'R:R moyen',
    pnlNotRecorded: 'P/L non enregistré',
    empty: 'Aucun trade clôturé sur cette période.',
  },
  emptySheet: 'Rien d’enregistré sur cette période.',
};

const es: SheetStrings = {
  sheets: {
    trade_history: 'Historial de operaciones',
    journal: 'Diario',
    calendar: 'Calendario',
    analytics: 'Estadísticas',
  },
  yes: 'Sí',
  no: 'No',
  sides: { buy: 'Compra', sell: 'Venta' },
  statuses: {
    open: 'Abierta',
    closed: 'Cerrada',
    closed_in_profit: 'Cerrada con ganancia',
    closed_in_loss: 'Cerrada con pérdida',
    reached_tp: 'Take profit alcanzado',
    reached_sl: 'Stop loss alcanzado',
  },
  sources: { manual: 'Manual', file_import: 'Importación MT4' },
  notRecorded: 'No registrado',
  trade: {
    opened: 'Apertura',
    closed: 'Cierre',
    symbol: 'Símbolo',
    side: 'Dirección',
    lot: 'Tamaño del lote',
    entry: 'Entrada',
    stopLoss: 'Stop loss',
    takeProfit: 'Take profit',
    closePrice: 'Precio de cierre',
    status: 'Estado',
    pips: 'Pips',
    rr: 'R:R',
    pnl: 'P/L',
    currency: 'Moneda',
    source: 'Origen',
    tags: 'Etiquetas',
    note: 'Nota',
    reflection: 'Reflexión',
  },
  journal: {
    created: 'Creación',
    updated: 'Actualización',
    symbol: 'Símbolo',
    title: 'Título',
    linkedTrade: 'Vinculada a una operación',
    tags: 'Etiquetas',
    favorite: 'Favorita',
    pinned: 'Fijada',
    archived: 'Archivada',
    note: 'Nota',
    reflection: 'Reflexión',
  },
  calendar: {
    date: 'Fecha',
    currency: 'Moneda',
    closedTrades: 'Operaciones cerradas',
    wins: 'Ganadoras',
    losses: 'Perdedoras',
    breakEven: 'En equilibrio',
    netPnl: 'P/L neto',
    pnlNotRecorded: 'P/L no registrado',
  },
  analytics: {
    summaryTitle: 'Resumen',
    bySymbolTitle: 'Por símbolo',
    currency: 'Moneda',
    symbol: 'Símbolo',
    closedTrades: 'Operaciones cerradas',
    wins: 'Ganadoras',
    losses: 'Perdedoras',
    winRate: 'Tasa de acierto',
    netPnl: 'P/L neto',
    grossProfit: 'Ganancia bruta',
    grossLoss: 'Pérdida bruta',
    profitFactor: 'Factor de beneficio',
    averageWin: 'Ganancia media',
    averageLoss: 'Pérdida media',
    largestWin: 'Mayor ganancia',
    largestLoss: 'Mayor pérdida',
    averageR: 'R:R medio',
    pnlNotRecorded: 'P/L no registrado',
    empty: 'No hay operaciones cerradas en este período.',
  },
  emptySheet: 'No hay nada registrado en este período.',
};

const hi: SheetStrings = {
  sheets: {
    trade_history: 'ट्रेड हिस्ट्री',
    journal: 'जर्नल',
    calendar: 'कैलेंडर',
    analytics: 'एनालिटिक्स',
  },
  yes: 'हाँ',
  no: 'नहीं',
  sides: { buy: 'बाय', sell: 'सेल' },
  statuses: {
    open: 'खुला',
    closed: 'बंद',
    closed_in_profit: 'मुनाफ़े में बंद',
    closed_in_loss: 'नुकसान में बंद',
    reached_tp: 'टेक प्रॉफ़िट हिट',
    reached_sl: 'स्टॉप लॉस हिट',
  },
  sources: { manual: 'मैनुअल', file_import: 'MT4 इंपोर्ट' },
  notRecorded: 'दर्ज नहीं',
  trade: {
    opened: 'खुला',
    closed: 'बंद',
    symbol: 'सिंबल',
    side: 'दिशा',
    lot: 'लॉट साइज़',
    entry: 'एंट्री',
    stopLoss: 'स्टॉप लॉस',
    takeProfit: 'टेक प्रॉफ़िट',
    closePrice: 'क्लोज़ प्राइस',
    status: 'स्टेटस',
    pips: 'पिप्स',
    rr: 'R:R',
    pnl: 'P/L',
    currency: 'करेंसी',
    source: 'सोर्स',
    tags: 'टैग',
    note: 'नोट',
    reflection: 'रिफ़्लेक्शन',
  },
  journal: {
    created: 'बनाया गया',
    updated: 'अपडेट किया गया',
    symbol: 'सिंबल',
    title: 'टाइटल',
    linkedTrade: 'ट्रेड से जुड़ा',
    tags: 'टैग',
    favorite: 'फ़ेवरेट',
    pinned: 'पिन किया गया',
    archived: 'आर्काइव किया गया',
    note: 'नोट',
    reflection: 'रिफ़्लेक्शन',
  },
  calendar: {
    date: 'तारीख',
    currency: 'करेंसी',
    closedTrades: 'बंद ट्रेड',
    wins: 'जीत',
    losses: 'हार',
    breakEven: 'ब्रेक-ईवन',
    netPnl: 'नेट P/L',
    pnlNotRecorded: 'P/L दर्ज नहीं',
  },
  analytics: {
    summaryTitle: 'सारांश',
    bySymbolTitle: 'सिंबल के हिसाब से',
    currency: 'करेंसी',
    symbol: 'सिंबल',
    closedTrades: 'बंद ट्रेड',
    wins: 'जीत',
    losses: 'हार',
    winRate: 'जीत की दर',
    netPnl: 'नेट P/L',
    grossProfit: 'कुल मुनाफ़ा',
    grossLoss: 'कुल नुकसान',
    profitFactor: 'प्रॉफ़िट फ़ैक्टर',
    averageWin: 'औसत जीत',
    averageLoss: 'औसत नुकसान',
    largestWin: 'सबसे बड़ी जीत',
    largestLoss: 'सबसे बड़ा नुकसान',
    averageR: 'औसत R:R',
    pnlNotRecorded: 'P/L दर्ज नहीं',
    empty: 'इस तारीख की रेंज में कोई बंद ट्रेड नहीं है।',
  },
  emptySheet: 'इस तारीख की रेंज में कुछ दर्ज नहीं है।',
};

export const SHEET_STRINGS: Record<SupportedLanguage, SheetStrings> = {
  en,
  fr,
  es,
  hi,
};
