/**
 * @atlas
 * @kind service
 * @partOf feature:wardens, feature:threadTree
 */
import { type HandoffCall, subagentAddress } from '../turns/handoff-brief';
import { classifyTool, foundryOperation } from '../turns/tool-gate';
import type { CheckInEvidence } from './chorus-moment';
import { SUBAGENT_CHECK_IN_REMINDER } from './chorus-reception';
import type { ToolObservation } from './tool-activity';
import { recordWork } from './turn-check-ins';

/** What one native subagent was asked and has done since its last check-in. */
interface SubagentWork {
  readonly asks: string[];
  readonly observations: ToolObservation[];
  checkedIn: boolean;
  reminded: boolean;
}

/** A subagent's `foundry_check_in` call: whose it is, and the parent's turn it ran in. */
export interface SubagentCheckInCall {
  readonly agentId: string;
  readonly turnId: string | null;
}

const MAX_TRACKED = 256;

const remember = <V>(map: Map<string, V>, key: string, value: V): V => {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_TRACKED) map.delete(map.keys().next().value as string);
  return value;
};

/**
 * Claude's native subagents share their parent's process, MCP server and turn, so the tool gate's
 * `pre-use` stage, which names the subagent behind each call, is where Foundry tells them apart. It
 * keeps each subagent's own task and activity, so its check-in asks about its work and not its
 * parent's. Codex and Muse have no pre-use stage: there a subagent's check-in is its parent's.
 */
export class SubagentCheckIns {
  private readonly tasks = new Map<string, { task: string; name?: string }>();
  private readonly work = new Map<string, SubagentWork>();
  private readonly calls = new Map<string, SubagentCheckInCall>();

  /** A spawn call is about to run: its task as the parent wrote it, before any chime joins it. */
  handOff(callId: string | undefined, task: string, name?: string): void {
    if (callId) remember(this.tasks, callId, { task, ...(name ? { name } : {}) });
  }

  /** The subagent a spawn call started. A resumed one keeps what it was asked and did. */
  started(taskId: string, callId: string | undefined, prompt: string | undefined): void {
    const handed = callId ? this.tasks.get(callId) : undefined;
    if (callId) this.tasks.delete(callId);
    const work = this.of(taskId);
    const task = handed?.task ?? prompt;
    if (!work.asks.length && task) work.asks.push(task);
    if (handed?.name) remember(this.work, subagentAddress(handed.name), work);
  }

  /** More work sent to a running or finished subagent, by its name or its task id. */
  addAsk(address: string, text: string): void {
    this.of(address).asks.push(text);
  }

  /** An allowed call, before it runs. Returns the one reminder a subagent gets, at its first edit. */
  observe(call: HandoffCall): string | undefined {
    if (!call.agentId) return undefined;
    const work = this.of(call.agentId);
    if (foundryOperation(call.toolName) === 'foundry_check_in') {
      work.checkedIn = true;
      if (call.callId)
        remember(this.calls, call.callId, { agentId: call.agentId, turnId: call.turnId });
      return undefined;
    }
    const { capability, paths } = classifyTool({
      toolName: call.toolName,
      toolInput: call.toolInput as Record<string, unknown>,
    });
    recordWork(work.observations, {
      tool: call.toolName,
      input: call.toolInput as Record<string, unknown>,
      ...(paths.length ? { filesAffected: paths } : {}),
    });
    if (capability !== 'file:write' || work.checkedIn || work.reminded) return undefined;
    work.reminded = true;
    return SUBAGENT_CHECK_IN_REMINDER;
  }

  call(toolUseId: string): SubagentCheckInCall | undefined {
    return this.calls.get(toolUseId);
  }

  /** What the Wardens are told of this subagent's work. Its activity is told once. */
  evidence(call: SubagentCheckInCall, sourceThreadId: string): CheckInEvidence {
    const work = this.of(call.agentId);
    return {
      sourceThreadId,
      earlier: { messages: [...work.asks], dropped: 0 },
      activity: { turnId: call.turnId, observations: work.observations.splice(0) },
    };
  }

  /** No Warden answered: the activity that check-in told goes with the subagent's next one. */
  unanswered(call: SubagentCheckInCall, { activity }: CheckInEvidence): void {
    this.of(call.agentId).observations.unshift(...activity.observations);
  }

  private of(address: string): SubagentWork {
    const key = subagentAddress(address);
    return remember(
      this.work,
      key,
      this.work.get(key) ?? { asks: [], observations: [], checkedIn: false, reminded: false },
    );
  }
}
