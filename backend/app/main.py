from __future__ import annotations

import math
from pathlib import Path
from typing import Any, Optional

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from pyproj import Transformer
from shapely.geometry import GeometryCollection, shape, mapping
from shapely.ops import transform, unary_union

ACRE_SQUARE_METERS = 4046.8564224
FEET_TO_METERS = 0.3048
TO_MERCATOR = Transformer.from_crs("EPSG:4326", "EPSG:3857", always_xy=True).transform
TO_WGS84 = Transformer.from_crs("EPSG:3857", "EPSG:4326", always_xy=True).transform

app = FastAPI(title="Parcel Buildability Explorer")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://localhost:3000"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class Constraint(BaseModel):
    id: str
    label: str
    geojson: dict[str, Any]
    buffer_feet: float = Field(default=0, ge=0, le=10000)


class AnalysisRequest(BaseModel):
    parcel: dict[str, Any]
    constraints: list[Constraint] = []
    manual_exclusions: Optional[dict[str, Any]] = None
    manual_restorations: Optional[dict[str, Any]] = None


def features_to_geometry(geojson: dict[str, Any] | None):
    """Convert Feature/FeatureCollection/Geometry GeoJSON to one valid geometry."""
    if not geojson:
        return GeometryCollection()
    kind = geojson.get("type")
    if kind == "FeatureCollection":
        geometries = [shape(f["geometry"]) for f in geojson.get("features", []) if f.get("geometry")]
        source = unary_union(geometries) if geometries else GeometryCollection()
    elif kind == "Feature":
        source = shape(geojson["geometry"])
    else:
        source = shape(geojson)
    return source if source.is_valid else source.buffer(0)


def to_mercator(geojson: dict[str, Any] | None):
    return transform(TO_MERCATOR, features_to_geometry(geojson))


def feature_collection(geometry):
    if geometry.is_empty:
        features = []
    elif geometry.geom_type == "GeometryCollection":
        features = [{"type": "Feature", "properties": {}, "geometry": mapping(g)} for g in geometry.geoms if not g.is_empty]
    else:
        features = [{"type": "Feature", "properties": {}, "geometry": mapping(geometry)}]
    return {"type": "FeatureCollection", "features": features}


def calculate_area_acres(geometry) -> float:
    """Planar EPSG:3857 area converted from square metres to acres."""
    return geometry.area / ACRE_SQUARE_METERS


@app.get("/health")
def health():
    return {"status": "ok"}


@app.get("/api/demo")
def demo():
    demo_path = Path(__file__).parent / "data" / "demo.geojson"
    return __import__("json").loads(demo_path.read_text())


@app.post("/api/analyze")
def analyze(request: AnalysisRequest):
    try:
        parcel = to_mercator(request.parcel)
    except Exception as exc:
        raise HTTPException(422, f"Invalid parcel GeoJSON: {exc}") from exc
    if parcel.is_empty or parcel.area == 0:
        raise HTTPException(422, "Parcel must be a non-empty polygon with area")

    remaining = parcel
    excluded_union = GeometryCollection()
    breakdown = []
    for layer in request.constraints:
        try:
            source = to_mercator(layer.geojson)
        except Exception as exc:
            raise HTTPException(422, f"Invalid {layer.label} GeoJSON: {exc}") from exc
        buffered = source.buffer(layer.buffer_feet * FEET_TO_METERS).intersection(parcel)
        prior_remaining = remaining
        before = prior_remaining.area
        remaining = remaining.difference(buffered)
        incremental = max(0, before - remaining.area)
        excluded_union = unary_union([excluded_union, buffered])
        breakdown.append({
            "id": layer.id,
            "label": layer.label,
            "buffer_feet": layer.buffer_feet,
            "removed_acres": incremental / ACRE_SQUARE_METERS,
            "removed_square_meters": incremental,
        })

    manual_exclusions = to_mercator(request.manual_exclusions).intersection(parcel)
    before = remaining.area
    remaining = remaining.difference(manual_exclusions)
    manual_removed = max(0, before - remaining.area)
    excluded_union = unary_union([excluded_union, manual_exclusions])
    if manual_removed:
        breakdown.append({"id": "manual-exclusion", "label": "Manual exclusion", "buffer_feet": 0, "removed_acres": manual_removed / ACRE_SQUARE_METERS, "removed_square_meters": manual_removed})

    restorations = to_mercator(request.manual_restorations).intersection(parcel)
    restored = restorations.intersection(excluded_union)
    remaining = remaining.union(restorations).intersection(parcel)
    if not restored.is_empty:
        breakdown.append({"id": "manual-restoration", "label": "Manual restoration", "buffer_feet": 0, "removed_acres": -calculate_area_acres(restored), "removed_square_meters": -restored.area})

    buildable_acres = calculate_area_acres(remaining)
    return {
        "parcel_acres": calculate_area_acres(parcel),
        "buildable_acres_precise": buildable_acres,
        "buildable_acres_rounded_up": math.ceil(buildable_acres),
        "excluded_acres": calculate_area_acres(parcel) - buildable_acres,
        "breakdown": breakdown,
        "buildable_geojson": feature_collection(transform(TO_WGS84, remaining)),
        "excluded_geojson": feature_collection(transform(TO_WGS84, parcel.difference(remaining))),
    }
