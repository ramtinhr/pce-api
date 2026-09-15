# Vendored front-end libraries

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

To update: download the matching `dist/echarts.min.js` for the new version,
replace the file, bump the version above, and reload `/statistics` to confirm
all three charts still draw.
