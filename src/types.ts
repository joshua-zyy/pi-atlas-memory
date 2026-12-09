export interface SessionSearchConfig {
  variant: "legacy" | "anchors";
}

export type AutoDreamReasoning = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface AutoDreamConfig {
  enabled: boolean;
  promoteGlobal?: boolean;
  projects?: string[];
  excludeProjects?: string[];
  provider?: string;
  modelId?: string;
  reasoning: AutoDreamReasoning;
  minSessions: number;
  cooldownHours: number;
  retryBackoffMinutes: number;
  startupDelayMs: number;
}

export interface MemoryExtensionConfig {
  sessionSearch: SessionSearchConfig;
  autoDream?: AutoDreamConfig;
}
