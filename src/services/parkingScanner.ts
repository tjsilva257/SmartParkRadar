import { Coordinate, ParkingSpot, ParkingType } from '../types/parking';
import { getDistanceInMeters } from '../utils/distance';

/** How far from the destination we look for parking. The map draws this same radius. */
export const PARKING_SEARCH_RADIUS_METERS = 750;

const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
const OVERPASS_TIMEOUT_MS = 20000;
/** Average walking pace used for the walk-from-the-car estimate, in meters per minute. */
const WALKING_METERS_PER_MINUTE = 75;
/** access values that mean the public cannot park here. */
const BLOCKED_ACCESS = new Set(['private', 'no', 'permit', 'residents']);
const DISC_ZONE_HINT = /disc|blue|blauwe/;

interface OverpassElement {
  id?: number;
  type?: string;
  lat?: number;
  lon?: number;
  center?: { lat?: number; lon?: number };
  tags?: Record<string, string>;
}

export interface ParkingClass {
  type: ParkingType;
  pricePerHour: number | null;
  label: string;
  badge: string;
  color: string;
  venstertijden: string;
}

/**
 * Reads an hourly price out of an OpenStreetMap `charge` tag, which is free text
 * ("€2.50/hour", "1,80 EUR/1 hour", "2 EUR/h"). Returns null when the tag is
 * missing or does not state a per-hour price, so callers show "price unknown"
 * instead of guessing. Requires an explicit "/" or "per" so that text like
 * "first 2 hours free, then 1.50/h" cannot be misread as €2.
 */
export function parseChargePerHour(charge?: string): number | null {
  if (!charge) return null;
  const match = charge
    .toLowerCase()
    .match(/(\d+(?:[.,]\d{1,2})?)\s*(?:€|eur|euro)?\s*(?:\/|per\s)\s*(?:1\s*)?(?:h\b|hour|uur)/);
  if (!match) return null;
  const value = Number(match[1].replace(',', '.'));
  if (!Number.isFinite(value) || value < 0 || value > 100) return null;
  return value;
}

/**
 * Turns OpenStreetMap tags into the fields the UI shows. Anything OSM does not
 * state is reported as unknown - nothing here is invented.
 */
export function classifyParking(tags: Record<string, string>): ParkingClass {
  const fee = (tags.fee || '').toLowerCase();
  const isFree = fee === 'no' || fee === 'free';
  const isPaid = fee === 'yes' || Boolean(tags.charge);
  const pricePerHour = parseChargePerHour(tags.charge);
  const hours = tags.opening_hours || '';
  const maxstay = tags.maxstay || tags['parking:condition:maxstay'] || '';
  const condition = `${tags['parking:condition'] || ''} ${tags['parking:condition:both'] || ''}`;

  if (maxstay || DISC_ZONE_HINT.test(condition.toLowerCase())) {
    return {
      type: 'blue',
      pricePerHour: isFree ? 0 : pricePerHour,
      label: 'DISC',
      badge: 'BLUE ZONE',
      color: '#2563eb',
      venstertijden:
        [maxstay ? `Max stay ${maxstay}` : 'Parking disc required', hours].filter(Boolean).join(' · '),
    };
  }

  if (isFree) {
    return {
      type: 'free',
      pricePerHour: 0,
      label: 'FREE',
      badge: 'FREE',
      color: '#10b981',
      venstertijden: hours ? `Free · ${hours}` : 'Free according to OpenStreetMap',
    };
  }

  if (isPaid) {
    return {
      type: 'paid',
      pricePerHour,
      label: pricePerHour === null ? 'PAID' : `€${pricePerHour.toFixed(2)}/h`,
      badge: pricePerHour === null ? 'PRICE UNKNOWN' : 'PAID',
      color: '#f59e0b',
      venstertijden: [
        pricePerHour === null ? 'Tariff not recorded in OpenStreetMap' : `€${pricePerHour.toFixed(2)} per hour`,
        hours,
      ]
        .filter(Boolean)
        .join(' · '),
    };
  }

  return {
    type: 'unknown',
    pricePerHour: null,
    label: 'P',
    badge: 'FEE UNKNOWN',
    color: '#64748b',
    venstertijden: hours || 'OpenStreetMap does not say whether this costs money',
  };
}

