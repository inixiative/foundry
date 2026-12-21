/**
 * @atlas
 * @kind type
 * @partOf feature:wardens
 */

/** One observed tool call: a unit of a turn's activity. */
export interface ToolObservation {
  /** Tool name (e.g., "Write", "Edit", "Bash"). */
  tool: string;
  /** Tool input (file_path, command, the edit, etc.). */
  input: Record<string, unknown>;
  /** Tool output (truncated if large). */
  output?: string;
  /** Files affected by this tool call. */
  filesAffected?: string[];
  /** The native call id, when known. */
  callId?: string;
  /** Outcome when known. Absent means unknown: never assume success or failure. */
  ok?: boolean;
}

/**
 * The guard's moment: the tool activity of one turn in call order (`guard: "per-turn"`, the
 * default), or one call (`guard: "per-call"`). The chorus is asked once over it when the turn's
 * tool activity ends.
 */
export interface TurnActivity {
  /** The turn the activity belongs to; an observed subagent's own turn for its calls. */
  turnId: string | null;
  observations: ToolObservation[];
}

/** The distinct tools of an activity, in first-seen order. */
export function activityTools(activity: TurnActivity): string[] {
  return [...new Set(activity.observations.map((o) => o.tool))];
}
