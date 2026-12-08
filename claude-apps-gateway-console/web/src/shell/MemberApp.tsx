// The console for a `member` (anyone in the pool, with spend cap requests on): one page, My
// spend, with no navigation to the rest of the Admin Center (whose API refuses them anyway). Deep links to other pages
// land here.
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { LogOut } from 'lucide-react';
import { TAGLINE, Wordmark } from '@/components/brand';
import { Avatar } from '@/components/ui';
import { Toaster } from '@/components/feedback';
import { useAuth } from '@/lib/auth-context';
import { signOut } from '@/lib/auth';
import { MySpend } from '@/pages/me/MySpend';
export function MemberApp() {
  const auth = useAuth();
  const email = auth.mode === 'signed-in' ? auth.email : null;
  return (
    <BrowserRouter>
      <div className="relative flex min-h-full flex-col bg-bg">
        <div className="pointer-events-none absolute inset-x-0 top-0 h-80 bg-gradient-to-b from-accent/[0.07] to-transparent" aria-hidden />
        <header className="sticky top-0 z-10 border-b border-line bg-panel/85 backdrop-blur">
          <div className="mx-auto flex h-14 max-w-6xl items-center gap-3 px-5">
            <Wordmark size="sm" />
            <span className="h-4 w-px bg-line-strong" aria-hidden />
            <span className="text-sm font-medium text-fg-2">My spend</span>
            <div className="ml-auto flex min-w-0 items-center gap-3">
              {email && <span className="flex min-w-0 items-center gap-2"><Avatar name={email} size={26} /><span className="hidden truncate text-sm text-fg-2 sm:inline">{email}</span></span>}
              {auth.mode === 'signed-in' && (
                <button type="button" onClick={() => signOut(auth.cfg)} className="inline-flex h-8 items-center gap-1.5 rounded-ctl border border-line px-2.5 text-sm text-fg-2 hover:bg-panel-2 hover:text-fg" aria-label="Sign out">
                  <LogOut className="h-4 w-4" aria-hidden /><span className="hidden sm:inline">Sign out</span>
                </button>
              )}
            </div>
          </div>
        </header>
        <main className="relative mx-auto w-full max-w-6xl flex-1 px-5 py-8">
          <Routes>
            <Route path="/my/spend" element={<MySpend />} />
            <Route path="*" element={<Navigate to="/my/spend" replace />} />
          </Routes>
        </main>
        <footer className="relative mx-auto w-full max-w-6xl px-5 pb-8 text-xs text-fg-3">
          <div className="flex flex-wrap justify-between gap-2 border-t border-line pt-4">
            <span className="font-medium text-fg-2">{TAGLINE}</span>
            <span>Questions about your cap? Ask your gateway admin.</span>
          </div>
        </footer>
        <Toaster />
      </div>
    </BrowserRouter>
  );
}
