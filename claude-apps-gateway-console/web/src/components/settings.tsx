import { useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { Code, CopyBtn } from './ui';





/**
 * Raw config / payload as a collapsible code block with copy. `lazy` mounts the <pre> only once opened.
 * `body` overrides the code block (e.g. a "not opted in" one-liner).
 */
export function CollapsibleCode({ title, badge, note, text, value, defaultOpen, lazy, body, maxH = 520 }: {
  title: ReactNode; badge?: ReactNode; note?: ReactNode; text?: string; value?: unknown; defaultOpen?: boolean; lazy?: boolean; body?: ReactNode; maxH?: number;
}) {
  const [opened, setOpened] = useState(!!defaultOpen);
  const src = text ?? (value === undefined ? undefined : JSON.stringify(value, null, 2));
  return (
    <details className="group rounded-ctl border border-line" open={defaultOpen} onToggle={(e) => setOpened((e.currentTarget as HTMLDetailsElement).open)}>
      <summary className="cursor-pointer select-none list-none flex items-center gap-2 px-3 py-2 text-sm min-w-0">
        <ChevronRight size={12} className="shrink-0 text-fg-3 transition-transform group-open:rotate-90" aria-hidden />
        <span className="font-medium text-fg shrink-0">{title}</span>
        {badge}
        {note && <span className="text-fg-3 truncate min-w-0">{note}</span>}
        {/* preventDefault keeps a copy click from toggling the disclosure */}
        {/* summary copy only while collapsed; when open the code block carries its own copy button */}
        {src != null && !body && !opened && <span className="ml-auto shrink-0" onClick={(e) => e.preventDefault()}><CopyBtn text={src} /></span>}
      </summary>
      <div className="px-3 pb-3">
        {body ?? ((!lazy || opened) && src != null ? <Code text={src} maxH={maxH} /> : null)}
      </div>
    </details>
  );
}
