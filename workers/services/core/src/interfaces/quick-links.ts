export interface QuickLinkRecord {
  id: string;
  title: string;
  url: string;
  description: string;
  category: string;
  iconUrl: string | null;
  sortOrder: number;
  enabled: boolean;
  createdBy: number;
  updatedBy: number;
  createdAt: number;
  updatedAt: number;
}

export interface PublicQuickLink {
  id: string;
  title: string;
  url: string;
  description: string;
  category: string;
  iconUrl: string | null;
  sortOrder: number;
}

export interface QuickLinkRepository {
  listPublic(): Promise<QuickLinkRecord[]>;
  listAll(): Promise<QuickLinkRecord[]>;
  count(): Promise<number>;
  findById(id: string): Promise<QuickLinkRecord | null>;
  findByUrl(url: string): Promise<QuickLinkRecord | null>;
  create(record: QuickLinkRecord): Promise<void>;
  update(record: QuickLinkRecord): Promise<boolean>;
  remove(id: string): Promise<boolean>;
}
