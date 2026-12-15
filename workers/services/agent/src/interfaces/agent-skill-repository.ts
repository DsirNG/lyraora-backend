export interface AgentSkillRecord {
  id: number;
  userId: number;
  skillKey: string;
  version: number;
  name: string;
  description: string;
  instructions: string;
  toolNamesJson: string;
  source?: "USER" | "AUTO" | "BUILTIN";
  sourceConversationId?: number | null;
  status: "ACTIVE" | "ARCHIVED";
  createdAt: string;
  updatedAt: string;
}

export interface AgentSkillCreate {
  skillKey: string;
  name: string;
  description: string;
  instructions: string;
  toolNamesJson: string;
}

export interface AgentAutoSkillCreate extends AgentSkillCreate {
  sourceConversationId: number | null;
}

/** Persistence port for immutable, user-owned Agent Skill versions. */
export interface AgentSkillRepository {
  listActive(userId: number): Promise<AgentSkillRecord[]>;
  createVersion(userId: number, skill: AgentSkillCreate): Promise<AgentSkillRecord | null>;
  upsertAutoVersion?(
    userId: number,
    skill: AgentAutoSkillCreate,
    maxAutoSkills?: number,
  ): Promise<AgentSkillRecord | null>;
  archive(userId: number, skillId: number): Promise<boolean>;
}
