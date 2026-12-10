# AMS-Test Theme Migration: v4-2 Glass Themes + Typography

Date: 2026-12-10
Status: Approved
Scope: AMS-Test only (no backend changes, no other repository)

## Goal

Replace AMS-Test's nine flat themes with the seven translucent "glass" themes
from AMS-v4-2, make `obsidian` the default, and adopt v4-2's typography
(DM Sans body, Manrope headings) bundled locally. Preserve every existing
behavior, especially the frozen table columns and the Small/Medium/Large
font-size control.

## Non-goals

- No changes to the .NET API or Django backend.
- No changes to AMS-v4-2 (the source of the palettes).
- No new runtime dependency on Google Fonts (fonts are bundled locally).
- No change to the font-size scale (sm/md/lg stays 14/16/18px).
- No change to frozen-column JavaScript (`js/app.js`).

## Theme set

Seven themes replace the current nine. `obsidian` is the default.

| Name     | Mode  | Accent    | Source (v4-2) |
|----------|-------|-----------|---------------|
| obsidian | dark  | `#a78bfa` | `:root`       |
| slate    | dark  | `#9fb5cc` | `[data-theme=slate]`    |
| midnight | dark  | `#8e9dff` | `[data-theme=midnight]` |
| emerald  | dark  | `#7ed2ae` | `[data-theme=emerald]`  |
| amethyst | dark  | `#d09cf2` | `[data-theme=amethyst]` |
| copper   | dark  | `#e4a77e` | `[data-theme=copper]`   |
| arctic   | light | `#526fa8` | `[data-theme=arctic]`   |

## Token mapping

`css/themes.css` keeps AMS-Test's existing variable names so the ~50k lines of
consuming CSS keep working. Only the values change, sourced from v4-2's palettes.

| AMS-Test token(s)                                   | v4-2 source            |
|-----------------------------------------------------|------------------------|
| `--bg-body`                                         | `--bg`                 |
| `--bg-sidebar`, `--sidebar-bg`                      | `--side`               |
| `--bg-card`, `--bg-elevated`, `--bg-input`          | `--panel`              |
| `--border`, `--border-strong`                       | `--line`               |
| `--text-primary`                                    | `--text`               |
| `--text-secondary`, `--text-muted`                  | `--muted`              |
| `--accent`, `--accent-hover`                        | `--accent`             |
| `--accent-soft`                                     | `--soft`               |
| `--accent-2`                                        | `--cyan`               |
| `--success/--warning/--danger/--info`               | unchanged (shared)     |

Additional derived tokens kept for compatibility: `--accent-ink`,
`--accent-contrast`, `--sidebar-text`, `--sidebar-active`, `--sidebar-sec`,
`--shadow`, `--shadow-sm`, `--radius`, `--radius-sm`, `--topbar-bg`.

## Glass treatment

v4-2's aesthetic is translucent panels with a blur. AMS-Test panels become
translucent and blurred:

- `--bg-card`, `--bg-elevated`, `--bg-input` use v4-2's translucent panel
  colors (e.g. `rgba(29,30,40,.78)` / `#222932d9`).
- `.card`, `.modal`, `.topbar`, `.sidebar` gain
  `backdrop-filter: blur(20px); -webkit-backdrop-filter: blur(20px);` and a
  deeper panel shadow (`0 20px 60px #0002`).
- `.topbar` already blurs at 12px; raise to 20px for consistency.

## Frozen columns (must preserve)

The frozen-column feature (`js/app.js:149` `amsApplyFreezeColumns`) pins the
first two columns and the last "Actions" column via `position: sticky` and
relies on **opaque** backgrounds (`css/main.css:712-773`). Translucent glass
tokens would let scrolling content bleed through the pinned cells.

Solution: add two opaque tokens per theme:

- `--bg-card-solid`     — solid equivalent of `--bg-card`
- `--bg-elevated-solid` — solid equivalent of `--bg-elevated`

Change the sticky-cell rules to use these solid tokens:

- `.table.ams-freeze th/td.ams-freeze-left/right` → `background: var(--bg-card-solid)`
- `.table.ams-freeze thead th.ams-freeze-left/right` → `background: var(--bg-elevated-solid)`

Hover tint (`.table.ams-freeze tbody tr:hover td.ams-freeze-left/right` →
`--accent-soft`) is unchanged. No JavaScript changes.

## Typography

- Bundle DM Sans (body) and Manrope (headings) locally in `css/fonts/`
  (already downloaded: `dm-sans-latin.woff2`, `manrope-latin.woff2`).
- Replace the Inter `@font-face` blocks in `css/themes.css` with `@font-face`
  for `"DM Sans"` and `"Manrope"` (weight range 400-800, `font-display: swap`).
- `body` (`css/main.css:42`): `font-family: "DM Sans", -apple-system, ...`.
- Headings (`h1`-`h6`, `css/main.css:55`): `font-family: "Manrope", ...`.
- Font-size scale is untouched: `html[data-font-size="sm|lg"]` → 14/18px,
  base 16px (`css/main.css:37-38`). The user Small/Medium/Large control keeps
  working because it only changes the root `font-size`, independent of family.

## Theme switcher (`js/theme.js`)

- `THEMES` → seven entries (name + title-case label):
  Obsidian, Slate, Midnight, Emerald, Amethyst, Copper, Arctic.
- `DEFAULT_THEME = "obsidian"`.
- `THEME_ALIASES` remapped so old saved values resolve:
  `graphite→obsidian`, `dark-grey→obsidian`, `blue→obsidian`,
  `platinum→obsidian`, `slate-blue→slate`, `forest→emerald`,
  `plum→amethyst`, `violet→amethyst`, `gold→copper`, `dark-gold→copper`,
  `wine→copper`, `rose-gold→copper`, `amber→copper`, `ice→arctic`,
  `paper→arctic`, `lite→arctic`, `teal→arctic`, `contrast→obsidian`,
  `emerald→emerald`, `copper→copper`, `obsidian→obsidian`, `midnight→midnight`.
- Storage keys (`ams-theme`, `ams-theme-by-user`) unchanged.

## Pages

All 25 HTML files (`pages/*.html`, `index.html`, `login.html`) hardcode
`data-theme="graphite"`; change to `data-theme="obsidian"`. Bump the
`themes.css?v=` cache key from `gt1`/`gt2` to `glass1` on every page.

## Settings gallery

`js/settings.js` `renderThemeGallery` already builds cards from `THEMES`; no
change needed beyond the new `THEMES` values. Swatches (`css/settings.css:87-90`)
keep resolving to the card's own `data-theme`.

## Testing

- `node --check js/theme.js js/settings.js js/app.js`.
- Grep every page: `data-theme` value must be one of the seven theme names;
  `themes.css?v=glass1` present on all 25 pages.
- Browser spot-check each of the seven themes on: dashboard, a master table
  with frozen columns (scroll horizontally and vertically; first-two and
  Actions columns stay opaque and pinned), a modal, and the Settings gallery.
- Confirm font-size Small/Medium/Large still scales the UI under the new fonts.

## Rollout

Single branch in AMS-Test. Commit the spec first, then implement. Restore
tracked build artifacts before committing (`git checkout -- server/...`).
