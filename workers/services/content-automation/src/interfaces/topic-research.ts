/** Only published, public counters. Never load visitor rows or comment authors. */
export interface PublishedSample {
  id: number;
  title: string;
  views: number;
  publishedAt: string;
}
export interface PeerSample {
  title: string;
  platform: string;
  url: string;
  observedAt: string;
  publishedAt: string;
  reads?: number;
  likes?: number;
  followers?: number;
  comments: string[];
}
export interface TopicResearchPort {
  posts(owner: number, own: boolean, since: string, until: string): Promise<PublishedSample[]>;
  peers?: () => Promise<PeerSample[]>;
  embed?: (texts: string[]) => Promise<number[][]>;
}
export interface TopicAI {
  run(model: string, input: { text: string[] }): Promise<{ data: number[][] }>;
}
