# Rain soon

A one-page rain nowcast: the chance of rain at your location in the next 15 minutes and the next hour, each with a confidence level.

- Radar: the last half hour of radar pictures from the [RainViewer](https://www.rainviewer.com/api.html) free API (it carries the Israel Meteorological Service radars). The page works out which way the rain is moving and slides the latest picture forward.
- Model: the hourly rain chance from [Open-Meteo](https://open-meteo.com/), blended in, mostly for the one-hour figure.

The page opens in Hebrew, right to left, with a button to switch to English (or add `#en` to the address). A Rain map button opens a full-screen map with the last hour of radar playing over a street map. A line at the top says until when it stays dry, or when the rain should stop.

On a phone the site can be added to the home screen and opens like an app (`manifest.webmanifest`, `icons/`, and `sw.js`, which keeps the page itself available offline; the data always comes fresh).

No build step and no API keys: `index.html` is the whole site. The RainViewer API is for personal and educational use.

## Weather station rain

The page also shows what the nearest Israel Meteorological Service rain gauges measured: whether it's raining now, for how long, when it last rained, and yesterday's average. The IMS data API needs a personal token, so the page never calls it directly. Instead, `.github/workflows/ims-stations.yml` runs `scripts/ims_stations.py` every 10 minutes, and the script writes `stations.json` to the `data` branch, which the page reads.

To turn it on, request a token from the IMS ([Observation data API](https://ims.gov.il/en/ObservationDataAPI)) and add it as a repository secret named `IMS_TOKEN` (Settings → Secrets and variables → Actions). Until then the station part of the page stays hidden.
