# Rain soon

A one-page rain nowcast: the chance of rain at your location in the next 15 minutes and the next hour, each with a confidence level.

- Radar: the last half hour of radar pictures from the [RainViewer](https://www.rainviewer.com/api.html) free API (it carries the Israel Meteorological Service radars). The page works out which way the rain is moving and slides the latest picture forward.
- Model: the hourly rain chance from [Open-Meteo](https://open-meteo.com/), blended in, mostly for the one-hour figure.

The page opens in Hebrew, right to left, with a button to switch to English (or add `#en` to the address). A Rain map button opens a full-screen map with the last hour of radar playing over a street map.

No build step and no API keys: `index.html` is the whole site. The RainViewer API is for personal and educational use.
