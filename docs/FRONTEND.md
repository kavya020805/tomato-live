# Web client

`apps/web` has three views on one map of the city.

| View       | Address       | Source                                                                                           |
| ---------- | ------------- | ------------------------------------------------------------------------------------------------ |
| Simulation | `/`           | The checked-in [recording](replay/demo.json). Needs no API, login or key.                        |
| Live demo  | `/demo`       | The real API and worker, with a [session of its own](API_CONTRACT.md#demonstrations).            |
| Operations | `/operations` | Current demand and delays of your demonstration, or of the city after signing in as an operator. |

The three views are public at <https://13.200.89.70>. To run them locally:

```powershell
corepack pnpm install --frozen-lockfile
corepack pnpm web:build
corepack pnpm local:up       # http://127.0.0.1:8080, everything included
corepack pnpm web:dev        # http://127.0.0.1:5173, development
```

The page calls relative addresses only. In development Vite passes `/api` and the probes to `TOMATO_API`, by default `http://127.0.0.1:3000`. No build variable holds a key.

| Command              | Purpose                                                   |
| -------------------- | --------------------------------------------------------- |
| `pnpm web:dev`       | Development server on port 5173                           |
| `pnpm web:build`     | Production build in `apps/web/dist`                       |
| `pnpm web:preview`   | Serve that build on port 4173                             |
| `pnpm web:typecheck` | Strict TypeScript for source, tests and tools             |
| `pnpm web:test`      | Unit tests of the replay, live client and map layout      |
| `pnpm web:e2e`       | Build, then Playwright and axe against the built page     |
| `pnpm web:live`      | Playwright and axe for the live views on the local stack  |
| `pnpm web:check`     | Types, unit tests and build. `pnpm check` includes these. |

Install the test browser once with `pnpm --filter @tomato-live/web exec playwright install chromium`.

## Structure

```mermaid
flowchart LR
    File[docs/replay/demo.json] --> Validate[validate.ts]
    Validate --> Timeline[timeline.ts<br/>index and checkpoints]
    Timeline --> Player[player.ts<br/>one animation loop]
    Player -->|every frame| Overlay[Marker canvas, playhead]
    Player -->|changed state, 10 per second at most| React[Metrics, inspector]
    React -->|selection| Overlay
    Tiles[Online streets or bundled extract] --> MapLibre[MapLibre city map]
    MapLibre --- Overlay
```

| Folder           | Responsibility                                                                         |
| ---------------- | -------------------------------------------------------------------------------------- |
| `src/replay`     | Types, validation, state, positions, clock and player. No React and no browser layout. |
| `src/map`        | City style, bundled streets, marker and label layout, drawing and camera               |
| `src/api`        | Typed requests, errors and the stream reader                                           |
| `src/live`       | The demonstration, its guide and the panel of each role                                |
| `src/operations` | Zones, delays, probes and the operator sign-in                                         |
| `src/inspector`  | Lists, search, filters and details of orders, riders and shared deliveries             |
| `src/playback`   | Controls and the timeline chart                                                        |
| `src/ui`         | Small shared controls, formats and hooks                                               |
| `src/styles`     | Design tokens and one sheet per area                                                   |

The stack is React, Vite and MapLibre GL JS with plain CSS. Tokens are CSS custom properties, and the map reads the same ones. There is no component library, animation library, state library or CSS framework, because nothing here needed one.

## Replay

**Source.** Vite serves `docs/replay/demo.json` in development and copies it into the build under a hashed name. There is no second copy to maintain. The page downloads and parses it once.

**Validation.** `parseReplay` checks the schema name, kind and version, every field the client reads, coordinates, aliases and time order. A failure shows which field is wrong and offers a retry. No part of the page is drawn from an invalid file. Events of an unknown type are left out, and the results dialog says how many.

**State.** A pure reducer turns events into orders, riders, shared routes and the latest pressure snapshot. It keeps what the backend keeps apart: payment, assignment and order progress. An offer is not an assignment, and a placed order is not a paid one. A shared route ends at its first finished order, as in [batching](BATCHING.md).

**Seeking.** A state is saved every 64 events. A jump starts from the nearest saved state and applies fewer than 64 events. The result depends only on the time, not on the way there. A unit test compares jumps in both directions with a replay from the beginning.

**Clock.** Three speeds must not be confused:

| Speed          | Meaning                                                                                  |
| -------------- | ---------------------------------------------------------------------------------------- |
| Recorded time  | What every shown time refers to. It starts at 0:00, not at a date.                       |
| Playback speed | 1× to 32×, 8× at first. It changes only the presentation.                                |
| Travel scale   | The simulator moved riders 4× faster than modelled. This is part of the recorded events. |

Estimates are shown as the customer received them, in real minutes, with the time they were received. They are never multiplied or counted down.

The page opens at the first confirmed batch, or the first assignment if there is none. Both are found in the data. With `prefers-reduced-motion` it opens paused.

**Positions.** Riders reported about every five seconds. Between two reports the marker is drawn on a straight line for smoothness. After a silence of more than 2.5 intervals the rider stays put and moves only during the last interval before the next report, because a waiting rider sends nothing. Direction comes from the current movement, so a rider who stands still shows none. With reduced motion, markers step from report to report.

## Live demo

Opening the page writes nothing. **Start live demo** creates three synthetic people. Their short-lived tokens stay in the storage of this tab. The guide then offers one step at a time, each through the same request as the button in the role's panel.

1. The customer orders with an idempotency key and pays. The [server signs](API_CONTRACT.md#demonstrations) the mock payment.
2. The restaurant accepts and marks the food ready.
3. The rider goes online, the separate worker makes an offer, and the rider accepts it.
4. The rider reports a synthetic position every five seconds, 60 metres apart. The customer's stream receives position and estimate.
5. The rider collects and delivers. The stream closes, and the server confirms the free slots.

**Autoplay** presses the same buttons and stops at the first problem. The browser's own location is never requested.

- **State.** `Demo.ts` holds one session. Each has its own cancel signal, so a late answer cannot reach the next session. Order state only moves forward, whichever of a response or a stream event comes first.
- **Reload.** The tab keeps the tokens, order IDs, an unfinished checkout key and the last synthetic position. Everything else is read again. The log of steps starts over.
- **Requests.** Reads and the keyed checkout are tried three times after a temporary failure. A 429 is never repeated by itself, and the message says how long to wait. A refused token ends the session on the page.
- **Stream.** One connection for the order on the screen. It resumes after the last event, waits longer after each of eight failures and never reopens for a finished order. Leaving the view closes it.
- **Privacy.** The customer sees the rider only through the stream, and not after the delivery. The map draws only what the chosen role may know.

## Operations

A visitor sees the figures of their own demonstration. The figures of the city need an ADMIN account. That token stays in memory and is gone after a reload. Both refresh every ten seconds and show their age. Zones are areas of about one kilometre, drawn where their cube meets the ground, so some are triangles. The probes show only what `/health` and `/ready` just answered. The worker has no probe, and the page says so.

### Sample operations

**Explore sample operations** opens a read-only preview without a sign-in. Its evening is invented. [A script](../apps/api/scripts/operations-sample.ts) places synthetic orders and riders and lets the real pressure and delay rules judge them. The result is bundled as `src/operations/sample.json`, and a unit test fails when it no longer matches the rules. The recording could not serve here because its snapshots hold no zone positions.

The preview makes no request, holds no token and offers no action. A `Sample` mark stays on the map and `Not live` in every section. The signed-in view is unchanged.

## Map

Streets come from [OpenFreeMap](https://openfreemap.org), which is free, needs no key and permits this use. The data is © OpenStreetMap contributors under the ODbL, in the OpenMapTiles schema. The attribution stays visible.

`src/map/basemap.json` holds main roads, water, parks and place names around the recorded area. It is a real OpenStreetMap extract under the ODbL, made by `node apps/web/scripts/extract-basemap.ts`. The map starts with it and changes to the online streets once they have loaded. If the server or several tiles fail, the extract stays and a note offers a retry. Without WebGL a message replaces the map, and the inspector still works.

The recording is painted on a canvas above the map. The first version used MapLibre layers. Each rider step then made MapLibre place every street label again, about 95 repaints a second. Now the city is repainted only when the camera moves.

Lines connect stops directly. The recording has no road routes, and the map key says so. Numbers appear only where a confirmed route recommends an order, or where a single order leaves one possible sequence. Completed stops leave the map and stay in the inspector.

Riders and stops that overlap move apart by up to 26 pixels, with a thin line to the true position. Four or more riders on one spot become a number that opens them when clicked. Labels look for a free place, and the selected ones come first. Only the drawing moves, never the data.

The camera moves only after a selection or a button press, and not at all if the selection is already in view. A shared delivery always gets a closer look, because its stops can lie side by side.

## What the figures mean

- The strip above the map counts events up to the playhead. Pressure is the latest recorded `surge_snapshot`.
- **Run results** shows the final measurements, including the slow ones. They never follow the playhead. Rule violations were counted once, after the run.
- Pressure is one figure for the city. The snapshots contain no zone positions, so there is no heat map.
- No distance saving is shown for shared deliveries, because the recording has none.

## Design

Dark, quiet surfaces let the map carry the contrast. Each colour has one meaning everywhere: tomato for riders at work, amber for restaurants and waiting, blue for customers and the way to them, green for delivered. Every status also has a word or a shape. Geist and Geist Mono are served with the page under the SIL Open Font License. The mark is a tomato seen from above that is also a map pin.

## Accessibility

The target is WCAG 2.2 AA. axe finds no violation in the order, rider, shared and activity lists, the three detail views and the results dialog. That covers only what a tool can detect. No screen reader was tested.

| Key              | Action                                    |
| ---------------- | ----------------------------------------- |
| Space            | Play or pause                             |
| Left, Right      | Five seconds, on the timeline             |
| Page Up, Down    | 30 seconds, on the timeline               |
| `/`              | Find an order or rider                    |
| Escape           | Close the details and return to their row |
| Arrows, `+`, `-` | Move and zoom, on the map                 |

The map is announced as a summary, and the inspector lists everything on it as text. Movement is never announced.

## Performance

Measured on 26 December 2026 with the production build on localhost. The laptop runs Windows 11 with 12 logical CPUs, Intel UHD graphics and a 144 Hz display. Chromium 161 used hardware graphics at 1440 × 900 with an empty cache. The range covers two runs.

| Measurement                             | Result               |
| --------------------------------------- | -------------------- |
| First paint                             | 128 to 200 ms        |
| Recording downloaded                    | 121 to 188 ms        |
| Map ready                               | 1.0 to 2.2 s         |
| Seek including rendering, median        | 5.7 to 10.8 ms       |
| Seek including rendering, 95th          | 9.8 to 19.1 ms       |
| Frames over 50 ms during 8× and 32×     | None                 |
| Heap after each of four repeated passes | 15.6 to 16.1 MB      |
| Rebuilding the state in Node, 95th      | 0.08 ms              |
| Page script and styles, gzip            | 94 kB                |
| Map script, worker and styles, gzip     | 417 kB, loaded later |
| Recording and bundled streets, gzip     | 53 kB and 136 kB     |

With the CPU slowed four times in Chromium, playback at phone size ran between 12 and 32 frames per second in the last runs, and varied widely between earlier ones. That simulation is rough. No real phone was measured.

The live views were measured on 27 December 2026 through local Nginx with software graphics, on the same laptop.

| Measurement                                        | Result                                     |
| -------------------------------------------------- | ------------------------------------------ |
| Map ready, first and later loads                   | 1.9 to 4.7 s, then 0.9 to 1.4 s            |
| Status change until it is on the customer's screen | 57 and 74 ms, including the request        |
| Heap before and after 48 role changes              | 10.7 and 10.9 MB                           |
| Heap after ten further changes between two views   | 12.9 MB                                    |
| Streams during those ten changes                   | 10 closed and 10 opened, never two at once |
| Script of the live demo and of Operations, gzip    | 8 kB and 5 kB, plus 4 kB shared            |
| Memory of API, worker and database after the tests | 62, 40 and 179 MiB                         |

## Tests

Browser tests run on the production build and answer for the tile server, so they never load it. They read the drawn pixels to find markers. Any unexpected console error fails a test. They cover playback, seeking, selection from the map and the list, search, filters, the batch view, the end of the recording, results, six screen sizes, touch, keyboard, reduced motion, missing tiles, missing WebGL and damaged recordings.

The live tests run on the [local stack](DEPLOYMENT.md#phase-12b-web-client-and-demonstrations) with the real API image, worker and database. They deliver one order step by step and one with autoplay at phone size, and cover foreign orders and roles, two sessions side by side, a reload, the support limit, a restart of the proxy, the city's zones, routing, seven screen sizes and axe. Fixtures stand in for an assisted answer, a server without the feature and an unreachable server.

## Known limitations

- One recording is included, and there is no way to load another in the page.
- The online streets depend on a public server without a service guarantee.
- The bundled extract has no small streets and covers only the recorded area.
- Only Chromium is tested automatically.
- Nothing is deployed. The [deployment notes](DEPLOYMENT.md#phase-12b-web-client-and-demonstrations) list the steps.
- After a reload the live demo no longer lists earlier steps.
- The local stack has no model. Assisted answers were checked only with fixtures.
