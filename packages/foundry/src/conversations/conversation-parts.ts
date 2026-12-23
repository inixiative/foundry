/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import { Admission } from './admission';
import { AgentContext } from './agent-context';
import { AgentControls } from './agent-controls';
import { Asides } from './asides';
import { ConversationRules } from './conversation-rules';
import { ConversationThreads } from './conversation-threads';
import { Floor } from './floor';
import { HeldItems } from './held-items';
import { HostedChanges } from './hosted-changes';
import { JournalPump } from './journal-pump';
import { LiveViews } from './live-views';
import { LocalMembers } from './local-members';
import { LocalPosts } from './local-posts';
import { LocalWakes } from './local-wakes';
import { MemberPosts } from './member-posts';
import { MemberViews } from './member-views';
import { Mirror } from './mirror';
import { OwnerAuthority } from './owner-authority';
import { OwnerSettings } from './owner-settings';
import { ParticipantsView } from './participants-view';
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
  const memberViews = new MemberViews(deps, threads, signets, rules, views);
  // The owner's "give it" on a raised hand is the floor's own pass, and the floor settles hands.
  const hands = new RaisedHands(deps, threads, rules, (threadId, to) =>
    floor.giveConch(threadId, to),
  );
  const locals = new LocalMembers(deps, threads, hands);
  const mirror = new Mirror(deps, threads, memberViews);
  const wakes = new LocalWakes(deps, threads, rules, mirror);
  const pump = new JournalPump(views, locals, mirror, wakes);
  const floor = new Floor(deps, threads, signets, rules, memberViews, hands, pump);
  const held = new HeldItems(deps, threads, rules, memberViews, pump);
  const admission = new Admission(deps, threads, rules, pump);
  const localPosts = new LocalPosts(deps, threads, rules, locals, admission);
  const asides = new Asides(deps, threads, memberViews, pump, admission);
  const settings = new OwnerSettings(deps, threads, signets, rules, memberViews, pump);
  const authority = new OwnerAuthority(deps);
  const actors = new TurnActors(deps, signets, locals);
  const controls = new AgentControls(deps, threads, rules, memberViews, floor, settings, authority);
  const context = new AgentContext(
    deps,
    posts,
    threads,
    signets,
    rules,
    memberViews,
    locals,
    mirror,
  );
  const participants = new ParticipantsView(
    deps,
    posts,
    threads,
    rules,
    memberViews,
    held,
    asides,
    context,
  );
  const hostedChanges = new HostedChanges(
    deps,
    posts,
    threads,
    signets,
    rules,
    shares,
    hands,
    pump,
  );
  const relay = new Relay(deps, threads, signets, views, floor, held, admission, asides);
  return {
    actors,
    asides,
    authority,
    context,
    controls,
    floor,
    hands,
    held,
    hostedChanges,
    localPosts,
    locals,
    memberViews,
    participants,
    posts,
    pump,
    relay,
    settings,
    shares,
  };
}
