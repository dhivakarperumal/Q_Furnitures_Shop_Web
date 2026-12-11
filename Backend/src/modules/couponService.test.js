const test = require("node:test");
const assert = require("node:assert/strict");
const { createCouponService } = require("./couponService");

function createPool(coupon, { orders = { order_count: 0, coupon_uses: 0 }, categories = [] } = {}) {
  return {
    async execute(sql) {
      if (sql.includes("FROM coupons c")) return [[coupon]];
      if (sql.includes("FROM orders")) return [[orders]];
      if (sql.includes("FROM products p")) return [categories];
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
}

test("validates product-scoped coupon discounts against eligible cart items only", async () => {
  const service = createCouponService(createPool({
    id: 8,
    code: "SAVE25",
    name: "Product discount",
    status: "active",
    is_current: 1,
    discount_type: "percentage",
    discount_value: 25,
    min_order_value: 100,
    usage_limit_global: null,
    usage_limit_per_customer: 1,
    usage_count: 0,
    coupon_scope: "specific_products",
    applicable_product_ids: "[1]",
    applicable_category_ids: "[]",
    applicable_subcategory_ids: "[]",
  }));

  const coupon = await service.applyForCheckout(" save25 ", "customer-1", [
    { product_id: 1, quantity: 2, price: 100 },
    { product_id: 2, quantity: 1, price: 50 },
  ]);

  assert.equal(coupon.code, "SAVE25");
  assert.equal(coupon.eligible_subtotal, 200);
  assert.equal(coupon.discount_amount, 50);
});

test("validates category-scoped coupon discounts against category IDs", async () => {
  const service = createCouponService(createPool({
    id: 9,
    code: "CHAIR10",
    name: "Category discount",
    status: "active",
    is_current: 1,
    discount_type: "fixed",
    discount_value: 10,
    min_order_value: 0,
    usage_limit_global: null,
    usage_limit_per_customer: 1,
    usage_count: 0,
    coupon_scope: "specific_categories",
    applicable_product_ids: "[]",
    applicable_category_ids: "[12]",
    applicable_subcategory_ids: "[]",
  }, {
    categories: [
      { product_id: 1, category_id: 12 },
      { product_id: 2, category_id: 15 },
    ],
  }));

  const coupon = await service.applyForCheckout("CHAIR10", "customer-1", [
    { product_id: 1, quantity: 1, price: 40 },
    { product_id: 2, quantity: 1, price: 30 },
  ]);

  assert.equal(coupon.eligible_subtotal, 40);
  assert.equal(coupon.discount_amount, 10);
});

test("rejects coupons that exceed the customer's usage limit", async () => {
  const service = createCouponService(createPool({
    id: 10,
    code: "ONCE",
    name: "One-time coupon",
    status: "active",
    is_current: 1,
    discount_type: "fixed",
    discount_value: 5,
    min_order_value: 0,
    usage_limit_global: null,
    usage_limit_per_customer: 1,
    usage_count: 1,
    coupon_scope: "all",
    applicable_product_ids: "[]",
    applicable_category_ids: "[]",
    applicable_subcategory_ids: "[]",
  }, {
    orders: { order_count: 1, coupon_uses: 1 },
  }));

  await assert.rejects(
    service.applyForCheckout("ONCE", "customer-1", [
      { product_id: 1, quantity: 1, price: 20 },
    ]),
    { status: 400, message: "You have already used this coupon the maximum number of times." },
  );
});

test("admin coupon listing exposes a date-aware effective status", async () => {
  let listQuery = "";
  const service = createCouponService({
    async execute(sql) {
      listQuery = sql;
      return [[{ id: 11, status: "active", effective_status: "expired" }]];
    },
  });

  const coupons = await service.list();

  assert.match(listQuery, /expiry_date < NOW\(\)/);
  assert.equal(coupons[0].status, "active");
  assert.equal(coupons[0].effective_status, "expired");
});
