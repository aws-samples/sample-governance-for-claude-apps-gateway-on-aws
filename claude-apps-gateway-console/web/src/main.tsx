import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import './styles/tokens.css';
import { AppShell } from './shell/AppShell';
import { legacyTarget, LEGACY_PATHS } from './lib/legacy';
import { Overview } from './pages/Overview';
import { Health } from './pages/activity/Health';
import { Logs } from './pages/activity/Logs';
import { SignIn } from './pages/access/SignIn';
import { Network } from './pages/access/Network';
import { People } from './pages/access/People';
import { Person } from './pages/access/Person';
import { Groups } from './pages/access/Groups';
import { Policies } from './pages/access/Policies';
import { Policy } from './pages/access/Policy';
import { DraftEditor } from './pages/access/DraftEditor';
import { Apps } from './pages/clients/Apps';
import { Rollout } from './pages/clients/Rollout';
import { Telemetry } from './pages/clients/Telemetry';
import { Models } from './pages/spend/Models';
import { Model } from './pages/spend/Model';
import { Usage } from './pages/spend/Usage';
import { Limits } from './pages/spend/Limits';
import { Cost } from './pages/spend/Cost';
import { Deployment } from './pages/platform/Deployment';
import { Security } from './pages/platform/Security';
import { AdminApi } from './pages/platform/AdminApi';
import { Config } from './pages/platform/Config';
import { Insights } from './pages/platform/Insights';
import { Requests } from './pages/spend/Requests';
import { MySpend } from './pages/me/MySpend';
import { MemberApp } from './shell/MemberApp';
import { endSession, initAuth, loadConsoleConfig, sessionPolicy, signIn, signOut } from './lib/auth';
import { SessionGuard } from './shell/SessionGuard';
import { Gate, SignInSplash, gateButton } from './pages/public/SignInSplash';
import { Connect, type ConnectInfo } from './pages/public/Connect';
import { AuthCtx } from './lib/auth-context';
import { fetchMe } from './lib/access';
import type { AuthState } from './lib/auth';
import { retryDelay, retryRead } from './components/feedback';

const qc = new QueryClient({ defaultOptions: { queries: { retry: retryRead, retryDelay, refetchOnWindowFocus: false } } });

/** Old routes (incl. query strings) → their new home; see lib/legacy.ts. */
function LegacyRedirect() {
  const loc = useLocation();
  return <Navigate to={legacyTarget(loc.pathname, loc.search)} replace />;
}

const root = ReactDOM.createRoot(document.getElementById('root')!);

/** Public setup page: deployed, the gateway URLs come from console-config.json; local dev asks the local API. */
async function connectInfo(): Promise<ConnectInfo | null> {
  const cfg = await loadConsoleConfig();
  if (cfg) return cfg.gateway ? { ...cfg.gateway, hosted: true } : null;
  try {
    const r = await fetch('/api/onboarding');
    const d = r.ok ? ((await r.json()) as { gateway?: { publicUrl: string; bootstrapUrl: string } }) : null;
    return d?.gateway ? { ...d.gateway, hosted: false } : null;
  } catch { return null; }
}

