import { calculateDeliveryEta, haversineKm } from './eta.util';

describe('eta.util', () => {
  it('computes reasonable haversine distance', () => {
    const km = haversineKm(22.5726, 88.3639, 22.5826, 88.3739);
    expect(km).toBeGreaterThan(1.0);
    expect(km).toBeLessThan(2.0);
  });

  it('includes pickup buffer when order is not yet PICKED_UP', () => {
    const readyEta = calculateDeliveryEta({
      orderStatus: 'READY',
      riderLat: 22.5726,
      riderLng: 88.3639,
      restaurantLat: 22.5726,
      restaurantLng: 88.3639,
      deliveryLat: 22.5826,
      deliveryLng: 88.3739,
    });

    const pickedUpEta = calculateDeliveryEta({
      orderStatus: 'PICKED_UP',
      riderLat: 22.5726,
      riderLng: 88.3639,
      restaurantLat: 22.5726,
      restaurantLng: 88.3639,
      deliveryLat: 22.5826,
      deliveryLng: 88.3739,
    });

    expect(readyEta.eta_minutes).toBeGreaterThan(pickedUpEta.eta_minutes);
    expect(pickedUpEta.eta_minutes).toBeGreaterThanOrEqual(1);
  });
});
