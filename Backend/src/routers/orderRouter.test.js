const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const createOrderRouter = require("./orderRouter");

test("checkout orders and Razorpay totals use server-side tax settings", async (t) => {
  const secret = "order-router-tax-test-secret";
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  const createdOrders = [];
  const createdOrderOptions = [];
  let gatewayOrderInput;
  let verifiedAmount;
  const app = express();
  app.use(express.json());
  app.use("/api/orders", createOrderRouter(
    {
      async create(order, options) {
        createdOrders.push(order);
        createdOrderOptions.push(options);
        return { order_id: "ORD0001" };
      },
      async getByRazorpayPaymentId() {
        return null;
      },
    },
    {
      async list() {
        return [{ id: 1, product_id: 7, quantity: 1, price: 118 }];
      },
    },
    {
      async createOrder(amount, receipt, notes) {
        gatewayOrderInput = {
          amount,
          receipt,
          notes,
          id: notes.fulfillment_type === "Pickup" ? "razorpay-pickup-order" : "razorpay-delivery-order",
        };
        return { id: gatewayOrderInput.id, amount, currency: "INR" };
      },
      getKeyId() {
        return "razorpay-test-key";
      },
      async verifyPayment({ orderId, getExpectedAmount }) {
        const order = { id: orderId, notes: gatewayOrderInput.notes };
        verifiedAmount = getExpectedAmount(order);
        return {
          payment: { id: "razorpay-pickup-payment", method: "upi" },
          order,
        };
      },
    },
    {
      async getSettings() {
        return { gst_enabled: true, gst_rate: 18, tax_mode: "Tax Inclusive" };
      },
    },
    {
      async applyForCheckout(code, userId, items) {
        assert.equal(userId, "customer-1");
        assert.equal(items.length, 1);
        assert.equal(code, "SAVE10");
        return {
          id: 5,
          code: "SAVE10",
          name: "Ten rupees off",
          discount_type: "fixed",
          discount_value: 10,
          min_order_value: 0,
          usage_limit_global: null,
          usage_limit_per_customer: 1,
          usage_count: 0,
          coupon_scope: "all",
          applicable_product_ids: [],
          applicable_category_ids: [],
          applicable_subcategory_ids: [],
          eligible_subtotal: 118,
          discount_amount: 10,
        };
      },
    },
    {
      async getSettings() {
        return {
          base_delivery_charge: 20,
          free_delivery_minimum: 0,
          per_km_charge: 0,
          max_delivery_distance: 15,
          delivery_area: "Local",
          express_delivery: false,
          express_charge: 0,
          estimated_delivery: "3-7 business days",
          store_latitude: null,
          store_longitude: null,
        };
      },
    },
  ));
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

  const token = jwt.sign({ role: "customer", user_id: "customer-1" }, secret);
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
  const body = {
    customer_name: "Customer",
    customer_phone: "1234567890",
    street_address: "1 Main Street",
    city: "Chennai",
    state: "Tamil Nadu",
    zip_code: "600001",
    fulfillment_type: "Delivery",
    payment_method: "Cash",
    gst_rate: 3,
    tax_mode: "Tax Exclusive",
    delivery_charge: 999,
  };
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/orders/checkout`;

  const cashOrder = await fetch(baseUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  assert.equal(cashOrder.status, 201);
  assert.equal(createdOrders[0].gst_rate, 18);
  assert.equal(createdOrders[0].tax_mode, "Tax Inclusive");
  assert.equal(createdOrders[0].fulfillment_type, "Delivery");
  assert.equal(createdOrders[0].delivery_charge, 20);

  const paymentOrder = await fetch(`${baseUrl}/payment-order`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  assert.equal(paymentOrder.status, 201);
  assert.equal(gatewayOrderInput.amount, 13800);
  assert.equal(gatewayOrderInput.notes.user_id, "customer-1");
  assert.match(gatewayOrderInput.notes.cart_hash, /^[a-f0-9]{64}$/);
  assert.equal(gatewayOrderInput.notes.gst_rate, "18");
  assert.equal(gatewayOrderInput.notes.tax_mode, "Tax Inclusive");
  assert.equal(gatewayOrderInput.notes.fulfillment_type, "Delivery");
  assert.equal(gatewayOrderInput.notes.delivery_charge, "20");

  const pickupBody = {
    customer_name: "Customer",
    customer_phone: "1234567890",
    fulfillment_type: "Pickup",
    payment_method: "Cash",
  };
  const pickupOrder = await fetch(baseUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(pickupBody),
  });
  assert.equal(pickupOrder.status, 201);
  assert.equal(createdOrders[1].fulfillment_type, "Pickup");

  const pickupPaymentOrder = await fetch(`${baseUrl}/payment-order`, {
    method: "POST",
    headers,
    body: JSON.stringify(pickupBody),
  });
  assert.equal(pickupPaymentOrder.status, 201);
  assert.equal(gatewayOrderInput.notes.fulfillment_type, "Pickup");
  const pickupPaymentOrderData = await pickupPaymentOrder.json();

  const verifiedPickup = await fetch(`${baseUrl}/verify-payment`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ...pickupBody,
      razorpay_order_id: pickupPaymentOrderData.order_id,
      razorpay_payment_id: "razorpay-pickup-payment",
      razorpay_signature: "signature",
    }),
  });
  assert.equal(verifiedPickup.status, 201);
  assert.equal(verifiedAmount, 11800);
  assert.equal(createdOrders[2].fulfillment_type, "Pickup");

  const applyCouponResponse = await fetch(`${baseUrl}/apply-coupon`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...pickupBody, coupon_code: "SAVE10" }),
  });
  assert.equal(applyCouponResponse.status, 200);
  assert.equal((await applyCouponResponse.json()).coupon.discount_amount, 10);

  const cashCouponOrder = await fetch(baseUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...pickupBody, coupon_code: "SAVE10" }),
  });
  assert.equal(cashCouponOrder.status, 201);
  assert.equal(createdOrders[3].discount_type, "fixed");
  assert.equal(createdOrders[3].discount_value, 10);
  assert.equal(createdOrders[3].coupon_code, "SAVE10");
  assert.equal(createdOrderOptions[3].coupon.discount_amount, 10);

  const couponPaymentOrder = await fetch(`${baseUrl}/payment-order`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...pickupBody, coupon_code: "SAVE10" }),
  });
  assert.equal(couponPaymentOrder.status, 201);
  assert.equal(gatewayOrderInput.amount, 10800);
  assert.equal(gatewayOrderInput.notes.coupon_code, "SAVE10");
  const couponPaymentOrderData = await couponPaymentOrder.json();
  const verifiedCouponOrder = await fetch(`${baseUrl}/verify-payment`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ...pickupBody,
      coupon_code: "SAVE10",
      razorpay_order_id: couponPaymentOrderData.order_id,
      razorpay_payment_id: "razorpay-coupon-payment",
      razorpay_signature: "signature",
    }),
  });
  assert.equal(verifiedCouponOrder.status, 201);
  assert.equal(verifiedAmount, 10800);
  assert.equal(createdOrders[4].coupon_code, "SAVE10");
  assert.equal(createdOrderOptions[4].couponSnapshot, true);
});
