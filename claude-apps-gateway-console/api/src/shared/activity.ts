// The audit events the Overview's "Recent activity" lists: denials, blocks and sign-ins. The API filters on these
// (newest first) so a busy gateway's inference events can't crowd them out of the list.
export const ACTIVITY_EVENTS = ['session.mint', 'session.denied', 'auth.denied', 'desktop_bootstrap.denied', 'spend.blocked', 'access.denied'] as const;
