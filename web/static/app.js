// MarketBot shared shell: theme switching + mobile sidebar + small render helpers.
(function () {
    const THEME_KEY = 'marketbot-theme';

    function applyTheme(theme) {
        document.documentElement.setAttribute('data-theme', theme);
        document.querySelectorAll('.theme-toggle button').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.theme === theme);
        });
        // Charts pick their colours from CSS custom properties and from the
        // theme-specific provider palette, neither of which a stylesheet swap
        // can update inside an already-rendered canvas. They listen for this.
        document.dispatchEvent(new CustomEvent('marketbot:themechange', { detail: { theme } }));
    }

    function initTheme() {
        let saved = null;
        try { saved = localStorage.getItem(THEME_KEY); } catch (e) { /* ignore */ }
        const theme = saved || 'dark';
        applyTheme(theme);
        document.querySelectorAll('.theme-toggle button').forEach(btn => {
            btn.addEventListener('click', () => {
                const t = btn.dataset.theme;
                applyTheme(t);
                try { localStorage.setItem(THEME_KEY, t); } catch (e) { /* ignore */ }
            });
        });
    }

    function initSidebar() {
        const menuBtn = document.getElementById('menuBtn');
        const scrim = document.getElementById('sidebarScrim');
        const close = () => document.body.classList.remove('sidebar-open');
        const open = () => document.body.classList.add('sidebar-open');
        if (menuBtn) menuBtn.addEventListener('click', () => {
            document.body.classList.contains('sidebar-open') ? close() : open();
        });
        if (scrim) scrim.addEventListener('click', close);
        document.querySelectorAll('.nav-link').forEach(link => link.addEventListener('click', close));
    }

    document.addEventListener('DOMContentLoaded', () => {
        initTheme();
        initSidebar();
    });

    window.MarketBotUI = {
        numberFmt: new Intl.NumberFormat('en-US'),
        fmtNum(n) {
            return (n === null || n === undefined || isNaN(n)) ? 'N/A' : this.numberFmt.format(n);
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
            return s ? s.charAt(0).toUpperCase() + s.slice(1) : 'Unknown';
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
