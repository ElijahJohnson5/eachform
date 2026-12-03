/** Light, dark, or whatever the system prefers (the default). Kept in this browser only. */
export type Theme = 'system' | 'light' | 'dark';

const KEY = 'adaptive.theme';

export function storedTheme(): Theme {
  if (typeof localStorage === 'undefined') return 'system';
  const value = localStorage.getItem(KEY);
  return value === 'light' || value === 'dark' ? value : 'system';
}

export function applyTheme(theme: Theme): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.classList.toggle('dark', theme === 'dark');
  root.classList.toggle('light', theme === 'light');
}

export function saveTheme(theme: Theme): void {
  if (typeof localStorage !== 'undefined') {
    if (theme === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, theme);
  }
  applyTheme(theme);
}