function describeParking(tags: Record<string, string>): string {
  const parts: string[] = [];
  if (tags.parking) parts.push(tags.parking.replace(/_/g, ' '));
  if (tags.capacity) parts.push(`${tags.capacity} spaces`);
  if (tags.covered === 'yes') parts.push('covered');
  if (tags.surface) parts.push(tags.surface.replace(/_/g, ' '));
  return parts.length > 0 ? `${parts.join(' · ')} (OpenStreetMap)` : 'Parking recorded in OpenStreetMap';
}

function toSpot(el: OverpassElement, center: Coordinate): ParkingSpot | null {
  const tags = el.tags || {};
  if (BLOCKED_ACCESS.has((tags.access || '').toLowerCase())) return null;

  // Nodes carry lat/lon; ways and relations carry a computed center.
  const latitude = el.lat ?? el.center?.lat;
  const longitude = el.lon ?? el.center?.lon;
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return null;

  const distanceToDestMeters = getDistanceInMeters(center.latitude, center.longitude, latitude, longitude);
  if (distanceToDestMeters > PARKING_SEARCH_RADIUS_METERS) return null;

  const klass = classifyParking(tags);
  return {
    id: `osm_${el.type || 'node'}_${el.id ?? `${latitude}_${longitude}`}`,
    title: tags.name || 'Unnamed parking',
    type: klass.type,
    pricePerHour: klass.pricePerHour,
    label: klass.label,
    badge: klass.badge,
    distanceToDestMeters,
    walkingTimeMinutes: Math.max(1, Math.round(distanceToDestMeters / WALKING_METERS_PER_MINUTE)),
    venstertijden: klass.venstertijden,
    coordinate: { latitude, longitude },
    color: klass.color,
    description: describeParking(tags),
  };
}

/**
 * Free first, then disc zones, then the cheapest stated tariff, and last the
 * ones whose price OpenStreetMap does not record. Distance breaks every tie.
 */
export function pickBestSpot(spots: ParkingSpot[]): ParkingSpot | null {
  const byDistance = (a: ParkingSpot, b: ParkingSpot) => a.distanceToDestMeters - b.distanceToDestMeters;
  const nearestOf = (type: ParkingType) => spots.filter((s) => s.type === type).sort(byDistance)[0];

  const free = nearestOf('free');
  if (free) return free;

  const disc = nearestOf('blue');
  if (disc) return disc;

  const priced = spots
    .filter((s) => s.pricePerHour !== null)
    .sort((a, b) => (a.pricePerHour as number) - (b.pricePerHour as number) || byDistance(a, b));
  if (priced.length > 0) return priced[0];

  return [...spots].sort(byDistance)[0] ?? null;
}

/**
 * Looks up real public parking around a point from OpenStreetMap via Overpass.
 * Rejects on network or server failure instead of returning invented spots -
 * the caller must tell the user the lookup failed.
 */
export async function scanNearbyParkingSpots(
  center: Coordinate
): Promise<{ spots: ParkingSpot[]; optimalSpot: ParkingSpot | null }> {
  const around = `around:${PARKING_SEARCH_RADIUS_METERS},${center.latitude},${center.longitude}`;
  const query = `[out:json][timeout:20];(node["amenity"="parking"](${around});way["amenity"="parking"](${around}););out center tags 60;`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), OVERPASS_TIMEOUT_MS);

  let elements: OverpassElement[];
  try {
    const res = await fetch(`${OVERPASS_URL}?data=${encodeURIComponent(query)}`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Overpass returned ${res.status}`);
    const data = await res.json();
    elements = Array.isArray(data?.elements) ? data.elements : [];
  } finally {
    clearTimeout(timeoutId);
  }

  const spots = elements
    .map((el) => toSpot(el, center))
    .filter((s): s is ParkingSpot => s !== null);

  return { spots, optimalSpot: pickBestSpot(spots) };
}
