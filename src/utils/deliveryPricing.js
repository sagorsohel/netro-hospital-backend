import { getDistanceKm, validPoint } from "./geo.js";

/**
 * Delivery charge for the main branch's online orders.
 * Mode "flat": the same charge everywhere (pharmacies.delivery_charge).
 * Mode "per_km": base charge for the first base_km, then per_km_rate for every km after,
 *   never below min_charge, rounded UP to the next 5 taka; beyond max_km no delivery (pickup only).
 * The hospital admin sets these (Pharmacies page). The same function makes the app's quote and the order's bill.
 */
const num = (v, d = 0) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : d;
};

export const pricingFrom = (p) => ({
  mode: p?.deliveryPricingMode === "per_km" ? "per_km" : "flat",
  flatCharge: num(p?.deliveryCharge),
  baseCharge: num(p?.deliveryBaseCharge),
  baseKm: num(p?.deliveryBaseKm),
  perKmRate: num(p?.deliveryPerKmRate),
  minCharge: num(p?.deliveryMinCharge),
  maxKm: p?.deliveryMaxKm === null || p?.deliveryMaxKm === undefined || p?.deliveryMaxKm === "" ? null : num(p.deliveryMaxKm),
  roadFactor: num(p?.deliveryRoadFactor, 1.3) || 1.3,
  pharmacyLocation:
    p?.latitude !== null && p?.latitude !== undefined && p?.longitude !== null && p?.longitude !== undefined
      ? { lat: num(p.latitude), lng: num(p.longitude) }
      : null,
});

/** taka for a distance under these rules (no network) */
export const chargeForKm = (km, pr) => {
  const extraKm = Math.max(0, km - pr.baseKm);
  let charge = pr.baseCharge + extraKm * pr.perKmRate;
  charge = Math.max(charge, pr.minCharge);
  return Math.ceil(charge / 5) * 5;
};

/**
 * @param pharmacy  row with the pricing columns
 * @param point     { lat, lng } of the customer (needed in per_km mode)
 * @returns {{ deliverable, charge, distanceKm, source, mode, message?, snapshot }}
 */
export const quoteDelivery = async (pharmacy, point) => {
  const pr = pricingFrom(pharmacy);
  const snapshot = { mode: pr.mode, baseCharge: pr.baseCharge, baseKm: pr.baseKm, perKmRate: pr.perKmRate, minCharge: pr.minCharge, maxKm: pr.maxKm, flatCharge: pr.flatCharge };

  if (pr.mode === "flat") {
    // distance is still worked out when we have both points (for the staff), but it doesn't change the price
    let distanceKm = null;
    let source = null;
    if (pr.pharmacyLocation && validPoint(point)) {
      const d = await getDistanceKm(pr.pharmacyLocation, point, pr.roadFactor);
      distanceKm = d.km;
      source = d.source;
    }
    return { deliverable: true, charge: pr.flatCharge, distanceKm, source, mode: "flat", snapshot };
  }

  if (!pr.pharmacyLocation) {
    // admin chose per km but didn't set the pharmacy's location yet: don't block orders, use the base charge
    return {
      deliverable: true,
      charge: Math.max(pr.baseCharge, pr.minCharge),
      distanceKm: null,
      source: null,
      mode: "per_km",
      message: "Pharmacy location is not set yet, so the base delivery charge is used.",
      snapshot,
    };
  }
  if (!validPoint(point)) {
    return { deliverable: false, charge: null, distanceKm: null, source: null, mode: "per_km", message: "Pick your location on the map to see the delivery charge.", snapshot };
  }

  const d = await getDistanceKm(pr.pharmacyLocation, point, pr.roadFactor);
  if (pr.maxKm && d.km > pr.maxKm) {
    return {
      deliverable: false,
      charge: null,
      distanceKm: d.km,
      source: d.source,
      mode: "per_km",
      message: `Home delivery goes up to ${pr.maxKm} km. You are ${d.km} km away — please choose pickup.`,
      snapshot,
    };
  }
  return { deliverable: true, charge: chargeForKm(d.km, pr), distanceKm: d.km, source: d.source, mode: "per_km", snapshot };
};
