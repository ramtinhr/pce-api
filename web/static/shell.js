// MarketBot app shell: the sidebar and topbar every page shares.
//
// These were copied into all thirteen pages, which meant a nav entry landed in
// twelve of them and a translated label would have had to be maintained
// thirteen times. They are rendered from the tables below instead: NAV is the
// menu, PAGES is the per-page title strip, and both are keyed by URL path the
// same way src/routes/pages.js is. A new page needs a route there and an entry
// here.
//
// Runs synchronously from the bottom of <body>, before app.js and before the
// page's own script, so anything either of them looks up (#statusDot, the nav
// links) already exists.
(function () {
    'use strict';

    const I18N = window.MarketBotI18n;

    const icon = (paths) =>
        `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" ` +
        `stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

    const NAV = [
        {
            label: 'nav.group.monitor',
            items: [
                { href: '/dashboard', label: 'nav.overview', icon: icon('<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>') },
                { href: '/statistics', label: 'nav.statistics', icon: icon('<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M7 15l3.5-4.5 3 2.5L18 7"/>') },
            ],
        },
        {
            label: 'nav.group.trading',
            items: [
                { href: '/market', label: 'nav.market', icon: icon('<path d="M4 20V10M9.5 20V4M15 20v-8M20.5 20V7"/><path d="M2.5 10h3M8 4h3M13.5 12h3M19 7h3"/>') },
                { href: '/manual-trade', label: 'nav.manualTrade', icon: icon('<path d="M7 4v16M3 16l4 4 4-4"/><path d="M17 20V4M13 8l4-4 4 4"/>') },
            ],
        },
        {
            label: 'nav.group.reports',
            items: [
                { href: '/incidents', label: 'nav.incidents', icon: icon('<path d="M12 2 1 21h22L12 2z"/><path d="M12 9v5"/><circle cx="12" cy="17.5" r="0.6" fill="currentColor" stroke="none"/>') },
                { href: '/balances', label: 'nav.balances', icon: icon('<rect x="2.5" y="6" width="19" height="13" rx="2"/><path d="M2.5 10h19"/><circle cx="17" cy="14.5" r="1" fill="currentColor" stroke="none"/>') },
                { href: '/reconciliation', label: 'nav.reconciliation', icon: icon('<path d="M7 3v14M4 6l3-3 3 3"/><path d="M17 21V7M14 18l3 3 3-3"/>') },
                { href: '/profit', label: 'nav.profit', icon: icon('<path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/>') },
                { href: '/orders', label: 'nav.orders', icon: icon('<path d="M6 3h9l3 3v15H6z"/><path d="M9 11h6M9 15h6M9 7h3"/>') },
                { href: '/opportunities', label: 'nav.opportunities', icon: icon('<path d="M3 20h18"/><rect x="5" y="12" width="3.5" height="6" rx="1"/><rect x="10.25" y="8" width="3.5" height="10" rx="1"/><rect x="15.5" y="4" width="3.5" height="14" rx="1"/>') },
                { href: '/missed-opportunities', label: 'nav.missed', icon: icon('<rect x="2.5" y="6" width="19" height="13" rx="2"/><path d="M2.5 10h19"/><path d="M12 13v4M10 15h4"/>') },
            ],
        },
        {
            label: 'nav.group.diagnostics',
            items: [
                { href: '/order-audit', label: 'nav.orderAudit', icon: icon('<path d="M4 6h7M4 12h7M4 18h7"/><path d="M15 8l2.5 2.5L22 6"/><path d="M15 18l2.5 2.5L22 16"/>') },
                { href: '/request-logs', label: 'nav.requestLogs', icon: icon('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M9 13h6M9 17h6"/>') },
            ],
        },
        {
            label: 'nav.group.configuration',
            items: [
                { href: '/providers', label: 'nav.providers', icon: icon('<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><circle cx="7.5" cy="7.5" r="1" fill="currentColor" stroke="none"/><circle cx="7.5" cy="16.5" r="1" fill="currentColor" stroke="none"/>') },
            ],
        },
    ];

    // title/subtitle for the topbar, plus the one shortcut link each page
    // offers. `nav` names the menu entry to highlight when the page is not
    // itself in the menu (the provider editor sits under Providers).
    const PAGES = {
        '/dashboard': { title: 'page.dashboard.title', subtitle: 'page.dashboard.sub', link: { href: '/request-logs', label: 'nav.requestLogs', to: 'forward' } },
        '/statistics': { title: 'page.statistics.title', subtitle: 'page.statistics.sub', link: { href: '/dashboard', label: 'nav.overview' } },
        '/market': { title: 'page.market.title', subtitle: 'page.market.sub', status: 'status.connecting' },
        '/manual-trade': { title: 'page.manualTrade.title', subtitle: 'page.manualTrade.sub', status: 'status.loading' },
        '/incidents': { title: 'page.incidents.title', subtitle: 'page.incidents.sub', link: { href: '/dashboard', label: 'nav.overview' } },
        '/balances': { title: 'page.balances.title', subtitle: 'page.balances.sub', link: { href: '/dashboard', label: 'nav.overview' } },
        '/reconciliation': { title: 'page.reconciliation.title', subtitle: 'page.reconciliation.sub', link: { href: '/dashboard', label: 'nav.overview' } },
        '/profit': { title: 'page.profit.title', subtitle: 'page.profit.sub', link: { href: '/dashboard', label: 'nav.overview' } },
        '/orders': { title: 'page.orders.title', subtitle: 'page.orders.sub', link: { href: '/dashboard', label: 'nav.overview' } },
        '/opportunities': { title: 'page.opportunities.title', subtitle: 'page.opportunities.sub', link: { href: '/dashboard', label: 'nav.overview' } },
        '/missed-opportunities': { title: 'page.missed.title', subtitle: 'page.missed.sub', link: { href: '/opportunities', label: 'nav.opportunities' } },
        '/order-audit': { title: 'page.orderAudit.title', subtitle: 'page.orderAudit.sub', link: { href: '/orders', label: 'nav.orders' }, status: 'status.idle' },
        '/request-logs': { title: 'page.requestLogs.title', subtitle: 'page.requestLogs.sub', link: { href: '/dashboard', label: 'nav.overview' } },
        '/providers': { title: 'page.providers.title', subtitle: 'page.providers.sub', link: { href: '/dashboard', label: 'nav.overview' } },
        '/provider-edit': { title: 'page.providerEdit.title', subtitle: 'page.providerEdit.sub', link: { href: '/providers', label: 'nav.providers' }, nav: '/providers' },
    };

    /** '/' and a trailing slash both mean the dashboard. */
    function currentPath() {
        const path = (window.location.pathname || '/').replace(/\/+$/, '') || '/';
        return path === '/' ? '/dashboard' : path;
    }

    const path = currentPath();
    // A page may override any field (manual-trade swaps the shortcut link for
    // its dry-run badge); anything it leaves out comes from the table.
    const page = Object.assign({}, PAGES[path] || {}, window.MARKETBOT_PAGE || {});
    const activeHref = page.nav || path;

    function renderSidebar() {
        const groups = NAV.map(group => `
            <div class="nav-group">
                <div class="nav-label" data-i18n="${group.label}"></div>
                ${group.items.map(item => `
                    <a class="nav-link${item.href === activeHref ? ' active' : ''}" href="${item.href}"${item.href === activeHref ? ' aria-current="page"' : ''}>
                        ${item.icon}
                        <span data-i18n="${item.label}"></span>
                    </a>
                `).join('')}
            </div>
        `).join('');

        return `
            <div class="sidebar-brand">
                <div class="brand-mark" aria-hidden="true">M</div>
                <div>
                    <h1>MarketBot</h1>
                    <div class="sub" data-i18n="shell.brandSub"></div>
                </div>
            </div>
            <nav class="nav">${groups}</nav>
            <div class="sidebar-footer">
                ${renderLanguageToggle()}
                <div class="theme-toggle" role="group" data-i18n-aria-label="shell.themeLabel">
                    <button type="button" data-theme="dark">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
                        <span data-i18n="shell.theme.dark"></span>
                    </button>
                    <button type="button" data-theme="light">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>
                        <span data-i18n="shell.theme.light"></span>
                    </button>
                </div>
                <div class="sidebar-meta" data-i18n="shell.tagline"></div>
            </div>
        `;
    }

    // Lists whatever locales registered themselves, so a third language is a
    // catalogue file and a <script> tag, with nothing to change here.
    function renderLanguageToggle() {
        const languages = I18N ? I18N.available() : [];
        if (languages.length < 2) return '';
        const buttons = languages.map(lang => `
            <button type="button" data-lang="${lang.code}" lang="${lang.code}" dir="${lang.dir}"
                    class="${lang.code === I18N.locale ? 'active' : ''}" title="${lang.englishName}">${lang.name}</button>
        `).join('');
        return `<div class="lang-toggle" role="group" data-i18n-aria-label="shell.languageLabel">${buttons}</div>`;
    }

    function renderTopbar() {
        return `
            <div class="topbar-title">
                <button class="menu-btn" id="menuBtn" type="button" data-i18n-aria-label="shell.toggleMenu">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 6h18M3 12h18M3 18h18"/></svg>
                </button>
                <div>
                    <h1 data-i18n="${page.title || 'page.dashboard.title'}"></h1>
                    <div class="sub" data-i18n="${page.subtitle || ''}"></div>
                </div>
            </div>
            <div class="topbar-right">
                ${page.topbarRight || ''}
                ${renderShortcut()}
                <div class="live-pill">
                    <span class="status-dot" id="statusDot"></span>
                    <span id="lastUpdated" data-i18n="${page.status || 'status.connecting'}"></span>
                </div>
            </div>
        `;
    }

    // The arrow points back towards the linked page, which in RTL is the other
    // way round; it is rendered rather than written into the string so no
    // translation has to remember that.
    function renderShortcut() {
        if (!page.link) return '';
        const back = page.link.to !== 'forward';
        const rtl = I18N && I18N.isRTL;
        const arrow = back === !rtl ? '←' : '→';
        const label = `<span data-i18n="${page.link.label}"></span>`;
        return `<a href="${page.link.href}" class="nav-pill-link">${
            back ? `<span aria-hidden="true">${arrow}</span> ${label}` : `${label} <span aria-hidden="true">${arrow}</span>`
        }</a>`;
    }

    function mount() {
        const sidebar = document.querySelector('.sidebar');
        const topbar = document.querySelector('.topbar');
        if (sidebar) sidebar.innerHTML = renderSidebar();
        if (topbar) topbar.innerHTML = renderTopbar();
        if (I18N) I18N.apply(document);
    }

    mount();

    // The switcher lives inside the markup this file owns, so it is wired here;
    // the theme toggle in the same footer is wired by app.js, which owns theme.
    document.addEventListener('click', (event) => {
        const button = event.target.closest && event.target.closest('.lang-toggle button[data-lang]');
        if (button && I18N) I18N.setLocale(button.dataset.lang);
    });

    // Re-rendering is how the shell picks up a new language: the arrow flips,
    // the active button moves, and the data-i18n sweep refills every label.
    if (I18N) {
        I18N.onChange(() => {
            mount();
            document.body.classList.remove('sidebar-open');
        });
    }
})();
