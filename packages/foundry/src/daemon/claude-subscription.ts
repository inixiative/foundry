/**
 * @atlas
 * @kind helper
 * @partOf feature:daemon
 * @uses feature:nativeAuth
 */
import { homedir } from 'node:os';
import { defaultProfileSource } from '../providers/default-profiles';
import { SubscriptionAuthentication } from '../providers/subscription-authentication';

/** Whether this machine's own Claude login is a subscription, by the same check a turn's launch makes. */
export const hasClaudeSubscription = () =>
  new SubscriptionAuthentication(homedir(), defaultProfileSource('claude')).verify().then(
    () => true,
    () => false,
  );
