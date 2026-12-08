// Starting points for drafts. The server snapshots what's published; edits that change the list shape
// (new, duplicate, delete, import) are applied on top in a second save so the draft starts from exact state.
import yaml from 'js-yaml';
import { POLICY_EXTRA_KEYS, extrasOf, isBase, matchKey, policyLabel, type RawPolicy } from '@shared/policyEdit';
import { createDraft, saveDraft, type DraftView } from '@/lib/drafts';

const newId = () => `new:${crypto.randomUUID()}`;
const aboveBase = (ps: RawPolicy[]) => { const b = ps.findIndex(isBase); return b >= 0 ? b : ps.length; };

async function reshape(v: DraftView, fn: (ps: RawPolicy[], ids: string[]) => { policies: RawPolicy[]; ids: string[]; focus: string | null; copyOf?: Record<string, string> }): Promise<DraftView> {
  const next = fn([...v.draft.policies], [...v.draft.ids]);
  return saveDraft(v.draft.id, v.draft.version, next);
}

export const startEdit = (key: string, label: string) => createDraft({ kind: 'policies', origin: 'edit', focus: key, title: `Edit ${label}` });

export async function startNew(): Promise<DraftView> {
  const v = await createDraft({ kind: 'policies', origin: 'new', title: 'New group policy' });
  return reshape(v, (ps, ids) => { const at = aboveBase(ps), id = newId(); ps.splice(at, 0, { name: '', match: { groups: [] } }); ids.splice(at, 0, id); return { policies: ps, ids, focus: id }; });
}

/** A new group policy matching one group (Groups page: "Create a group policy"). */
export async function startNewForGroup(group: string): Promise<DraftView> {
  const v = await createDraft({ kind: 'policies', origin: 'new', title: `Group policy · ${group}` });
  return reshape(v, (ps, ids) => { const at = aboveBase(ps), id = newId(); ps.splice(at, 0, { name: group.slice(0, 60), match: { groups: [group] } }); ids.splice(at, 0, id); return { policies: ps, ids, focus: id }; });
}

export async function startDuplicate(key: string): Promise<DraftView> {
  const v = await createDraft({ kind: 'policies', origin: 'duplicate', title: 'Duplicate policy' });
  return reshape(v, (ps, ids) => {
    const src = ps[ids.indexOf(key)];
    if (!src) throw new Error('That policy is no longer published.');
    const copy: RawPolicy = structuredClone(src);
    copy.name = `Copy of ${policyLabel(src)}`.slice(0, 60);
    // A copy of the base would be a second match-everything policy; start it as a group policy instead.
    if (isBase(src)) copy.match = { groups: [] };
    const at = aboveBase(ps), id = newId();
    ps.splice(at, 0, copy); ids.splice(at, 0, id);
    // The browser only has the source's secrets as <redacted>: the server copies them from the source policy.
    return { policies: ps, ids, focus: id, copyOf: { [id]: key } };
  });
}

export async function startDelete(key: string, label: string): Promise<DraftView> {
  const v = await createDraft({ kind: 'policies', origin: 'delete', title: `Delete ${label}` });
  return reshape(v, (ps, ids) => { const i = ids.indexOf(key); if (i >= 0) { ps.splice(i, 1); ids.splice(i, 1); } return { policies: ps, ids, focus: null }; });
}

export const startReorder = () => createDraft({ kind: 'policies', origin: 'reorder', title: 'Reorder policies' });

export const startRestore = (versionId: string, key: string) => createDraft({ kind: 'policies', origin: 'restore', fromVersion: versionId, policyId: key });

/** Parse an exported policy (Export YAML) into a raw policy. Throws with a readable message. */
export function parsePolicyYaml(text: string): RawPolicy {
  let doc: unknown;
  try { doc = yaml.load(text); } catch (e) { throw new Error(`Not valid YAML: ${(e as Error).message.split('\n')[0]}`); }
  const o = (Array.isArray(doc) ? doc[0] : doc) as Record<string, unknown> | null;
  if (!o || typeof o !== 'object' || typeof o.match !== 'object' || o.match === null) throw new Error('Expected one policy with a match: block, the shape Export YAML writes.');
  const unknown = Object.keys(o).filter((k) => !['match', 'cli', 'settings', 'code', 'desktop', 'name', ...POLICY_EXTRA_KEYS].includes(k));
  if (unknown.length) throw new Error(`Unknown top-level keys: ${unknown.join(', ')}. A policy has match, cli (or code), desktop and ${POLICY_EXTRA_KEYS.join(', ')}.`);
  // The gateway refuses a policy that spells its Claude Code block two ways (2.1.296+).
  const spelled = (['cli', 'settings', 'code'] as const).filter((k) => o[k] !== undefined);
  if (spelled.length > 1) throw new Error(`The policy has both ${spelled.join(' and ')}. Keep one Claude Code block.`);
  const p: RawPolicy = { match: o.match as RawPolicy['match'] };
  if (typeof o.name === 'string') p.name = o.name;
  // The console writes the block with the spelling the published file uses, whichever one the import has.
  const cli = spelled.length ? o[spelled[0]] : undefined;
  if (cli && typeof cli === 'object') p.cli = cli as Record<string, unknown>;
  if (o.desktop && typeof o.desktop === 'object') p.desktop = o.desktop as Record<string, unknown>;
  const extra = extrasOf(o);
  if (extra?.serve_to_desktop !== undefined && typeof extra.serve_to_desktop !== 'boolean') throw new Error('serve_to_desktop must be true or false.');
  if (extra) p.extra = extra;
  return p;
}

export async function startImport(p: RawPolicy): Promise<DraftView> {
  const v = await createDraft({ kind: 'policies', origin: 'import', title: `Import ${policyLabel(p)}` });
  return reshape(v, (ps, ids) => {
    const imported: RawPolicy = isBase(p) ? { ...p, match: { groups: [] }, name: p.name ?? 'Imported policy' } : p;
    const at = aboveBase(ps), id = newId();
    ps.splice(at, 0, imported); ids.splice(at, 0, id);
    return { policies: ps, ids, focus: id };
  });
}

export const policyKey = (p: { match: RawPolicy['match'] }) => matchKey(p);
