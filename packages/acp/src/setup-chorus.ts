/**
 * @atlas
 * @kind config
 * @partOf feature:acp
 */
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import {
  type ChorusLinkAsk,
  FoundryClient,
  FoundryHttpError,
  type ProjectChorusHealth,
} from '@inixiative/foundry/client';
import { checkoutRepositories } from '@inixiative/foundry/daemon';
import { $ } from 'bun';
import { ask, askText, info, ok, say, warn } from './setup-console';

/** A folder as typed, pasted or dropped into a terminal: quotes, escaped spaces and `~`. */
const typedFolder = (typed: string) =>
  resolve(
    typed
      .replace(/^(['"])(.*)\1$/, '$2')
      .replace(/\\(.)/g, '$1')
      .replace(/^~(?=\/|$)/, homedir()),
  );

/** The project's folder: the current one when it is a checkout of one of `repositories`, else the person decides. */
export async function projectFolder(repositories: readonly string[]): Promise<string> {
  const wanted = repositories.map((repository) => repository.toLowerCase());
  let folder = process.cwd();
  for (;;) {
    const found = await checkoutRepositories(folder);
    if (found && (!wanted.length || found.some((repository) => wanted.includes(repository))))
      return folder;
    if (!found) warn(`${folder} is not a Git checkout.`);
    else {
      warn(
        `${folder} ${found.length ? `is a checkout of ${found.join(', ')}` : 'has no remote repository'}, but this project in Kingdom is ${wanted.join(', ')}.`,
      );
      if (await ask('Use this folder anyway?', false)) return folder;
    }
    const typed = await askText("Type the path of the project's folder, or press Enter to stop: ");
    if (!typed) throw Error("Open a terminal in the project's folder and run the command again.");
    folder = typedFolder(typed);
  }
}

/** Why a project's Wardens don't answer, when they don't. */
export function chorusProblem(project: ProjectChorusHealth): string | undefined {
  const { reason, fix, host } = project;
  if (!project.on) return `${reason}.${fix ? ` ${fix}` : ''}`;
  return project.ok ? undefined : (host?.reason ?? host?.summary);
}

/** Links the folder to its Chorus, waiting while a person approves it in Kingdom, then asks the Chorus once. */
export async function linkChorus(endpoint: string, link: ChorusLinkAsk): Promise<void> {
  const foundry = new FoundryClient({ endpoint });
  let current = await foundry.linkChorus(link).catch((error) => {
    if (error instanceof FoundryHttpError && error.status === 404)
      throw Error('The Foundry running here is too old for this. Add --reinstall to the command.');
    throw error;
  });
  if (current.state === 'review') {
    console.log('\nApprove this Mac in Kingdom. Someone who manages the Chorus can do it for you.');
    info(current.review);
    if (current.reviewCode) info(`Check that Kingdom shows this code: ${current.reviewCode}`);
    info('Waiting. You can close this window: the folder is linked once it is approved.');
    await $`open ${current.review}`.quiet().nothrow();
  }
  while (current.state === 'review') {
    await Bun.sleep(2_000);
    current = await foundry.chorusLink(link);
  }
  if (current.state === 'failed') throw Error(current.error);
  ok(`linked ${link.path} to its Chorus`);
  const health = await foundry.chorusHealth(current.projectId);
  if (health) say(chorusProblem(health), health.host?.summary ?? health.label);
}
