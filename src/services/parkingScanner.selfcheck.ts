/**
 * Self-check for the parts of the parking scanner that parse or rank
 * OpenStreetMap data. Deliberately dependency-free so it needs no test runner
 * and no @types/node:
 *
 *   npx tsx src/services/parkingScanner.selfcheck.ts
 *
 * It throws on the first failing batch, so a non-zero exit means a regression.
 */
import { parseChargePerHour, classifyParking, pickBestSpot } from './parkingScanner';
import { ParkingSpot } from '../types/parking';

let failures = 0;

function check(label: string, actual: unknown, expected: unknown): void {
  if (actual === expected) return;
  failures += 1;
  console.error(`FAIL  ${label}\n      expected: ${String(expected)}\n      actual:   ${String(actual)}`);
}

// --- parseChargePerHour: only ever trust an explicit per-hour price --------
check('€2.50/hour', parseChargePerHour('€2.50/hour'), 2.5);
check('1,80 EUR/1 hour (comma decimal)', parseChargePerHour('1,80 EUR/1 hour'), 1.8);
check('2 EUR/h', parseChargePerHour('2 EUR/h'), 2);
check('1.50 per hour', parseChargePerHour('1.50 per hour'), 1.5);
check('3.00/uur (Dutch)', parseChargePerHour('3.00/uur'), 3);
// The "2" in "2 hours" is a duration, not a price; the real price follows it.
check('free period then tariff', parseChargePerHour('first 2 hours free, then 1.50/h'), 1.5);
// No per-hour statement at all must be unknown, never a guess.
check('bare amount', parseChargePerHour('€1.50'), null);
check('per 20 min', parseChargePerHour('1 EUR/20 min'), null);
check('empty string', parseChargePerHour(''), null);
check('missing tag', parseChargePerHour(undefined), null);

// --- classifyParking: report what OSM states, flag what it does not --------
check('fee=no is free', classifyParking({ fee: 'no' }).type, 'free');
check('fee=no costs 0', classifyParking({ fee: 'no' }).pricePerHour, 0);
check('fee=yes with tariff', classifyParking({ fee: 'yes', charge: '2 EUR/h' }).type, 'paid');
check('tariff is read', classifyParking({ fee: 'yes', charge: '2 EUR/h' }).pricePerHour, 2);
// Paid, but no readable tariff: still paid, and the price stays unknown.
check('paid without tariff', classifyParking({ fee: 'yes' }).pricePerHour, null);
check('paid without tariff is flagged', classifyParking({ fee: 'yes' }).badge, 'PRICE UNKNOWN');
// A max stay means a disc zone whatever the fee tag says.
check('maxstay is a disc zone', classifyParking({ maxstay: '2 h' }).type, 'blue');
check(
  'maxstay is shown to the user',
  classifyParking({ maxstay: '2 h' }).venstertijden.includes('2 h'),
  true
);
check('parking:condition=disc', classifyParking({ 'parking:condition': 'disc' }).type, 'blue');
// Nothing stated at all is unknown - crucially NOT free.
check('no tags is unknown', classifyParking({}).type, 'unknown');
check('no tags has no price', classifyParking({}).pricePerHour, null);

// --- pickBestSpot: free > disc > cheapest stated > price unknown -----------
const spot = (over: Partial<ParkingSpot>): ParkingSpot => ({
  id: 'x',
  title: 'x',
  type: 'paid',
  pricePerHour: null,
  label: 'x',
  badge: 'x',
  distanceToDestMeters: 100,
  walkingTimeMinutes: 2,
  venstertijden: 'x',
  coordinate: { latitude: 0, longitude: 0 },
  color: '#000000',
  description: 'x',
  ...over,
});

check('no spots at all', pickBestSpot([]), null);
check(
  'a distant free spot beats a close paid one',
  pickBestSpot([
    spot({ id: 'paid', type: 'paid', pricePerHour: 1, distanceToDestMeters: 50 }),
    spot({ id: 'free', type: 'free', pricePerHour: 0, distanceToDestMeters: 700 }),
  ])?.id,
  'free'
);
check(
  'among free spots the nearest wins',
  pickBestSpot([
    spot({ id: 'far', type: 'free', distanceToDestMeters: 600 }),
    spot({ id: 'near', type: 'free', distanceToDestMeters: 120 }),
  ])?.id,
  'near'
);
check(
  'a disc zone beats paid',
  pickBestSpot([spot({ id: 'paid', type: 'paid', pricePerHour: 1 }), spot({ id: 'disc', type: 'blue' })])?.id,
  'disc'
);
check(
  'a stated tariff beats an unknown one, even further away',
  pickBestSpot([
    spot({ id: 'unknown', type: 'unknown', pricePerHour: null, distanceToDestMeters: 60 }),
    spot({ id: 'priced', type: 'paid', pricePerHour: 3.5, distanceToDestMeters: 400 }),
  ])?.id,
  'priced'
);
check(
  'cheapest stated tariff wins',
  pickBestSpot([
    spot({ id: 'dear', type: 'paid', pricePerHour: 4.5, distanceToDestMeters: 60 }),
    spot({ id: 'cheap', type: 'paid', pricePerHour: 1.5, distanceToDestMeters: 400 }),
  ])?.id,
  'cheap'
);
check(
  'only unknown prices left, so nearest wins',
  pickBestSpot([
    spot({ id: 'far', type: 'unknown', distanceToDestMeters: 500 }),
    spot({ id: 'near', type: 'unknown', distanceToDestMeters: 80 }),
  ])?.id,
  'near'
);

if (failures > 0) {
  throw new Error(`parkingScanner self-check: ${failures} assertion(s) failed`);
}
console.log('parkingScanner self-check: all assertions passed');
