/**
 * @atlas
 * @kind transformer
 * @partOf feature:viewer, feature:wardens
 */
import type { SystemActivity } from '@inixiative/foundry-core';
import type { ChorusHostState } from '../providers/chorus-remotes';

/**
 * A project's hosted Chorus host, said plainly: starting is work in progress; serving is ready, or
 * degraded when it names Wardens down; failed is red. Closed, idle or no Wardens is for the log only.
 */
export function chorusHostActivity(
  projectId: string,
  projectLabel: string,
  state: ChorusHostState,
): SystemActivity {
  const base = {
    key: `chorus-host:${projectId}`,
    source: 'chorus-host',
    projectId,
    progress: { done: state.held, total: state.expected },
  };
  const detail = `${projectId} ${state.status}: ${state.held}/${state.expected} held${state.wardensDown ? `, down: ${state.wardensDown.join(', ')}` : ''}${state.rosterRevision ? `, roster ${state.rosterRevision}` : ''}${state.reason ? ` (${state.reason})` : ''}, served by ${state.remote}`;
  const wardens = `${state.expected} ${state.expected === 1 ? 'Warden' : 'Wardens'}`;
  const reason = state.reason;
  if (state.status === 'closed' || reason === 'idle' || reason === 'no Wardens')
    return {
      ...base,
      state: 'idle',
      summary: `${projectLabel}'s Wardens are resting until someone works in the project.`,
      detail,
    };
  if (state.status === 'failed')
    return {
      ...base,
      state: 'failed',
      summary: `${projectLabel}'s Chorus is not answering; its Wardens are not heard until it does.`,
      detail,
    };
  if (state.status === 'starting')
    return {
      ...base,
      state: 'working',
      summary: `Getting ${projectLabel}'s ${wardens} ready. Reminders may be slower until then.`,
      detail,
    };
  if (state.wardensDown)
    return {
      ...base,
      state: 'degraded',
      summary: `${state.wardensDown.length} of ${projectLabel}'s ${wardens} ${state.wardensDown.length === 1 ? 'keeps' : 'keep'} failing to start (${state.wardensDown.join(', ')}); the rest are answering.`,
      detail,
    };
  return {
    ...base,
    state: 'ready',
    summary: `${projectLabel}'s ${wardens} ${state.expected === 1 ? 'is' : 'are'} ready.`,
    detail,
  };
}
