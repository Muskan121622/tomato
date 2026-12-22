export interface EtaResult {
  distance_km: number;
  eta_minutes: number;
  eta_iso: string;
}

const EARTH_RADIUS_KM = 6371;
const ROAD_TORTUOSITY_FACTOR = 1.3;
const AVG_CITY_SPEED_KMH = 22;

export function haversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export function calculateDeliveryEta(params: {
  orderStatus: string;
  riderLat: number;
  riderLng: number;
  restaurantLat: number;
  restaurantLng: number;
  deliveryLat: number;
  deliveryLng: number;
}): EtaResult {
  let straightKm = 0;
  let pickupBufferMin = 0;

  if (params.orderStatus === 'PICKED_UP') {
    straightKm = haversineKm(
      params.riderLat,
      params.riderLng,
      params.deliveryLat,
      params.deliveryLng,
    );
  } else {
    // Rider -> Restaurant -> Customer
    straightKm =
      haversineKm(
        params.riderLat,
        params.riderLng,
        params.restaurantLat,
        params.restaurantLng,
      ) +
      haversineKm(
        params.restaurantLat,
        params.restaurantLng,
        params.deliveryLat,
        params.deliveryLng,
      );
    pickupBufferMin = 3;
  }

  const roadKm = Number((straightKm * ROAD_TORTUOSITY_FACTOR).toFixed(2));
  const travelMinutes = (roadKm / AVG_CITY_SPEED_KMH) * 60;
  const etaMinutes = Math.max(1, Math.round(travelMinutes + pickupBufferMin));
  const etaIso = new Date(Date.now() + etaMinutes * 60_000).toISOString();

  return {
    distance_km: roadKm,
    eta_minutes: etaMinutes,
    eta_iso: etaIso,
  };
}
