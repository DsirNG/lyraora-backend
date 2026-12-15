import type { AgentToolDefinition } from "./agent-tool-registry.js";
import { AGENT_PLUGIN_CATALOG } from "./agent-plugin-catalog.js";

/** Tool surface restrictions derived from a user's plugin grants for one Agent turn. */
export interface AgentPluginToolPolicy {
  /** Plugin-governed tool names the user has not granted; they must not be offered or executed. */
  blockedTools: ReadonlySet<string>;
  /** Allowed publish_post platforms; null means no restriction applies to publish_post. */
  publishPlatforms: readonly string[] | null;
}

/** Port the turn coordinator uses to learn which plugin-governed tools a user may use. */
export interface AgentPluginPolicyPort {
  toolPolicy(userId: number): Promise<AgentPluginToolPolicy>;
}

/** Computes the policy from the granted capability keys of the platform's catalog entries. */
export function buildToolPolicy(grantedByPlugin: ReadonlyMap<string, ReadonlySet<string>>): AgentPluginToolPolicy {
  const governed = new Set<string>();
  const allowed = new Set<string>();
  const platforms = new Set<string>();
  let governsPublish = false;
  for (const plugin of AGENT_PLUGIN_CATALOG) {
    const granted = grantedByPlugin.get(plugin.key) ?? new Set<string>();
    for (const capability of plugin.capabilities) {
      for (const tool of capability.tools) {
        governed.add(tool);
        if (granted.has(capability.key)) allowed.add(tool);
      }
      if (capability.publishPlatforms) {
        governsPublish = true;
        if (granted.has(capability.key)) for (const platform of capability.publishPlatforms) platforms.add(platform);
      }
    }
  }
  const blockedTools = new Set([...governed].filter((tool) => !allowed.has(tool)));
  return { blockedTools, publishPlatforms: governsPublish ? [...platforms] : null };
}

/** Policy that leaves every tool untouched; used when no policy source is configured. */
export const UNRESTRICTED_TOOL_POLICY: AgentPluginToolPolicy = { blockedTools: new Set(), publishPlatforms: null };

/**
 * Removes plugin-blocked tools and narrows publish_post's platform enum to the granted platforms.
 * Applied to the registry input so a hidden tool can neither be offered to the model nor executed.
 */
export function applyPluginToolPolicy(
  definitions: readonly AgentToolDefinition[],
  policy: AgentPluginToolPolicy,
): AgentToolDefinition[] {
  const result: AgentToolDefinition[] = [];
  for (const definition of definitions) {
    if (policy.blockedTools.has(definition.name)) continue;
    if (definition.name === "publish_post" && policy.publishPlatforms) {
      result.push(narrowPublishPlatforms(definition, policy.publishPlatforms));
      continue;
    }
    result.push(definition);
  }
  return result;
}

function narrowPublishPlatforms(definition: AgentToolDefinition, platforms: readonly string[]): AgentToolDefinition {
  const properties = definition.parameters.properties;
  if (!properties || typeof properties !== "object") return definition;
  const platform = (properties as Record<string, unknown>).platform;
  if (!platform || typeof platform !== "object") return definition;
  const base = platform as Record<string, unknown>;
  const original = Array.isArray(base.enum) ? base.enum.filter((item): item is string => typeof item === "string") : [];
  const narrowed = original.filter((item) => platforms.includes(item));
  return {
    ...definition,
    parameters: {
      ...definition.parameters,
      properties: { ...(properties as Record<string, unknown>), platform: { ...base, enum: narrowed } },
    },
  };
}
