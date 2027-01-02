// Theme colours for JS (canvas drawing etc.). The values live only in
// css/theme.css; this reads them off <html> so a future [data-theme] override
// applies here too. Browser only (uses getComputedStyle).
export function cssVar(name, el = document.documentElement) {
  return getComputedStyle(el).getPropertyValue(name).trim();
}

// { role: '--token' } -> { role: 'resolved colour' }
export function readColors(vars, el) {
  return Object.fromEntries(Object.entries(vars).map(([role, v]) => [role, cssVar(v, el)]));
}
