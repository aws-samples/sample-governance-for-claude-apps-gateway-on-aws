// Public Claude Desktop setup page (/connect), linked from the invitation email. No sign-in needed: the files only
// carry the gateway's bootstrap URL, which isn't secret (fetching it still requires the person to sign in).
// Deployed, the files are static objects under /connect/ published by the stack (stable, curl-able); in local dev
// they're generated in the browser from the same module.
//
// Layout: pick macOS or Windows (detected one preselected), then one numbered list that covers the whole job,
// from installing Claude Desktop to signing in. Steps that show a system dialog quote it in a "You'll see" box,
// so people can match what's on screen. Linux is a footnote.
//
// The page itself doesn't scroll (on screens big enough, see PublicFrame `contained`): title, system tabs and a
// step tracker stay pinned at the top of the card and only the steps scroll. The tracker follows the step in view,
// jumps to a step on click, and ticks steps off as people use their buttons; downloading the file moves on to
// the next step by itself. Smaller screens fall back to normal page scrolling with the same tracker.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { Apple, Check, ChevronDown, Download, ExternalLink, MonitorSmartphone, Terminal } from 'lucide-react';
import { CopyBtn, cn } from '@/components/ui';
import { CONNECT_FILES, LINUX_SETTINGS_PATH, download, linuxInstallCommand, linuxJson, macProfile, windowsReg } from '@/lib/onboarding';
import { PRODUCT } from '@/components/brand';
import { PublicFrame } from './PublicFrame';

export type Os = 'mac' | 'windows' | 'linux';
export interface ConnectInfo { bootstrapUrl: string; publicUrl: string; /** true when /connect/* static files exist (deployed). */ hosted: boolean }

export function detectOs(ua: string, platform = ''): Os | null {
  const s = `${platform} ${ua}`.toLowerCase();
  if (/iphone|ipad|android/.test(s)) return null; // Claude Desktop is a desktop app
  if (/mac/.test(s)) return 'mac';
  if (/win/.test(s)) return 'windows';
  if (/linux|x11|cros/.test(s)) return 'linux';
  return null;
}

const PRIMARY = 'inline-flex items-center justify-center gap-2 rounded-ctl bg-accent px-4 py-2 text-base font-medium text-accent-fg hover:opacity-95 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';
const SECONDARY = 'inline-flex items-center justify-center gap-2 rounded-ctl border border-line-strong bg-panel px-4 py-2 text-base font-medium text-fg hover:bg-panel-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';
const K = ({ children }: { children: ReactNode }) => <b className="font-semibold text-fg">{children}</b>;
const F = ({ children }: { children: ReactNode }) => <span className="rounded bg-panel-2 px-1 py-px font-mono text-sm text-fg">{children}</span>;
/** Card padding, split between the pinned head and the scrolling steps. */
const PAD_X = 'px-6 sm:px-7';

interface StepDef { short: string; title: string; body: ReactNode }

/** A numbered step on a vertical rail. */
function Step({ n, title, last, current, done, children }: { n: number; title: string; last?: boolean; current?: boolean; done?: boolean; children: ReactNode }) {
  return (
    <li id={`step-${n}`} data-step={n - 1} className="relative flex scroll-mt-4 gap-4 pb-7 last:pb-0">
      {!last && <span className="absolute left-[15px] top-9 bottom-1 w-px bg-line" aria-hidden />}
      <span className={cn('relative z-10 grid h-8 w-8 shrink-0 place-items-center rounded-full bg-accent text-sm font-semibold text-accent-fg transition-shadow', current && 'ring-4 ring-accent/15')} aria-hidden>
        {done ? <Check size={16} strokeWidth={2.5} /> : n}
      </span>
      <div className="min-w-0 flex-1 pt-1">
        <h3 tabIndex={-1} className="text-md font-semibold text-fg outline-none"><span className="sr-only">Step {n}: </span>{title}{done && <span className="sr-only"> (done)</span>}</h3>
        <div className="mt-1.5 space-y-3 text-base text-fg-2">{children}</div>
      </div>
    </li>
  );
}

/** What the system shows at this point, quoted so people can match it on screen. */
function Seen({ title, children, actions }: { title: string; children?: ReactNode; actions?: string[] }) {
  return (
    <div className="rounded-ctl border border-line bg-bg px-3.5 py-2.5 text-sm">
      <div className="text-xs font-medium uppercase tracking-wide text-fg-3">You'll see</div>
      <div className="mt-1 font-semibold text-fg">{title}</div>
      {children && <div className="text-fg-2">{children}</div>}
      {actions && <div className="mt-1.5 flex flex-wrap gap-1.5">{actions.map((a) => <span key={a} className="rounded-md border border-line-strong bg-panel px-2 py-0.5 text-xs font-medium text-fg">{a}</span>)}</div>}
    </div>
  );
}

