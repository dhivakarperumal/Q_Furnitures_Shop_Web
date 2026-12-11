const test = require("node:test");
const assert = require("node:assert/strict");
const {
  calculateOrderAmounts,
  calculateCartTotals,
  createOrderService,
  normalizeOrder,
} = require("./orderService");

const requiredContactAndItemFields = {
  customer_name: "Customer",
  customer_phone: "1234567890",
  payment_method: "Cash",
  items: [{ product_id: 1, quantity: 1 }],
};

test("calculates GST for exclusive and inclusive tax settings", () => {
  assert.deepEqual(
    calculateCartTotals([{ price: 118, quantity: 1 }], 18, "Tax Exclusive"),
    { subtotal: 118, discountAmount: 0, gstAmount: 21.24, totalAmount: 139.24 },
  );
  assert.deepEqual(
    calculateCartTotals([{ price: 118, quantity: 1 }], 18, "Tax Inclusive"),
    { subtotal: 118, discountAmount: 0, gstAmount: 18, totalAmount: 118 },
  );
  assert.deepEqual(
    calculateCartTotals([{ price: 118, quantity: 1 }], 0, "Tax Exclusive"),
    { subtotal: 118, discountAmount: 0, gstAmount: 0, totalAmount: 118 },
  );
});

test("inclusive GST is extracted from the amount after discount", () => {
  assert.deepEqual(
    calculateOrderAmounts(118, "percentage", 10, 18, "Tax Inclusive"),
    { discountAmount: 11.8, gstAmount: 16.2, totalAmount: 106.2 },
  );
});

test("coupon discounts can be applied only to eligible items while retaining their coupon type", () => {
  assert.deepEqual(
    calculateOrderAmounts(250, "percentage", 25, 18, "Tax Inclusive", 50),
    { discountAmount: 50, gstAmount: 30.51, totalAmount: 200 },
  );
});

test("exclusive GST is charged on the subtotal after a coupon discount", () => {
  assert.deepEqual(
    calculateCartTotals([{ price: 31500, quantity: 1 }], 12, "Tax Exclusive", 3150),
    {
      subtotal: 31500,
      discountAmount: 3150,
      gstAmount: 3402,
      totalAmount: 31752,
    },
  );
  assert.deepEqual(
    calculateOrderAmounts(31500, "percentage", 10, 12, "Tax Exclusive", 3150),
    { discountAmount: 3150, gstAmount: 3402, totalAmount: 31752 },
  );
});

test("delivery charges are added after GST without changing the taxable subtotal", () => {
  assert.deepEqual(
    calculateCartTotals([{ price: 100, quantity: 1 }], 10, "Tax Exclusive", 0, 25),
    { subtotal: 100, discountAmount: 0, gstAmount: 10, totalAmount: 135 },
  );
});

test("pickup orders need contact details but do not require or retain an address", () => {
  const order = normalizeOrder({
    ...requiredContactAndItemFields,
    fulfillment_type: "Pickup",
    street_address: "Old address",
    city: "Chennai",
  });

  assert.equal(order.fulfillmentType, "Pickup");
  assert.equal(order.streetAddress, "");
  assert.equal(order.city, "");
  assert.equal(order.zipCode, "");
  assert.equal(order.deliveryCharge, 0);
  assert.equal(order.expressDelivery, false);
});

test("delivery orders still require a complete delivery address", () => {
  assert.throws(
    () => normalizeOrder({
      ...requiredContactAndItemFields,
      fulfillment_type: "Delivery",
    }),
    { status: 400, message: "Street address is required." },
  );
});

test("moving an order to out for delivery requires tracking and courier details", async () => {
  const updates = [];
  const service = createOrderService({
    async execute(sql, values) {
      if (sql.includes("FROM orders WHERE id = ? LIMIT 1")) {
        return [[{ status: "Order Placed", tracking_number: null, courier_name: null, shipped_at: null }]];
      }
      if (sql.startsWith("UPDATE orders SET")) updates.push({ sql, values });
      throw new Error(`Unexpected query: ${sql}`);
    },
  });

  await assert.rejects(
    service.updateStatus(7, { status: "Out for Delivery" }),
    { status: 400, message: "Tracking number is required." },
  );
  assert.equal(updates.length, 0);
});

test("status changes after shipping require tracking and courier details again", async () => {
  const updates = [];
  const service = createOrderService({
    async execute(sql, values) {
      if (sql.includes("FROM orders WHERE id = ? LIMIT 1")) {
        return [[{
          status: "Out for Delivery",
          tracking_number: "AWB-OLD",
          courier_name: "Courier",
          shipped_at: "2026-12-10 10:00:00",
        }]];
      }
      if (sql.startsWith("UPDATE orders SET")) updates.push({ sql, values });
      throw new Error(`Unexpected query: ${sql}`);
    },
  });

  await assert.rejects(
    service.updateStatus(7, { status: "Packing", tracking_number: "AWB-NEW" }),
    { status: 400, message: "Courier name is required." },
  );
  assert.equal(updates.length, 0);
});
