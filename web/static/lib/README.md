# Vendored front-end assets

Checked in rather than fetched from a CDN at run time: the dashboard is served
from the same host as the bot, which in this deployment sits behind a SOCKS5
proxy because the exchanges are geo-blocked (see `SOCKS5_PROXY` in CLAUDE.md).
A chart that only renders when the browser can reach a CDN is a chart that is
blank exactly when someone is trying to diagnose something.

Not under `web/static/vendor/` because the repo's `.gitignore` ignores
`vendor/` for Go module vendoring, which would silently exclude these files.

| File | Version | License |
|------|---------|---------|
| `echarts.min.js` | Apache ECharts 5.5.1 | Apache-2.0 |
| `../fonts/` | Vazirmatn 33.0.3 | SIL OFL 1.1 (`../fonts/OFL.txt`) |

To update ECharts: download the matching `dist/echarts.min.js` for the new
version, replace the file, bump the version above, and reload `/statistics` to
confirm all three charts still draw.

## The Persian font

`../fonts/` is the upstream Vazirmatn distribution, dropped in as shipped. To
update it, replace the folder from a new release, refresh `OFL.txt` with it,
and load `/dashboard?lang=fa`.

**Only `webfonts/Vazirmatn[wght].woff2` is referenced.** One variable file
covers the whole 100-900 axis, so the four weights `app.css` asks for cost one
request between them, and 650 is drawn at 650 rather than snapped to a shipped
weight. The rest of the folder is upstream's other formats:

| Folder | Size | Who needs it |
|---|---|---|
| `webfonts/Vazirmatn[wght].woff2` | 110 KB | **this dashboard** |
| `webfonts/Vazirmatn-*.woff2` | 580 KB | a browser with no variable-font support — nothing since 2018 |
| `ttf/`, `variable/` | 1.3 MB | installing the font on a desktop, not serving it |

They cost nothing at run time, since nothing links them, but they are 1.8 MB
in the repo and the image. Deleting all but `webfonts/` is safe; `npm test`
checks that whatever `app.css` points at is still on disk and still served.

The font is vendored for the same reason the chart library is, plus one of its
own: no machine reliably ships a Persian UI face. Naming IRANSans and Tahoma
and hoping is how the dashboard ended up rendering Persian in DejaVu Sans,
which has the glyphs but joins them wrongly - text that looks broken rather
than missing. It is only downloaded on a page actually showing Persian.
