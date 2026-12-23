import { AgentToolRegistry, type AgentToolDefinition } from "./agent-tool-registry.js";
import type { AgentTool } from "./agent-tool-runtime.js";
import { applyPluginToolPolicy, type AgentPluginToolPolicy } from "./agent-plugin-policy.js";
import { storybookTools } from "./storybook.js";
import { createModelTool } from "./sculta.js";
import type { WorkerServiceBinding } from "@dinqor/worker-runtime";
import type { PresentationPort } from "../interfaces/agent-presentation.js";
import type { AgentAttachmentService } from "./agent-attachment-service.js";
import type { DocumentArtifactService } from "./document-artifact-service.js";
import { createDocumentTools } from "./agent-artifact-tool-adapters.js";
import { presentationPdfTool } from "./presentation-pdf-tool.js";
import {
  RECITATION_TOOLS, QUIZ_TOOLS, ARTIFACT_TOOLS, BLOG_GENERATION_TOOLS,
  PLAN_TASKS_TOOLS, IMAGE_GENERATION_TOOLS, CONTENT_QUERY_TOOLS, DELEGATE_SUBTASK_TOOLS,
  CONTENT_MUTATION_TOOLS, PUBLISH_POST_TOOL,
} from "./agent-tool-definitions.js";

interface TurnProviders {
  approval: boolean;
  questionOnly: boolean;
  preview: boolean;
  sync: boolean;
  recitation: boolean;
  artifacts: AgentTool[];
  portrait: boolean;
  blog: boolean;
  skills: readonly AgentToolDefinition[];
  memory: readonly AgentToolDefinition[];
  resend: readonly AgentToolDefinition[];
  native: ReadonlyMap<string, AgentTool>[];
  plugins: ReadonlyMap<string, AgentTool>;
  remote: readonly {fullName:string; description:string; inputSchema:Record<string,unknown>}[];
}

export function mcpDefinitions(remote: TurnProviders["remote"]) {
  return remote.map(({fullName:name,description,inputSchema:parameters}) => ({name,description,parameters,manifest:{source:"mcp" as const, risk:{readOnly:false,billable:"unknown" as const,effect:"unknown" as const}}}));
}

export function turnDefinitions(input: TurnProviders, policy: AgentPluginToolPolicy) {
  const native = [
    ...(input.approval && !input.questionOnly && !input.preview && !input.sync ? [PUBLISH_POST_TOOL] : []),
    ...input.skills.filter(t => !((input.approval || input.questionOnly) && t.name === "publish_post")),
    ...input.memory, ...(input.recitation ? RECITATION_TOOLS : []), ...QUIZ_TOOLS,
    ...ARTIFACT_TOOLS, ...input.artifacts.map(tool=>tool.definition()),
    ...input.native.flatMap(tools=>Array.from(tools.values(), tool=>tool.definition())),
    ...PLAN_TASKS_TOOLS, ...(input.portrait ? [] : IMAGE_GENERATION_TOOLS), ...input.resend,
    ...CONTENT_QUERY_TOOLS,
    ...CONTENT_MUTATION_TOOLS.filter(t=>t.name !== "sync_wechat_pictures" || input.sync),
    ...DELEGATE_SUBTASK_TOOLS,
    ...(input.blog ? BLOG_GENERATION_TOOLS : []),
  ];
  const plugins = Array.from(input.plugins.values(), tool=>({...tool.definition(),manifest:{source:"plugin" as const}}));
  const authorized = applyPluginToolPolicy([...native,...plugins,...mcpDefinitions(input.remote)],policy);
  return new AgentToolRegistry(authorized).list();
}

export function artifactTools(userId:number,conversationId:number,runVersion:number,
    documents?:DocumentArtifactService,sculta?:WorkerServiceBinding,
    presentations?:PresentationPort,attachments?:AgentAttachmentService, loadBook?:Parameters<typeof storybookTools>[0],
    renderer?:Parameters<typeof storybookTools>[1]) {
  return [
    ...storybookTools(loadBook,renderer,attachments),
    ...(documents ? createDocumentTools(documents,userId,conversationId,runVersion) : []),
    ...(sculta ? [createModelTool(sculta)] : []),
    ...(presentations && attachments ? [presentationPdfTool(presentations,attachments)] : []),
  ];
}
