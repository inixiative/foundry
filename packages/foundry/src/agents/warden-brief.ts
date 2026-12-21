/**
 * @atlas
 * @kind helper
 * @partOf feature:composition, feature:wardens
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InstructionNodeConfig, RoleComposition } from '../prompts/instruction-settings';

/**
 * What a region Warden composes from (Aron, 2026-11-02): Foundry's charter (what a Warden is, fixed),
 * the project's Warden brief, its region, and the thread context of the call. Never the CLAUDE.md /
 * AGENTS.md ladder: that is written for the agent doing the work and would confuse a Warden whose only
 * job is to recognise its domain and point.
 *
 * The brief is a short, high-level explanation of the project for Wardens, kept beside the regions
 * in the repository's Chorus working copy and composed through the ladder like Foundry's other md
 * files (tiers, dedupe, the audit log's `file:<path>` versions), read as written with no imports. Nothing in a checkout
 * reaches a Warden (R-2026-12-21-01).
 */
export const WARDEN_BRIEF_FILE = 'warden-brief.md';

/** The ladder node the project view adds for its Warden roles; settings may not define it. */
export const WARDEN_BRIEF_NODE = 'warden-brief';

/**
 * The Warden brief as a ladder node for exactly these roles (the project's region Wardens), in the
 * instructions slot: the Chorus working copy's (`chorusWorkingCopyDir`), where the regions are.
 */
export function wardenBriefNode(
  roles: readonly string[],
  workingCopy: string,
): Record<string, InstructionNodeConfig> {
  return {
    [WARDEN_BRIEF_NODE]: {
      scope: 'project',
      personal: false,
      label: 'project Warden brief, from the Chorus working copy',
      when: { roles: [...roles], slots: ['instructions'] },
      // At the project's own directory, so it orders with the project's files, not before the org's.
      anchor: '{project}',
      // Read as written, as Chorus reads it: an `@` line in the store's brief loads nothing.
      sources: [{ path: join(workingCopy, WARDEN_BRIEF_FILE), raw: true }],
    },
  };
}

/**
 * A region Warden's picks from the ladder: the Warden brief's node and nothing else. Every other
 * node (`ladderNodes`) is excluded from both slots, so no role file and no general file (CLAUDE.md,
 * AGENTS.md, rules, auto memory) reaches a Warden, by any route (an `@` import from the brief, a
 * slotted settings source: `composeRoleView`). `budget` and `audience` stay as set. There is no
 * switch that brings the ladder back (Aron, 2026-11-02: "none"): a `general` naming nodes is not
 * applied and is reported (`ignored`), never thrown, so a region in the working copy never stops
 * settings loading.
 */
export function wardenComposition(
  role: string,
  own: RoleComposition | undefined,
  ladderNodes: readonly string[],
): { picks: RoleComposition; ignored: string[] } {
  const ignored: string[] = [];
  for (const slot of ['instructions', 'domainKnowledge'] as const) {
    const pick = own?.[slot];
    if (
      pick &&
      pick.general !== undefined &&
      !(Array.isArray(pick.general) && !pick.general.length)
    )
      ignored.push(
        `composition.roles.${role}.${slot}.general is not applied: a region Warden never composes the CLAUDE.md / AGENTS.md ladder (Aron, 2026-11-02); it reads the charter, the project's Warden brief (${WARDEN_BRIEF_FILE}) and its region`,
      );
  }
  const exclude = ladderNodes.filter((id) => id !== WARDEN_BRIEF_NODE);
  const slot = (pick: RoleComposition['instructions']) =>
    pick === false
      ? false
      : { exclude: [...new Set([...(pick?.exclude ?? []), ...exclude])], general: [] };
  return {
    picks: {
      ...own,
      instructions: slot(own?.instructions),
      domainKnowledge: slot(own?.domainKnowledge),
    },
    ignored,
  };
}

/** The project's Warden brief, in its Chorus working copy, for the viewer. */
export function readWardenBrief(workingCopy: string): {
  path: string;
  exists: boolean;
  chars: number;
  tokens: number;
  text: string;
} {
  const path = join(workingCopy, WARDEN_BRIEF_FILE);
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  return {
    path,
    exists: existsSync(path),
    chars: text.length,
    tokens: Math.round(text.length / 4),
    text,
  };
}
