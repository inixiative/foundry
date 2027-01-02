/**
 * `@inixiative/foundry/client`: what a local client of the daemon needs, and nothing that runs a
 * turn. foundry-acp imports only this; so does any other process that drives Foundry turns
 * through the daemon's API (the viewer's own routes and data streams).
 */

export {
  type ActionPrompt,
  FETCH_TOOLS,
  READ_TOOLS,
  SEARCH_TOOLS,
  SHELL_TOOLS,
  TOOL_PATH_KEYS,
  toolInputPaths,
  WRITE_TOOLS,
} from '@inixiative/foundry-core';
export type { MessageSummary } from '../persistence/local-session-store';
export type { ChorusLinkAsk, ChorusLinkState } from '../providers/chorus-links';
export type { MessageWardens, NoWardens } from '../providers/chorus-remotes';
export type { ClientMcpServer, ThreadLaunchPatch } from '../providers/thread-launch';
export type { ProjectChorusHealth } from '../viewer/chorus-hosts-health';
export type { TurnTerminal } from '../viewer/data-streams';
export type { LiveActivity, StreamBufferSnapshot, TurnAppend } from '../viewer/stream-buffer';
export {
  activeAcpCliPath,
  DAEMON_LABEL,
  daemonDomain,
  daemonPlistPath,
  daemonTarget,
  installedConfigDirectory,
  startDaemon,
} from './daemon';
export {
  DataStreamClient,
  type DataStreamClientOptions,
  type StreamHandlers,
} from './data-stream-client';
export {
  FoundryClient,
  type FoundryEndpoint,
  FoundryHttpError,
  type ThreadJSON,
  type ThreadLaunchView,
} from './foundry-client';
export {
  type AcpLaunch,
  acpLaunchPath,
  defaultAcpLaunchPath,
  readAcpLaunch,
  removeAcpLaunch,
  writeAcpLaunch,
} from './launch';
