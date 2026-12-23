/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import { Admission } from './admission';
import { AgentContext } from './agent-context';
import { AgentControls } from './agent-controls';
import { Asides } from './asides';
import { ConversationChanges } from './conversation-changes';
import { ConversationMembers } from './conversation-members';
import { ConversationRules } from './conversation-rules';
import { ConversationThreads } from './conversation-threads';
import { Floor } from './floor';
import { HeldItems } from './held-items';
import { HostedChanges } from './hosted-changes';
import { LiveViews } from './live-views';
import { LocalMembers } from './local-members';
import { LocalPosts } from './local-posts';
import { LocalWakes } from './local-wakes';
import { MemberPosts } from './member-posts';
import { Mirror } from './mirror';
import { OwnerAuthority } from './owner-authority';
import { OwnerControls } from './owner-controls';
import { OwnerView } from './owner-view';
import { RaisedHands } from './raised-hands';
import { Relay } from './relay';
import type { ConversationServiceDeps } from './service-deps';
import { Shares } from './shares';
import { SignetMembers } from './signet-members';
import { TurnActors } from './turn-actors';

/** The jobs behind the conversation service, each built from the ones above it. */
export function conversationParts(deps: ConversationServiceDeps) {
  const posts = new MemberPosts(deps);
  const threads = new ConversationThreads(deps);
  const signets = new SignetMembers(deps, threads);
  const rules = new ConversationRules(deps, posts, threads, signets);
  const shares = new Shares(deps, threads, signets);
  const views = new LiveViews(deps, signets, shares);
  const members = new ConversationMembers(deps, threads, signets, rules, views);
  // The owner's "give it" on a raised hand is the floor's own pass, and the floor settles hands.
  const hands = new RaisedHands(deps, threads, rules, (): Floor => floor);
  const locals = new LocalMembers(deps, threads, hands);
  const mirror = new Mirror(deps, threads, members);
  const wakes = new LocalWakes(deps, threads, rules, mirror);
  const changes = new ConversationChanges(deps, views, locals, mirror, wakes);
  const floor = new Floor(deps, threads, signets, rules, members, hands, changes);
  const held = new HeldItems(deps, threads, rules, members, changes);
  const admission = new Admission(deps, threads, rules, changes);
  const actors = new TurnActors(deps, signets, locals);
  const localPosts = new LocalPosts(deps, threads, rules, locals, actors, admission);
  const asides = new Asides(deps, threads, members, changes, admission);
  const ownerControls = new OwnerControls(deps, threads, signets, rules, members, changes);
  const authority = new OwnerAuthority(deps);
  const agentControls = new AgentControls(
    deps,
    threads,
    rules,
    members,
    floor,
    ownerControls,
    authority,
  );
  const context = new AgentContext(deps, posts, threads, signets, rules, members, locals, mirror);
  const ownerView = new OwnerView(deps, posts, threads, rules, members, held, asides, context);
  const hostedChanges = new HostedChanges(
    deps,
    posts,
    threads,
    signets,
    rules,
    shares,
    hands,
    changes,
  );
  const relay = new Relay(deps, threads, signets, views, floor, held, admission, asides);
  return {
    actors,
    agentControls,
    asides,
    authority,
    changes,
    context,
    floor,
    hands,
    held,
    hostedChanges,
    localPosts,
    locals,
    members,
    ownerControls,
    ownerView,
    posts,
    relay,
    shares,
  };
}
