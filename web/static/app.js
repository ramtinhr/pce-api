// MarketBot shared shell: theme switching + mobile sidebar + small render helpers.
(function () {
    const THEME_KEY = 'marketbot-theme';

    function applyTheme(theme) {
        document.documentElement.setAttribute('data-theme', theme);
        syncThemeButtons(theme);
        // Charts pick their colours from CSS custom properties and from the
        // theme-specific provider palette, neither of which a stylesheet swap
        // can update inside an already-rendered canvas. They listen for this.
        document.dispatchEvent(new CustomEvent('marketbot:themechange', { detail: { theme } }));
    }

    function currentTheme() {
        return document.documentElement.getAttribute('data-theme') || 'dark';
    }

    function syncThemeButtons(theme) {
        document.querySelectorAll('.theme-toggle button').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.theme === theme);
        });
    }

    function readTheme() {
        try { return localStorage.getItem(THEME_KEY); } catch (e) { return null; }
    }

    // The theme buttons, the menu button and the nav links all live in markup
    // shell.js owns and re-renders whenever the language changes, so these are
    // delegated from the document rather than bound to the elements. A listener
    // attached to a button that is about to be replaced is a dead listener.
    function initShellControls() {
        document.addEventListener('click', (event) => {
            const target = event.target.closest && event.target.closest(
                '.theme-toggle button[data-theme], #menuBtn, .sidebar-scrim, .nav-link');
            if (!target) return;

            if (target.matches('.theme-toggle button[data-theme]')) {
                applyTheme(target.dataset.theme);
                try { localStorage.setItem(THEME_KEY, target.dataset.theme); } catch (e) { /* ignore */ }
                return;
            }
            if (target.id === 'menuBtn') {
                document.body.classList.toggle('sidebar-open');
                return;
            }
            // A scrim tap or a followed link both close the mobile drawer.
            document.body.classList.remove('sidebar-open');
        });
    }

    applyTheme(readTheme() || 'dark');
    document.addEventListener('DOMContentLoaded', () => {
        initShellControls();
        syncThemeButtons(currentTheme());
    }, { once: true });
    // A re-rendered shell brings fresh buttons that do not know the theme yet.
    document.addEventListener('marketbot:languagechange', () => syncThemeButtons(currentTheme()));

    const I18N = () => window.MarketBotI18n;

    window.MarketBotUI = {
        // Grouping separators and digits are a locale's business, so this hands
        // off to the i18n formatter rather than holding an en-US one of its own.
        fmtNum(n) {
            return I18N().format.number(n);
        },
        escapeHtml(s) {
            return String(s).replace(/[&<>"']/g, c => ({
                '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
            }[c]));
        },
        // ---- Provider colour mapping: one hue per venue, everywhere ----
        //
        // A fixed slot order, assigned by provider code, so a colour follows the
        // venue and nothing else. Not by rank, not by registration order, not by
        // a hash of the name: filtering a provider out of a chart, or one going
        // offline, must not repaint the others.
        //
        // The eight slots are validated for colour-vision deficiency in both
        // themes, in this order (worst adjacent pair: CVD dE 9.2 light / 9.4
        // dark, normal-vision dE 27.6 / 19.7). Re-run the check before touching
        // the order or adding a slot - the ordering is what makes the set safe,
        // not the individual hexes.
        //
        // Deliberately none of the status colours (--green/--red/--amber): those
        // mean bid, ask, profit, loss and warning across this dashboard, and a
        // venue that happened to be painted green would read as a direction.
        providerPalette: {
            dark:  ['#3987e5', '#d95926', '#199e70', '#9085e9', '#d55181', '#5598e7', '#c98500', '#e66767'],
            light: ['#2a78d6', '#eb6834', '#1baf7a', '#4a3aa7', '#e87ba4', '#256abf', '#eda100', '#e34948'],
        },

        // Slots are claimed in sorted order of provider code as codes are first
        // seen, so a given set of venues always produces the same assignment
        // whatever order the API returned them in.
        providerSlots: {},

        theme() {
            const stamped = document.documentElement.getAttribute('data-theme');
            if (stamped === 'light' || stamped === 'dark') return stamped;
            return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches
                ? 'light' : 'dark';
        },

        // registerProviders claims slots for a whole set at once. Call it with
        // every provider a page knows about before drawing, so the assignment
        // reflects the full set rather than whichever arrived first.
        registerProviders(codes) {
            const fresh = (codes || [])
                .map(c => String(c || '').toLowerCase().trim())
                .filter(c => c && !(c in this.providerSlots))
                .sort();
            let next = Object.keys(this.providerSlots).length;
            fresh.forEach(code => { this.providerSlots[code] = next++; });
            return this.providerSlots;
        },

        providerSlot(code) {
            const key = String(code || '').toLowerCase().trim();
            if (!(key in this.providerSlots)) this.registerProviders([key]);
            return this.providerSlots[key];
        },

        // providerColor is the one function every page and chart asks. Past the
        // eighth venue the slots would have to repeat, which is indistinguishable
        // under CVD - a ninth exchange needs a real decision (fold to "other",
        // or extend and re-validate the palette), so it is logged rather than
        // silently cycled.
        providerColor(code) {
            const palette = this.providerPalette[this.theme()];
            const slot = this.providerSlot(code);
            if (slot >= palette.length) {
                console.warn('[marketbot] no validated colour slot left for provider', code);
            }
            return palette[slot % palette.length];
        },

        // A soft form of the same hue, for the secondary half of a pair (an ask
        // line against its bid). Same hue so the venue still reads as one thing;
        // the mark's weight and dash carry which half it is.
        providerColorSoft(code, alpha = 0.55) {
            return this.withAlpha(this.providerColor(code), alpha);
        },

        withAlpha(hex, alpha) {
            const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
            if (!m) return hex;
            const n = parseInt(m[1], 16);
            return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
        },

        // Venue codes are lowercase in the DB and title-case on screen.
        providerLabel(code) {
            const s = String(code || '').trim();
            return s ? s.charAt(0).toUpperCase() + s.slice(1) : I18N().t('common.unknown');
        },
        async fetchJSON(url) {
            const res = await fetch(url);
            const data = await res.json().catch(() => ({}));
            return { ok: res.ok, data };
        },
        setStatus(healthy, text) {
            const dot = document.getElementById('statusDot');
            const label = document.getElementById('lastUpdated');
            if (dot) dot.classList.toggle('error', !healthy);
            if (label) label.textContent = text;
            if (healthy) this.hideError();
        },
        showError(msg) {
            const banner = document.getElementById('errorBanner');
            const text = document.getElementById('errorText');
            if (text) text.textContent = msg;
            if (banner) banner.classList.add('show');
        },
        hideError() {
            const banner = document.getElementById('errorBanner');
            if (banner) banner.classList.remove('show');
        },
    };
})();
