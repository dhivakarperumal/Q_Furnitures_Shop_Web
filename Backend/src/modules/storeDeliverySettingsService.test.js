const test = require("node:test");
const assert = require("node:assert/strict");
const {
  calculateDeliveryCharge,
  createStoreDeliverySettingsService,
} = require("./storeDeliverySettingsService");

const settings = {
  base_delivery_charge: 50,
  free_delivery_minimum: 1000,
  per_km_charge: 10,
  max_delivery_distance: 20,
  delivery_area: "Custom radius",
  express_delivery: true,
  express_charge: 75,
  estimated_delivery: "1-2 business days",
  store_latitude: 13,
  store_longitude: 80,
};

test("calculates base and distance charges from the saved store location", () => {
  const charge = calculateDeliveryCharge(settings, {
    fulfillmentType: "Delivery",
    subtotal: 500,
    latitude: 13.1,
    longitude: 80.1,
  });

  assert.equal(charge.delivery_distance_km, 15.52);
  assert.equal(charge.delivery_charge, 205.2);
  assert.equal(charge.express_delivery, false);
});

test("free delivery threshold removes standard charges but retains selected express charge", () => {
  const charge = calculateDeliveryCharge(settings, {
    fulfillmentType: "Delivery",
    subtotal: 1200,
    discountAmount: 200,
    expressDelivery: true,
    latitude: 13,
    longitude: 80,
  });

  assert.deepEqual(charge, {
    delivery_charge: 75,
    delivery_distance_km: 0,
    express_delivery: true,
  });
});

test("allows manual addresses without distance pricing and rejects out-of-range GPS locations", () => {
  assert.deepEqual(
    calculateDeliveryCharge(settings, { fulfillmentType: "Delivery", subtotal: 500 }),
    { delivery_charge: 50, delivery_distance_km: null, express_delivery: false },
  );
  assert.throws(
    () => calculateDeliveryCharge(settings, {
      fulfillmentType: "Delivery",
      subtotal: 500,
      latitude: 14,
      longitude: 80,
    }),
    { status: 400, message: "Delivery is available only within 20 km." },
  );
});

test("persists and normalizes delivery settings", async () => {
  let executed;
  const service = createStoreDeliverySettingsService({
    async execute(sql, values) {
      executed = { sql, values };
      return [{ affectedRows: 1 }, []];
    },
  });
  const input = {
    baseDeliveryCharge: 25,
    freeDeliveryMinimum: 5000,
    perKmCharge: 3.5,
    maxDeliveryDistance: 30,
    deliveryArea: "City",
    expressDelivery: true,
    expressCharge: 100,
    estimatedDelivery: "Next day",
    storeLatitude: 13.08,
    storeLongitude: 80.27,
  };

  assert.deepEqual(await service.updateSettings(input), {
    base_delivery_charge: 25,
    free_delivery_minimum: 5000,
    per_km_charge: 3.5,
    max_delivery_distance: 30,
    delivery_area: "City",
    express_delivery: true,
    express_charge: 100,
    estimated_delivery: "Next day",
    store_latitude: 13.08,
    store_longitude: 80.27,
  });
  assert.match(executed.sql, /INSERT INTO store_delivery_settings/);
  assert.deepEqual(executed.values, [25, 5000, 3.5, 30, "City", 1, 100, "Next day", 13.08, 80.27]);
});
