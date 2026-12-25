/**
 * @atlas
 * @kind helper
 * @partOf infrastructure:git
 */
import { existsSync } from 'node:fs';
import { runGit } from './run-git';

/** The `owner/name` a Git remote URL ends in, over HTTPS or SSH, in lower case. */
const repositoryOf = (url: string) =>
  /[:/]([^/:\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url)?.[1]?.toLowerCase();

/** The repositories (`owner/name`) a checkout's remotes name; undefined when `path` is no checkout. */
export async function checkoutRepositories(path: string): Promise<string[] | undefined> {
  if (!existsSync(path)) return undefined;
  const inside = await runGit(['rev-parse', '--is-inside-work-tree'], { cwd: path });
  if (inside.stdout.trim() !== 'true') return undefined;
  const remotes = await runGit(['config', '--get-regexp', '^remote\\..*\\.url$'], { cwd: path });
  const urls = remotes.stdout.split('\n').map((line) => line.slice(line.indexOf(' ') + 1));
  return [...new Set(urls.flatMap((url) => repositoryOf(url) ?? []))];
}
