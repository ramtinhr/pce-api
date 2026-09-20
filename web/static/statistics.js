// Statistics page: three views of the same slice of collected data.
//
// The slice is chosen once, in the toolbar, and every chart re-renders against
// it, so no two panels can be describing different windows. Each chart owns only
// its data and its axis meaning - chrome, colour and formatting come from
// charts.js and app.js (see those files for why colour lives there).
(function () {
    const UI = window.MarketBotUI;
    const C = window.MarketBotCharts;
    const I18N = window.MarketBotI18n;
    const t = window.t;

    // How far back each range preset reaches, mirroring the server's own
    // historyRanges so the two can't disagree about what "24H" means. Null is
    // "all", where the server starts at the oldest row it has.
    const RANGE_MS = {
        '1h': 3600e3,
        '6h': 6 * 3600e3,
        '24h': 24 * 3600e3,
        '7d': 7 * 24 * 3600e3,
        'all': null,
    };

    // Projection rows are fetched a page at a time (the API caps a page at 200).
    // This bounds how many the threshold sweep reads: enough for a smooth curve,
    // and the exact shortfall is reported on screen rather than hidden, because a
    // curve drawn from a truncated sample must say so.
    const PROJECTION_PAGE_SIZE = 200;
    const PROJECTION_MAX_PAGES = 8;

    // Shapes distinguish the sell venue on the opportunities chart. A second
    // channel beside hue, so a route is identifiable without relying on colour
    // alone - and the reason the chart can show more routes than there are hues.
    const SELL_SHAPES = ['circle', 'triangle', 'diamond', 'roundRect', 'pin', 'arrow', 'rect', 'none'];

    // Past this many routes the tail folds into one neutral "Other" series rather
    // than inventing hues or shapes that can't be told apart.
    const MAX_ROUTES = 8;

    const state = {
        range: '6h',
        symbol: 'USDT_IRT',
        // null until the provider list arrives; then a Set of enabled codes.
        enabled: null,
        showBid: true,
        showAsk: true,
        // Prices are shown fee-inclusive by default: a raw bid/ask crossing
        // between two venues is not an opportunity, and the whole question this
        // page exists to answer is which crossings were real.
        priceMode: 'effective',
        oppMetric: 'pct',
        oppShape: 'points',
        // Only opportunities that could actually have been traded: the projected
        // order cleared both venues' minimums and the net was positive.
        realOnly: true,
        deltaMetric: 'cumulative',
    };

    const data = {
        history: null,
        projections: [],
        projectionTotal: 0,
        projectionTruncated: false,
        limits: null,
        knownProviders: [],
    };

    const charts = {};

    // ---------------------------------------------------------------- helpers

    function rangeBounds() {
        const span = RANGE_MS[state.range];
        if (span === null) return { from: null, to: null };
        const to = new Date();
        return { from: new Date(to.getTime() - span), to };
    }

    function isEnabled(code) {
        const key = String(code || '').toLowerCase();
        return !state.enabled || state.enabled.has(key);
    }

    // ------------------------------------------------------------- fee model
    //
    // A quoted price is not what a trade costs. Buying lifts the ask and pays a
    // commission on top of it; selling hits the bid and pays a commission out of
    // it. So the price that decides whether anything is worth doing is:
    //
    //     buy cost  = ask * (1 + buyFee%)     what one USDT actually costs
    //     sell net  = bid * (1 - sellFee%)    what one USDT actually returns
    //
    // These are the same two expressions the executor scores routes with
    // (arbitrage.profitPctOf), which is what makes a crossing on the chart mean
    // the same thing as an opportunity in the bot. Fees are a percentage of each
    // leg's traded value, so the per-unit figures above are independent of order
    // size; size decides whether a quote is *reachable*, not what it costs.

    function feeFor(code) {
        const key = String(code || '').toLowerCase();
        const limits = data.limits;
        if (limits && Array.isArray(limits.providers)) {
            const hit = limits.providers.find(p => String(p.provider).toLowerCase() === key);
            if (hit && isFinite(hit.fee_pct)) return hit.fee_pct;
        }
        // The server's own default for an unmapped venue - the highest rate in
        // its table, so an unknown venue is assumed expensive rather than free.
        return (limits && isFinite(limits.default_fee_pct)) ? limits.default_fee_pct : 0.30;
    }

    function minQtyFor(code) {
        const key = String(code || '').toLowerCase();
        const limits = data.limits;
        if (limits && Array.isArray(limits.providers)) {
            const hit = limits.providers.find(p => String(p.provider).toLowerCase() === key);
            if (hit && isFinite(hit.min_order_qty)) return hit.min_order_qty;
        }
        return null;
    }

    // What one unit costs to buy here, commission included.
    function buyCost(ask, code) {
        return ask > 0 ? ask * (1 + feeFor(code) / 100) : null;
    }

    // What one unit returns when sold here, commission deducted.
    function sellNet(bid, code) {
        return bid > 0 ? bid * (1 - feeFor(code) / 100) : null;
    }

    const effective = () => state.priceMode === 'effective' && !!data.limits;

    // The two halves of a venue's quote, in whichever mode is showing. `strong`
    // is the one drawn solid (what you receive), `soft` the dashed one (what you
    // pay) - the sell side stays the sharp line in both modes, so the styling
    // rule doesn't flip meaning when the mode does.
    function quoteOf(point, code) {
        if (effective()) {
            return { strong: sellNet(point.bid, code), soft: buyCost(point.ask, code) };
        }
        return { strong: point.bid > 0 ? point.bid : null, soft: point.ask > 0 ? point.ask : null };
    }

    function sideLabels() {
        return effective()
            ? { strong: t('stats.side.sellNet'), soft: t('stats.side.buyCost') }
            : { strong: t('stats.side.bid'), soft: t('stats.side.ask') };
    }

    function median(values) {
        if (!values.length) return null;
        const s = values.slice().sort((a, b) => a - b);
        const mid = s.length >> 1;
        return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
    }

    // ---------------------------------------------------------------- fetching

    // Per pair, because the limits are: the same venue takes 8 decimals of BTC
    // and 0 of SHIB, and a minimum read off the wrong pair would mark real
    // opportunities unplaceable (or unplaceable ones real).
    async function fetchLimits() {
        const params = new URLSearchParams({ symbol: state.symbol });
        const { ok, data: res } = await UI.fetchJSON('/api/v1/order-limits?' + params);
        if (!ok) throw new Error(res.error || t('stats.limitsUnavailable'));
        data.limits = res;
        renderSymbolOptions(res.symbols);
        return res;
    }

    // The pair list comes from the server rather than the markup, so a pair
    // added to the bot appears here without a second edit.
    function renderSymbolOptions(symbols) {
        const host = document.getElementById('symbolControl');
        if (!host || !Array.isArray(symbols) || !symbols.length) return;
        if (host.dataset.filled === symbols.join(',')) return;
        host.innerHTML = '';
        symbols.forEach(sym => {
            const opt = document.createElement('option');
            opt.value = sym;
            opt.textContent = sym;
            opt.selected = (sym === state.symbol);
            host.appendChild(opt);
        });
        host.dataset.filled = symbols.join(',');
    }

    async function fetchHistory() {
        // Every provider, always - the toggles filter what is drawn, not what is
        // fetched. Narrowing the request would mean a venue switched back on had
        // no data until the next range change, and the endpoint's `providers`
        // filter exists for callers that aren't a togglable chart.
        const params = new URLSearchParams({ range: state.range, symbol: state.symbol });
        const { ok, data: res } = await UI.fetchJSON('/api/v1/ticker-history?' + params);
        if (!ok) throw new Error(res.error || t('error.requestFailed'));
        data.history = res;
        return res;
    }

    async function fetchProjections() {
        const { from, to } = rangeBounds();
        const rows = [];
        let total = 0;
        let truncated = false;

        for (let page = 1; page <= PROJECTION_MAX_PAGES; page++) {
            const params = new URLSearchParams({
                symbol: state.symbol,
                page: String(page),
                page_size: String(PROJECTION_PAGE_SIZE),
                sort: 'detected_at',
                dir: 'desc',
            });
            if (from) params.set('from', from.toISOString());
            if (to) params.set('to', to.toISOString());

            const { ok, data: res } = await UI.fetchJSON('/api/v1/opportunity-projections?' + params);
            if (!ok) throw new Error(res.error || t('error.requestFailed'));

            total = res.total || 0;
            const batch = res.projections || [];
            rows.push(...batch);

            if (batch.length < PROJECTION_PAGE_SIZE) break;
            if (page === PROJECTION_MAX_PAGES && rows.length < total) truncated = true;
        }

        // Oldest first, so a route's points read left to right.
        rows.sort((a, b) => new Date(a.detected_at) - new Date(b.detected_at));
        data.projections = rows;
        data.projectionTotal = total;
        data.projectionTruncated = truncated;
        return rows;
    }

    // ------------------------------------------------------- provider toggles

    // Providers are discovered from the data, not hardcoded: a venue added to the
    // registry appears here without touching this page. Colour slots are claimed
    // for the whole set at once so the assignment never depends on arrival order.
    function learnProviders(codes) {
        const merged = new Set(data.knownProviders);
        (codes || []).forEach(c => { if (c) merged.add(String(c).toLowerCase()); });
        data.knownProviders = Array.from(merged).sort();
        UI.registerProviders(data.knownProviders);
        if (!state.enabled) state.enabled = new Set(data.knownProviders);
        else data.knownProviders.forEach(c => { if (!state.enabled.has(c)) state.enabled.add(c); });
    }

    function renderProviderToggles() {
        const host = document.getElementById('providerToggles');
        host.innerHTML = '';
        if (!data.knownProviders.length) {
            const hint = document.createElement('span');
            hint.className = 'panel-hint';
            hint.textContent = t('stats.noProviders');
            host.appendChild(hint);
            return;
        }

        data.knownProviders.forEach(code => {
            const label = document.createElement('label');
            label.className = 'series-chip' + (isEnabled(code) ? '' : ' off');

            const input = document.createElement('input');
            input.type = 'checkbox';
            input.checked = isEnabled(code);

            const sw = document.createElement('span');
            sw.className = 'series-swatch';
            sw.style.background = UI.providerColor(code);

            const text = document.createElement('span');
            text.textContent = UI.providerLabel(code);

            input.addEventListener('change', () => {
                if (input.checked) state.enabled.add(code);
                else state.enabled.delete(code);
                label.classList.toggle('off', !input.checked);
                // Toggling a venue re-renders from data already in hand; only a
                // range change refetches.
                renderAll();
            });

            label.appendChild(input);
            label.appendChild(sw);
            label.appendChild(text);
            host.appendChild(label);
        });
    }

    // ------------------------------------------------- 1. bid & ask over time

    // Where a real arbitrage existed, bucket by bucket.
    //
    // Real means fee-inclusive: the best sell-net on one venue above the cheapest
    // buy-cost on another. On raw prices this test is meaningless - venues quoting
    // the same asset cross constantly by less than the ~0.5% round trip costs -
    // which is exactly why the chart defaults to the fee-inclusive view.
    //
    // Reachability is checked too: a level whose resting size is below the venue's
    // own minimum order quantity is a price nobody can trade at, so it cannot open
    // an opportunity. A size of zero is "depth unknown" (see domain.Ticker), not
    // an empty book, so it is allowed through rather than treated as unreachable.
    function crossings(visible) {
        const byTime = new Map();
        visible.forEach(s => (s.points || []).forEach(p => {
            if (!byTime.has(p.t)) byTime.set(p.t, []);
            byTime.get(p.t).push({ code: s.provider, p });
        }));

        const reachable = (size, code) => {
            const floor = minQtyFor(code);
            if (size === null || size === undefined || size <= 0) return true; // unknown depth
            if (floor === null) return true;
            return size >= floor;
        };

        return Array.from(byTime.entries())
            .sort((a, b) => new Date(a[0]) - new Date(b[0]))
            .map(([time, quotes]) => {
                let best = null;
                quotes.forEach(buy => {
                    const cost = buyCost(buy.p.ask, buy.code);
                    if (!cost || !reachable(buy.p.ask_size, buy.code)) return;
                    quotes.forEach(sell => {
                        if (sell.code === buy.code) return;
                        const net = sellNet(sell.p.bid, sell.code);
                        if (!net || !reachable(sell.p.bid_size, sell.code)) return;
                        const edge = (net - cost) / cost * 100;
                        if (!best || edge > best.edge) {
                            best = { edge, buy: buy.code, sell: sell.code, cost, net };
                        }
                    });
                });
                return { time, best };
            });
    }

    // Contiguous runs of buckets that carried a positive edge, merged into ranges
    // so the chart shades a window rather than a picket fence of single buckets.
    function crossWindows(crosses) {
        const windows = [];
        let open = null;
        crosses.forEach(c => {
            const on = c.best && c.best.edge > 0;
            if (on && !open) open = { from: c.time, to: c.time, peak: c.best.edge };
            else if (on) { open.to = c.time; open.peak = Math.max(open.peak, c.best.edge); }
            else if (open) { windows.push(open); open = null; }
        });
        if (open) windows.push(open);
        return windows;
    }

    function buildPriceOption(tokens) {
        const series = (data.history && data.history.series) || [];
        const visible = series.filter(s => isEnabled(s.provider));
        if (!visible.length) return null;

        const labels = sideLabels();
        const out = [];
        visible.forEach(s => {
            const points = s.points || [];
            const pairs = points.map(p => ({ t: p.t, q: quoteOf(p, s.provider) }));
            if (state.showBid) {
                out.push(C.bidLine(s.provider,
                    pairs.map(x => [x.t, x.q.strong]), tokens,
                    // Direct endpoint labels only when the ask lines aren't also
                    // competing for that margin, and only up to a count where
                    // they don't collide.
                    { endLabel: visible.length <= 5, side: labels.strong }));
            }
            if (state.showAsk) {
                out.push(C.askLine(s.provider, pairs.map(x => [x.t, x.q.soft]), tokens,
                    { side: labels.soft }));
            }
        });
        if (!out.length) return null;

        const option = C.baseOption(tokens, { xType: 'time' });
        option.series = out;
        option.grid.right = (state.showBid && visible.length <= 5) ? 78 : 20;
        option.yAxis.axisLabel.formatter = v => C.fmtPrice(v);

        // Shade the windows where a fee-inclusive crossing actually existed. Only
        // in effective mode, and only when both sides are drawn: a crossing the
        // reader cannot see both halves of is an unexplained stripe.
        const crosses = effective() ? crossings(visible) : [];
        const windows = (effective() && state.showBid && state.showAsk) ? crossWindows(crosses) : [];
        if (windows.length && windows.length <= 400 && out.length) {
            out[0].markArea = {
                silent: true,
                itemStyle: { color: UI.withAlpha(tokens.green, 0.13) },
                emphasis: { disabled: true },
                data: windows.map(w => [
                    { xAxis: new Date(w.from).getTime() },
                    { xAxis: new Date(w.to).getTime() },
                ]),
            };
            // The bands mean something, so they are named in the legend rather
            // than left as an unexplained wash the note has to account for. An
            // empty series purely to claim the legend entry; green is the status
            // colour for "good" here, which is what the band actually says.
            out.push({
                name: t('stats.price.arbWindow', { count: I18N.format.number(windows.length) }),
                type: 'line',
                data: [],
                silent: true,
                itemStyle: { color: UI.withAlpha(tokens.green, 0.45) },
                lineStyle: { color: UI.withAlpha(tokens.green, 0.45), width: 8 },
                symbol: 'none',
            });
        }

        const crossAt = new Map(crosses.map(c => [new Date(c.time).getTime(), c.best]));

        // One tooltip listing every series at that x, so the pointer never has to
        // land on a line to read it.
        option.tooltip.formatter = (params) => {
            if (!params || !params.length) return '';
            const rows = params
                .filter(p => p.value && p.value[1] !== null && p.value[1] !== undefined)
                .map(p => ({ color: p.color, label: p.seriesName, value: C.fmtPrice(p.value[1]) + ' T' }));
            if (!rows.length) return '';

            // The reason the fee-inclusive view exists: say outright whether the
            // venues on screen were crossing at this moment, and by how much.
            const best = crossAt.get(new Date(params[0].value[0]).getTime());
            if (best) {
                const route = `${UI.providerLabel(best.buy)} → ${UI.providerLabel(best.sell)}`;
                rows.push({
                    label: t(best.edge > 0 ? 'stats.price.arbRoute' : 'stats.price.bestRoute', { route }),
                    value: (best.edge > 0 ? '+' : '') + C.fmtPct(best.edge, 3),
                    muted: best.edge <= 0,
                });
            }
            return C.tooltipShell(tokens, C.fmtDateTime(params[0].value[0]), rows);
        };

        // Zoom is part of reading a price series: the interesting move is usually
        // a few minutes wide inside a range measured in days.
        option.dataZoom = [
            { type: 'inside', throttle: 60 },
            {
                type: 'slider', height: 18, bottom: 0,
                borderColor: 'transparent',
                backgroundColor: tokens.surface2,
                fillerColor: UI.withAlpha(tokens.accent, 0.12),
                handleStyle: { color: tokens.border, borderColor: tokens.textFaint },
                moveHandleStyle: { color: tokens.border },
                dataBackground: { lineStyle: { color: tokens.borderSoft }, areaStyle: { color: 'transparent' } },
                selectedDataBackground: { lineStyle: { color: tokens.textFaint }, areaStyle: { color: 'transparent' } },
                textStyle: { color: tokens.textFaint, fontSize: 10 },
                labelFormatter: v => C.fmtClock(v),
            },
        ];
        option.grid.bottom = 30;

        // Last, so the margin it reserves survives - see charts.js.
        C.axisTitles(option, tokens, {
            y: t(effective() ? 'stats.price.axisY.effective' : 'stats.price.axisY.raw'),
            x: t('stats.price.axisX'),
        });
        return option;
    }

    function renderPriceTable() {
        const host = document.getElementById('priceTable');
        const series = (data.history && data.history.series) || [];
        const visible = series.filter(s => isEnabled(s.provider));

        // One row per bucket, one column pair per venue: the numbers behind the
        // lines, which is also the relief the light-mode palette requires.
        const buckets = new Map();
        visible.forEach(s => (s.points || []).forEach(p => {
            if (!buckets.has(p.t)) buckets.set(p.t, {});
            buckets.get(p.t)[s.provider] = p;
        }));

        const labels = sideLabels();
        const columns = [{ label: t('common.time'), render: r => C.fmtDateTime(r.t) }];
        visible.forEach(s => {
            const cell = half => r => {
                const p = r.byProvider[s.provider];
                if (!p) return '—';
                const v = quoteOf(p, s.provider)[half];
                return v === null ? '—' : C.fmtPrice(v);
            };
            columns.push({ label: `${UI.providerLabel(s.provider)} ${labels.strong}`, render: cell('strong') });
            columns.push({ label: `${UI.providerLabel(s.provider)} ${labels.soft}`, render: cell('soft') });
        });

        const rows = Array.from(buckets.entries())
            .sort((a, b) => new Date(b[0]) - new Date(a[0]))
            .map(([t, byProvider]) => ({ t, byProvider }));

        C.renderTable(host, columns, rows, {
            limit: 300,
            emptyText: t('stats.price.tableEmpty'),
        });
    }

    // ------------------------------------------- 2. opportunities over time

    function routeKey(p) { return p.buy_provider + '→' + p.sell_provider; }

    // A detection is *real* when it could actually have been traded: the projected
    // order cleared both venues' minimum order quantity, and the money left over
    // after both commissions was positive.
    //
    // Both halves are needed. A row's scored edge clearing MinProfitPct does not
    // make its net positive - the net is computed at the projected size, where
    // walking down the book for the quantity can cost more than the edge was
    // worth. And an order no venue would accept is arithmetic, not an
    // opportunity, however good its percentage looks.
    function isReal(p) {
        return p.placeable === true && p.net_profit > 0;
    }

    function inScope(p) {
        return isEnabled(p.buy_provider) && isEnabled(p.sell_provider);
    }

    // What the opportunity chart and the threshold sweep both read. The realOnly
    // filter is applied here rather than per chart, so the two can never be
    // describing different sets.
    function visibleProjections() {
        const scoped = data.projections.filter(inScope);
        return state.realOnly ? scoped.filter(isReal) : scoped;
    }

    // How many in-scope detections the realOnly filter is holding back, so the
    // count is stated rather than silently missing.
    function excludedCount() {
        if (!state.realOnly) return 0;
        return data.projections.filter(p => inScope(p) && !isReal(p)).length;
    }

    function buildOppOption(tokens) {
        const rows = visibleProjections();
        if (!rows.length) return null;

        const byRoute = new Map();
        rows.forEach(p => {
            const key = routeKey(p);
            if (!byRoute.has(key)) byRoute.set(key, []);
            byRoute.get(key).push(p);
        });

        // Busiest routes keep their own identity; the tail folds into one neutral
        // series rather than being given a hue that can't be distinguished.
        const ranked = Array.from(byRoute.entries()).sort((a, b) => b[1].length - a[1].length);
        const kept = ranked.slice(0, MAX_ROUTES);
        const folded = ranked.slice(MAX_ROUTES);

        const valueOf = p => (state.oppMetric === 'pct' ? p.scored_profit_pct : p.net_profit);
        const isPct = state.oppMetric === 'pct';
        const asLines = state.oppShape === 'lines';

        const series = kept.map(([key, points]) => {
            const buy = points[0].buy_provider;
            const sell = points[0].sell_provider;
            const color = UI.providerColor(buy);
            const shape = SELL_SHAPES[UI.providerSlot(sell) % SELL_SHAPES.length];
            return {
                name: UI.providerLabel(buy) + ' → ' + UI.providerLabel(sell),
                type: asLines ? 'line' : 'scatter',
                symbol: shape === 'none' ? 'circle' : shape,
                symbolSize: asLines ? 6 : 9,
                showSymbol: true,
                data: points.map(p => ({
                    value: [p.detected_at, valueOf(p)],
                    raw: p,
                })),
                lineStyle: asLines ? { color, width: 1.6, type: 'solid', opacity: 0.9 } : undefined,
                // A 2px surface ring, so overlapping marks stay countable.
                itemStyle: { color, borderColor: tokens.surface, borderWidth: 2, opacity: 0.95 },
                emphasis: { focus: 'series', scale: 1.25 },
                z: 3,
            };
        });

        if (folded.length) {
            const foldedPoints = folded.flatMap(([, pts]) => pts);
            series.push({
                name: I18N.plural('stats.opp.other', folded.length, { count: I18N.format.number(folded.length) }),
                type: 'scatter',
                symbol: 'circle',
                symbolSize: 7,
                data: foldedPoints.map(p => ({ value: [p.detected_at, valueOf(p)], raw: p })),
                itemStyle: { color: tokens.textFaint, borderColor: tokens.surface, borderWidth: 2, opacity: 0.8 },
                z: 2,
            });
        }

        const option = C.baseOption(tokens, { xType: 'time' });
        option.series = series;
        // The percent sign goes on the tick itself, not only in the title: a
        // column of bare "0.20"s is the thing that made this chart unreadable.
        option.yAxis.axisLabel.formatter = v => (isPct ? v.toFixed(2) + '%' : C.fmtToman(v));

        // The threshold the bot actually trades at, so a mark below the line is
        // visibly an opportunity that was never eligible.
        if (isPct && data.limits) {
            option.series.push({
                name: t('stats.opp.threshold', { value: C.fmtPct(data.limits.min_profit_pct, 2) }),
                type: 'line',
                data: [],
                markLine: {
                    silent: true,
                    symbol: 'none',
                    label: { show: false },
                    lineStyle: { color: tokens.textFaint, width: 1, type: [4, 4] },
                    data: [{ yAxis: data.limits.min_profit_pct }],
                },
            });
        }

        // Marks are the hit target here, not an x-crosshair: each point is a
        // discrete detection with its own route, size and outcome to report.
        option.tooltip.trigger = 'item';
        option.tooltip.axisPointer = undefined;
        option.tooltip.formatter = (p) => {
            const r = p.data && p.data.raw;
            if (!r) return '';
            const rows = [
                { color: p.color, label: t('common.route'), value: `${UI.providerLabel(r.buy_provider)} → ${UI.providerLabel(r.sell_provider)}` },
                { label: t('stats.opp.tip.edge'), value: C.fmtPct(r.scored_profit_pct, 3) },
                { label: t('stats.opp.tip.net'), value: C.fmtToman(r.net_profit) + ' T' },
                { label: t('stats.opp.tip.buySell'), value: `${C.fmtPrice(r.scored_buy_price)} / ${C.fmtPrice(r.scored_sell_price)} T` },
                { label: t('stats.opp.tip.size'), value: C.fmtQty(r.projected_amount) + ' USDT' },
                {
                    label: t('stats.opp.tip.maxBook'),
                    value: t('stats.opp.tip.maxBookValue', { qty: C.fmtQty(r.max_amount), limit: r.limited_by }),
                },
                {
                    label: t('stats.opp.tip.placeable'),
                    value: r.placeable ? t('common.yes') : t('stats.opp.tip.notPlaceable'),
                    muted: !r.placeable,
                },
                // The outcome is the bot's own enum value and appears in its
                // logs, so it is shown verbatim rather than paraphrased.
                { label: t('common.outcome'), value: r.outcome, muted: r.outcome !== 'executed' },
            ];
            return C.tooltipShell(tokens, C.fmtDateTime(r.detected_at), rows);
        };

        option.dataZoom = [{ type: 'inside', throttle: 60 }];

        C.axisTitles(option, tokens, {
            y: t(isPct ? 'stats.opp.axisY.pct' : 'stats.opp.axisY.net'),
            x: t('stats.opp.axisX'),
        });
        return option;
    }

    function renderOppTable() {
        const host = document.getElementById('oppTable');
        const rows = visibleProjections().slice().reverse();
        C.renderTable(host, [
            { label: t('opps.col.detected'), render: r => C.fmtDateTime(r.detected_at) },
            {
                label: t('common.route'),
                render: r => {
                    const wrap = document.createElement('span');
                    wrap.appendChild(C.swatch(r.buy_provider));
                    const text = document.createElement('span');
                    text.style.marginLeft = '7px';
                    text.textContent = `${UI.providerLabel(r.buy_provider)} → ${UI.providerLabel(r.sell_provider)}`;
                    wrap.appendChild(text);
                    return wrap;
                },
            },
            { label: t('stats.opp.col.edgePct'), render: r => C.fmtPct(r.scored_profit_pct, 3), className: r => (r.scored_profit_pct > 0 ? 'profit-positive' : 'profit-negative') },
            { label: t('stats.opp.col.netToman'), render: r => C.fmtToman(r.net_profit) },
            { label: t('stats.opp.col.sizeUsdt'), render: r => C.fmtQty(r.projected_amount) },
            { label: t('stats.opp.tip.placeable'), render: r => t(r.placeable ? 'common.yes' : 'common.no') },
            { label: t('common.outcome'), render: r => r.outcome },
        ], rows, { limit: 400, emptyText: t('stats.opp.tableEmpty') });
    }

    // --------------------------------------------------- 3. threshold sweep

    // The sweep the threshold charts are drawn from, held so the theme listener
    // can rebuild either chart without recomputing it.
    let currentSweep = null;

    // The sweep: for each candidate threshold, re-test every detection in the
    // range. Done here rather than in SQL so dragging the range is instant, and
    // because the arithmetic is a filter and a sum - nothing a database does
    // better at this row count.
    function computeSweep() {
        // Deliberately the scoped set, not visibleProjections(): the whole point
        // of this chart is the gap between what was detected and what could
        // actually be traded, so it must keep both even when the opportunities
        // chart above is filtered down to the real ones.
        const rows = data.projections.filter(inScope);
        if (!rows.length) return null;

        const pcts = rows.map(r => r.scored_profit_pct).filter(v => isFinite(v));
        if (!pcts.length) return null;

        const lo = Math.min(0, Math.min(...pcts));
        const hi = Math.max(...pcts);
        // A flat span means every detection had the same edge; one point is the
        // honest answer, not a fabricated curve.
        const steps = hi > lo ? 60 : 1;
        const width = hi > lo ? (hi - lo) / steps : 0;

        const points = [];
        for (let i = 0; i <= steps; i++) {
            const threshold = lo + width * i;
            // Five aggregates per threshold, each kept for the whole set and for
            // the real subset, because "what do I keep" is not answerable from
            // profit alone: the same profit off ten times the volume, or ten
            // times the capital, is a different proposition.
            let count = 0, placeableCount = 0;
            let total = 0, placeableTotal = 0;          // net, Toman
            let gross = 0, placeableGross = 0;          // before fees, Toman
            let volume = 0, placeableVolume = 0;        // base asset, USDT
            let deployed = 0, placeableDeployed = 0;    // capital tied up, Toman
            const sizes = [];

            rows.forEach(r => {
                if (r.scored_profit_pct < threshold) return;
                count++;
                total += r.net_profit || 0;
                gross += r.gross_profit || 0;
                volume += r.projected_amount || 0;
                deployed += r.deployed || 0;
                if (r.projected_amount > 0) sizes.push(r.projected_amount);
                // Real, not merely placeable: an order a venue would accept that
                // still loses money is not profit retained at this threshold.
                if (isReal(r)) {
                    placeableCount++;
                    placeableTotal += r.net_profit || 0;
                    placeableGross += r.gross_profit || 0;
                    placeableVolume += r.projected_amount || 0;
                    placeableDeployed += r.deployed || 0;
                }
            });

            points.push({
                threshold,
                count,
                placeableCount,
                total,
                placeableTotal,
                gross,
                placeableGross,
                volume,
                placeableVolume,
                deployed,
                placeableDeployed,
                avg: count ? total / count : 0,
                placeableAvg: placeableCount ? placeableTotal / placeableCount : 0,
                avgGross: count ? gross / count : 0,
                placeableAvgGross: placeableCount ? placeableGross / placeableCount : 0,
                // Return on the capital the buy legs would have tied up - the
                // figure that makes two thresholds with the same profit but
                // different volume comparable.
                returnPct: deployed > 0 ? total / deployed * 100 : 0,
                placeableReturnPct: placeableDeployed > 0 ? placeableTotal / placeableDeployed * 100 : 0,
                medianSize: median(sizes),
            });
        }

        // Break-even for a *threshold*: the highest one that still admits a trade
        // that was both placeable and profitable. Past it the setting earns
        // nothing, however good the spreads it keeps look.
        let breakEven = null;
        for (let i = points.length - 1; i >= 0; i--) {
            if (points[i].placeableCount > 0) { breakEven = points[i]; break; }
        }

        // The knee: where raising the threshold starts costing more captured
        // profit than it removes trades. Marked rather than called "optimal" -
        // the curve only falls, so the choice is a risk appetite, not a maximum.
        let knee = null;
        const first = points[0];
        if (first && first.placeableTotal > 0) {
            let bestScore = -Infinity;
            points.forEach(p => {
                const kept = p.placeableTotal / first.placeableTotal;
                const quality = first.placeableAvg > 0 ? p.placeableAvg / first.placeableAvg : 1;
                const score = kept * quality;
                if (p.placeableCount > 0 && score > bestScore) { bestScore = score; knee = p; }
            });
        }

        return { points, breakEven, knee, rowCount: rows.length };
    }

    // What the top threshold chart plots. Each measure is one unit on one axis -
    // never two - so switching measure changes the axis rather than adding a
    // second scale. The secondary line is the "before fees" companion where one
    // exists, which is how the chart shows what a threshold *earns* next to what
    // it actually *keeps*.
    // `label` and `caption` are catalogue keys rather than text: this table is
    // built once at load, and a measure that captured its wording then would
    // keep it after the language changed.
    const DELTA_MEASURES = {
        cumulative: {
            label: 'stats.threshold.label.cumulative',
            key: 'total', realKey: 'placeableTotal',
            grossKey: 'gross', realGrossKey: 'placeableGross',
            fmt: v => C.fmtToman(v), unit: 'T',
            caption: 'stats.threshold.caption.cumulative',
        },
        average: {
            label: 'stats.threshold.label.average',
            key: 'avg', realKey: 'placeableAvg',
            grossKey: 'avgGross', realGrossKey: 'placeableAvgGross',
            fmt: v => C.fmtToman(v), unit: 'T',
            caption: 'stats.threshold.caption.average',
        },
        volume: {
            label: 'stats.threshold.label.volume',
            key: 'volume', realKey: 'placeableVolume',
            fmt: v => C.fmtQty(v, 2), unit: 'USDT',
            caption: 'stats.threshold.caption.volume',
        },
        capital: {
            label: 'stats.threshold.label.capital',
            key: 'deployed', realKey: 'placeableDeployed',
            fmt: v => C.fmtToman(v), unit: 'T',
            caption: 'stats.threshold.caption.capital',
        },
    };

    function deltaMeasure() {
        return DELTA_MEASURES[state.deltaMetric] || DELTA_MEASURES.cumulative;
    }

    function buildDeltaOption(tokens, sweep) {
        if (!sweep) return null;
        const m = deltaMeasure();
        const allKey = m.key;
        const placeableKey = m.realKey;

        const option = C.baseOption(tokens, { xType: 'value' });
        option.grid.top = 58; // clearance for the threshold markers' labels
        option.grid.bottom = 4;
        option.xAxis.name = '';
        option.xAxis.axisLabel.formatter = v => I18N.format.percent(v, 2);
        option.yAxis.axisLabel.formatter = m.fmt;
        option.yAxis.scale = false; // an axis that doesn't include zero misleads

        const xy = key => sweep.points.map(p => [p.threshold, p[key]]);

        const markLines = [];
        if (data.limits) {
            markLines.push({
                xAxis: data.limits.min_profit_pct,
                // At the foot of its line, not the head. This marker sits at
                // ~0.01%, hard against the y-axis, where the top of the plot is
                // already taken by the axis title - and every curve here is at
                // its highest on the left, so the bottom-left is the empty
                // corner.
                label: {
                    formatter: t('stats.threshold.mark.botSetting'),
                    color: tokens.accent,
                    fontSize: 10,
                    position: 'insideStartTop',
                    rotate: 0,
                },
                lineStyle: { color: tokens.accent, width: 1.5, type: [4, 4] },
            });
        }
        if (sweep.breakEven) {
            markLines.push({
                xAxis: sweep.breakEven.threshold,
                label: {
                    formatter: t('stats.threshold.mark.breakEven'),
                    color: tokens.textDim,
                    fontSize: 10,
                    position: 'insideEndTop',
                    rotate: 0,
                },
                lineStyle: { color: tokens.textFaint, width: 1, type: [2, 3] },
            });
        }

        option.series = [];

        // Gross sits behind net on the profit measures, so a threshold's earnings
        // and what survives its fees read off one axis in one unit. On volume and
        // capital there is no "before fees" counterpart, so the slot is skipped
        // rather than filled with a duplicate line.
        if (m.grossKey) {
            option.series.push({
                name: t('stats.threshold.series.gross'),
                type: 'line',
                data: xy(m.realGrossKey),
                showSymbol: false,
                // Neutral ink, not amber: amber is the reserved warning colour
                // across this dashboard, and gross is a reference line rather
                // than a state. It also keeps both blue lines reading as one
                // family - the money actually kept.
                lineStyle: { color: tokens.textDim, width: 1.5, type: [5, 4] },
                itemStyle: { color: tokens.textDim },
                z: 2,
            });
        }

        option.series.push(
            {
                name: t('stats.threshold.series.all'),
                type: 'line',
                data: xy(allKey),
                showSymbol: false,
                smooth: false,
                lineStyle: { color: UI.withAlpha(tokens.accent, 0.45), width: 1.5, type: [2, 3] },
                itemStyle: { color: tokens.accent },
                z: 2,
            },
            {
                name: t('stats.threshold.series.real'),
                type: 'line',
                data: xy(placeableKey),
                showSymbol: false,
                lineStyle: { color: tokens.accent, width: 2 },
                itemStyle: { color: tokens.accent, borderColor: tokens.surface, borderWidth: 2 },
                // No area fill: it is a large soft block where a thin mark does
                // the job, and ECharts draws the legend swatch in the fill
                // colour, which at that alpha is invisible against the surface.
                z: 3,
                markLine: markLines.length ? { silent: true, symbol: 'none', data: markLines } : undefined,
                markPoint: sweep.knee ? {
                    symbol: 'circle',
                    symbolSize: 9,
                    itemStyle: { color: tokens.accent, borderColor: tokens.surface, borderWidth: 2 },
                    label: {
                        show: true,
                        // The knee is where *profit* stops paying for the trades
                        // it gives up. On a volume or capital axis it still marks
                        // that threshold, but calling it diminishing returns
                        // there would read as a claim about the plotted quantity.
                        formatter: t(m.grossKey ? 'stats.threshold.mark.diminishing' : 'stats.threshold.mark.knee'),
                        position: 'top',
                        color: tokens.textDim,
                        fontSize: 10,
                    },
                    data: [{ coord: [sweep.knee.threshold, sweep.knee[placeableKey]] }],
                } : undefined,
            },
        );

        option.tooltip.formatter = (params) => {
            if (!params || !params.length) return '';
            const x = params[0].value[0];
            const p = sweep.points.reduce((best, cur) =>
                Math.abs(cur.threshold - x) < Math.abs(best.threshold - x) ? cur : best, sweep.points[0]);
            // Every measure on one hover, not just the plotted one: the question
            // is "what would this threshold have earned me", and profit without
            // the volume and capital behind it does not answer it.
            const rows = [
                {
                    label: t('stats.threshold.tip.trades'),
                    value: t('stats.threshold.tip.tradesValue', {
                        real: C.fmtInt.format(p.placeableCount),
                        total: C.fmtInt.format(p.count),
                    }),
                },
                { label: t('stats.threshold.tip.volume'), value: C.fmtQty(p.placeableVolume, 2) + ' USDT', color: tokens.accent },
                { label: t('stats.threshold.tip.capital'), value: C.fmtToman(p.placeableDeployed) + ' T' },
                { label: t('stats.threshold.tip.gross'), value: C.fmtToman(p.placeableGross) + ' T', color: tokens.textDim },
                { label: t('stats.threshold.tip.net'), value: C.fmtToman(p.placeableTotal) + ' T', color: tokens.accent },
                { label: t('stats.threshold.tip.return'), value: C.fmtPct(p.placeableReturnPct, 3) },
                {
                    label: t('stats.threshold.tip.perTrade'),
                    value: t('stats.threshold.tip.perTradeValue', {
                        net: C.fmtToman(p.placeableAvg),
                        size: p.medianSize === null ? t('stats.threshold.tip.sizeNA') : C.fmtQty(p.medianSize) + ' USDT',
                    }),
                    muted: true,
                },
                {
                    label: t('stats.threshold.tip.including'),
                    value: t('stats.threshold.tip.includingValue', {
                        net: C.fmtToman(p.total),
                        volume: C.fmtQty(p.volume, 2),
                    }),
                    muted: true,
                },
            ];
            return C.tooltipShell(tokens, t('stats.threshold.tip.title', { value: C.fmtPct(p.threshold, 3) }), rows);
        };

        C.axisTitles(option, tokens, {
            y: t(m.label),
            x: t('stats.threshold.axisX'),
        });
        return option;
    }

    // The companion chart: order size against the floor that decides whether any
    // of the profit above is reachable. Its own chart, its own unit, one axis.
    function buildSizeOption(tokens, sweep) {
        if (!sweep) return null;

        const floor = data.limits ? data.limits.strictest_min_order_qty : 0;
        const sizes = sweep.points.map(p => [p.threshold, p.medianSize]);
        const known = sizes.filter(s => s[1] !== null);
        if (!known.length) return null;

        const option = C.baseOption(tokens, { xType: 'value', legend: true, legendTop: 0 });
        option.grid.top = 34;
        option.grid.bottom = 4;
        option.xAxis.axisLabel.formatter = v => I18N.format.percent(v, 2);
        option.yAxis.axisLabel.formatter = v => C.fmtQty(v, 2);
        option.yAxis.min = 0;

        const series = [{
            name: t('stats.size.series'),
            type: 'line',
            data: sizes,
            showSymbol: false,
            connectNulls: false,
            lineStyle: { color: tokens.textDim, width: 2 },
            itemStyle: { color: tokens.textDim },
            z: 3,
        }];

        // The floor as a band rather than a second y-axis: same unit as the line
        // it constrains, so the comparison is real. Anything inside the band is
        // an order no venue on the route would accept.
        if (floor > 0) {
            series[0].markArea = {
                silent: true,
                itemStyle: { color: UI.withAlpha(tokens.amber, 0.1) },
                // No label on the band itself: when the size range is wide the
                // band is a sliver and its label lands on the rule above it. The
                // markLine below carries the whole fact in one place.
                label: { show: false },
                data: [[{ yAxis: 0 }, { yAxis: floor }]],
            };
            series[0].markLine = {
                silent: true,
                symbol: 'none',
                label: {
                    show: true,
                    formatter: data.limits.strictest_provider
                        ? t('stats.size.minOrder', {
                            qty: C.fmtQty(floor),
                            provider: UI.providerLabel(data.limits.strictest_provider),
                        })
                        : t('stats.size.minOrderPlain', { qty: C.fmtQty(floor) }),
                    color: tokens.amber,
                    fontSize: 10,
                    position: 'insideEndTop',
                },
                lineStyle: { color: tokens.amber, width: 1.5, type: 'solid' },
                data: [{ yAxis: floor }],
            };
        }

        option.series = series;
        option.tooltip.formatter = (params) => {
            if (!params || !params.length) return '';
            const x = params[0].value[0];
            const p = sweep.points.reduce((best, cur) =>
                Math.abs(cur.threshold - x) < Math.abs(best.threshold - x) ? cur : best, sweep.points[0]);
            const rows = [
                {
                    label: t('stats.size.tip.median'),
                    value: p.medianSize === null ? t('common.na') : C.fmtQty(p.medianSize) + ' USDT',
                    color: tokens.textDim,
                },
            ];
            if (floor > 0) {
                rows.push({ label: t('stats.size.tip.strictest'), value: C.fmtQty(floor) + ' USDT', muted: true });
                if (p.medianSize !== null) {
                    rows.push({
                        label: t('stats.size.tip.actionable'),
                        value: p.medianSize >= floor ? t('common.yes') : t('stats.size.tip.underMinimum'),
                        muted: p.medianSize < floor,
                    });
                }
            }
            return C.tooltipShell(tokens, t('stats.threshold.tip.title', { value: C.fmtPct(p.threshold, 3) }), rows);
        };

        C.axisTitles(option, tokens, {
            y: t('stats.size.axisY'),
            x: t('stats.threshold.axisX'),
        });
        return option;
    }

    function renderDeltaTable(sweep) {
        const host = document.getElementById('deltaTable');
        const rows = sweep ? sweep.points : [];
        C.renderTable(host, [
            { label: t('stats.threshold.col.threshold'), render: r => C.fmtPct(r.threshold, 3) },
            { label: t('stats.threshold.col.realTrades'), render: r => C.fmtInt.format(r.placeableCount) },
            { label: t('stats.threshold.col.detections'), render: r => C.fmtInt.format(r.count) },
            { label: t('stats.threshold.col.volume'), render: r => C.fmtQty(r.placeableVolume, 2) },
            { label: t('stats.threshold.col.capital'), render: r => C.fmtToman(r.placeableDeployed) },
            { label: t('stats.threshold.col.gross'), render: r => C.fmtToman(r.placeableGross) },
            { label: t('stats.threshold.col.net'), render: r => C.fmtToman(r.placeableTotal) },
            { label: t('stats.threshold.col.return'), render: r => C.fmtPct(r.placeableReturnPct, 3) },
            { label: t('stats.threshold.col.perTrade'), render: r => C.fmtToman(r.placeableAvg) },
            { label: t('stats.threshold.col.inclUntradeable'), render: r => C.fmtToman(r.total) },
            { label: t('stats.threshold.col.medianSize'), render: r => (r.medianSize === null ? '—' : C.fmtQty(r.medianSize)) },
        ], rows, { limit: 200, emptyText: t('stats.threshold.tableEmpty') });
    }

    // ---------------------------------------------------------------- rendering

    function renderPrices() {
        const box = charts.price;
        const series = (data.history && data.history.series) || [];
        const visible = series.filter(s => isEnabled(s.provider));
        const meta = document.getElementById('priceMeta');

        if (!data.history || data.history.empty) {
            meta.textContent = t('stats.price.meta.noData');
            box.showEmpty(t('stats.price.empty'), t('stats.price.emptyHint'));
        } else if (!visible.length) {
            meta.textContent = t('stats.price.meta.noProviders');
            box.showEmpty(t('stats.price.allHidden'), t('stats.price.allHiddenHint'));
        } else {
            meta.textContent = I18N.plural('stats.price.meta', visible.length, {
                count: I18N.format.number(visible.length),
                bucket: I18N.format.number(data.history.bucket_seconds),
            });
            box.render();
        }
        renderPriceTable();

        // The switch labels name what the two lines currently are, so a reader
        // toggling "Buy cost" off is never left wondering which line went.
        const labels = sideLabels();
        const bidLabel = document.getElementById('labelBid');
        const askLabel = document.getElementById('labelAsk');
        // Capitalising the first letter is a Latin-script habit; the labels
        // are taken as the catalogue wrote them.
        if (bidLabel) bidLabel.textContent = labels.strong;
        if (askLabel) askLabel.textContent = labels.soft;

        // Keys the marks rather than repeating the y-axis unit: the axis states
        // what is measured, this states how to read the two lines per venue.
        const unit = document.getElementById('priceUnit');
        if (unit) unit.textContent = t(effective() ? 'stats.price.unit.effective' : 'stats.price.unit.raw');

        const title = document.getElementById('priceTitle');
        if (title) title.textContent = t(effective() ? 'stats.price.title.effective' : 'stats.price.title.raw');

        const note = document.getElementById('priceNote');
        if (note) note.innerHTML = t(effective() ? 'stats.price.note.effective' : 'stats.price.note.raw');

        const caption = document.getElementById('priceCaption');
        if (data.history && !data.history.empty) {
            caption.textContent = t('stats.price.captionFull', {
                bucket: I18N.format.number(data.history.bucket_seconds),
                samples: C.fmtInt.format(data.history.total_samples),
            });
        }
    }

    function renderOpportunities() {
        const box = charts.opp;
        const rows = visibleProjections();
        const meta = document.getElementById('oppMeta');

        const excluded = excludedCount();

        if (!data.projections.length) {
            meta.textContent = t('stats.opp.meta.none');
            box.showEmpty(t('stats.opp.empty'), t('stats.opp.emptyHint'));
        } else if (!rows.length && excluded > 0) {
            meta.textContent = t('stats.opp.meta.zeroRealOf', { total: C.fmtInt.format(excluded + rows.length) });
            box.showEmpty(
                t('stats.opp.noneTradeable', { count: C.fmtInt.format(excluded) }),
                t('stats.opp.noneTradeableHint'));
        } else if (!rows.length) {
            meta.textContent = t('stats.opp.meta.zeroOf', { total: C.fmtInt.format(data.projections.length) });
            box.showEmpty(t('stats.opp.noneEnabled'), t('stats.price.allHiddenHint'));
        } else {
            meta.textContent = state.realOnly
                ? t('stats.opp.meta.realOf', {
                    real: C.fmtInt.format(rows.length),
                    total: C.fmtInt.format(rows.length + excluded),
                })
                : I18N.plural('stats.opp.meta.detections', rows.length, { count: C.fmtInt.format(rows.length) });
            box.render();
        }
        const oppUnit = document.getElementById('oppUnit');
        if (oppUnit) oppUnit.textContent = t('stats.opp.unit');
        renderOppTable();
    }

    // Recomputed once per render and held, because three things read it: both
    // chart builders (which the theme listener can re-invoke at any time) and the
    // table view.
    function renderThreshold() {
        currentSweep = computeSweep();
        const sweep = currentSweep;
        const meta = document.getElementById('deltaMeta');

        if (!sweep) {
            meta.textContent = t('stats.threshold.meta.none');
            charts.delta.showEmpty(t('stats.threshold.empty'), t('stats.threshold.emptyHint'));
            charts.size.showEmpty(t('stats.threshold.noSizes'));
        } else {
            meta.textContent = data.projectionTruncated
                ? t('stats.threshold.meta.of', {
                    count: C.fmtInt.format(sweep.rowCount),
                    total: C.fmtInt.format(data.projectionTotal),
                })
                : t('stats.threshold.meta.detections', { count: C.fmtInt.format(sweep.rowCount) });
            const unit = document.getElementById('deltaUnit');
            if (unit) unit.textContent = t(deltaMeasure().caption);
            charts.delta.render();
            // render() falls back to the empty state when its builder returns
            // null, which is what happens when no venue published a size.
            charts.size.render();
            if (charts.size.host.hidden) {
                charts.size.showEmpty(t('stats.threshold.noPublishedSize'));
            }
        }
        renderDeltaTable(sweep);

        // A truncated sample has to say so on the chart it shaped.
        if (data.projectionTruncated) {
            UI.showError(t('stats.threshold.truncated', {
                shown: C.fmtInt.format(data.projections.length),
                total: C.fmtInt.format(data.projectionTotal),
            }));
        }
    }

    function renderAll() {
        renderPrices();
        renderOpportunities();
        renderThreshold();
    }

    async function reload() {
        Object.values(charts).forEach(c => c && c.setLoading(true));
        try {
            // Fees and minimums are configuration, not market data, so they are
            // fetched once - but the fee-inclusive price view cannot be drawn
            // without them, so the first load waits rather than rendering a chart
            // that silently means something else. A failure falls back to raw
            // quotes and says so, instead of showing fee-free prices under a
            // "fees included" label.
            if (!data.limits) {
                try {
                    await fetchLimits();
                } catch (err) {
                    console.warn('[marketbot] order limits unavailable:', err);
                    state.priceMode = 'raw';
                    syncPriceModeControl();
                    UI.showError(t('stats.limitsUnavailable'));
                }
            }

            const [history] = await Promise.all([fetchHistory(), fetchProjections()]);

            const codes = new Set(history.providers || []);
            data.projections.forEach(p => { codes.add(p.buy_provider); codes.add(p.sell_provider); });
            learnProviders(Array.from(codes));
            renderProviderToggles();

            UI.setStatus(true, t('status.updated', { time: C.fmtClock(new Date()) }));
            if (!data.projectionTruncated) UI.hideError();
            renderAll();
        } catch (err) {
            UI.setStatus(false, t('status.failed'));
            UI.showError(err && err.message ? err.message : t('stats.loadFailed'));
        } finally {
            Object.values(charts).forEach(c => c && c.setLoading(false));
        }
    }

    // ---------------------------------------------------------------- controls

    // Reflects a mode the page chose for itself (a failed limits fetch forces raw
    // quotes) back into the control, so the buttons never disagree with the chart.
    function syncPriceModeControl() {
        const host = document.getElementById('priceModeControl');
        if (!host) return;
        host.querySelectorAll('button').forEach(b => {
            b.classList.toggle('active', b.dataset.pricemode === state.priceMode);
        });
    }

    function wireSegmented(id, attr, onPick) {
        const host = document.getElementById(id);
        if (!host) return;
        host.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-' + attr + ']');
            if (!btn) return;
            host.querySelectorAll('button').forEach(b => b.classList.toggle('active', b === btn));
            onPick(btn.dataset[attr]);
        });
    }

    function wireViewToggles() {
        document.querySelectorAll('.view-toggle[data-view-for]').forEach(host => {
            const target = host.dataset.viewFor;
            host.addEventListener('click', (e) => {
                const btn = e.target.closest('button[data-view]');
                if (!btn) return;
                host.querySelectorAll('button').forEach(b => b.classList.toggle('active', b === btn));
                const showTable = btn.dataset.view === 'table';

                // The threshold panel is two charts under one toggle.
                const boxes = target === 'deltaChart' ? ['deltaChart', 'sizeChart'] : [target];
                boxes.forEach(id => {
                    const el = document.getElementById(id);
                    if (el) el.hidden = showTable;
                });
                const stackLabel = document.querySelector('#threshold .stack-label');
                if (target === 'deltaChart' && stackLabel) stackLabel.hidden = showTable;

                const tableId = { priceChart: 'priceTable', oppChart: 'oppTable', deltaChart: 'deltaTable' }[target];
                const table = document.getElementById(tableId);
                if (table) table.hidden = !showTable;

                if (!showTable) {
                    boxes.forEach(id => {
                        const inst = { priceChart: charts.price, oppChart: charts.opp, deltaChart: charts.delta, sizeChart: charts.size }[id];
                        if (inst) inst.resize();
                    });
                }
            });
        });
    }

    function init() {
        charts.price = C.mount(document.getElementById('priceChart'), (tokens) => buildPriceOption(tokens));
        charts.opp = C.mount(document.getElementById('oppChart'), (tokens) => buildOppOption(tokens));
        charts.delta = C.mount(document.getElementById('deltaChart'), (tokens) => buildDeltaOption(tokens, currentSweep));
        charts.size = C.mount(document.getElementById('sizeChart'), (tokens) => buildSizeOption(tokens, currentSweep));

        wireSegmented('rangeControl', 'range', (v) => { state.range = v; reload(); });

        const symbolControl = document.getElementById('symbolControl');
        if (symbolControl) {
            symbolControl.addEventListener('change', (e) => {
                state.symbol = e.target.value;
                // Limits are per pair, so the cached set is now the wrong pair's.
                // Dropping it makes reload() fetch again rather than price this
                // pair's charts against another pair's fees and minimums.
                data.limits = null;
                reload();
            });
        }
        wireSegmented('oppMetricControl', 'metric', (v) => { state.oppMetric = v; renderOpportunities(); });
        wireSegmented('oppShapeControl', 'shape', (v) => { state.oppShape = v; renderOpportunities(); });
        wireSegmented('priceModeControl', 'pricemode', (v) => { state.priceMode = v; renderPrices(); });
        // Scopes the opportunities chart. The threshold panel keeps both lines
        // regardless, since its whole subject is the difference between them.
        wireSegmented('oppRealControl', 'real', (v) => {
            state.realOnly = (v === 'real');
            renderOpportunities();
        });
        wireSegmented('deltaMetricControl', 'metric', (v) => { state.deltaMetric = v; renderThreshold(); });
        wireViewToggles();

        document.getElementById('toggleBid').addEventListener('change', (e) => {
            state.showBid = e.target.checked;
            renderPrices();
        });
        document.getElementById('toggleAsk').addEventListener('change', (e) => {
            state.showAsk = e.target.checked;
            renderPrices();
        });
        document.getElementById('refreshBtn').addEventListener('click', () => reload());

        // A language change repaints from the data already fetched. The charts
        // rebuild themselves off the same event (see charts.js); this covers
        // the panel captions, metas and tables around them.
        document.addEventListener('marketbot:languagechange', () => {
            renderProviderToggles();
            renderAll();
        });

        reload();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
