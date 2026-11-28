# Changelog

## Unreleased

## 0.2.2

* Redesigned the web interface around Today, Bird atlas, and Settings. Today
  shows the latest composition beside recent visitors and distinguishes
  preview from confirmed Frame delivery.
* Grouped station configuration into dedicated Settings sections, enlarged
  small labels and controls, and made sign-out available on mobile.
* Render a preview from unsaved Frame appearance settings using station
  detections and the same renderer as the Frame.
* Choose and reorder artwork packs, remove installed packs, and preview their
  priority. Generated artwork comes first, followed by the listed packs.
  Add the packs you want to use before saving Appearance after upgrading.
* Choose from four generation prompts and add optional instructions for
  individual and bulk generation.
* Report the full weekly species count and show individual generation
  failures in the Atlas.

## 0.2.1

* Find missing artwork across the full detection history in the Atlas, including
  species heard only once. Filter by artwork status and sort by detection count
  or name. Bulk generation uses the same inventory.
* Preserve omitted settings on save, including the occurrence threshold and the
  display-token requirement.

## 0.2.0

* Browse and install official and community AvianVisitors hosted bundles, and
  import or export native bundle ZIPs. Existing BirdFrame ZIP packs and the
  AvianAssets catalog remain supported.
* Choose artwork background and font colors, add curved handwritten bird names
  to the Avian Visitors original collage, and use clearer numbered legends.
* Added a statistics view, stamp and cutout atlas styles, and system, light,
  and dark appearance options.
* Improved setup routing and location validation.
* Documented the manual multi-platform Docker publishing and upgrade process.

## 0.1.2

* Hardened BirdNET-Go SSE monitoring with heartbeat-aware timeouts, automatic
  worker recovery, source runtime status, and stream-aware connection tests.
* Detection records and activity logs are preserved when artwork rendering
  fails, so a display problem cannot stop source ingestion.

### Earlier features included in 0.1.2

* Norwegian bird names are bundled from the Norwegian Bird Names Committee's
  AviList workbook and can be refreshed with the localization importer.
* Added selectable illustration/sketch packs, paginated activity logs, and the
  stable current-display API.
* Wired the display policy settings: detections below the confidence
  threshold no longer change artwork, and per-species duplicate cooldown
  coalesces repeat sightings into a single render.
* Implemented automatic TV wake (Wake-on-LAN via the TV MAC address) and quiet
  hours for the TV sync worker; Settings gained a Display & TV section with
  display mode, collage window, update cadence, wake, and quiet-hour controls.
* Added retention cleanup: one composition (file and record) per day for the
  past year and a 30-day activity log, applied at startup and then daily.
* Fixed first-run routing: the health endpoint now reports whether the setup
  wizard has been completed, so a fresh install opens the wizard instead of
  landing on an empty dashboard.
* Added accounts and API keys: the first account created is the admin, logins
  issue per-account API keys, and the management API requires a valid key.
  Settings gained an API keys and users panel with key generation, revocation,
  and (admin-only) user management.
* Moved collage style and display/TV controls into the Setup guide as Artwork
  and Display & TV wizard steps; Settings now covers artwork generation, the
  display API, and asset packs.

## 0.1.1

* Improved BirdNET-Go streaming reliability, connection-test logs, detection
  exclusion diagnostics, and confidence-threshold controls.
* Added the Birdnet-GO or Birdframe Birdprovider label and setup connection test.
* Preloaded the artwork catalog URL and kept setup on the Assets step with
  feedback when artwork packs finish loading.

## 0.1.0

Initial hobby release: BirdWeather and BirdNET-Go detection adapters, 16:9
collages, Samsung Frame delivery, Docker Compose deployment, and web setup.
