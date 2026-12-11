function normalizeSettings(row) {
  return {
    base_delivery_charge: Number(row.base_delivery_charge),
    free_delivery_minimum: Number(row.free_delivery_minimum),
    per_km_charge: Number(row.per_km_charge),
    max_delivery_distance: Number(row.max_delivery_distance),
    delivery_area: row.delivery_area,
    express_delivery: Boolean(Number(row.express_delivery)),
    express_charge: Number(row.express_charge),
    estimated_delivery: row.estimated_delivery,
    store_latitude: row.store_latitude == null ? null : Number(row.store_latitude),
    store_longitude: row.store_longitude == null ? null : Number(row.store_longitude),
  };
}

function roundCurrency(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function haversineDistanceKm(latitude1, longitude1, latitude2, longitude2) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const latitudeDelta = radians(latitude2 - latitude1);
  const longitudeDelta = radians(longitude2 - longitude1);
  const a = Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(radians(latitude1)) * Math.cos(radians(latitude2)) *
    Math.sin(longitudeDelta / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function readCustomerCoordinate(value, field, min, max) {
  if (value == null || value === "") return null;
  const coordinate = Number(value);
  if (!Number.isFinite(coordinate) || coordinate < min || coordinate > max) {
    const error = new Error(`${field} is invalid.`);
    error.status = 400;
    throw error;
  }
  return coordinate;
}

function calculateDeliveryCharge(settings, {
  fulfillmentType,
  subtotal,
  discountAmount = 0,
  expressDelivery = false,
  latitude: rawLatitude,
  longitude: rawLongitude,
}) {
  if (fulfillmentType === "Pickup") {
    if (expressDelivery) {
      const error = new Error("Express delivery is only available for delivery orders.");
      error.status = 400;
      throw error;
    }
    return { delivery_charge: 0, delivery_distance_km: null, express_delivery: false };
  }

  const latitude = readCustomerCoordinate(rawLatitude, "Delivery latitude", -90, 90);
  const longitude = readCustomerCoordinate(rawLongitude, "Delivery longitude", -180, 180);
  if ((latitude == null) !== (longitude == null)) {
    const error = new Error("Delivery location must include both latitude and longitude.");
    error.status = 400;
    throw error;
  }

  if (expressDelivery && !settings.express_delivery) {
    const error = new Error("Express delivery is not currently available.");
    error.status = 400;
    throw error;
  }

  const hasCustomerLocation = latitude != null && longitude != null;
  const hasStoreLocation = settings.store_latitude != null && settings.store_longitude != null;
  const distance = hasCustomerLocation && hasStoreLocation
    ? Math.round((haversineDistanceKm(
      settings.store_latitude,
      settings.store_longitude,
      latitude,
      longitude,
    ) + Number.EPSILON) * 100) / 100
    : null;

  if (distance != null && settings.max_delivery_distance > 0 &&
      distance > settings.max_delivery_distance) {
    const error = new Error(`Delivery is available only within ${settings.max_delivery_distance} km.`);
    error.status = 400;
    throw error;
  }

  const discountedSubtotal = Math.max(0, roundCurrency(subtotal - discountAmount));
  const qualifiesForFreeDelivery = settings.free_delivery_minimum > 0 &&
    discountedSubtotal >= settings.free_delivery_minimum;
  const standardCharge = qualifiesForFreeDelivery
    ? 0
    : settings.base_delivery_charge + (distance == null ? 0 : distance * settings.per_km_charge);
  const expressCharge = expressDelivery ? settings.express_charge : 0;

  return {
    delivery_charge: roundCurrency(standardCharge + expressCharge),
    delivery_distance_km: distance,
    express_delivery: expressDelivery,
  };
}

function createStoreDeliverySettingsService(pool) {
  return {
    async getSettings() {
      const [rows] = await pool.execute(
        `SELECT base_delivery_charge, free_delivery_minimum, per_km_charge,
                max_delivery_distance, delivery_area, express_delivery, express_charge,
                estimated_delivery, store_latitude, store_longitude
         FROM store_delivery_settings WHERE id = 1`,
      );
      if (!rows[0]) throw new Error("Store delivery settings are not initialized.");
      return normalizeSettings(rows[0]);
    },

    async updateSettings(settings) {
      await pool.execute(
        `INSERT INTO store_delivery_settings
           (id, base_delivery_charge, free_delivery_minimum, per_km_charge,
            max_delivery_distance, delivery_area, express_delivery, express_charge,
            estimated_delivery, store_latitude, store_longitude)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           base_delivery_charge = VALUES(base_delivery_charge),
           free_delivery_minimum = VALUES(free_delivery_minimum),
           per_km_charge = VALUES(per_km_charge),
           max_delivery_distance = VALUES(max_delivery_distance),
           delivery_area = VALUES(delivery_area),
           express_delivery = VALUES(express_delivery),
           express_charge = VALUES(express_charge),
           estimated_delivery = VALUES(estimated_delivery),
           store_latitude = VALUES(store_latitude),
           store_longitude = VALUES(store_longitude)`,
        [
          settings.baseDeliveryCharge,
          settings.freeDeliveryMinimum,
          settings.perKmCharge,
          settings.maxDeliveryDistance,
          settings.deliveryArea,
          settings.expressDelivery ? 1 : 0,
          settings.expressCharge,
          settings.estimatedDelivery,
          settings.storeLatitude,
          settings.storeLongitude,
        ],
      );
      return {
        base_delivery_charge: settings.baseDeliveryCharge,
        free_delivery_minimum: settings.freeDeliveryMinimum,
        per_km_charge: settings.perKmCharge,
        max_delivery_distance: settings.maxDeliveryDistance,
        delivery_area: settings.deliveryArea,
        express_delivery: settings.expressDelivery,
        express_charge: settings.expressCharge,
        estimated_delivery: settings.estimatedDelivery,
        store_latitude: settings.storeLatitude,
        store_longitude: settings.storeLongitude,
      };
    },
  };
}

module.exports = {
  calculateDeliveryCharge,
  createStoreDeliverySettingsService,
};