function FileButton({ info, os, onDone }: { info: ConnectInfo; os: 'mac' | 'windows'; onDone: () => void }) {
  const name = CONNECT_FILES[os];
  const label = os === 'mac' ? 'Download the profile' : 'Download the settings file';
  if (info.hosted) return <a className={PRIMARY} href={`/connect/${name}`} download={name} onClick={onDone}><Download size={16} aria-hidden />{label}</a>;
  const host = new URL(info.publicUrl).host;
  const make = () => {
    if (os === 'mac') download(name, macProfile(info.bootstrapUrl, host), 'application/x-apple-aspen-config');
    else download(name, windowsReg(info.bootstrapUrl), 'application/octet-stream');
    onDone();
  };
  return <button type="button" className={PRIMARY} onClick={make}><Download size={16} aria-hidden />{label}</button>;
}

const InstallClaude = ({ onDone }: { onDone: () => void }) => (
  <>
    <p>Skip this step if Claude Desktop is already on this computer.</p>
    <a className={SECONDARY} href="https://claude.ai/download" target="_blank" rel="noreferrer" onClick={onDone}>Get Claude Desktop<ExternalLink size={14} aria-hidden /><span className="sr-only"> (opens in a new tab)</span></a>
  </>
);
const SignIn = ({ quit }: { quit: ReactNode }) => (
  <>
    <p>{quit} Then open Claude Desktop again.</p>
    <p>It opens the gateway sign-in page. Sign in with <K>your work email</K> and the <K>temporary password</K> from your invitation email, then choose your own password.</p>
  </>
);

