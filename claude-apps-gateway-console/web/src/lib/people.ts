// Finding a person by what an admin types: their name, email, sub, or a group they're in.
// People's search and the jump search (⌘K) use this one rule, so "See all N matches in People" lands on N rows.
// In the 500-person scale test "Isla Diaz" and "data-science" found nobody.
import type { UserRow } from './api';

/** `q` is lowercase and trimmed by the caller. */
export const matchesPerson = (r: Pick<UserRow, 'name' | 'email' | 'sub' | 'groups'>, q: string) =>
  [r.name, r.email, r.sub].some((v) => !!v && v.toLowerCase().includes(q)) || r.groups.some((g) => g.toLowerCase().includes(q));
