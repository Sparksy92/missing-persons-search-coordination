/**
 * Geo-spatial utilities for the search coordination site.
 * Zero external runtime dependencies. Adapted from the preserved
 * halloween-tracking-app lib/geo.js (converted to ESM).
 */

const EARTH_RADIUS_METERS = 6371000;

function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

function toDegrees(rad) {
  return (rad * 180) / Math.PI;
}

export function calculateDistanceMeters(lat1, lon1, lat2, lon2) {
  const nLat1 = Number(lat1);
  const nLon1 = Number(lon1);
  const nLat2 = Number(lat2);
  const nLon2 = Number(lon2);

  if (
    Number.isNaN(nLat1) || Number.isNaN(nLon1) ||
    Number.isNaN(nLat2) || Number.isNaN(nLon2)
  ) {
    throw new TypeError('Invalid coordinates provided to calculateDistanceMeters');
  }

  if (nLat1 === nLat2 && nLon1 === nLon2) return 0;

  const phi1 = toRadians(nLat1);
  const phi2 = toRadians(nLat2);
  const deltaPhi = toRadians(nLat2 - nLat1);
  const deltaLambda = toRadians(nLon2 - nLon1);

  const sinHalfDeltaPhi = Math.sin(deltaPhi / 2);
  const sinHalfDeltaLambda = Math.sin(deltaLambda / 2);

  const a =
    sinHalfDeltaPhi * sinHalfDeltaPhi +
    Math.cos(phi1) * Math.cos(phi2) * sinHalfDeltaLambda * sinHalfDeltaLambda;

  const clampedA = Math.max(0, Math.min(1, a));
  const c = 2 * Math.atan2(Math.sqrt(clampedA), Math.sqrt(1 - clampedA));

  return Math.round(EARTH_RADIUS_METERS * c * 100) / 100;
}

const CARDINAL_POINTS_16 = [
  'N', 'NNE', 'NE', 'ENE',
  'E', 'ESE', 'SE', 'SSE',
  'S', 'SSW', 'SW', 'WSW',
  'W', 'WNW', 'NW', 'NNW'
];

export function degreesToCardinal(degrees) {
  const normalized = ((degrees % 360) + 360) % 360;
  const index = Math.round(normalized / 22.5) % 16;
  return CARDINAL_POINTS_16[index];
}

export function calculateBearing(lat1, lon1, lat2, lon2) {
  const nLat1 = Number(lat1);
  const nLon1 = Number(lon1);
  const nLat2 = Number(lat2);
  const nLon2 = Number(lon2);

  if (
    Number.isNaN(nLat1) || Number.isNaN(nLon1) ||
    Number.isNaN(nLat2) || Number.isNaN(nLon2)
  ) {
    throw new TypeError('Invalid coordinates provided to calculateBearing');
  }

  const phi1 = toRadians(nLat1);
  const phi2 = toRadians(nLat2);
  const deltaLambda = toRadians(nLon2 - nLon1);

  const y = Math.sin(deltaLambda) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(deltaLambda);

  const degrees = (toDegrees(Math.atan2(y, x)) + 360) % 360;
  return { degrees: Math.round(degrees * 10) / 10, cardinal: degreesToCardinal(degrees) };
}
