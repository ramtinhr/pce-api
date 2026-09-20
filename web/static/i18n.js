// MarketBot i18n runtime.
//
// Loaded synchronously from <head>, before every locale file and before any
// page script, so the document direction is settled before the first paint: a
// dashboard that renders LTR and then flips to RTL is worse than one that
// takes a moment longer to appear.
//
// A page never hardcodes a user-visible string. Static markup carries
// `data-i18n` attributes, scripts call the global `t()`, and both read from
// the same catalogue, so a key can only ever be translated in one place.
(function () {
    'use strict';

    const STORAGE_KEY = 'marketbot-lang';
    const QUERY_PARAM = 'lang';
    // The catalogue every other locale is measured against: a key missing from
    // a translation falls back here rather than showing the raw key to a user.
    const FALLBACK = 'en';

    /** @type {Record<string, Locale>} */
    const locales = Object.create(null);
    const listeners = new Set();
    const formatterCache = new Map();

    let active = null;

    // ---- Locale registration -------------------------------------------------

    /**
     * Called by each web/static/locales/<code>.js. Registering is what makes a
     * language exist: the switcher lists whatever is registered, in
     * registration order, so adding a language is one file plus one <script>.
     */
    function register(code, def) {
        locales[code] = {
            code,
            name: def.name || code,             // endonym, shown in the switcher
            englishName: def.englishName || def.name || code,
            dir: def.dir || 'ltr',
            // Number and date formatting are locale properties, not string
            // lookups: Persian text with en-US dates reads as a half
            // translation. Both default to the locale code itself.
            numberLocale: def.numberLocale || code,
            dateLocale: def.dateLocale || def.numberLocale || code,
            // A locale can replace either typeface. Persian needs both: the
            // monospace stack is Latin-only, so a status line or an audit
            // table set in it would fall through to whatever generic
            // `monospace` resolves to and shape badly.
            font: def.font || null,
            monoFont: def.monoFont || null,
            strings: def.strings || {},
        };
        // The preferred locale usually registers while <head> is still parsing,
        // which is early enough to set dir/lang before anything is painted.
        if (code === preferredCode()) activate(code, { silent: true });
        return locales[code];
    }

    function preferredCode() {
        const fromQuery = readQuery();
        if (fromQuery && isKnownTag(fromQuery)) return normalize(fromQuery);

        const stored = readStorage();
        if (stored && isKnownTag(stored)) return normalize(stored);

        for (const tag of (navigator.languages || [navigator.language || ''])) {
            if (isKnownTag(tag)) return normalize(tag);
        }
        return FALLBACK;
    }

    // Browsers report tags like "fa-IR"; catalogues are keyed by the primary
    // subtag, so the two have to be compared on the same footing.
    const normalize = (tag) => String(tag || '').toLowerCase().split('-')[0];
    const isKnownTag = (tag) => Boolean(locales[normalize(tag)]);

    function readQuery() {
        try {
            return new URLSearchParams(window.location.search).get(QUERY_PARAM);
        } catch (e) { return null; }
    }
    function readStorage() {
        try { return localStorage.getItem(STORAGE_KEY); } catch (e) { return null; }
    }
    function writeStorage(code) {
        try { localStorage.setItem(STORAGE_KEY, code); } catch (e) { /* private mode */ }
    }

    // ---- Activation ----------------------------------------------------------

    function activate(code, opts) {
        const locale = locales[code];
        if (!locale || (active && active.code === code)) return;

        active = locale;
        formatterCache.clear();

        const root = document.documentElement;
        root.setAttribute('lang', locale.code);
        root.setAttribute('dir', locale.dir);
        // Latin and Persian faces disagree about x-height and line spacing, so
        // the stacks are locale properties rather than fixed rules in app.css.
        setVar('--sans', locale.font);
        setVar('--mono', locale.monoFont);

        if (opts && opts.silent) return;
        apply(document);
        notify();
    }

    function setVar(name, value) {
        const root = document.documentElement;
        if (value) root.style.setProperty(name, value);
        else root.style.removeProperty(name);
    }

    function setLocale(code) {
        const normalized = normalize(code);
        if (!locales[normalized]) {
            console.warn('[i18n] unknown locale', code);
            return;
        }
        writeStorage(normalized);
        activate(normalized);
    }

    function notify() {
        const detail = { locale: active.code, dir: active.dir };
        listeners.forEach(fn => {
            try { fn(detail); } catch (e) { console.error('[i18n] listener failed', e); }
        });
        // Charts and other canvas-backed views cannot be re-labelled by a DOM
        // sweep; they redraw off this event, the way they already do for theme.
        document.dispatchEvent(new CustomEvent('marketbot:languagechange', { detail }));
    }

    /** Subscribe to language changes. Returns an unsubscribe function. */
    function onChange(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
    }

    // ---- Lookup --------------------------------------------------------------

    function lookup(key) {
        if (active && key in active.strings) return active.strings[key];
        const fallback = locales[FALLBACK];
        if (fallback && key in fallback.strings) {
            if (active && active.code !== FALLBACK) {
                console.warn('[i18n] missing', active.code, 'string for', key);
            }
            return fallback.strings[key];
        }
        console.warn('[i18n] unknown key', key);
        return null;
    }

    /**
     * t('dashboard.providers.circuit', { state: 'open' }) -> "circuit: open"
     *
     * Placeholders are `{name}`. Values are substituted verbatim: `t()` returns
     * text, and every caller that drops it into markup escapes it there, the
     * same as it does for any other value.
     */
    function t(key, vars) {
        const template = lookup(key);
        if (template === null) return key;
        if (!vars) return template;
        return template.replace(/\{(\w+)\}/g, (match, name) => (
            Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match
        ));
    }

    /**
     * Plural form of `key`, chosen by the active locale's own rules rather
     * than by `count === 1`: `MarketBotI18n.plural('row', 2)` reads
     * `row.other`, and Persian needs a different set of buckets from English.
     */
    function plural(key, count, vars) {
        const rules = cached('plural', {}, (loc) => new Intl.PluralRules(loc.code));
        const category = rules.select(Number(count) || 0);
        const withCount = Object.assign({ count: format.number(count) }, vars);
        const candidate = `${key}.${category}`;
        return lookup(candidate) !== null ? t(candidate, withCount) : t(`${key}.other`, withCount);
    }

    // ---- Formatting ----------------------------------------------------------

    function cached(kind, opts, build) {
        const code = active ? active.code : FALLBACK;
        const cacheKey = `${code}|${kind}|${JSON.stringify(opts)}`;
        if (!formatterCache.has(cacheKey)) {
            formatterCache.set(cacheKey, build(active || locales[FALLBACK] || { numberLocale: 'en', dateLocale: 'en' }));
        }
        return formatterCache.get(cacheKey);
    }

    const isBlank = (v) => v === null || v === undefined || v === '' || (typeof v === 'number' && !isFinite(v));

    const format = {
        /** Grouped number. `t('common.na')` stands in for anything unusable. */
        number(value, opts) {
            const n = Number(value);
            if (isBlank(value) || Number.isNaN(n)) return t('common.na');
            return cached('number', opts || {}, (loc) => new Intl.NumberFormat(loc.numberLocale, opts || {})).format(n);
        },
        /** Fixed decimals, e.g. a price or a spread. */
        decimal(value, digits) {
            return format.number(value, {
                minimumFractionDigits: digits,
                maximumFractionDigits: digits,
            });
        },
        /**
         * A percentage already expressed in percent units (2.5 -> "2.50%"),
         * which is how every API field on this dashboard reports one.
         */
        percent(value, digits) {
            const n = Number(value);
            if (isBlank(value) || Number.isNaN(n)) return t('common.na');
            return t('common.percent', { value: format.decimal(n, digits === undefined ? 2 : digits) });
        },
        /** Seconds, as an age or a duration. */
        seconds(value, digits) {
            const n = Number(value);
            if (isBlank(value) || Number.isNaN(n)) return t('common.na');
            return t('common.seconds', { value: format.decimal(n, digits === undefined ? 1 : digits) });
        },
        date(value, opts) {
            return formatDate(value, opts || { year: 'numeric', month: 'short', day: 'numeric' });
        },
        time(value, opts) {
            return formatDate(value, opts || { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        },
        dateTime(value, opts) {
            return formatDate(value, opts || {
                year: 'numeric', month: 'short', day: 'numeric',
                hour: '2-digit', minute: '2-digit', second: '2-digit',
            });
        },
    };

    function formatDate(value, opts) {
        const d = value instanceof Date ? value : new Date(value);
        if (!value || Number.isNaN(d.getTime())) return t('common.na');
        return cached('date', opts, (loc) => new Intl.DateTimeFormat(loc.dateLocale, opts)).format(d);
    }

    // ---- DOM application -----------------------------------------------------

    // `data-i18n` sets text; `data-i18n-html` sets markup (for the few strings
    // that carry an <a> or a <b>); anything else of the form
    // `data-i18n-<attribute>` sets that attribute, which covers placeholder,
    // title and aria-label without this function knowing their names.
    //
    // RESERVED are the two that name something other than an attribute:
    // `-html` is handled above, and `-doc-title` belongs to <title>. It is not
    // spelled `-title`, which would also stamp a tooltip on <html>.
    const ATTR_PREFIX = 'data-i18n-';
    const RESERVED = new Set(['html', 'vars', 'doc-title']);

    function apply(root) {
        const scope = root || document;
        if (scope.nodeType === Node.ELEMENT_NODE) translateNode(scope);
        if (scope.querySelectorAll) scope.querySelectorAll('*').forEach(translateNode);
        applyDocumentTitle(scope);
        return scope;
    }

    // Cheap enough to run on every element of a full-document sweep: it reads
    // the attribute names already in memory and allocates nothing.
    function hasKeys(el) {
        for (const attr of el.attributes) {
            if (attr.name === 'data-i18n' || attr.name.startsWith(ATTR_PREFIX)) return true;
        }
        return false;
    }

    function translateNode(el) {
        // Most elements carry no keys at all; skipping them without allocating
        // keeps a full-document sweep cheap enough to run on every re-render.
        if (!el.hasAttributes || !el.hasAttributes() || !hasKeys(el)) return;
        const htmlKey = el.getAttribute('data-i18n-html');
        if (htmlKey) el.innerHTML = t(htmlKey, dataVars(el));
        const textKey = el.getAttribute('data-i18n');
        if (textKey) el.textContent = t(textKey, dataVars(el));
        translateAttributes(el);
    }

    function translateAttributes(el) {
        for (const attr of Array.from(el.attributes)) {
            if (!attr.name.startsWith(ATTR_PREFIX)) continue;
            const target = attr.name.slice(ATTR_PREFIX.length);
            if (RESERVED.has(target)) continue;
            el.setAttribute(target, t(attr.value, dataVars(el)));
        }
    }

    // `data-i18n-vars='{"n":3}'` for the rare static string with a placeholder.
    function dataVars(el) {
        const raw = el.getAttribute && el.getAttribute('data-i18n-vars');
        if (!raw) return null;
        try { return JSON.parse(raw); } catch (e) {
            console.warn('[i18n] bad data-i18n-vars', raw);
            return null;
        }
    }

    // <title> is not an element a sweep can safely rewrite by text content,
    // because the page also names itself there; it gets its key from <html>.
    function applyDocumentTitle(scope) {
        if (scope !== document) return;
        const key = document.documentElement.getAttribute('data-i18n-doc-title');
        if (key) document.title = t(key);
    }

    // ---- Boot ----------------------------------------------------------------

    document.addEventListener('DOMContentLoaded', () => {
        // Every locale file has run by now; if none of them matched what the
        // visitor asked for, fall back rather than leave the page untranslated.
        if (!active) activate(preferredCode(), { silent: true });
        if (!active) activate(FALLBACK, { silent: true });
        apply(document);
    }, { once: true });

    window.MarketBotI18n = {
        register,
        setLocale,
        onChange,
        apply,
        t,
        plural,
        format,
        get locale() { return active ? active.code : FALLBACK; },
        get dir() { return active ? active.dir : 'ltr'; },
        get isRTL() { return this.dir === 'rtl'; },
        /** Registration-ordered, for the language switcher. */
        available() {
            return Object.keys(locales).map(code => ({
                code,
                name: locales[code].name,
                englishName: locales[code].englishName,
                dir: locales[code].dir,
            }));
        },
    };

    // Short global, because it appears inside template literals on every page.
    window.t = t;
})();
