/**
 * @atlas
 * @kind service
 * @partOf feature:feedback
 */
import { MAIN_ROLE, threadRoles } from '../prompts/instruction-settings';
import type { FoundryConfig } from '../viewer/config';
import { resolveProjectView } from '../viewer/config-resolve';
import type { FeedbackCategory, FeedbackLevel, FeedbackSlot } from './types';

/** Every role a feedback item may be applied to: the thread roles and the shared base `main`. */
export function feedbackRoleChoices(
  config: FoundryConfig,
  projectId: string | null | undefined,
): string[] {
  const view = (projectId ? resolveProjectView(config, projectId)?.config : undefined) ?? config;
  return [...threadRoles(view.composition).map((role) => role.id), MAIN_ROLE];
}

export const slotFor = (category: FeedbackCategory): FeedbackSlot =>
  category === 'fact' ? 'domainKnowledge' : 'instructions';

export function defaultLevel(category: FeedbackCategory, hasProject: boolean): FeedbackLevel {
  if (category === 'convention' || category === 'fact')
    return hasProject ? 'project-personal' : 'computer';
  if (category === 'approach' || category === 'scope') return 'org-personal';
  return 'computer';
}
