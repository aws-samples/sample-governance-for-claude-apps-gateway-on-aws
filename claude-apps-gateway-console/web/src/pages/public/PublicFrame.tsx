// Frame for the pages people see before (or without) signing in: the console sign-in splash, the
// "not authorized" / error gates, and the public Claude Desktop setup page (/connect).
//
// `contained`: on screens big enough (the `fit:` breakpoint) the page itself never scrolls. Brand, card and
// footer stay put and the card's own scrolling region (rendered by the child) takes the leftover height.
// The card has no padding in this mode; the child pads its pinned and scrolling parts itself.
import type { ReactNode } from 'react';
import { TAGLINE, Wordmark } from '@/components/brand';
import { cn } from '@/components/ui';

export function PublicFrame({ children, width = 'max-w-md', footer, contained }: { children: ReactNode; width?: string; footer?: ReactNode; contained?: boolean }) {
  return (
    <div className={cn('min-h-full overflow-y-auto bg-bg', contained && 'fit:h-full fit:overflow-hidden')}>
      <div className="pointer-events-none fixed inset-x-0 top-0 h-72 bg-gradient-to-b from-accent/[0.07] to-transparent" aria-hidden />
      <main className={cn('relative mx-auto flex min-h-full w-full flex-col px-5', contained ? 'py-8 fit:h-full fit:min-h-0 fit:py-5' : 'py-10 sm:py-16', width)}>
        <Wordmark size="md" className={cn('shrink-0', contained ? 'mb-4' : 'mb-6')} />
        <div className={cn('rounded-card border border-line bg-panel shadow-card', contained ? 'overflow-hidden fit:flex fit:min-h-0 fit:flex-col' : 'p-6 sm:p-7')}>{children}</div>
        <footer className="mt-4 shrink-0 space-y-1 px-1 text-xs text-fg-3">
          <p className="font-medium text-fg-2">{TAGLINE}</p>
          {footer}
        </footer>
      </main>
    </div>
  );
}
