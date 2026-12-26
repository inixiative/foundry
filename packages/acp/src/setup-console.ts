/**
 * @atlas
 * @kind helper
 * @partOf feature:acp
 */
import { createInterface } from 'node:readline/promises';

export const ok = (message: string) => console.log(`✓ ${message}`);
export const info = (message: string) => console.log(`  ${message}`);
export const warn = (message: string) => console.log(`! ${message}`);

/** Says a problem, or what works when there is none; whether it works. */
export function say(problem: string | undefined, working: string): boolean {
  if (problem) warn(problem);
  else ok(working);
  return !problem;
}

/** What the person types; empty when nobody is at the terminal. */
export async function askText(question: string): Promise<string> {
  if (!process.stdin.isTTY) return '';
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await prompt.question(question)).trim();
  } finally {
    prompt.close();
  }
}

export async function ask(question: string, yes: boolean): Promise<boolean> {
  return yes || /^y(es)?$/i.test(await askText(`${question} [y/N] `));
}
