// MarketBot chart primitives: the shared styling layer every chart on the
// statistics page is built from.
//
// Why this file exists rather than per-chart option objects: three charts have to
// read as one system, and the thing that drifts first is chrome - a grid line a
// shade darker here, a tooltip that formats Toman differently there, an axis that
// forgot the theme changed. Everything visual is decided once here, and each
// chart supplies only its data and its axis meaning.
//
// Colour is not decided here. It comes from MarketBotUI.providerColor, which is
// the single validated provider mapping shared with the rest of the dashboard -
// see app.js. A chart that picked its own colours would be the drift this file
// exists to prevent.
(function () {
    const UI = window.MarketBotUI;
    const I18N = window.MarketBotI18n;

    // ---- Theme tokens -------------------------------------------------------
    // Read from the stylesheet rather than restated, so the charts inherit the
    // dashboard's themes instead of maintaining a parallel palette. A canvas
    // can't inherit a CSS variable, so these are resolved at render time and the
    // whole option is rebuilt on a theme change.
    function tokens() {
        const css = getComputedStyle(document.documentElement);
        const v = (name, fallback) => (css.getPropertyValue(name) || '').trim() || fallback;
        return {
            text: v('--text', '#eceef0'),
            textDim: v('--text-dim', '#9a9ca3'),
            textFaint: v('--text-faint', '#63656c'),
            surface: v('--surface', '#1a1b1e'),
            surface2: v('--surface-2', '#202126'),
            border: v('--border', '#292a2e'),
            borderSoft: v('--border-soft', '#212226'),
            accent: v('--accent', '#4d6bfe'),
            green: v('--green', '#2fd66c'),
            red: v('--red', '#ff5c5c'),
            amber: v('--amber', '#f5a623'),
            mono: v('--mono', 'monospace'),
            sans: v('--sans', 'sans-serif'),
        };
    }

    // ---- Formatters ---------------------------------------------------------
    // All of them go through the i18n runtime: a chart axis and the table
    // beside it showing the same number two ways is the drift this file exists
    // to prevent, and that now includes grouping, digits and the calendar.
    //
    // fmtInt keeps the `.format(n)` shape the call sites already use, so it
    // reads as a formatter object rather than a function that looks different
    // from the rest.
    const fmtInt = { format: (n) => I18N.format.number(n, { maximumFractionDigits: 0 }) };
    const fmt2 = { format: (n) => I18N.format.decimal(n, 2) };

    function fmtToman(n) {
        // Toman has no sub-unit, so fractions of one are noise on a chart axis.
        return I18N.format.number(n, { maximumFractionDigits: 0 });
    }

    function fmtPrice(n) {
        return I18N.format.number(n, { maximumFractionDigits: 0 });
    }

    function fmtPct(n, decimals = 3) {
        return I18N.format.percent(n, decimals);
    }

    // Trailing zeros are dropped so a column of quantities reads at a glance,
    // which has to happen on the digits the locale actually produced.
    function fmtQty(n, decimals = 4) {
        if (n === null || n === undefined || !isFinite(n)) return I18N.t('common.na');
        return I18N.format.number(n, { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
            .replace(/[.,٫]?0+$/, '');
    }

    function fmtClock(ts) {
        return I18N.format.time(ts, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }

    function fmtDateTime(ts) {
        return I18N.format.dateTime(ts, {
            day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit',
        });
    }

    // ---- Base option --------------------------------------------------------
    // The chrome every chart shares: hairline solid axes and gridlines one shade
    // off the surface (never dashed - a dashed grid reads as a threshold), thin
    // marks, generous padding, and a legend that is always present.
    function baseOption(tokens, opts = {}) {
        const o = Object.assign({ xType: 'time', legend: true, legendTop: 0 }, opts);
        return {
            animationDuration: 220,
            backgroundColor: 'transparent',
            textStyle: { fontFamily: tokens.sans, fontSize: 11.5, color: tokens.textDim },
            grid: {
                left: 8, right: 18,
                top: o.legend ? 44 : 14,
                bottom: 8,
                containLabel: true,
            },
            legend: o.legend ? {
                type: 'scroll',
                top: o.legendTop,
                left: 0,
                itemGap: 14,
                itemWidth: 22,
                itemHeight: 10,
                // No icon override: each series draws its own mark in the legend
                // - a solid rule for a bid, its dash pattern for an ask, its
                // symbol for a scatter route. A 2px roundRect collapsed to
                // nothing and left the legend as bare text, which is exactly the
                // colour-only identity a legend exists to prevent.
                lineStyle: { width: 2 },
                textStyle: { color: tokens.textDim, fontSize: 11.5 },
                inactiveColor: tokens.textFaint,
                pageIconColor: tokens.textDim,
                pageIconInactiveColor: tokens.borderSoft,
                pageTextStyle: { color: tokens.textFaint },
            } : { show: false },
            tooltip: {
                trigger: 'axis',
                axisPointer: {
                    type: 'line',
                    // The crosshair finds the X so the reader aims at a time,
                    // never at a 2px line.
                    lineStyle: { color: tokens.textFaint, width: 1 },
                    snap: true,
                },
                backgroundColor: tokens.surface,
                borderColor: tokens.border,
                borderWidth: 1,
                padding: [9, 11],
                extraCssText: 'border-radius:10px;box-shadow:0 8px 28px rgba(0,0,0,0.28);',
                textStyle: { color: tokens.text, fontSize: 12 },
                confine: true,
            },
            xAxis: {
                type: o.xType,
                axisLine: { lineStyle: { color: tokens.border, width: 1, type: 'solid' } },
                axisTick: { show: false },
                axisLabel: { color: tokens.textFaint, fontSize: 10.5, hideOverlap: true },
                splitLine: { show: false },
            },
            yAxis: {
                type: 'value',
                scale: true,
                axisLine: { show: false },
                axisTick: { show: false },
                axisLabel: { color: tokens.textFaint, fontSize: 10.5, fontFamily: tokens.mono },
                splitLine: { lineStyle: { color: tokens.borderSoft, width: 1, type: 'solid' } },
            },
            series: [],
        };
    }

    // ---- Axis titles --------------------------------------------------------
    // Named axes rather than a caption above the chart. A unit stated anywhere
    // but on the axis is a unit the reader has to go looking for, and on a chart
    // whose y values are a bare "0.20" there is nothing to say whether that is a
    // percentage, a price or a quantity.
    //
    // The y title is rotated and centred down the left edge - the conventional
    // place, and the one spot that cannot collide with the topmost tick label
    // (which is why the earlier attempt at `nameLocation: 'end'` was dropped).
    // nameGap has to clear the widest tick label, so it is caller-tunable: a
    // Toman axis needs far more room than a percentage one.
    // Call this LAST in a builder: it reserves its own margin, and anything that
    // sets grid.left/grid.bottom afterwards silently clips the titles again.
    //
    // The margin has to be added by hand. `containLabel: true` reserves room for
    // tick *labels* only - an axis name is laid out beyond them, so a rotated y
    // title drawn nameGap px left of the axis line lands off-canvas and is
    // clipped with no error. That is exactly how the first attempt at these
    // titles rendered nothing at all.
    // Titles are placed in bands this function reserves itself, so it must be
    // called LAST in a builder - anything that sets grid.top/grid.bottom
    // afterwards clips them.
    //
    // The y title sits horizontally above the axis, left-aligned from the axis
    // line, rather than rotated down the side. That is deliberate after two
    // failures: a rotated title's nameGap is measured leftward from the axis
    // line, so it only fits if nameGap <= grid.left + the rendered tick-label
    // width - a quantity this code cannot know. Tuned per chart it vanished on
    // the axis labelled "15"; derived from an estimate it vanished again when
    // the estimate ran high. Overshoot is not a near miss there, it is silently
    // off-canvas.
    //
    // Above the axis there is no such dependency: tick labels sit to the *left*
    // of the axis line and the title starts at it, so the only thing to clear is
    // the top of the plot, which is reserved here.
    const Y_TITLE_BAND = 24;
    const X_TITLE_BAND = 20;

    function axisTitles(option, tokens, opts = {}) {
        const style = { color: tokens.textDim, fontSize: 11, fontWeight: 600 };

        if (opts.y) {
            Object.assign(option.yAxis, {
                name: opts.y,
                nameLocation: 'end',
                nameGap: 13,
                nameTextStyle: Object.assign({ align: 'left' }, style),
            });
            option.grid.top = (option.grid.top || 0) + Y_TITLE_BAND;
        }

        if (opts.x) {
            Object.assign(option.xAxis, {
                name: opts.x,
                nameLocation: 'middle',
                nameGap: opts.xGap || 30,
                nameTextStyle: style,
            });
            option.grid.bottom = (option.grid.bottom || 0) + X_TITLE_BAND;
        }

        return option;
    }

    // ---- Tooltip rendering --------------------------------------------------
    // Series names come from the API - provider codes, route names - so every one
    // is escaped on the way into the tooltip's markup.
    function tooltipShell(tokens, title, rows) {
        const head = `<div style="color:${tokens.textDim};font-size:11px;margin-bottom:6px">${UI.escapeHtml(title)}</div>`;
        const body = rows.map(r => {
            const key = r.color
                ? `<span style="display:inline-block;width:14px;height:2px;background:${r.color};vertical-align:middle;margin-right:7px;border-radius:1px"></span>`
                : '<span style="display:inline-block;width:14px;margin-right:7px"></span>';
            const dim = r.muted ? tokens.textFaint : tokens.textDim;
            // Value leads: it is the high-contrast element, the name is secondary.
            return `<div style="display:flex;align-items:center;gap:10px;justify-content:space-between;line-height:1.75">`
                + `<span style="color:${dim};font-size:11.5px;white-space:nowrap">${key}${UI.escapeHtml(r.label)}</span>`
                + `<span style="color:${tokens.text};font-family:${tokens.mono};font-weight:600;white-space:nowrap">${UI.escapeHtml(r.value)}</span>`
                + `</div>`;
        }).join('');
        return head + body;
    }

    // ---- Mounting -----------------------------------------------------------
    // A mounted chart owns its container: it resizes with it, rebuilds itself on
    // a theme change, and swaps between the canvas and an empty state without the
    // caller tracking which is showing.
    const mounted = [];

    function mount(el, build) {
        if (!el) return null;

        const host = document.createElement('div');
        host.className = 'chart-canvas';
        const empty = document.createElement('div');
        empty.className = 'chart-empty';
        empty.hidden = true;
        el.appendChild(host);
        el.appendChild(empty);

        let chart = null;
        const inst = {
            el, host, empty,
            // render re-invokes the caller's builder, which is what makes a
            // theme change correct rather than approximately restyled: the whole
            // option is rebuilt against the new tokens.
            render() {
                const option = build(tokens());
                if (!option) { this.showEmpty(); return; }
                host.hidden = false;
                empty.hidden = true;
                if (!chart) chart = echarts.init(host, null, { renderer: 'canvas' });
                // notMerge: series counts change as providers are toggled, and a
                // merge would leave the removed ones painted.
                chart.setOption(option, { notMerge: true });
                chart.resize();
            },
            showEmpty(message, hint) {
                if (message !== undefined) {
                    empty.innerHTML = '';
                    const big = document.createElement('span');
                    big.className = 'big';
                    big.textContent = '⌁';
                    const msg = document.createElement('div');
                    msg.textContent = message;
                    empty.appendChild(big);
                    empty.appendChild(msg);
                    if (hint) {
                        const h = document.createElement('div');
                        h.className = 'chart-empty-hint';
                        h.textContent = hint;
                        empty.appendChild(h);
                    }
                }
                host.hidden = true;
                empty.hidden = false;
            },
            // Held at reduced opacity during a refetch: the frame stays, so there
            // is no skeleton flash and no layout jump.
            setLoading(on) {
                el.classList.toggle('chart-loading', !!on);
            },
            resize() { if (chart && !host.hidden) chart.resize(); },
            instance() { return chart; },
        };

        mounted.push(inst);

        if (window.ResizeObserver) {
            new ResizeObserver(() => inst.resize()).observe(el);
        } else {
            window.addEventListener('resize', () => inst.resize());
        }

        return inst;
    }

    const rerenderAll = () => mounted.forEach(m => { if (!m.host.hidden) m.render(); });
    document.addEventListener('marketbot:themechange', rerenderAll);
    // Axis titles, legends and tooltips are painted into the canvas, so a DOM
    // translation sweep cannot reach them - the option has to be rebuilt.
    document.addEventListener('marketbot:languagechange', rerenderAll);
    // The OS theme can change while the page is open, and "system" is the
    // default, so the same rebuild has to follow it.
    if (window.matchMedia) {
        const mq = window.matchMedia('(prefers-color-scheme: light)');
        mq.addEventListener ? mq.addEventListener('change', rerenderAll) : mq.addListener(rerenderAll);
    }

    // ---- Series primitives --------------------------------------------------
    // The bid/ask pair, which is the styling rule the whole page is built on: one
    // hue per venue, the bid sharp and solid at full strength, the ask softer and
    // dashed. Colour carries the venue; weight and dash carry the side. Neither
    // is ever the only encoding - the legend names both halves.
    function bidLine(code, data, tokens, opts = {}) {
        const color = UI.providerColor(code);
        // The side name is passed in rather than fixed: the same solid line means
        // "bid" on raw prices and "sell net" once fees are priced in, and a legend
        // that says the wrong one is worse than no legend.
        const side = opts.side || I18N.t('stats.side.bid');
        return {
            id: `${code}:${side}`,
            name: `${UI.providerLabel(code)} · ${side}`,
            type: 'line',
            data,
            showSymbol: false,
            symbol: 'circle',
            symbolSize: 8,
            connectNulls: false,
            sampling: 'lttb',
            z: 3,
            lineStyle: { color, width: 2, type: 'solid', opacity: 1 },
            itemStyle: { color, borderColor: tokens.surface, borderWidth: 2 },
            emphasis: { focus: 'series', lineStyle: { width: 2.6 } },
            // Venues quoting the same asset sit within a fraction of a percent of
            // each other, so the endpoint labels would land on one another. Shift
            // them apart rather than hiding them: a hidden label is a venue the
            // reader can only identify by colour.
            labelLayout: { moveOverlap: 'shiftY' },
            // Selective direct labelling: the endpoint only, never a number on
            // every point. It is also the relief for the two light-mode hues
            // that sit under 3:1 against the surface.
            endLabel: opts.endLabel ? {
                show: true,
                color,
                fontFamily: tokens.mono,
                fontSize: 10.5,
                distance: 6,
                formatter: () => UI.providerLabel(code),
            } : { show: false },
        };
    }

    function askLine(code, data, tokens, opts = {}) {
        const color = UI.providerColor(code);
        const soft = UI.providerColorSoft(code, 0.6);
        const side = opts.side || I18N.t('stats.side.ask');
        return {
            id: `${code}:${side}`,
            name: `${UI.providerLabel(code)} · ${side}`,
            type: 'line',
            data,
            showSymbol: false,
            symbol: 'circle',
            symbolSize: 8,
            connectNulls: false,
            sampling: 'lttb',
            z: 2,
            lineStyle: { color: soft, width: 1.5, type: [5, 4] },
            itemStyle: { color: soft, borderColor: tokens.surface, borderWidth: 2 },
            emphasis: { focus: 'series', lineStyle: { width: 2.2 } },
        };
    }

    // ---- Table view ---------------------------------------------------------
    // Every chart ships one. It is the accessibility path, the relief for the
    // light-mode contrast warning on two of the provider hues, and the answer to
    // "what was the actual number" that a tooltip can only give one hover at a
    // time.
    function renderTable(container, columns, rows, opts = {}) {
        container.innerHTML = '';
        if (!rows.length) {
            const p = document.createElement('div');
            p.className = 'empty-state';
            p.textContent = opts.emptyText || I18N.t('charts.tableEmpty');
            container.appendChild(p);
            return;
        }

        const scroll = document.createElement('div');
        scroll.className = 'table-scroll';
        const table = document.createElement('table');
        table.className = 'data-table';

        const thead = document.createElement('thead');
        const htr = document.createElement('tr');
        columns.forEach(col => {
            const th = document.createElement('th');
            th.textContent = col.label;
            htr.appendChild(th);
        });
        thead.appendChild(htr);
        table.appendChild(thead);

        const tbody = document.createElement('tbody');
        rows.slice(0, opts.limit || 500).forEach(row => {
            const tr = document.createElement('tr');
            columns.forEach(col => {
                const td = document.createElement('td');
                const cell = col.render ? col.render(row) : row[col.key];
                if (cell && cell.nodeType) {
                    td.appendChild(cell);
                } else {
                    // Values from the API are inserted as text, never as markup.
                    td.textContent = cell === null || cell === undefined ? '—' : String(cell);
                }
                if (col.className) td.className = col.className(row) || '';
                tr.appendChild(td);
            });
            tbody.appendChild(tr);
        });
        table.appendChild(tbody);
        scroll.appendChild(table);
        container.appendChild(scroll);

        if (rows.length > (opts.limit || 500)) {
            const note = document.createElement('div');
            note.className = 'summary-caption';
            note.textContent = I18N.t('charts.tableTruncated', {
                limit: I18N.format.number(opts.limit || 500),
                total: I18N.format.number(rows.length),
            });
            container.appendChild(note);
        }
    }

    // A legend swatch matching the chart's marks, for use in tables and toggles.
    function swatch(code, kind = 'bid') {
        const s = document.createElement('span');
        s.className = 'series-swatch';
        s.style.background = kind === 'ask' ? UI.providerColorSoft(code, 0.6) : UI.providerColor(code);
        if (kind === 'ask') s.classList.add('dashed');
        return s;
    }

    window.MarketBotCharts = {
        tokens, baseOption, axisTitles, mount, tooltipShell,
        bidLine, askLine, renderTable, swatch,
        fmtToman, fmtPrice, fmtPct, fmtQty, fmtClock, fmtDateTime, fmtInt, fmt2,
    };
})();
