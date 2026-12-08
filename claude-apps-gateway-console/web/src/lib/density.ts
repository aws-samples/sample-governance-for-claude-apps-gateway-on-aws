// Table density, a display preference like the theme: Comfortable (the default) or Compact,
// which tightens every table's rows (tokens.css `.compact .tbl`). Measured at 500 people on a 1000 px tall screen:
// People rows 69 → 57 px (8 → 10 rows at 1280 px wide, 9 → 11 at 1440), Spend limits 63 → 51 px. Kept in localStorage; `?density=compact|comfortable` wins once
// (screenshots, shared links). The class sits on <html>, so tables need no prop and pick it up wherever they are.
import { useEffect, useState } from 'react';

export type Density = 'comfortable' | 'compact';
const KEY = 'console.density';

export function initialDensity(): Density {
  const q = new URLSearchParams(window.location.search).get('density');
  if (q === 'compact' || q === 'comfortable') return q;
  return localStorage.getItem(KEY) === 'compact' ? 'compact' : 'comfortable';
}

/** The preference, applied to <html> and remembered whenever it changes. */
export function useDensity(): [Density, (d: Density) => void] {
  const [density, setDensity] = useState<Density>(initialDensity);
  useEffect(() => {
    document.documentElement.classList.toggle('compact', density === 'compact');
    localStorage.setItem(KEY, density);
  }, [density]);
  return [density, setDensity];
}
