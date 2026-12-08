// Product identity: one place for the name and caption used by the sign-in splash, the public connect page and the
// email templates (api/src/cognito/emails.ts keeps the same strings). Text only: a sample ships no logo.
import { cn } from '@/components/ui';
/** What people see in their invitation, on the sign-in and setup pages, and as the macOS profile name. */
export const PRODUCT = 'Claude apps gateway';
export const TAGLINE = 'Claude, inside your own AWS account.';
/** The product name as a heading. */
export function Wordmark({ size = 'md', className }: { size?: 'sm' | 'md' | 'lg'; className?: string }) {
  const s = { sm: 'text-md', md: 'text-lg', lg: 'text-xl' }[size];
  return <div className={cn('font-semibold leading-tight text-fg', s, className)}>{PRODUCT}</div>;
}
