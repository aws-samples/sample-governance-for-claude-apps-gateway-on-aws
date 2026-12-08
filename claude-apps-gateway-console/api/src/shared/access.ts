// One definition of "can this person use Claude through the gateway right now", shared by the API and the web app so
// every page (People, a person's page, Spend limits, Groups, Overview, cap previews) labels and counts people the same way.
//
// The API derives it from three sources (deriveAccess in core/people-records.ts):
//   - the directory (Cognito): is sign-in on, has the invite been accepted
//   - the console's offboarding record: did the console suspend them
//   - the gateway's caps: is their own monthly cap $0 (what stops requests on a session that's already issued)

export type Access =
  /** Signed up and allowed in. */
  | 'active'
  /** Invited, hasn't set a password yet. */
  | 'invited'
  /** Suspended by the console: sign-in off and their own monthly cap is $0 (or caps aren't enforced on this gateway). */
  | 'suspended'
  /** The console started a suspension that didn't finish: sign-in is off but their own cap isn't $0, so a session
   *  that's already issued can still send requests until it expires. Suspend again to finish it. */
  | 'suspend_incomplete'
  /** Sign-in was turned off outside the console (Cognito): no new sign-ins, but requests on an issued session aren't
   *  blocked and there's no record to restore from. Suspend to finish it. */
  | 'signin_off'
  /** The console's record says suspended, but sign-in was turned back on outside the console. Restore or suspend again. */
  | 'drift'
  /** Removed from the directory (the console kept a record). */
  | 'removed'
  /** Not in the directory and no record (or the directory couldn't be read). */
  | 'unknown';

/** Can't sign in: what the "Suspended" pill, filter and count mean everywhere. */
export const CANT_SIGN_IN: readonly Access[] = ['suspended', 'suspend_incomplete', 'signin_off'];
export const cantSignIn = (a: Access | null | undefined) => !!a && CANT_SIGN_IN.includes(a);
/** Whose share of a cap means something (near/over-cap counts, "Used" column). */
export const capMeasurable = (a: Access | null | undefined) => !a || a === 'active' || a === 'invited' || a === 'unknown' || a === 'drift';

/** Short label and one-line explanation, for pills and tooltips. */
export const ACCESS_LABEL: Record<Access, { label: string; short: string; detail: string }> = {
  active: { short: 'Active', label: 'Active', detail: 'Can sign in.' },
  invited: { short: 'Invited', label: 'Invited', detail: "Hasn't accepted the invite yet." },
  suspended: { short: 'Suspended', label: 'Suspended', detail: 'Sign-in off and their own monthly cap is $0, so Claude requests are refused.' },
  suspend_incomplete: { short: 'Not finished', label: 'Suspended · not finished', detail: "Sign-in is off but their own cap isn't $0, so a session they already have can still send requests until it expires. Suspend again to finish." },
  signin_off: { short: 'Sign-in off', label: 'Sign-in off · requests not blocked', detail: 'Sign-in was turned off outside the Admin Center. A session they already have can still send requests until it expires. Suspend to block requests too.' },
  drift: { short: 'Sign-in back on', label: 'Suspended · sign-in back on', detail: "The Admin Center suspended them, but sign-in was turned back on outside the Admin Center. Restore to finish, or suspend again." },
  removed: { short: 'Removed', label: 'Removed', detail: 'Removed from the directory.' },
  unknown: { short: 'Unknown', label: 'Unknown', detail: "Not in the directory, or the directory couldn't be read." },
};
