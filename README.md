# Parcel Buildability Explorer

A small FastAPI + React application for calculating a parcel's usable acreage after applying environmental and physical constraints. It accepts ordinary GeoJSON, calculates all overlays in **EPSG:3857**, and provides a MapLibre map where an analyst can draw exclusions and restorations.

## Quick start

```bash
docker compose up --build
```

Open `http://localhost:5173`. The API is also available at `http://localhost:8000/docs`.

Without Docker, start the services separately:

```bash
cd backend && python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt && uvicorn app.main:app --reload --port 8000

cd frontend && npm install && npm run dev
```

## What is modelled

The demo loads a small GeoJSON fixture representing a parcel in Williamson County, Texas and four constraint types: wetlands, FEMA floodplain, an electric-transmission corridor, and existing buildings. The fixture makes the interaction reproducible; the API is deliberately data-source-neutral and works with real county/NWI/FEMA GeoJSON supplied through its request.

The "Load GeoJSON" section accepts a parcel feature and GeoJSON FeatureCollections for layers. To source production data, export a manageable county parcel selection from [TNRIS](https://data.tnris.org/), wetlands from the [USFWS National Wetlands Inventory](https://www.fws.gov/program/national-wetlands-inventory/wetlands-data), and flood hazard polygons from [FEMA's National Flood Hazard Layer](https://www.fema.gov/flood-maps/national-flood-hazard-layer). Clip each layer to the parcel's vicinity before submitting it. The API also handles invalid geometries defensively and intersects every geometry with the parcel.

## Decisions and defaults

* **Wetlands: 100 ft** — a conservative screening buffer, not a jurisdictional determination. Federal Clean Water Act permitting has no single nationwide upland setback; local zoning and permits control the final number. This should be replaced by the project/local rule.
* **FEMA floodplain: 0 ft** — the mapped regulated floodplain itself is excluded. Communities may permit construction subject to elevation and floodway rules, so this is an intentionally conservative, configurable screen.
* **Transmission corridor: 50 ft** — a 50-ft screening distance from the line centerline. Actual utility easements recorded on title control.
* **Buildings: 15 ft** — a basic fire/access screening clearance. Local setbacks override it.

All values are request parameters and map controls, in feet. Areas are calculated with Shapely after transforming input GeoJSON to Web Mercator (EPSG:3857), using planar geometry area. The displayed buildable result is rounded **up** to a whole acre; the API also returns precise acres for auditability.

### Overlay accounting

Constraints often overlap, so assigning each removed square foot to every layer would over-count. The API applies layers in their configured order and records the **incremental** area removed by each layer. Manual exclusions are applied next; manual restorations are applied last and therefore take precedence. The reported `buildable + excluded` equals parcel area (apart from normal floating point display rounding).

## API

`POST /api/analyze` body:

```json
{
  "parcel": { "type": "Feature", "geometry": { "type": "Polygon", "coordinates": [] } },
  "constraints": [{ "id": "wetlands", "label": "Wetlands", "geojson": { "type": "FeatureCollection", "features": [] }, "buffer_feet": 100 }],
  "manual_exclusions": { "type": "FeatureCollection", "features": [] },
  "manual_restorations": { "type": "FeatureCollection", "features": [] }
}
```

`GET /api/demo` returns the fixture used by the browser. `GET /health` is a lightweight health check.

## Performance

For an individual parcel, geometries are clipped before union/difference and only nearby constraints are sent to the API, so a few hundred features feels immediate. The browser debounces drawing updates by 350 ms. At county-wide scale, sending raw GeoJSON and repeatedly unioning all layers will strain both payload size and GEOS; production should use PostGIS (`ST_Intersects`, spatial indexes, tiled/vector-served layers), pre-clip candidates by parcel bbox, simplify display geometries independently of analytical geometries, and run long analyses as jobs. That approach preserves this API's semantics while scaling to thousands of parcels.

## Limits

This is an early feasibility screen, not a land-use/legal determination. Confirm wetlands, flood regulations, easements, title restrictions, and local zoning with the applicable authority.
