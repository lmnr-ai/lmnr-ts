/** A coding agent whose sessions can be converted. */
export type AgentName = "claude-code" | "codex";
export type SessionFormat = "atif" | AgentName;

/** The parts of ATIF v1.8 and lmnr-atif (`spec/lmnr-atif`) that are written. */

export interface TextPart {
  type: "text";
  text: string;
}

export type Content = string | TextPart[];

export interface ToolCall {
  tool_call_id: string;
  function_name: string;
  arguments: Record<string, unknown>;
  extra?: {
    lmnr: { start_time?: string; end_time?: string; raw_arguments?: string };
  };
}

export interface ObservationResult {
  source_call_id?: string;
  content?: Content;
  subagent_trajectory_ref?: { trajectory_id: string }[];
  extra?: {
    lmnr: { status: "error"; error: { type: string; message: string } };
  };
}

/** A message of an `input_messages` override. */
export interface LmnrMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: Content;
  reasoning_content?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface Ref {
  $ref: string;
}

export interface Step {
  step_id: number;
  timestamp?: string;
  source: "system" | "user" | "agent";
  message: Content;
  is_copied_context?: true;
  model_name?: string;
  reasoning_effort?: string;
  reasoning_content?: string;
  llm_call_count?: number;
  tool_calls?: ToolCall[];
  observation?: { results: ObservationResult[] };
  metrics?: {
    prompt_tokens: number;
    completion_tokens: number;
    cached_tokens: number;
    extra?: {
      lmnr: { reasoning_tokens?: number; cache_creation_tokens?: number };
    };
  };
  extra?: {
    context_management?: { type: string; boundary?: "replace" };
    lmnr?: {
      turn_id?: string;
      start_time?: string;
      end_time?: string;
      finish_reason?: string;
      response_id?: string;
      status?: "error";
      error?: { type: string; message: string };
      system_prompt?: Ref;
      tool_definitions?: Ref;
      input_messages?: LmnrMessage[];
    };
  };
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export interface Trajectory {
  schema_version: "ATIF-v1.8";
  session_id: string;
  trajectory_id: string;
  agent: {
    name: string;
    version: string;
    model_name?: string;
    tool_definitions?: ToolDefinition[];
    extra?: Record<string, unknown>;
  };
  steps: Step[];
  subagent_trajectories?: Trajectory[];
  extra: {
    lmnr: {
      spec_version: string;
      producer?: Producer;
      defs?: {
        system_prompts?: Record<string, string>;
        tool_definitions?: Record<string, ToolDefinition[]>;
      };
    };
    [key: string]: unknown;
  };
}

export interface Producer {
  name: string;
  version: string;
}

export interface SessionTurn {
  /** Stable: the same each time the session is converted. */
  id: string;
  /** What the user asked, as text. */
  prompt: string;
  startTime?: string;
}

export interface ConvertedSession {
  sessionId: string;
  cwd?: string;
  /** The turns in `trajectory`, in order. */
  turns: SessionTurn[];
  /** Whether a last turn was left out because the agent may still be on it. */
  unfinishedTurn: boolean;
  /** `null` when the session has no turn to upload. */
  trajectory: Trajectory | null;
}

export interface ConvertOptions {
  /** Written to the file as what made it. */
  producer: Producer;
  /**
   * Whether the agent may still be writing to the session. Its last turn is
   * then left out unless it ended: Laminar never changes a stored turn.
   */
  mayGrow?: boolean;
}
