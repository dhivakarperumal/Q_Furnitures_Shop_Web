const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const createStoreDeliverySettingsRouter = require("./storeDeliverySettingsRouter");

test("public delivery settings are readable and admin changes are validated and saved", async (t) => {
  const secret = "store-delivery-settings-router-test-secret";
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  const saved = [];
  const settings = {
    base_delivery_charge: 20,
    free_delivery_minimum: 1000,
    per_km_charge: 5,
    max_delivery_distance: 15,
    delivery_area: "Local",
    express_delivery: true,
    express_charge: 50,
    estimated_delivery: "3-7 business days",
    store_latitude: 13,
    store_longitude: 80,
  };
  const app = express();
  app.use(express.json());
  app.use("/api/settings", createStoreDeliverySettingsRouter({
    async getSettings() {
      return settings;
    },
    async updateSettings(value) {
      saved.push(value);
      return { ...settings, ...{
        base_delivery_charge: value.baseDeliveryCharge,
        free_delivery_minimum: value.freeDeliveryMinimum,
        per_km_charge: value.perKmCharge,
        max_delivery_distance: value.maxDeliveryDistance,
        delivery_area: value.deliveryArea,
        express_delivery: value.expressDelivery,
        express_charge: value.expressCharge,
        estimated_delivery: value.estimatedDelivery,
        store_latitude: value.storeLatitude,
        store_longitude: value.storeLongitude,
      } };
    },
  }));
  app.use((error, request, response, next) => {
    response.status(error.status || 500).json({ message: error.message });
  });
  const server = app.listen(0);
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });
  await new Promise((resolve) => server.once("listening", resolve));

  const baseUrl = `http://127.0.0.1:${server.address().port}/api/settings/delivery`;
  const publicResponse = await fetch(`${baseUrl}/public`);
  assert.equal(publicResponse.status, 200);
  assert.deepEqual(await publicResponse.json(), settings);
  assert.equal((await fetch(baseUrl)).status, 401);

  const adminToken = jwt.sign({ role: "admin", user_id: "admin-user" }, secret);
  const headers = {
    authorization: `Bearer ${adminToken}`,
    "content-type": "application/json",
  };
  const payload = {
    base_delivery_charge: 25,
    free_delivery_minimum: 2000,
    per_km_charge: 4,
    max_delivery_distance: 25,
    delivery_area: "City",
    express_delivery: false,
    express_charge: 80,
    estimated_delivery: "2-4 business days",
    store_latitude: 13.1,
    store_longitude: 80.2,
  };
  const invalid = await fetch(baseUrl, {
    method: "PUT",
    headers,
    body: JSON.stringify({ ...payload, store_longitude: null }),
  });
  assert.equal(invalid.status, 400);

  const response = await fetch(baseUrl, {
    method: "PUT",
    headers,
    body: JSON.stringify(payload),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).base_delivery_charge, 25);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].storeLatitude, 13.1);
  assert.equal(saved[0].storeLongitude, 80.2);
});
