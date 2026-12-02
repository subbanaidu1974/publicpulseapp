/**
 * The site themes. The four original themes (beige, dark, dark-beige, earth-yellow) keep their own rules in index.css and are unchanged.
 * The three bright themes (sunrise, ocean, midnight) share one rule set in index.css driven by colour variables (the `.themed` class and a
 * `--t-*` palette per theme), so a new palette is a few variables, not another copy of every override. Midnight is a dark theme and also
 * carries the `dark` class so the existing dark handling for charts, maps and form fields applies under it.
 */
export type Theme = "beige" | "dark" | "dark-beige" | "earth-yellow" | "sunrise" | "ocean" | "midnight";
export const THEMES: Theme[] = ["beige", "dark", "dark-beige", "earth-yellow", "sunrise", "ocean", "midnight"];
export const NEXT_THEME: Record<Theme, Theme> = {
  beige: "dark", dark: "dark-beige", "dark-beige": "earth-yellow", "earth-yellow": "sunrise", sunrise: "ocean", ocean: "midnight", midnight: "beige",
};
export const THEME_LABEL: Record<Theme, string> = {
  beige: "Editorial Beige", dark: "High-Contrast Dark", "dark-beige": "Dark Editorial Beige", "earth-yellow": "Earth Yellow", sunrise: "Sunrise", ocean: "Ocean", midnight: "Midnight",
};
/** Themes whose page is dark (map tiles and charts switch to their dark styling). */
export const isDark = (t: Theme): boolean => t === "dark" || t === "dark-beige" || t === "midnight";
/** The classes put on the page root for a theme. */
export const themeClasses = (t: Theme): string => (t === "sunrise" || t === "ocean" ? `themed ${t}` : t === "midnight" ? "dark themed midnight" : t);
/** The page background and text for a theme (the CSS rules repeat these for the bright themes). */
export const themeBase = (t: Theme): string => (
  t === "dark" ? "bg-[#0B0B0A] text-[#FAF8F5]" : t === "dark-beige" ? "bg-[#1E1C18] text-[#EADCC6]" : t === "earth-yellow" ? "bg-[#F4EBD0] text-[#3E2723]"
  : t === "sunrise" ? "bg-[#FFF6EA] text-[#2B1A12]" : t === "ocean" ? "bg-[#EAF7F8] text-[#0B2A33]" : t === "midnight" ? "bg-[#0E1020] text-[#F2F3FF]" : "bg-[#F9F7F2] text-[#121212]"
);
