/*==============================================================================
#-------------- Start Code for : THEME SWITCHER (theme.js) --------------------
#
#  PURPOSE   : Theme dropdown (color palettes). Palettes live in themes.css.
#              Obsidian (glass) is the default. Apple / macOS / iOS styles are
#              not used.
#
#  HOW IT WORKS :
#    - Signed-in theme lives in SQL Server (ams_user_preferences) via
#      GET/PUT /api/auth/preferences; the session mirrors it (session.theme).
#    - Login page (no session) only reads the shared ams-theme fallback.
#    - Legacy localStorage keys are migrated once and then removed.
#    - Seven glass themes. Old names map via THEME_ALIASES.
#
#  TO ADD A NEW THEME :
#    1. Add the [data-theme="name"] block in css/themes.css
#    2. Add { name: "...", label: "..." } to THEMES below
#    3. It will automatically appear in the dropdown and Settings gallery.
#------------------------------------------------------------------------------*/

/* ---- Available themes (must match the blocks in themes.css) ---------------- */
const THEMES = [
    { name: "obsidian", label: "Obsidian" },
    { name: "slate",    label: "Slate"    },
    { name: "midnight", label: "Midnight" },
    { name: "emerald",  label: "Emerald"  },
    { name: "amethyst", label: "Amethyst" },
    { name: "copper",   label: "Copper"   },
    { name: "arctic",   label: "Arctic"   }
];

const THEME_ALIASES = {
    graphite: "obsidian",
    "dark-grey": "obsidian",
    blue: "obsidian",
    platinum: "obsidian",
    contrast: "obsidian",
    "slate-blue": "slate",
    forest: "emerald",
    plum: "amethyst",
    violet: "amethyst",
    gold: "copper",
    "dark-gold": "copper",
    wine: "copper",
    "rose-gold": "copper",
    amber: "copper",
    ice: "arctic",
    paper: "arctic",
    lite: "arctic",
    teal: "arctic",
    emerald: "emerald",
    copper: "copper",
    obsidian: "obsidian",
    midnight: "midnight"
};

const THEME_STORAGE_KEY = "ams-theme";
const THEME_BY_USER_KEY = "ams-theme-by-user";
const DEFAULT_THEME = "obsidian";

function amsThemeUserKey() {
    const sess = (typeof amsGetSession === "function") ? amsGetSession() : null;
    return (sess && sess.username) ? String(sess.username).trim().toLowerCase() : "";
}

function amsReadThemeMap() {
    try { return JSON.parse(localStorage.getItem(THEME_BY_USER_KEY) || "{}") || {}; }
    catch (e) { return {}; }
}

function amsWriteThemeMap(map) {
    try { localStorage.setItem(THEME_BY_USER_KEY, JSON.stringify(map)); } catch (e) { /* storage unavailable */ }
}

function amsNormalizeThemeName(name) {
    if (THEME_ALIASES[name]) return THEME_ALIASES[name];
    return THEMES.some(t => t.name === name) ? name : DEFAULT_THEME;
}
/* Alias kept for callers that ask for the canonical theme id. */
function amsNormalizeTheme(name) { return amsNormalizeThemeName(name); }

/* Re-apply the current signed-in preferences (called after login/me load). */
function amsPreviewApplyUserPreferences() {
    const session = (typeof amsGetSession === "function") ? amsGetSession() : null;
    if (!session || !session.token) return;
    if (session.theme) amsApplyThemeToDom(amsNormalizeThemeName(session.theme));
    if (typeof amsApplySidebarMode === "function") amsApplySidebarMode();
}

function amsApplyThemeToDom(name) {
    const normalized = amsNormalizeThemeName(name);
    document.documentElement.setAttribute("data-theme", normalized);
    document.documentElement.removeAttribute("data-ui-style");
    document.querySelectorAll("#theme-select").forEach(sel => { sel.value = normalized; });
    if (typeof markSelectedTheme === "function") {
        try { markSelectedTheme(); } catch (e) { /* settings page not present */ }
    }
    return normalized;
}

/* ---- Apply a theme by name -------------------------------------------------- */
function applyTheme(themeName, opts) {
    const name = amsApplyThemeToDom(themeName);
    const session = (typeof amsGetSession === "function") ? amsGetSession() : null;
    if (session && session.token) {
        if (typeof amsSaveUserPreferences === "function") amsSaveUserPreferences({ theme: name });
        return;
    }
    /* No signed-in user (login page): shared display-only fallback. */
    try { localStorage.setItem(THEME_STORAGE_KEY, name); } catch (e) { /* storage unavailable */ }
    if (opts && opts.noUserMap) return;
    const user = amsThemeUserKey();
    if (user) {
        const map = amsReadThemeMap();
        map[user] = name;
        amsWriteThemeMap(map);
    }
}

/* ---- Load the saved theme, or fall back to the default ---------------------- */
function loadSavedTheme() {
    const session = (typeof amsGetSession === "function") ? amsGetSession() : null;
    if (session && session.token) {
        if (session.theme) return amsNormalizeThemeName(session.theme);
        /* One-time read of the legacy per-user map before migration runs. */
        const user = amsThemeUserKey();
        if (user) {
            const map = amsReadThemeMap();
            if (map[user]) return amsNormalizeThemeName(map[user]);
        }
        return DEFAULT_THEME;
    }
    let saved = null;
    try { saved = localStorage.getItem(THEME_STORAGE_KEY); } catch (e) { saved = null; }
    return amsNormalizeThemeName(saved);
}

/* ---- Build the theme dropdown menu options ---------------------------------- */
function buildThemeMenu(selectId) {
    const select = document.getElementById(selectId);
    if (!select) return;

    THEMES.forEach(theme => {
        const option = document.createElement("option");
        option.value = theme.name;
        option.textContent = theme.label;
        select.appendChild(option);
    });

    select.value = loadSavedTheme();

    select.addEventListener("change", function () {
        applyTheme(this.value);
    });
}

/* ---- Initialise theme when the page loads ---------------------------------- */
function initTheme() {
    amsApplyThemeToDom(loadSavedTheme());
}

/*------------------------------------------------------------------------------
#-------------- End of the code : THEME SWITCHER ------------------------------
#------------------------------------------------------------------------------*/
