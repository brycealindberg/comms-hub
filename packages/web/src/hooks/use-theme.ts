import { useCallback, useState } from "react";

import { currentTheme, setTheme as persistTheme, type Theme } from "../lib/theme.ts";

export function useTheme(): { theme: Theme; setTheme: (t: Theme) => void; toggle: () => void } {
  const [theme, setThemeState] = useState<Theme>(() => currentTheme());
  const setTheme = useCallback((t: Theme) => {
    persistTheme(t);
    setThemeState(t);
  }, []);
  const toggle = useCallback(() => {
    setTheme(currentTheme() === "dark" ? "light" : "dark");
  }, [setTheme]);
  return { theme, setTheme, toggle };
}
