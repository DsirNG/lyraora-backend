import type { AgentRunEvent } from '../interfaces/agent-run-repository.js';

export type ReplayPage = { events: AgentRunEvent[]; running: boolean };
type ReplaySource = {
  ownedEventPage?(user: number, conversation: number, run: number, cursor: number): Promise<ReplayPage> | undefined;
  listEventsAfter(conversation: number, run: number, cursor: number): Promise<AgentRunEvent[]>;
  getConversation(user: number, conversation: number): Promise<{runVersion: number; status: string} | null>;
};

/** Keep the legacy two-read implementation for repositories without snapshot support. */
export async function replayPage(source: ReplaySource, user: number, conversation: number, run: number, cursor: number): Promise<ReplayPage> {
  const snapshot = source.ownedEventPage?.(user, conversation, run, cursor);
  if (snapshot) return snapshot;
  const events = await source.listEventsAfter(conversation, run, cursor);
  if (events.length >= 100) return { events, running: true };
  const current = await source.getConversation(user, conversation);
  return { events, running: current?.runVersion === run && current.status === 'running' };
}

/** First response and active output stay fast. Quiet tool executions back off, never beyond two seconds. */
export function replayDelay(emptyPages: number): number {
  if (emptyPages <= 3) return 500;
  return emptyPages <= 7 ? 1000 : 2000;
}
