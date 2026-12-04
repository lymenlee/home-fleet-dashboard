# Home Fleet Dashboard

A personal home-lab status board that brings device health, local AI model activity, and scheduled jobs into one view. It has an interactive desktop dashboard, a read-only TV layout, and a 3D digital twin.

## Screenshots

Desktop dashboard with interactive device, service, and task cards:

![Desktop dashboard showing sample device and service metrics](docs/screenshots/desktop.png)

Read-only TV wall:

![TV wall layout showing the same sample metrics](docs/screenshots/tv-wall.png)

3D digital twin with device status indicators:

![Isometric 3D room with a desk, bed, and sailboat](docs/screenshots/digital-twin.png)

## First run: no configuration needed

From the repository root, with Python 3.10+ and Node.js 22+:

```bash
(cd frontend && npm ci && npm run build)
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r backend/requirements.txt
python -m uvicorn --app-dir backend app:app --host 127.0.0.1 --port 8790
```

Open [the dashboard](http://127.0.0.1:8790/), [the TV layout](http://127.0.0.1:8790/wall), or [the 3D digital twin](http://127.0.0.1:8790/twin) (requires WebGL). Click a desktop card to open its details. The desktop and TV layouts default to English; the desktop also offers a Chinese language option.

All three views label the synthetic sample **Demo Data**. The demo reads `data/sample-snapshot.json`, does not probe any devices, and does not allow engine switching. It does not mix sample and live readings.

## How it works

- **Backend:** FastAPI serves the frontend build and `/api/all`, the shared snapshot endpoint. Live collection runs independent probes in parallel and handles individual failures without blocking the rest of the board indefinitely.
- **Frontend:** React, TypeScript, and Vite render the desktop and TV layouts from the same snapshot. The Three.js room uses the same data to drive device indicators.

## Optional: connect your own devices

Review `backend/config.example.env` and export only the settings you want, using your own device addresses and paths. Set `DASH_MODE=live` explicitly and restart the app to enable collection. The example file uses documentation addresses; it is not loaded automatically. Live mode does not fall back to synthetic readings. The subscription quota cards are demo-only; this build does not read subscription credentials or call private quota APIs.

Device probes are designed for a Linux home lab and may also require tools such as SSH, `nvidia-smi`, or systemd, depending on the card. Keep the server on loopback for local use. For remote access, configure an appropriate bind address and restrict it to trusted clients. The app uses IP filtering, not user authentication; do not expose it to the public internet. Treat clients allowed to reach a live instance as trusted, including access to any configured engine-control script.

Comments in the source cite internal development spec sections (`§` numbers).
Those spec documents are not part of this repository; the references are kept
as development history and are not resolved here.

## License and asset credits

Project code is available under the [MIT License](LICENSE). That license does not relicense the bundled assets. See [third-party assets and licenses](licenses/THIRD-PARTY.md) for the furniture and fonts, and [3D model provenance](licenses/3D-ASSETS.md) for models made for the dashboard.
