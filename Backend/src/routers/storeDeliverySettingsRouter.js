const express = require("express");
const { requireAuthentication, requireAdmin } = require("../middleware/auth");

const DELIVERY_AREAS = new Set(["Local", "City", "Custom radius"]);

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function readAmount(value, field, max = 9999999999.99) {
  if ((typeof value !== "number" && typeof value !== "string") ||
      (typeof value === "string" && !value.trim())) {
    throw badRequest(`${field} must be a non-negative number.`);
  }
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0 || amount > max) {
    throw badRequest(`${field} must be between 0 and ${max}.`);
  }
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

function readCoordinate(value, field, min, max) {
  if (value == null || value === "") return null;
  const coordinate = Number(value);
  if (!Number.isFinite(coordinate) || coordinate < min || coordinate > max) {
    throw badRequest(`${field} must be between ${min} and ${max}.`);
  }
  return coordinate;
}

function normalizeSettings(body) {
  const deliveryArea = body.delivery_area;
  if (!DELIVERY_AREAS.has(deliveryArea)) {
    throw badRequest("Delivery service area is invalid.");
  }
  if (typeof body.express_delivery !== "boolean") {
    throw badRequest("express_delivery must be true or false.");
  }
  if (typeof body.estimated_delivery !== "string" ||
      !body.estimated_delivery.trim() ||
      body.estimated_delivery.trim().length > 100) {
    throw badRequest("Estimated delivery must be 1 to 100 characters.");
  }

  const storeLatitude = readCoordinate(body.store_latitude, "Store latitude", -90, 90);
  const storeLongitude = readCoordinate(body.store_longitude, "Store longitude", -180, 180);
  if ((storeLatitude == null) !== (storeLongitude == null)) {
    throw badRequest("Enter both store latitude and longitude to enable distance-based delivery.");
  }

  return {
    baseDeliveryCharge: readAmount(body.base_delivery_charge, "Base delivery charge"),
    freeDeliveryMinimum: readAmount(body.free_delivery_minimum, "Free delivery minimum"),
    perKmCharge: readAmount(body.per_km_charge, "Charge per kilometre"),
    maxDeliveryDistance: readAmount(body.max_delivery_distance, "Maximum delivery distance", 20015),
    deliveryArea,
    expressDelivery: body.express_delivery,
    expressCharge: readAmount(body.express_charge, "Express delivery charge"),
    estimatedDelivery: body.estimated_delivery.trim(),
    storeLatitude,
    storeLongitude,
  };
}

function createStoreDeliverySettingsRouter(settingsService) {
  const router = express.Router();

  router.get("/delivery/public", async (request, response, next) => {
    try {
      return response.json(await settingsService.getSettings());
    } catch (error) {
      return next(error);
    }
  });

  router.get("/delivery", requireAuthentication, requireAdmin, async (request, response, next) => {
    try {
      return response.json(await settingsService.getSettings());
    } catch (error) {
      return next(error);
    }
  });

  router.put("/delivery", requireAuthentication, requireAdmin, async (request, response, next) => {
    try {
      return response.json(await settingsService.updateSettings(normalizeSettings(request.body || {})));
    } catch (error) {
      if (error.status === 400) return response.status(400).json({ message: error.message });
      return next(error);
    }
  });

  return router;
}

module.exports = createStoreDeliverySettingsRouter;
module.exports.normalizeSettings = normalizeSettings;