if (/^\/connect\/?$/.test(location.pathname)) {
  document.title = 'Connect Claude Desktop · Claude apps gateway';
  connectInfo().then((info) => root.render(<React.StrictMode><Connect info={info} /></React.StrictMode>));
} else initAuth().then(async (initial) => {
  let auth: AuthState = initial;
  if (initial.mode === 'error') {
    const cfg = initial.cfg;
    root.render(initial.temporary
      ? <Gate title="Couldn't reach the sign-in service" detail={initial.message} action={<button type="button" className={gateButton} onClick={() => location.reload()}>Try again</button>} />
      : <Gate title="Sign-in failed" detail={initial.message} action={cfg && <button type="button" className={gateButton} onClick={() => signIn(cfg)}>Try again</button>} />);
    return;
  }
  if (initial.mode === 'signed-out') {
    const cfg = initial.cfg;
    root.render(<SignInSplash onSignIn={() => signIn(cfg)} reason={initial.reason} policy={sessionPolicy()} />);
    return;
  }
  // Console role, from the API (live Cognito membership). Admin and viewers get the console; anyone else is
  // an app user (Claude Desktop only) and sees "No console access".
  if (auth.mode === 'signed-in' || auth.mode === 'local') {
    const r = await fetchMe();
    if ('me' in r) auth = { ...auth, me: r.me };
    else if (r.status === 403) {
      const out = auth.mode === 'signed-in' ? auth : null;
      root.render(<Gate title="No Admin Center access" detail={<>{out ? <span className="font-medium text-fg">{out.email}</span> : 'This account'} can use Claude Desktop through the gateway, but it doesn't have access to the Admin Center. Ask the admin for view access if you need it.</>} action={out && <button type="button" className={gateButton} onClick={() => signOut(out.cfg)}>Sign out</button>} />);
      return;
    } else if (r.status === 401 && auth.mode === 'signed-in') {
      endSession('expired', auth.cfg); // the token was rejected: sign out properly; the sign-in page says it timed out
      return;
    } else if (auth.mode === 'signed-in') {
      root.render(<Gate title="Couldn't check your access" detail="The Admin Center couldn't confirm your access just now. Try again in a moment." action={<button type="button" className={gateButton} onClick={() => location.reload()}>Try again</button>} />);
      return;
    }
    // Local dev without /me (older dev server): fall through as admin (see LOCAL_ME).
  }
  // A member (anyone in the pool, with spend cap requests on) gets My spend and nothing else.
  if ((auth.mode === 'signed-in' || auth.mode === 'local') && auth.me?.role === 'member') {
    root.render(
      <React.StrictMode>
        <AuthCtx.Provider value={auth}>
          {auth.mode === 'signed-in' && <SessionGuard />}
          <QueryClientProvider client={qc}><MemberApp /></QueryClientProvider>
        </AuthCtx.Provider>
      </React.StrictMode>,
    );
    return;
  }
  root.render(
    <React.StrictMode>
      <AuthCtx.Provider value={auth}>
        {auth.mode === 'signed-in' && <SessionGuard />}
        <QueryClientProvider client={qc}>
          <BrowserRouter>
            <AppShell>
              <Routes>
                <Route path="/" element={<Overview />} />
                <Route path="/activity/health" element={<Health />} />
                <Route path="/activity/logs" element={<Logs />} />
                <Route path="/access/people" element={<People />} />
                <Route path="/access/people/:sub" element={<Person />} />
                <Route path="/access/groups" element={<Groups />} />
                <Route path="/access/policies" element={<Policies />} />
                <Route path="/access/policies/drafts/:id" element={<DraftEditor />} />
                <Route path="/clients/telemetry/drafts/:id" element={<DraftEditor />} />
                <Route path="/access/policies/:i" element={<Policy />} />
                <Route path="/access/sign-in" element={<SignIn />} />
                <Route path="/access/network" element={<Network />} />
                <Route path="/clients/apps" element={<Apps />} />
                <Route path="/clients/rollout" element={<Rollout />} />
                <Route path="/clients/telemetry" element={<Telemetry />} />
                <Route path="/spend/models" element={<Models />} />
                <Route path="/spend/models/:id" element={<Model />} />
                <Route path="/spend/usage" element={<Usage />} />
                <Route path="/spend/limits" element={<Limits />} />
                <Route path="/spend/requests" element={<Requests />} />
                <Route path="/spend/requests/:id" element={<Requests />} />
                <Route path="/my/spend" element={<MySpend />} />
                <Route path="/spend/cost" element={<Cost />} />
                <Route path="/platform/deployment" element={<Deployment />} />
                <Route path="/platform/security" element={<Security />} />
                <Route path="/platform/admin-api" element={<AdminApi />} />
                <Route path="/platform/config" element={<Config />} />
                <Route path="/platform/insights" element={<Insights />} />
                {LEGACY_PATHS.map((p) => <Route key={p} path={p} element={<LegacyRedirect />} />)}
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </AppShell>
          </BrowserRouter>
        </QueryClientProvider>
      </AuthCtx.Provider>
    </React.StrictMode>,
  );
});
