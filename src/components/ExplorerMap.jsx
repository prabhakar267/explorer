import { useCallback, useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import 'leaflet.markercluster';
import 'leaflet.markercluster/dist/MarkerCluster.css';
import 'leaflet.markercluster/dist/MarkerCluster.Default.css';
import { config as maplibreConfig } from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';
import '@maplibre/maplibre-gl-leaflet'; // adds L.maplibreGL

// maplibre-gl 6 ships its worker as a separate module and locates it with
// `new URL('./maplibre-gl-worker.mjs', import.meta.url)`. That path does not
// exist next to Vite's bundled output (dev or build), so the worker 404s, no
// vector tiles are ever requested, and the basemap renders blank with no
// error. Point it at the worker Vite bundles for us instead.
maplibreConfig.WORKER_URL = maplibreWorkerUrl;

// OpenFreeMap serves vector basemaps with no API key, no account, and no
// request quota. Positron is a light, low-contrast style, which keeps the
// amber/gray site markers readable on top of it.
const BASEMAP_STYLE = 'https://tiles.openfreemap.org/styles/positron';
const BASEMAP_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, &copy; <a href="https://openfreemap.org/">OpenFreeMap</a>';

// The GL basemap is a single canvas rather than a GridLayer, so it does not
// feed a maxZoom into the map the way L.tileLayer did. Set it explicitly or
// Leaflet allows unbounded zoom.
const MAX_ZOOM = 19;

// Raster basemap for anyone who cannot run the vector one. maplibre-gl 6
// hard-requires WebGL2 and throws straight out of its constructor when the
// context cannot be created (hardware acceleration off, GPU blocklisted,
// Safari Lockdown Mode). That throw used to escape this component's effect,
// which unmounted the React tree and left a blank page instead of a map.
// OSM's standard tiles need no key and draw in a plain 2D canvas.
const RASTER_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const RASTER_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

// Positron labels places in the local language, stacking the transliteration
// over the native script ("India" above "भारत"). Prefer English everywhere
// instead. name:latin is only a transliteration ("Wien", not "Vienna"), so it
// sits behind the real English names as a fallback.
const ENGLISH_LABEL = [
  'coalesce',
  ['get', 'name:en'],
  ['get', 'name_en'],
  ['get', 'name:latin'],
  ['get', 'name'],
];

// Positron is a grayscale style, so its seas and lakes come out the same
// gray as land. Tint them a muted blue: saturated enough to read as water,
// pale enough that the amber/gray markers still dominate on the ocean-heavy
// UNESCO map. Rivers go a shade darker so they stay visible against lakes.
const WATER_FILL = 'hsl(205, 58%, 76%)';
const WATERWAY_LINE = 'hsl(205, 45%, 68%)';

// Patch the basemap style once it has loaded. Label layers keyed off whether
// the existing text-field reads a name field at all: shield layers show road
// numbers (`ref`) and must keep their own expression.
function applyBasemapOverrides(glMap) {
  const apply = () => {
    for (const layer of glMap.getStyle().layers) {
      const textField = layer.layout?.['text-field'];
      if (textField && JSON.stringify(textField).includes('name')) {
        glMap.setLayoutProperty(layer.id, 'text-field', ENGLISH_LABEL);
      }
      if (layer.type === 'fill' && layer['source-layer'] === 'water') {
        glMap.setPaintProperty(layer.id, 'fill-color', WATER_FILL);
      }
      if (layer.type === 'line' && layer['source-layer'] === 'waterway') {
        glMap.setPaintProperty(layer.id, 'line-color', WATERWAY_LINE);
      }
    }
  };
  if (glMap.isStyleLoaded()) apply();
  else glMap.once('style.load', apply);
}

// Add the vector basemap, degrading to raster tiles rather than taking the
// page down with it. Two failure modes, both of which left users with nothing:
// WebGL2 missing (throws synchronously from L.maplibreGL().addTo) and the
// style never arriving (async `error` event: blocked host, offline, outage).
function addBasemap(map) {
  const addRaster = () =>
    L.tileLayer(RASTER_URL, {
      attribution: RASTER_ATTRIBUTION,
      maxZoom: MAX_ZOOM,
    }).addTo(map);

  let basemap;
  let glMap;
  try {
    // maplibre-gl-leaflet overrides getAttribution() and ignores the usual
    // Leaflet `attribution` option: it reads customAttribution, else the
    // style's per-source attribution. Positron declares none, so passing it
    // here is what keeps the required OSM credit on the map.
    basemap = L.maplibreGL({
      style: BASEMAP_STYLE,
      attributionControl: { customAttribution: BASEMAP_ATTRIBUTION },
    }).addTo(map);
    glMap = basemap.getMaplibreMap();
  } catch (err) {
    console.error('Vector basemap unavailable, using raster tiles:', err);
    addRaster();
    return;
  }

  if (!glMap) {
    addRaster();
    return;
  }

  let degraded = false;
  glMap.on('error', (e) => {
    // Once the style is up, errors are individual tile/glyph hiccups that
    // maplibre retries; only a style that never loads means a blank canvas.
    if (degraded || glMap.isStyleLoaded()) return;
    degraded = true;
    console.error('Vector basemap failed to load, using raster tiles:', e?.error ?? e);
    map.removeLayer(basemap);
    addRaster();
  });

  applyBasemapOverrides(glMap);
}

const VISITED_STYLE = { fillColor: '#c47d2e', color: '#a8691f' };
const UNVISITED_STYLE = { fillColor: '#94a3b8', color: '#64748b' };

const BOUNDARY_BASE = { weight: 2, opacity: 0.9, fillOpacity: 0.18 };
const VISITED_BOUNDARY_STYLE = { ...BOUNDARY_BASE, ...VISITED_STYLE };
const UNVISITED_BOUNDARY_STYLE = { ...BOUNDARY_BASE, ...UNVISITED_STYLE };

// Dots are rendered as L.marker with a divIcon (DOM element in the marker
// pane) instead of L.circleMarker. The marker pane is only translated
// during zoom animations, never scaled, so the dot stays a fixed pixel
// size as the map zooms — circleMarkers, which live in the SVG/canvas
// overlay pane, visibly grow under flyTo animations.
const DOT_DIAMETER = 16;
function dotIcon(isVisited) {
  const { fillColor, color } = isVisited ? VISITED_STYLE : UNVISITED_STYLE;
  const html = `<span class="park-dot" style="background:${fillColor};border-color:${color};"></span>`;
  return L.divIcon({
    html,
    className: 'park-dot-wrapper',
    iconSize: [DOT_DIAMETER, DOT_DIAMETER],
    iconAnchor: [DOT_DIAMETER / 2, DOT_DIAMETER / 2],
  });
}

export default function ExplorerMap({
  sites,
  visited,
  keyField,
  onPreview,
  mapOptions,
  popupContent,
  boundaryLoader,
}) {
  const mapRef = useRef(null);
  const mapInstanceRef = useRef(null);
  const clusterRef = useRef(null);
  const markersRef = useRef(new Map());
  const boundaryLayersRef = useRef(new Map()); // site[keyField] -> L.GeoJSON layer
  const boundaryCacheRef = useRef(new Map()); // site[keyField] -> Promise<geojson | null>
  const boundaryLoaderRef = useRef(boundaryLoader);
  boundaryLoaderRef.current = boundaryLoader;
  const onPreviewRef = useRef(onPreview);
  onPreviewRef.current = onPreview;
  const popupHoverTimeoutRef = useRef(null);
  const visitedRef = useRef(visited);
  visitedRef.current = visited;

  const syncBoundaries = useCallback(() => {
    const map = mapInstanceRef.current;
    const cluster = clusterRef.current;
    const loader = boundaryLoaderRef.current;
    if (!map || !cluster || !loader) return;

    const layers = boundaryLayersRef.current;
    const cache = boundaryCacheRef.current;

    // markercluster keeps directly-rendered markers in its internal
    // _featureGroup; markers inside a cluster are not in that group. This
    // works for any marker type (circleMarker, etc.) — unlike checking
    // marker._icon, which only exists on HTML icon markers.
    const featureGroup = cluster._featureGroup;
    const wantedNames = new Set();
    let unclusteredCount = 0;

    markersRef.current.forEach((marker, key) => {
      if (!featureGroup?.hasLayer(marker)) return;
      unclusteredCount++;
      wantedNames.add(key);

      if (layers.has(key)) return;

      if (!cache.has(key)) {
        cache.set(
          key,
          Promise.resolve(loader(marker.siteData)).catch((err) => {
            console.error(`Failed to load boundary for ${key}:`, err);
            return null;
          })
        );
      }

      cache.get(key).then((geojson) => {
        if (!geojson) return;
        const currentMap = mapInstanceRef.current;
        const currentCluster = clusterRef.current;
        const currentMarker = markersRef.current.get(key);
        if (!currentMap || !currentCluster || !currentMarker) return;
        if (!currentCluster._featureGroup?.hasLayer(currentMarker)) return;
        if (layers.has(key)) return;

        const isVisited = visitedRef.current.has(key);
        const layer = L.geoJSON(geojson, {
          style: isVisited ? VISITED_BOUNDARY_STYLE : UNVISITED_BOUNDARY_STYLE,
        });

        // Make the polygon behave like the marker: hover opens the
        // marker's popup, click triggers the preview overlay. Stopping
        // propagation prevents the map's background click handler from
        // immediately closing the overlay we just opened.
        layer.on('mouseover', () => {
          clearTimeout(popupHoverTimeoutRef.current);
          currentMarker.openPopup();
        });
        layer.on('mouseout', () => {
          popupHoverTimeoutRef.current = setTimeout(
            () => currentMarker.closePopup(),
            300
          );
        });
        layer.on('click', (e) => {
          L.DomEvent.stopPropagation(e);
          onPreviewRef.current?.(key);
        });

        layer.addTo(currentMap);
        layers.set(key, layer);
      });
    });

    if (typeof window !== 'undefined' && window._explorerBoundaryDebug) {
      console.log(`[boundaries] sync: ${unclusteredCount} unclustered, ${layers.size} layers drawn`);
    }

    layers.forEach((layer, key) => {
      if (!wantedNames.has(key)) {
        layer.remove();
        layers.delete(key);
      }
    });
  }, []);

  // Initialize map
  useEffect(() => {
    if (mapInstanceRef.current) return;

    const mobileZoomAdjust = window.innerWidth <= 768 && mapOptions.zoom != null ? -1 : 0;
    const map = L.map(mapRef.current, {
      zoomControl: false,
      maxZoom: MAX_ZOOM,
      ...mapOptions,
      zoom: (mapOptions.zoom || 3) + mobileZoomAdjust,
    });

    addBasemap(map);

    const cluster = new L.MarkerClusterGroup({
      chunkedLoading: true,
      maxClusterRadius: 50,
      spiderfyOnMaxZoom: true,
      showCoverageOnHover: false,
      zoomToBoundsOnClick: true,
      iconCreateFunction: (c) => createClusterIcon(c, visited, keyField),
    });

    map.addLayer(cluster);
    map.on('click', () => onPreview(null));

    // Re-evaluate which markers are unclustered after every zoom/pan/cluster
    // animation so we can show or hide their boundary polygons accordingly.
    // animationend fires after cluster zoom animations; moveend covers pans
    // and the final settled zoom; zoomend is a belt-and-suspenders fallback
    // for the no-animation path.
    cluster.on('animationend', syncBoundaries);
    map.on('moveend', syncBoundaries);
    map.on('zoomend', syncBoundaries);

    mapInstanceRef.current = map;
    clusterRef.current = cluster;

    return () => {
      map.remove();
      mapInstanceRef.current = null;
      clusterRef.current = null;
      markersRef.current = new Map();
      boundaryLayersRef.current = new Map();
      boundaryCacheRef.current = new Map();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Create/update markers when sites change
  useEffect(() => {
    const cluster = clusterRef.current;
    if (!cluster || sites.length === 0) return;

    cluster.clearLayers();
    markersRef.current.clear();

    sites.forEach((site) => {
      const isVisited = visited.has(site[keyField]);
      const marker = L.marker([site.lat, site.lng], { icon: dotIcon(isVisited) });
      marker.siteData = site;
      marker.bindPopup(() => popupContent(site, visitedRef.current.has(site[keyField])), { closeButton: false });
      markersRef.current.set(site[keyField], marker);
      cluster.addLayer(marker);
    });

    // Event delegation on the cluster group
    cluster.off('click mouseover mouseout popupopen');

    cluster.on('click', (e) => {
      const site = e.layer?.siteData;
      if (site) {
        e.originalEvent?.stopPropagation?.();
        onPreview(site[keyField]);
      }
    });

    cluster.on('mouseover', (e) => {
      if (e.layer?.siteData) {
        clearTimeout(popupHoverTimeoutRef.current);
        e.layer.openPopup();
      }
    });

    cluster.on('mouseout', (e) => {
      if (e.layer?.siteData) {
        popupHoverTimeoutRef.current = setTimeout(() => e.layer.closePopup(), 300);
      }
    });

    cluster.on('popupopen', (e) => {
      const el = e.popup.getElement();
      if (!el) return;
      el.addEventListener('mouseenter', () => clearTimeout(popupHoverTimeoutRef.current));
      el.addEventListener('mouseleave', () => {
        popupHoverTimeoutRef.current = setTimeout(() => e.popup._source?.closePopup(), 100);
      });
    });

    syncBoundaries();
  }, [sites]); // eslint-disable-line react-hooks/exhaustive-deps

  // Update marker styles when visited state changes
  useEffect(() => {
    markersRef.current.forEach((marker, key) => {
      marker.setIcon(dotIcon(visited.has(key)));
    });
    boundaryLayersRef.current.forEach((layer, key) => {
      const style = visited.has(key) ? VISITED_BOUNDARY_STYLE : UNVISITED_BOUNDARY_STYLE;
      layer.setStyle(style);
    });
    if (clusterRef.current) {
      clusterRef.current.options.iconCreateFunction = (c) => createClusterIcon(c, visited, keyField);
      clusterRef.current.refreshClusters();
    }
  }, [visited]);

  // Expose an imperative focus method. Given a site, fly to its boundary
  // polygon if we have one (so the entire polygon fits the visible map
  // area), otherwise fall back to a fixed zoom centred on the site's
  // coords. Padding accounts for the side overlay that covers ~40% of the
  // screen on the right.
  useEffect(() => {
    const isMobile = () => window.innerWidth <= 768;

    window._explorerMapFocusSite = async (site) => {
      const map = mapInstanceRef.current;
      if (!map || !site) return;

      const mobile = isMobile();
      const mapSize = map.getSize();

      // On desktop, overlay is 40% width on the right.
      // On mobile, overlay is 70% height from the bottom.
      const fitOpts = {
        animate: true,
        duration: 1.0,
        paddingTopLeft: [20, 20],
        paddingBottomRight: mobile
          ? [20, Math.round(mapSize.y * 0.6) + 20]
          : [Math.round(mapSize.x * 0.4) + 20, 20],
        maxZoom: 12,
      };

      const loader = boundaryLoaderRef.current;
      if (loader) {
        const cache = boundaryCacheRef.current;
        if (!cache.has(site[keyField])) {
          cache.set(
            site[keyField],
            Promise.resolve(loader(site)).catch(() => null)
          );
        }
        const geojson = await cache.get(site[keyField]);
        if (geojson) {
          const bounds = L.geoJSON(geojson).getBounds();
          if (bounds.isValid()) {
            map.flyToBounds(bounds, fitOpts);
            return;
          }
        }
      }

      const targetZoom = mobile ? 6 : 8;
      const sitePoint = map.project([site.lat, site.lng], targetZoom);
      if (mobile) {
        // Bottom sheet = 60% of viewport. Visible strip = top 40%.
        // Place the site at the vertical center of the visible strip.
        const sheetFraction = 0.6;
        const visibleCenterY = (mapSize.y * (1 - sheetFraction)) / 2;
        const mapCenterY = mapSize.y / 2;
        const offsetY = mapCenterY - visibleCenterY;
        const adjusted = map.unproject(
          [sitePoint.x, sitePoint.y + offsetY],
          targetZoom
        );
        map.flyTo(adjusted, targetZoom, { animate: true, duration: 1.0 });
      } else {
        const offsetX = mapSize.x * 0.2;
        const adjusted = map.unproject(
          [sitePoint.x + offsetX, sitePoint.y],
          targetZoom
        );
        map.flyTo(adjusted, targetZoom, { animate: true, duration: 1.0 });
      }
    };

    return () => {
      delete window._explorerMapFocusSite;
    };
  }, []);

  return <div ref={mapRef} className="explorer-map" />;
}

function lerpColor(r1, g1, b1, r2, g2, b2, t) {
  return [
    Math.round(r1 + (r2 - r1) * t),
    Math.round(g1 + (g2 - g1) * t),
    Math.round(b1 + (b2 - b1) * t),
  ];
}

function createClusterIcon(cluster, visited, keyField) {
  const markers = cluster.getAllChildMarkers();
  const childCount = cluster.getChildCount();

  let visitedCount = 0;
  for (const marker of markers) {
    if (marker.siteData && visited.has(marker.siteData[keyField])) {
      visitedCount++;
    }
  }

  const ratio = childCount > 0 ? visitedCount / childCount : 0;

  // Blend from gray (0%) to amber (100%)
  const [r, g, b] = lerpColor(148, 163, 184, 196, 125, 46, ratio);
  const [ri, gi, bi] = lerpColor(100, 116, 139, 168, 105, 31, ratio);

  const size = childCount < 10 ? 36 : childCount < 100 ? 44 : 52;
  const innerSize = size - 10;
  const fontSize = childCount < 10 ? 12 : childCount < 100 ? 13 : 14;

  return new L.DivIcon({
    html: `<div style="background-color: rgba(${r}, ${g}, ${b}, 0.6); width: ${size}px; height: ${size}px; border-radius: ${size / 2}px; display: flex; align-items: center; justify-content: center;"><div style="background-color: rgba(${ri}, ${gi}, ${bi}, 0.7); width: ${innerSize}px; height: ${innerSize}px; border-radius: ${innerSize / 2}px; display: flex; align-items: center; justify-content: center;"><span style="color: white; font-weight: bold; font-size: ${fontSize}px;">${childCount}</span></div></div>`,
    className: 'marker-cluster-custom',
    iconSize: new L.Point(size, size),
  });
}
