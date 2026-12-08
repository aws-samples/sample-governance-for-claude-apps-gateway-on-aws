import { motion, useReducedMotion } from 'framer-motion';
import { Laptop, Network, Server, Cpu } from 'lucide-react';
import type { ReactNode } from 'react';

interface Node { icon: ReactNode; title: string; lines: string[]; sev?: 'ok' | 'warn' | 'bad' }

/**
 * Request path Desktop → ALB → Gateway → Bedrock. Particle density follows request volume; red
 * particles follow the error share. Static under prefers-reduced-motion.
 */
export function FlowDiagram({ nodes, rate, errorShare, denied }: { nodes: [Node, Node, Node, Node]; rate: number; errorShare: number; denied: number }) {
  const reduced = useReducedMotion();
  const particles = Math.max(0, Math.min(8, Math.ceil(Math.log2(rate + 1))));
  const reds = Math.round(particles * Math.min(1, errorShare * 4));
  return (
    <div className="relative">
      <div className="grid grid-cols-4 gap-4 relative z-10">
        {nodes.map((n, i) => (
          <div key={i} className="panel bg-panel-2/70 backdrop-blur px-3 py-3 min-w-0 shadow-none">
            <div className="flex items-center gap-2">
              <span className={`grid place-items-center w-7 h-7 rounded-ctl ${n.sev === 'bad' ? 'bg-bad/15 text-bad' : n.sev === 'warn' ? 'bg-warn/15 text-warn' : 'bg-accent/15 text-accent'}`}>{n.icon}</span>
              <div className="text-sm font-semibold truncate">{n.title}</div>
              <span className={`ml-auto w-2 h-2 rounded-full ${n.sev === 'bad' ? 'bg-bad' : n.sev === 'warn' ? 'bg-warn' : 'bg-ok'}`} />
            </div>
            <div className="mt-2 space-y-0.5">{n.lines.map((l, j) => <div key={j} className="text-sm text-fg-2 truncate">{l}</div>)}</div>
          </div>
        ))}
      </div>
      {/* connectors */}
      <svg className="absolute inset-0 w-full h-full pointer-events-none" preserveAspectRatio="none" viewBox="0 0 400 100">
        {[0, 1, 2].map((i) => {
          const x1 = 100 * (i + 1) - 4, x2 = 100 * (i + 1) + 4;
          return <line key={i} x1={x1} x2={x2} y1={50} y2={50} style={{ stroke: 'var(--line-strong)' }} strokeWidth={0.6} />;
        })}
      </svg>
      <div className="absolute left-0 right-0 top-1/2 -translate-y-1/2 h-0 pointer-events-none">
        {!reduced && Array.from({ length: particles }).map((_, i) => (
          <motion.span key={i} className={`absolute w-1.5 h-1.5 rounded-full ${i < reds ? 'bg-bad shadow-[0_0_8px_var(--bad)]' : 'bg-accent shadow-[0_0_8px_var(--accent)]'}`}
            style={{ top: -3 }}
            initial={{ left: '12%', opacity: 0 }}
            animate={{ left: i < reds ? ['12%', '50%'] : ['12%', '88%'], opacity: [0, 1, 1, 0] }}
            transition={{ duration: i < reds ? 1.6 : 2.6, repeat: Infinity, delay: (i * 2.6) / Math.max(1, particles), ease: 'linear' }} />
        ))}
      </div>
      {denied > 0 && <div className="mt-2 text-xs text-fg-3 text-center">{denied} requests stopped before authentication (missing token / IP denied) in this range</div>}
    </div>
  );
}

export const FlowIcons = { client: <Laptop size={14} />, alb: <Network size={14} />, gateway: <Server size={14} />, upstream: <Cpu size={14} /> };
