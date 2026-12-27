export interface IJournal {
  id: string;
  userId: string;
  symbol: string;
  plainText?: string;
  editorState?: string;
  reflection?: string | null;
  reflectionPlainText?: string | null;
  reflectedAt?: Date | null;
  author?: object;
  tradeId?: string;
  tags: string[];
  attachmentCount?: number;
  createdAt: Date;
  updatedAt: Date;
  isPinned?: boolean;
  isArchived?: boolean;
  isFavorite?: boolean;
  trade?: {
    id: string;
    status: string;
    execution: string;
    pnl: number | null;
  } | null;
}
