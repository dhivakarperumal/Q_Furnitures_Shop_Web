const COUPON_COLUMNS = [
  "id",
  "code",
  "name",
  "description",
  "discount_type",
  "discount_value",
  "min_order_value",
  "DATE_FORMAT(start_date, '%Y-%m-%dT%H:%i') AS start_date",
  "DATE_FORMAT(expiry_date, '%Y-%m-%dT%H:%i') AS expiry_date",
  "usage_limit_global",
  "usage_limit_per_customer",
  "usage_count",
  "status",
  "coupon_scope",
  "applicable_product_ids",
  "applicable_category_ids",
  "applicable_subcategory_ids",
  "created_at",
  "updated_at",
].join(", ");

function checkoutError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function parseIdList(value) {
  if (Array.isArray(value)) return value.map(Number);
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(Number) : [];
  } catch {
    return [];
  }
}

function roundCurrency(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function createCouponService(pool) {
  async function getById(id) {
    const [rows] = await pool.execute(
      `SELECT ${COUPON_COLUMNS} FROM coupons WHERE id = ? LIMIT 1`,
      [id],
    );
    return rows[0] || null;
  }

  return {
    async list() {
      const [rows] = await pool.execute(
        `SELECT ${COUPON_COLUMNS},
                CASE
                  WHEN status <> 'active' THEN 'inactive'
                  WHEN start_date > NOW() THEN 'scheduled'
                  WHEN expiry_date < NOW() THEN 'expired'
                  ELSE 'active'
                END AS effective_status
         FROM coupons ORDER BY created_at DESC, id DESC`,
      );
      return rows;
    },

    getById,

    async applyForCheckout(code, userId, cartItems) {
      const normalizedCode = typeof code === "string" ? code.trim().toUpperCase() : "";
      if (!normalizedCode || normalizedCode.length > 64 || !/^[A-Z0-9][A-Z0-9_-]*$/.test(normalizedCode)) {
        throw checkoutError(400, "Enter a valid coupon code.");
      }
      if (!userId) throw checkoutError(401, "Sign in to apply a coupon.");
      if (!Array.isArray(cartItems) || cartItems.length === 0) {
        throw checkoutError(400, "Your cart is empty.");
      }

      const [couponRows] = await pool.execute(
        `SELECT c.*, (c.start_date <= NOW() AND c.expiry_date >= NOW()) AS is_current
         FROM coupons c WHERE UPPER(c.code) = ? LIMIT 1`,
        [normalizedCode],
      );
      const coupon = couponRows[0];
      if (!coupon) throw checkoutError(400, "This coupon code is not valid.");
      if (coupon.status !== "active") throw checkoutError(400, "This coupon is not active.");
      if (!Number(coupon.is_current)) throw checkoutError(400, "This coupon is not currently valid.");
      if (coupon.usage_limit_global != null &&
          Number(coupon.usage_count) >= Number(coupon.usage_limit_global)) {
        throw checkoutError(400, "This coupon has reached its usage limit.");
      }

      const subtotal = roundCurrency(cartItems.reduce((total, item) => {
        const price = Number(item?.price);
        const quantity = Number(item?.quantity);
        if (!Number.isFinite(price) || price < 0 || !Number.isSafeInteger(quantity) || quantity < 1) {
          throw checkoutError(409, "A cart item has invalid pricing or quantity.");
        }
        return total + roundCurrency(price * quantity);
      }, 0));
      if (subtotal < Number(coupon.min_order_value || 0)) {
        throw checkoutError(400, `This coupon requires a minimum order of ₹${Number(coupon.min_order_value).toFixed(2)}.`);
      }

      const [usageRows] = await pool.execute(
        `SELECT COUNT(*) AS order_count,
                SUM(CASE WHEN coupon_code = ? THEN 1 ELSE 0 END) AS coupon_uses
         FROM orders WHERE user_id = ?`,
        [normalizedCode, userId],
      );
      const usage = usageRows[0] || {};
      if (["first_order_only", "new_customers_only"].includes(coupon.coupon_scope) &&
          Number(usage.order_count) > 0) {
        throw checkoutError(400, "This coupon is only available to new customers.");
      }
      if (Number(usage.coupon_uses || 0) >= Number(coupon.usage_limit_per_customer || 1)) {
        throw checkoutError(400, "You have already used this coupon the maximum number of times.");
      }

      const productIds = [...new Set(cartItems
        .filter((item) => item?.combo_id == null && item?.product_id != null)
        .map((item) => Number(item.product_id))
        .filter((id) => Number.isSafeInteger(id) && id > 0))];
      const productIdsAllowed = new Set(parseIdList(coupon.applicable_product_ids));
      const categoryIdsAllowed = new Set(parseIdList(coupon.applicable_category_ids));
      const productCategories = new Map();
      if (productIds.length && categoryIdsAllowed.size) {
        const [categoryRows] = await pool.execute(
          `SELECT p.id AS product_id, c.id AS category_id
           FROM products p
           LEFT JOIN categories c ON LOWER(TRIM(c.name)) = LOWER(TRIM(p.category))
           WHERE p.id IN (${productIds.map(() => "?").join(",")})`,
          productIds,
        );
        for (const row of categoryRows) {
          productCategories.set(Number(row.product_id), Number(row.category_id));
        }
      }

      const eligibleItems = cartItems.filter((item) => {
        if (coupon.coupon_scope === "specific_products") {
          return item?.combo_id == null && productIdsAllowed.has(Number(item?.product_id));
        }
        if (coupon.coupon_scope === "specific_categories") {
          return item?.combo_id == null && categoryIdsAllowed.has(productCategories.get(Number(item?.product_id)));
        }
        return true;
      });
      const eligibleSubtotal = roundCurrency(eligibleItems.reduce(
        (total, item) => total + roundCurrency(Number(item.price) * Number(item.quantity)),
        0,
      ));
      if (eligibleSubtotal <= 0) {
        throw checkoutError(400, "This coupon does not apply to the items in your cart.");
      }

      const discountValue = Number(coupon.discount_value);
      const discountAmount = roundCurrency(Math.min(
        eligibleSubtotal,
        coupon.discount_type === "percentage"
          ? eligibleSubtotal * discountValue / 100
          : discountValue,
      ));

      return {
        id: Number(coupon.id),
        code: normalizedCode,
        name: coupon.name,
        discount_type: coupon.discount_type,
        discount_value: discountValue,
        min_order_value: Number(coupon.min_order_value || 0),
        usage_limit_global: coupon.usage_limit_global == null ? null : Number(coupon.usage_limit_global),
        usage_limit_per_customer: Number(coupon.usage_limit_per_customer || 1),
        usage_count: Number(coupon.usage_count || 0),
        status: coupon.status,
        coupon_scope: coupon.coupon_scope,
        applicable_product_ids: parseIdList(coupon.applicable_product_ids),
        applicable_category_ids: parseIdList(coupon.applicable_category_ids),
        applicable_subcategory_ids: parseIdList(coupon.applicable_subcategory_ids),
        updated_at: coupon.updated_at,
        eligible_subtotal: eligibleSubtotal,
        discount_amount: discountAmount,
      };
    },

    async create(coupon) {
      const [result] = await pool.execute(
        `INSERT INTO coupons
         (code, name, description, discount_type, discount_value, min_order_value,
          start_date, expiry_date, usage_limit_global, usage_limit_per_customer, status,
          coupon_scope, applicable_product_ids, applicable_category_ids, applicable_subcategory_ids)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          coupon.code,
          coupon.name,
          coupon.description,
          coupon.discount_type,
          coupon.discount_value,
          coupon.min_order_value,
          coupon.start_date,
          coupon.expiry_date,
          coupon.usage_limit_global,
          coupon.usage_limit_per_customer,
          coupon.status,
          coupon.coupon_scope,
          JSON.stringify(coupon.applicable_product_ids),
          JSON.stringify(coupon.applicable_category_ids),
          JSON.stringify(coupon.applicable_subcategory_ids),
        ],
      );
      return getById(result.insertId);
    },

    async update(id, coupon) {
      await pool.execute(
        `UPDATE coupons
         SET code = ?, name = ?, description = ?, discount_type = ?, discount_value = ?,
             min_order_value = ?, start_date = ?, expiry_date = ?, usage_limit_global = ?,
             usage_limit_per_customer = ?, status = ?, coupon_scope = ?,
             applicable_product_ids = ?, applicable_category_ids = ?, applicable_subcategory_ids = ?
         WHERE id = ?`,
        [
          coupon.code,
          coupon.name,
          coupon.description,
          coupon.discount_type,
          coupon.discount_value,
          coupon.min_order_value,
          coupon.start_date,
          coupon.expiry_date,
          coupon.usage_limit_global,
          coupon.usage_limit_per_customer,
          coupon.status,
          coupon.coupon_scope,
          JSON.stringify(coupon.applicable_product_ids),
          JSON.stringify(coupon.applicable_category_ids),
          JSON.stringify(coupon.applicable_subcategory_ids),
          id,
        ],
      );
      return getById(id);
    },

    async delete(id) {
      const [result] = await pool.execute("DELETE FROM coupons WHERE id = ?", [id]);
      return result.affectedRows > 0;
    },
  };
}

module.exports = { createCouponService };
