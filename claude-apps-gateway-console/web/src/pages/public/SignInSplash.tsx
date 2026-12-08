// Console sign-in splash and the error / not-authorized gates. Sign-in itself is the pool's managed login page
// (branded to match); this page just says where you are before handing off.
import type { ReactNode } from 'react';
import { ArrowRight, Clock, LogIn } from 'lucide-react';
import type { EndReason, SessionPolicy } from '@/lib/auth';
import { PublicFrame } from './PublicFrame';

const PRIMARY = 'inline-flex w-full items-center justify-center gap-2 rounded-ctl bg-accent px-4 py-2.5 text-base font-medium text-accent-fg hover:opacity-95 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';

const SetupLink = () => (
  <p>Setting up Claude Desktop? <a href="/connect" className="inline-flex items-center gap-0.5 text-accent underline underline-offset-2">Open the setup page<ArrowRight size={12} aria-hidden /></a></p>
);

const span = (min: number) => (min % 60 === 0 ? `${min / 60} hour${min === 60 ? '' : 's'}` : `${min} minutes`);

/** Why the last session ended, said once on the sign-in page (never inside the console page that was open). */
function EndNotice({ reason, policy }: { reason: EndReason; policy: SessionPolicy }) {
  if (reason === 'signed-out') return <p role="status" className="mt-4 text-sm text-fg-2">You're signed out.</p>;
  return (
    <div role="status" className="mt-4 rounded-ctl border border-line border-l-[3px] border-l-accent bg-panel-2/60 px-3 py-2.5">
      <p className="flex items-center gap-1.5 text-sm font-semibold text-fg"><Clock size={14} aria-hidden />Session timed out</p>
      <p className="mt-0.5 text-sm text-fg-2">
        {reason === 'idle' ? `You were signed out after ${span(policy.idleMinutes)} without activity.` : `Console sessions last up to ${span(policy.maxHours * 60)}, so you need to sign in again.`} You'll return to the page you were on.
      </p>
    </div>
  );
}

export function SignInSplash({ onSignIn, reason = null, policy }: { onSignIn: () => void; reason?: EndReason | null; policy?: SessionPolicy }) {
  return (
    <PublicFrame footer={<SetupLink />}>
      <h1 className="text-xl font-semibold text-fg">Admin Center</h1>
      <p className="mt-1.5 text-base text-fg-2">Manage who can use Claude, which models and tools they get, and what it costs.</p>
      {reason && policy && <EndNotice reason={reason} policy={policy} />}
      <button type="button" className={`${PRIMARY} mt-6`} onClick={onSignIn} autoFocus><LogIn size={16} aria-hidden />Sign in</button>
      <p className="mt-3 text-xs text-fg-3">For administrators in the Admin Center group. You'll sign in with your gateway account.</p>
    </PublicFrame>
  );
}

export function Gate({ title, detail, action }: { title: string; detail: ReactNode; action?: ReactNode }) {
  return (
    <PublicFrame footer={<SetupLink />}>
      <h1 className="text-lg font-semibold text-fg">{title}</h1>
      <p className="mt-2 text-sm text-fg-2">{detail}</p>
      {action && <div className="mt-5">{action}</div>}
    </PublicFrame>
  );
}

export const gateButton = 'inline-flex items-center gap-1.5 rounded-ctl border border-line bg-panel px-3 py-1.5 text-sm text-fg hover:bg-panel-2';
