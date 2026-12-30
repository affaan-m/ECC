---
name: postgis-patterns
description: PostGIS patterns for storing and querying location data in PostgreSQL, covering geometry vs geography, SRIDs, spatial indexes, radius search, geofencing, and nearest-neighbor queries. Use when writing PostGIS schemas or spatial SQL, or when a spatial query is slow or returns wrong distances.
metadata:
  origin: community
---

# PostGIS Patterns

Quick reference for correct and indexable spatial SQL. Most PostGIS bugs do not raise an error: the query runs and returns the wrong distance, the wrong place, or the right rows after a full table scan.

For general PostgreSQL indexing, RLS, and tuning, use `postgres-patterns`.

## When to Activate

- Adding location columns to a PostgreSQL schema
- Writing "within X metres", "inside this area", or "nearest N" queries
- Building geofencing, store locators, delivery zones, or asset tracking
- A spatial query is slow or ignores its GiST index
- Distances look wrong, or points land in the wrong country
- Importing GeoJSON, shapefiles, or data in a national grid projection

## Core Concepts

### geometry vs geography

| | `geography(..., 4326)` | `geometry(..., 4326)` | `geometry(..., <projected SRID>)` |
|---|---|---|---|
| Distance unit | Metres | **Degrees** | Unit of the projection, usually metres |
| Edges between vertices | Great-circle arcs | Straight lines in lon/lat | Straight lines on the map plane |
| Function coverage | Smaller | Full | Full |
| Good default for | Points and radius search anywhere | Zones drawn on a web map | Precise work in one region |

Start with `geography` for points you measure between. Use `geometry` for polygons you test against, because edges stay where the user drew them and all functions are available.

### Three rules that prevent most bugs

1. **Longitude comes first.** `ST_MakePoint(lon, lat)`, matching x, y. GeoJSON uses the same order.
2. **`ST_SetSRID` labels, `ST_Transform` converts.** `ST_SetSRID` never moves coordinates.
3. **Always declare type and SRID on the column.** `geography(Point, 4326)` rejects a polygon or a mismatched SRID at write time. A bare `geometry` column accepts anything.

### Predicate cheat sheet

| Question | Use | Notes |
|---|---|---|
| Within N metres? | `ST_DWithin(a, b, n)` | Uses the index |
| Inside this area, edge included? | `ST_Covers(area, point)` | Works on geometry and geography |
| Inside this area, edge excluded? | `ST_Contains(area, point)` | Geometry only |
| Do they touch or overlap at all? | `ST_Intersects(a, b)` | Works on geometry and geography |
| Nearest N? | `ORDER BY a <-> b LIMIT n` | Uses the index when one side is fixed for each search |

## Code Examples

### Schema

```sql
CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE places (
  id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name     text NOT NULL,
  location geography(Point, 4326) NOT NULL
);

CREATE TABLE zones (
  id   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL,
  area geometry(MultiPolygon, 4326) NOT NULL CHECK (ST_IsValid(area))
);

CREATE INDEX places_location_gix ON places USING gist (location);
CREATE INDEX zones_area_gix ON zones USING gist (area);
```

On a live table, build the index with `CREATE INDEX CONCURRENTLY`; see `database-migrations`.

### Insert points and polygons

```sql
-- Longitude first, then latitude
INSERT INTO places (name, location)
VALUES ('Berlin TV Tower', ST_SetSRID(ST_MakePoint(13.4094, 52.5208), 4326)::geography);

-- ST_Multi lets a single polygon fit a MultiPolygon column
INSERT INTO zones (name, area)
VALUES (
  'Berlin centre',
  ST_Multi(ST_GeomFromGeoJSON(
    '{"type":"Polygon","coordinates":[[[13.36,52.50],[13.44,52.50],[13.44,52.54],[13.36,52.54],[13.36,52.50]]]}'
  ))
);
```

In application code, bind longitude and latitude as query parameters. Do not build WKT or GeoJSON by joining strings.

### Radius search

```sql
-- Places within 2 km, nearest first
SELECT id, name, ST_Distance(location, ref.point) AS metres
FROM places,
     (SELECT ST_SetSRID(ST_MakePoint(13.4050, 52.5200), 4326)::geography AS point) AS ref
WHERE ST_DWithin(location, ref.point, 2000)
ORDER BY metres;
```

### Nearest N

```sql
-- No radius needed: the GiST index returns rows in distance order
SELECT id, name
FROM places
ORDER BY location <-> ST_SetSRID(ST_MakePoint(13.4050, 52.5200), 4326)::geography
LIMIT 5;
```

For the nearest zone to each of many places, put the ordered query in a `LATERAL` join so each row gets its own index search:

```sql
SELECT p.name AS place, nearest.name AS zone
FROM places AS p
CROSS JOIN LATERAL (
  SELECT z.name
  FROM zones AS z
  ORDER BY ST_Segmentize(z.area, 0.1)::geography <-> p.location
  LIMIT 1
) AS nearest
WHERE p.id <= 100;
```