/** `done(i)` ticks step i off; `next` also moves on to the following step (used after a download). */
function macSteps(info: ConnectInfo, done: (i: number, next?: boolean) => void): StepDef[] {
  return [
    { short: 'Install', title: 'Install Claude Desktop', body: <InstallClaude onDone={() => done(0)} /> },
    { short: 'Download', title: 'Download the gateway profile', body: <>
      <p>This small file tells Claude Desktop to use your organization's gateway.</p>
      <FileButton info={info} os="mac" onDone={() => done(1, true)} />
      <p className="text-sm text-fg-3">It's saved to your Downloads folder as <F>{CONNECT_FILES.mac}</F>.</p>
    </> },
    { short: 'Open', title: 'Open the profile', body: <>
      <p>Double-click <F>{CONNECT_FILES.mac}</F> in Downloads.</p>
      <Seen title="Profile Downloaded">Review the profile in System Settings if you want to install it.</Seen>
    </> },
    { short: 'Approve', title: 'Install it in System Settings', body: <>
      <p>Open <K>System Settings</K> → <K>Privacy &amp; Security</K> → <K>Profiles</K>. If you don't see it there, type <K>Profiles</K> in the System Settings search box.</p>
      <p>Double-click <K>{PRODUCT}</K>, click <K>Install</K>, and enter your Mac password if asked.</p>
      <Seen title={PRODUCT} actions={['Install…']}>Unverified · Points Claude Desktop at {new URL(info.publicUrl).host}</Seen>
    </> },
    { short: 'Sign in', title: 'Restart Claude Desktop and sign in', body: <SignIn quit={<>Quit Claude Desktop completely: press <K>⌘ Q</K> while it's open.</>} /> },
  ];
}

function windowsSteps(info: ConnectInfo, done: (i: number, next?: boolean) => void): StepDef[] {
  return [
    { short: 'Install', title: 'Install Claude Desktop', body: <InstallClaude onDone={() => done(0)} /> },
    { short: 'Download', title: 'Download the settings file', body: <>
      <p>This small file tells Claude Desktop to use your organization's gateway.</p>
      <FileButton info={info} os="windows" onDone={() => done(1, true)} />
      <p className="text-sm text-fg-3">It's saved to your Downloads folder as <F>{CONNECT_FILES.windows}</F>. If your browser asks, choose <K>Keep</K>.</p>
    </> },
    { short: 'Add to Windows', title: 'Add it to Windows', body: <>
      <p>Double-click <F>{CONNECT_FILES.windows}</F> in Downloads and answer the prompts:</p>
      <Seen title="Do you want to allow this app to make changes to your device?" actions={['Yes']}>Registry Editor</Seen>
      <Seen title="Are you sure you want to continue?" actions={['Yes']}>Adding information can unintentionally change or delete values…</Seen>
      <Seen title={`The keys and values contained in ${CONNECT_FILES.windows} have been successfully added to the registry.`} actions={['OK']} />
      <p className="text-sm text-fg-3">This needs administrator rights on the PC. If Windows asks for an administrator's name and password that you don't have, ask your IT team to add the setting for you.</p>
    </> },
    { short: 'Sign in', title: 'Restart Claude Desktop and sign in', body: <SignIn quit={<>Quit Claude Desktop completely: right-click the <K>Claude icon</K> in the system tray (next to the clock) and choose <K>Quit</K>.</>} /> },
  ];
}

/** Pinned step tracker: where you are, what's done, click to jump. */
function Tracker({ steps, active, done, onJump }: { steps: StepDef[]; active: number; done: Set<number>; onJump: (i: number) => void }) {
  return (
    <nav aria-label="Setup steps" className="mt-5">
      <ol className="flex items-center">
        {steps.map((s, i) => {
          const on = i === active, ok = done.has(i);
          return (
            <li key={s.short} className={cn('flex items-center', on ? 'shrink-0' : 'min-w-0', i < steps.length - 1 && 'flex-1')}>
              <button type="button" onClick={() => onJump(i)} aria-current={on ? 'step' : undefined}
                className={cn('group flex min-w-0 items-center gap-1.5 rounded-full py-1 pl-1 pr-2 text-sm transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent',
                  on ? 'shrink-0 bg-accent-soft font-semibold text-fg' : 'font-medium text-fg-2 hover:bg-panel-2 hover:text-fg')}>
                <span className={cn('grid h-6 w-6 shrink-0 place-items-center rounded-full text-xs font-semibold transition-colors',
                  on || ok ? 'bg-accent text-accent-fg' : 'border border-line-strong bg-panel text-fg-2 group-hover:border-accent/50')} aria-hidden>
                  {ok ? <Check size={13} strokeWidth={3} /> : i + 1}
                </span>
                <span className={cn(on ? 'whitespace-nowrap' : 'hidden truncate sm:inline')}><span className="sr-only">Step {i + 1}: </span>{s.short}{ok && <span className="sr-only"> (done)</span>}</span>
              </button>
              {i < steps.length - 1 && <span className={cn('mx-1 h-px min-w-2 flex-1', ok ? 'bg-accent/60' : 'bg-line')} aria-hidden />}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

function LinuxNote({ info, onOpen }: { info: ConnectInfo; onOpen: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const cmd = info.hosted ? linuxInstallCommand(`${location.origin}/connect/${CONNECT_FILES.linux}`) : null;
  // Opening it at the bottom of the scroll area would hide the new text below the fold; bring it into view.
  useEffect(() => { if (open) { ref.current?.scrollIntoView({ block: 'nearest', behavior: smooth() }); onOpen(); } }, [open, onOpen]);
  return (
    <div ref={ref} className="mt-6 border-t border-line pt-4 text-sm">
      <button type="button" className="inline-flex items-center gap-1.5 text-fg-2 hover:text-fg" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Terminal size={14} aria-hidden />Using Linux?<ChevronDown size={14} className={cn('transition-transform', open && 'rotate-180')} aria-hidden />
      </button>
      {open && (
        <div className="mt-3 space-y-2 text-fg-2">
          <p>Write <F>{LINUX_SETTINGS_PATH}</F> owned by root and read-only for you, then restart Claude Desktop and sign in as above.</p>
          {cmd ? (
            <div className="rounded-ctl border border-line bg-panel-2/60">
              <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-1.5 text-xs text-fg-3"><span>Run in a terminal (asks for your password)</span><CopyBtn text={cmd} /></div>
              <pre className="overflow-x-auto whitespace-pre-wrap break-all px-3 py-2.5 font-mono text-xs leading-5 text-fg">{cmd}</pre>
            </div>
          ) : (
            <button type="button" className={SECONDARY} onClick={() => download(CONNECT_FILES.linux, linuxJson(info.bootstrapUrl), 'application/json')}><Download size={14} aria-hidden />Download managed-settings.json</button>
          )}
        </div>
      )}
    </div>
  );
}

const TABS: Array<{ os: 'mac' | 'windows'; label: string; icon: typeof Apple }> = [
  { os: 'mac', label: 'macOS', icon: Apple },
  { os: 'windows', label: 'Windows', icon: MonitorSmartphone },
];

const smooth = (): ScrollBehavior => (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');

/**
 * Follows which step is in view. Works whether the steps scroll inside their own box (`contained`, wide screens)
 * or with the page (small screens): it reads positions on every scroll of either and picks the last step whose
 * top has passed a line a third of the way down the visible area. A jump (tracker click, auto-advance) holds the
 * chosen step until the person scrolls themselves, so a short last step can't steal the highlight.
 */
function useStepTracking(box: RefObject<HTMLDivElement>, count: number, resetKey: unknown) {
  const [active, setActive] = useState(0);
  const [edges, setEdges] = useState({ top: true, bottom: true });
  // Once people scroll into the steps, the title and intro fold away so the steps get the room; back at the top they return.
  const [compact, setCompact] = useState(false);
  const held = useRef<number | null>(null);

  const measure = useCallback(() => {
    const el = box.current;
    if (!el) return;
    const own = el.scrollHeight > el.clientHeight + 1 && getComputedStyle(el).overflowY !== 'visible';
    const view = own ? el.getBoundingClientRect() : { top: 0, bottom: window.innerHeight, height: window.innerHeight };
    setEdges(own ? { top: el.scrollTop < 2, bottom: el.scrollTop + el.clientHeight >= el.scrollHeight - 2 } : { top: true, bottom: true });
    setCompact((c) => own && (c ? el.scrollTop > 1 : el.scrollTop > 24));
    if (held.current !== null) { setActive(held.current); return; }
    if (!el.offsetHeight) return; // not laid out (hidden, or a test DOM): nothing to measure
    const line = view.top + Math.min(view.height / 3, 220);
    const steps = [...el.querySelectorAll<HTMLElement>('[data-step]')];
    let i = 0;
    steps.forEach((s, k) => { if (s.getBoundingClientRect().top <= line) i = k; });
    // At the very end, the last step may never reach the line: count it once its heading is on screen.
    const atEnd = own ? el.scrollTop + el.clientHeight >= el.scrollHeight - 2 : window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
    const last = steps[steps.length - 1];
    if (atEnd && last && last.getBoundingClientRect().top < view.bottom - 40 && (own ? el.scrollTop > 0 : window.scrollY > 0)) i = steps.length - 1;
    setActive(Math.min(i, count - 1));
  }, [box, count]);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const release = () => { held.current = null; };
    const keys = (e: globalThis.KeyboardEvent) => { if (/^(Arrow|Page|Home|End| )/.test(e.key)) release(); };
    el.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    for (const t of ['wheel', 'touchmove', 'pointerdown'] as const) window.addEventListener(t, release, { passive: true });
    window.addEventListener('keydown', keys);
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    measure();
    return () => {
      el.removeEventListener('scroll', measure);
      window.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
      for (const t of ['wheel', 'touchmove', 'pointerdown'] as const) window.removeEventListener(t, release);
      window.removeEventListener('keydown', keys);
      ro?.disconnect();
    };
  }, [box, measure]);

  // Switching system starts the new list from the top.
  useEffect(() => { held.current = null; box.current?.scrollTo?.({ top: 0 }); setActive(0); setCompact(false); measure(); }, [resetKey, box, measure]);

  const jump = useCallback((i: number, focus = true) => {
    const step = box.current?.querySelector<HTMLElement>(`[data-step="${i}"]`);
    if (!step) return;
    held.current = i;
    setActive(i);
    step.scrollIntoView({ block: 'start', behavior: smooth() });
    if (focus) step.querySelector<HTMLElement>('h3')?.focus({ preventScroll: true });
  }, [box]);

  return { active, edges, compact, jump, measure };
}

export function Connect({ info }: { info: ConnectInfo | null }) {
  const detected = useMemo(() => detectOs(navigator.userAgent, (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform), []);
  const [os, setOs] = useState<'mac' | 'windows'>(detected === 'windows' ? 'windows' : 'mac');
  const [done, setDone] = useState<Set<number>>(() => new Set());
  const tabs = useRef<Array<HTMLButtonElement | null>>([]);
  const box = useRef<HTMLDivElement>(null);
  const count = os === 'mac' ? 5 : 4;
  const { active, edges, compact, jump, measure } = useStepTracking(box, count, os);
  const advance = useRef<number>();
  useEffect(() => () => window.clearTimeout(advance.current), []);
  const markDone = useCallback((i: number, next?: boolean) => {
    setDone((d) => new Set(d).add(i));
    // Let the download start before moving on, so the jump doesn't feel like it swallowed the click.
    if (next) { window.clearTimeout(advance.current); advance.current = window.setTimeout(() => jump(i + 1, false), 450); }
  }, [jump]);

  if (!info) return <PublicFrame><h1 className="text-lg font-semibold text-fg">Setup isn't available</h1><p className="mt-2 text-sm text-fg-2">The Admin Center isn't connected to a gateway yet. Ask your administrator for the setup link.</p></PublicFrame>;
  const steps = os === 'mac' ? macSteps(info, markDone) : windowsSteps(info, markDone);
  const pick = (next: 'mac' | 'windows') => { if (next !== os) { setOs(next); setDone(new Set()); } };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const next = os === 'mac' ? 'windows' : 'mac';
    pick(next); tabs.current[TABS.findIndex((t) => t.os === next)]?.focus(); e.preventDefault();
  };
  return (
    <PublicFrame contained width="max-w-2xl" footer={<p>Settings you add yourself can be removed the same way. Your IT team can also install them on every computer for you.</p>}>
      <div className={cn('relative z-10 shrink-0 border-b pb-4 transition-[border-color,box-shadow,padding]', compact ? 'pt-4' : 'pt-6 sm:pt-7', PAD_X, edges.top ? 'border-transparent' : 'border-line shadow-[0_6px_12px_-10px_rgba(31,50,102,.35)]')}>
        {/* Folds with a grid-rows transition, so it stays in the accessibility tree while hidden from view. */}
        <div className={cn('grid transition-[grid-template-rows,opacity] duration-200', compact ? 'grid-rows-[0fr] opacity-0' : 'grid-rows-[1fr] opacity-100')}>
          <div className="min-h-0 overflow-hidden">
            <h1 className="text-2xl font-semibold text-fg">Connect Claude Desktop</h1>
            <p className="mt-1.5 text-base text-fg-2">Set up Claude Desktop to use your organization's gateway. It takes a few minutes, once per computer.</p>
            <div className="mt-5 text-sm font-medium text-fg" id="os-label">Which computer are you setting up?</div>
          </div>
        </div>

        <div>
          <div role="tablist" aria-labelledby="os-label" className="mt-2 grid grid-cols-2 gap-2 rounded-card bg-panel-2/70 p-1" onKeyDown={onKey}>
            {TABS.map((t, i) => {
              const on = os === t.os, I = t.icon;
              return (
                <button key={t.os} ref={(el) => { tabs.current[i] = el; }} type="button" role="tab" id={`tab-${t.os}`} aria-selected={on} aria-controls={`panel-${t.os}`} tabIndex={on ? 0 : -1} onClick={() => pick(t.os)}
                  className={cn('flex flex-col items-center justify-center gap-1 rounded-ctl px-3 py-2.5 text-base font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent sm:flex-row sm:gap-2',
                    on ? 'bg-panel text-fg shadow-card ring-1 ring-line' : 'text-fg-2 hover:text-fg')}>
                  <span className="inline-flex items-center gap-2"><I size={17} className="shrink-0" aria-hidden />{t.label}</span>
                  {detected === t.os && <span className="whitespace-nowrap rounded-full bg-accent/10 px-2 py-px text-xs font-medium text-accent">This computer</span>}
                </button>
              );
            })}
          </div>
        </div>

        <Tracker steps={steps} active={active} done={done} onJump={jump} />
      </div>

      <div className="relative fit:flex fit:min-h-0 fit:flex-1 fit:flex-col">
        <div ref={box} role="tabpanel" id={`panel-${os}`} aria-labelledby={`tab-${os}`} tabIndex={0}
          className={cn('pb-6 pt-5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/30 sm:pb-7 fit:min-h-0 fit:flex-1 fit:overflow-y-auto fit:overscroll-contain', PAD_X)}>
          <ol>
            {steps.map((s, i) => <Step key={`${os}-${i}`} n={i + 1} title={s.title} last={i === steps.length - 1} current={i === active} done={done.has(i)}>{s.body}</Step>)}
          </ol>
          <LinuxNote info={info} onOpen={measure} />
        </div>
        {/* More below: a soft fade plus a one-click "next step" so nobody has to guess there's more. */}
        <div className={cn('pointer-events-none absolute inset-x-0 bottom-0 hidden h-16 items-end justify-center bg-gradient-to-t from-panel via-panel/90 to-transparent pb-3 transition-opacity fit:flex', edges.bottom ? 'opacity-0' : 'opacity-100')} aria-hidden={edges.bottom}>
          {!edges.bottom && active < steps.length - 1 && (
            <button type="button" onClick={() => jump(active + 1)} className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-line bg-panel px-3 py-1 text-sm font-medium text-fg-2 shadow-card hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
              Next: {steps[active + 1].short}<ChevronDown size={14} aria-hidden />
            </button>
          )}
        </div>
      </div>
    </PublicFrame>
  );
}
