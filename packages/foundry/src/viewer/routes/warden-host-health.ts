/**
 * @atlas
 * @kind route
 * @partOf feature:viewer, feature:wardens
 */
import type { Hono } from 'hono';
import type { ChorusHostState, ProjectChorusStatus } from '../../providers/chorus-remotes';
import type { ConfigStore } from '../config';
import { wardenHostHealth } from '../warden-host-health';

export interface WardenHostHealthRouteDeps {
  readonly configStore: ConfigStore;
  /** Whether a project's threads have Wardens, and why not, read live. */
  readonly status?: (projectId: string) => ProjectChorusStatus;
  /** Each project's hosted Chorus host as last reported. */
  readonly hosts?: () => Record<string, ChorusHostState>;
  /** Ask a project's hosted Chorus how it stands now (`chorusRemotes.check`). */
  readonly check?: (projectId: string) => Promise<void>;
}

/**
 * `GET /api/warden-hosts/health[?project=<id>][&fresh=1]`: every project's hosted Chorus health
 * (`viewer/warden-host-health.ts`). `fresh=1` asks each hosted Chorus first instead of the last poll's
 * answer. 200 with `ok` saying whether every chorus is healthy (`foundry doctor --chorus`); 404 for
 * a `project` this Foundry does not have.
 */
export function registerWardenHostHealthRoutes(app: Hono, deps: WardenHostHealthRouteDeps) {
  app.get('/api/warden-hosts/health', async (c) => {
    await deps.configStore.load();
    const config = deps.configStore.config;
    const only = c.req.query('project');
    if (only && !config.projects?.[only]) return c.json({ error: `No project ${only}` }, 404);
    const ids = Object.keys(config.projects ?? {}).filter((id) => !only || id === only);
    const projects = ids.map((projectId) => ({
      projectId,
      label: config.projects[projectId]?.label ?? projectId,
      status: deps.status?.(projectId) ?? {
        on: false,
        enabled: config.projects[projectId]?.chorus?.enabled === true,
        reason: 'this viewer is not connected to a running Foundry',
      },
    }));
    if (c.req.query('fresh') === '1' && deps.check) {
      const check = deps.check;
      await Promise.all(
        projects.filter((p) => p.status.on).map((project) => check(project.projectId)),
      );
    }
    return c.json(wardenHostHealth(projects, deps.hosts?.()));
  });
}