Rank zones in `geography`: `<->` on 4326 geometry ranks by degrees and can pick the wrong zone away from the equator. `ST_Segmentize` adds a vertex every 0.1 degree so the cast follows the drawn edge; without it, the edge of a zone 1 degree wide can shift by over 100 m. This query needs the matching index from [Index the expression you query](#index-the-expression-you-query).

Geography `<->` measures on a sphere, while `ST_Distance` defaults to the more accurate spheroid. Fetching extra candidates with `<->` and re-sorting them by `ST_Distance` improves near-ties but is still approximate. For a guaranteed order, sort all eligible rows by `ST_Distance`.

### Geofencing

```sql
-- Which zones contain this position?
SELECT z.id, z.name
FROM zones AS z
WHERE ST_Covers(z.area, ST_SetSRID(ST_MakePoint(13.4094, 52.5208), 4326));
```

GPS error makes a device near an edge flip in and out. Add hysteresis: enter when inside the zone, but exit only once clearly outside it.

```sql
-- True only when the device is more than 50 m outside the zone.
-- ST_Segmentize keeps the drawn edge when casting to geography.
SELECT NOT ST_DWithin(
  ST_Segmentize(z.area, 0.1)::geography,
  ST_SetSRID(ST_MakePoint(13.4500, 52.5208), 4326)::geography,
  50
) AS has_exited
FROM zones AS z
WHERE z.name = 'Berlin centre';
```

### Index the expression you query

An index on a geometry column does not serve a query that casts the column to `geography`. Index the exact expression that the query uses:

```sql
CREATE INDEX zones_area_geog_gix ON zones USING gist ((ST_Segmentize(area, 0.1)::geography));

SELECT id, name
FROM zones
WHERE ST_DWithin(ST_Segmentize(area, 0.1)::geography, ST_SetSRID(ST_MakePoint(13.4050, 52.5200), 4326)::geography, 500);
```

### Convert from a projected SRID

```sql
-- Source data is in UTM zone 33N (EPSG:32633): label it, then convert it
SELECT ST_AsText(
  ST_Transform(ST_SetSRID(ST_MakePoint(392000, 5820000), 32633), 4326),
  4
);
```

### Repair invalid polygons

Self-intersecting polygons can raise errors or give wrong answers. Check them on import:

```sql
SELECT ST_IsValidReason(g) AS problem,
       ST_AsText(ST_CollectionExtract(ST_MakeValid(g), 3)) AS repaired
FROM (SELECT ST_GeomFromText('POLYGON((0 0, 2 2, 2 0, 0 2, 0 0))', 4326) AS g) AS input
WHERE NOT ST_IsValid(g);
```

`ST_MakeValid` can change the shape or return a mixed collection. `ST_CollectionExtract(..., 3)` keeps only the polygons. Review repaired zones before using them for billing or compliance.

### Split large polygons

Country or coastline polygons have huge bounding boxes and thousands of vertices, so the index filters poorly and each exact check is slow. Query a subdivided copy:

```sql
CREATE TABLE zone_parts AS
SELECT id AS zone_id, ST_Subdivide(area, 128) AS part
FROM zones;

CREATE INDEX zone_parts_part_gix ON zone_parts USING gist (part);

-- DISTINCT: a point on a shared edge matches more than one part
SELECT DISTINCT zone_id
FROM zone_parts
WHERE ST_Covers(part, ST_SetSRID(ST_MakePoint(13.4094, 52.5208), 4326));
```

Rebuild the parts whenever the source zone changes.

## Anti-Patterns

```sql
-- BAD: computes the distance for every row, so the index is not used
SELECT id FROM places
WHERE ST_Distance(location, ST_SetSRID(ST_MakePoint(13.4050, 52.5200), 4326)::geography) < 2000;

-- BAD: 4326 geometry measures in degrees, so this is 2000 degrees and matches everything
SELECT id FROM places
WHERE ST_DWithin(location::geometry, ST_SetSRID(ST_MakePoint(13.4050, 52.5200), 4326), 2000);

-- BAD: latitude first. No error, but this point is in the sea off Yemen, not in Berlin
SELECT ST_SetSRID(ST_MakePoint(52.5200, 13.4050), 4326);

-- BAD: relabels UTM metres as degrees instead of converting them
SELECT ST_SetSRID(ST_SetSRID(ST_MakePoint(392000, 5820000), 32633), 4326);

-- BAD: ST_Buffer draws a polygon inside the circle, so points close to the 2000 m limit are missed
SELECT id FROM places
WHERE ST_Covers(ST_Buffer(ST_SetSRID(ST_MakePoint(13.4050, 52.5200), 4326)::geography, 2000), location);
```

Also avoid:

- Separate `lat` and `lon` float columns with a hand-written haversine filter. A spatial index cannot help.
- Measuring distance or area in Web Mercator (EPSG:3857). It is for map tiles; lengths are inflated by about 1.6 times at Berlin's latitude and more further north.
- `ST_Contains` for geofences where a point exactly on the boundary should count.

## Best Practices

- Validate ranges at the API boundary: longitude -180 to 180, latitude -90 to 90. This catches many swapped pairs, but not all of them.
- Run `ANALYZE` after bulk loads, then confirm the plan with `EXPLAIN (ANALYZE, BUFFERS)`. Look for the GiST index name, not `Seq Scan`. On small tables a sequential scan is normal.
- Return `ST_AsGeoJSON(location)` to clients rather than raw WKB.
- Treat location history as personal data: limit retention, restrict access, and avoid logging raw coordinates.
- Test with known distances and a point on a zone boundary, not only with points that are obviously inside.

## Related Skills

- `postgres-patterns` - General PostgreSQL indexing, RLS, and query tuning
- `database-migrations` - Adding columns and indexes safely on live tables
- `api-design` - Pagination and filtering for location endpoints
