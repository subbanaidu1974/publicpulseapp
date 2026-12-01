# Bright themes and sign-up by user type

## Themes
The theme button now cycles seven themes: the four originals (Editorial Beige, High-Contrast Dark, Dark Editorial Beige, Earth Yellow, unchanged) and three new ones: **Sunrise** (cream and magenta), **Ocean** (aqua and teal) and **Midnight** (navy and lime, a dark theme).
- `src/lib/themes.ts` holds the list, order, labels and the classes put on the page root.
- The three new themes share one rule set (`.themed` in `src/index.css`); each is only a palette of `--t-*` variables. They give cards rounded corners and a soft lift (the Media and Survey look), colour the main buttons and headings with the theme accent, keep tap targets at least 44px and add a mobile block under 640px.
- Colour contrast is checked with axe on the home, surveys and elections pages in all three (`e2e/themes.spec.ts`, E2E-283).

## Sign-up by user type
Sign-up now starts with "Who are you signing up as?": Resident, Media or journalist, Party or politician. Each type has its own banner on every step and the choice can be changed. The photo and camera step stays for every type. Media and party people then see a "what happens next" page.
- **The choice grants nothing and is not stored.** Every account starts as a resident account. Roles are still switched on only through the administrator dual-control role request flow. There is no request form in the app; the page says so and tells people to ask the platform administrator.
- No party membership is collected at sign-up.
- The type step is injected from the main app (`src/components/civic/SignupTypes.tsx`), so the lite build keeps the plain sign-up and its size budget.
- Telugu text is machine-drafted and not yet read by a Telugu speaker.
