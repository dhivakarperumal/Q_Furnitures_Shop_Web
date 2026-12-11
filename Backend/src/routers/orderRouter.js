const express = require("express");
const { requireAuthentication, requireAdmin } = require("../middleware/auth");
const crypto = require("node:crypto");
const { calculateCartTotals, normalizeOrder } = require("../modules/orderService");
const { calculateDeliveryCharge } = require("../modules/storeDeliverySettingsService");

function checkoutItems(cartItems) {
  return cartItems.map((item) => ({
    product_id: item.product_id,
    ...(item.combo_id == null ? {} : {
      combo_id: item.combo_id,
      combo_items: item.combo_items,
    }),
    quantity: item.quantity,
    variant_color: item.colorName || item.variant_color || "",
    variant_size: item.size || item.variant_size || "",
    price: Number(item.price),
  }));
}

function checkoutPayload(body, userId, cartItems, paymentMethod, taxSettings, coupon = null, delivery = null) {
  return {
    ...body,
    user_id: userId,
    order_type: "Shop",
    fulfillment_type: body.fulfillment_type == null ? "Delivery" : body.fulfillment_type,
    status: "Order Placed",
    discount_type: coupon?.discount_type || "percentage",
    discount_value: coupon?.discount_value || 0,
    coupon_code: coupon?.code || null,
    gst_rate: taxSettings.gst_rate,
    tax_mode: taxSettings.tax_mode,
    delivery_charge: delivery?.delivery_charge || 0,
    delivery_distance_km: delivery?.delivery_distance_km ?? null,
    express_delivery: delivery?.express_delivery || false,
    payment_method: paymentMethod,
    items: checkoutItems(cartItems),
  };
}

function getDeliveryFingerprint(body) {
  const fields = [
    body.fulfillment_type || "Delivery",
    body.express_delivery === true,
    body.delivery_latitude ?? "",
    body.delivery_longitude ?? "",
    body.street_address || body.address || "",
    body.city || "",
    body.district || "",
    body.state || "",
    body.country || "",
    body.zip_code || "",
  ].map((value) => String(value).trim());
  return crypto.createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function getCartFingerprint(cartItems) {
  const contents = cartItems
    .map((item) => {
      const parts = [item.id, item.product_id];
      if (item.combo_id != null) parts.push(item.combo_id);
      parts.push(
        item.quantity,
        item.price,
        item.colorName || item.variant_color || "",
        item.size || item.variant_size || "",
      );
      return parts.join(":");
    })
    .sort()
    .join("|");
  return crypto.createHash("sha256").update(contents).digest("hex");
}

function parseId(value) {
  if (!/^\d+$/.test(value) || Number(value) < 1) {
    const error = new Error("Order ID must be a positive integer.");
    error.status = 400;
    throw error;
  }
  return Number(value);
}

function couponFromPaymentOrder(gatewayOrder) {
  const notes = gatewayOrder.notes || {};
  const code = String(notes.coupon_code || "");
  if (!code) {
    if (Number(notes.coupon_discount_amount || 0) !== 0) {
      const error = new Error("The payment order has invalid coupon details. Please contact support.");
      error.status = 409;
      throw error;
    }
    return null;
  }

  const id = Number(notes.coupon_id);
  const discountType = notes.coupon_discount_type;
  const discountValue = Number(notes.coupon_discount_value);
  const discountAmount = Number(notes.coupon_discount_amount);
  if (!/^[A-Z0-9][A-Z0-9_-]{0,63}$/.test(code) ||
      !Number.isSafeInteger(id) || id < 1 ||
      !["percentage", "fixed"].includes(discountType) ||
      !Number.isFinite(discountValue) || discountValue <= 0 ||
      (discountType === "percentage" && discountValue > 100) ||
      !Number.isFinite(discountAmount) || discountAmount <= 0) {
    const error = new Error("The payment order has invalid coupon details. Please contact support.");
    error.status = 409;
    throw error;
  }
  return {
    id,
    code,
    discount_type: discountType,
    discount_value: discountValue,
    discount_amount: discountAmount,
  };
}

function createOrderRouter(
  orderService,
  cartService,
  razorpayService,
  taxSettingsService,
  couponService,
  deliverySettingsService,
) {
  const router = express.Router();
  const requireAdminAccess = [requireAuthentication, requireAdmin];

  async function getCheckoutItems(request) {
    if (Array.isArray(request.body?.buy_now_items)) {
      return cartService.resolveBuyNowItems(request.auth.user_id, request.body.buy_now_items);
    }
    return cartService.list(request.auth.user_id);
  }

  async function getAppliedCoupon(request, cartItems) {
    const code = request.body?.coupon_code;
    if (code == null || code === "") return null;
    if (!couponService) {
      const error = new Error("Coupon checkout is unavailable.");
      error.status = 503;
      throw error;
    }
    return couponService.applyForCheckout(code, request.auth.user_id, cartItems);
  }

  async function getDeliveryPricing(body, cartItems, coupon) {
    const settings = await deliverySettingsService.getSettings();
    const { subtotal } = calculateCartTotals(
      cartItems,
      0,
      "Tax Exclusive",
      Number(coupon?.discount_amount || 0),
    );
    return calculateDeliveryCharge(settings, {
      fulfillmentType: body.fulfillment_type == null ? "Delivery" : body.fulfillment_type,
      subtotal,
      discountAmount: Number(coupon?.discount_amount || 0),
      expressDelivery: body.express_delivery === true,
      latitude: body.delivery_latitude,
      longitude: body.delivery_longitude,
    });
  }

  function stripCheckoutMode(body) {
    const { buy_now_items, ...checkoutBody } = body || {};
    return checkoutBody;
  }

  router.post("/checkout", requireAuthentication, async (request, response, next) => {
    try {
      if (!request.body || typeof request.body !== "object" || Array.isArray(request.body)) {
        return response.status(400).json({ message: "Order data must be an object." });
      }
      if (!request.auth?.user_id) {
        return response.status(401).json({ message: "Sign in with a valid user account to check out." });
      }

      const cartItems = await getCheckoutItems(request);
      if (!cartItems.length) {
        return response.status(400).json({ message: "Your cart is empty." });
      }

      const coupon = await getAppliedCoupon(request, cartItems);
      const taxSettings = await taxSettingsService.getSettings();
      const delivery = await getDeliveryPricing(request.body, cartItems, coupon);
      const orderData = checkoutPayload(
        stripCheckoutMode(request.body),
        request.auth.user_id,
        cartItems,
        request.body.payment_method,
        {
          gst_rate: taxSettings.gst_enabled ? taxSettings.gst_rate : 0,
          tax_mode: taxSettings.tax_mode,
        },
        coupon,
        delivery,
      );
      normalizeOrder(orderData);
      const order = await orderService.create(orderData, {
        useCartPrices: true,
        ...(coupon ? { coupon } : {}),
      });
      return response.status(201).json(order);
    } catch (error) {
      if ([400, 404, 409, 502, 503].includes(error.status)) {
        return response.status(error.status).json({ message: error.message });
      }
      return next(error);
    }
  });

  router.post("/checkout/apply-coupon", requireAuthentication, async (request, response, next) => {
    try {
      if (!request.body || typeof request.body !== "object" || Array.isArray(request.body)) {
        return response.status(400).json({ message: "Coupon data must be an object." });
      }
      if (!request.auth?.user_id) {
        return response.status(401).json({ message: "Sign in to apply a coupon." });
      }
      if (typeof request.body.coupon_code !== "string" || !request.body.coupon_code.trim()) {
        return response.status(400).json({ message: "Enter a coupon code." });
      }
      const cartItems = await getCheckoutItems(request);
      const coupon = await getAppliedCoupon(request, cartItems);
      return response.json({
        coupon: {
          code: coupon.code,
          name: coupon.name,
          discount_type: coupon.discount_type,
          discount_value: coupon.discount_value,
          eligible_subtotal: coupon.eligible_subtotal,
          discount_amount: coupon.discount_amount,
        },
      });
    } catch (error) {
      if ([400, 401, 404, 409, 503].includes(error.status)) {
        return response.status(error.status).json({ message: error.message });
      }
      return next(error);
    }
  });

  router.post("/checkout/payment-order", requireAuthentication, async (request, response, next) => {
    try {
      if (!request.body || typeof request.body !== "object" || Array.isArray(request.body)) {
        return response.status(400).json({ message: "Order data must be an object." });
      }
      if (!request.auth?.user_id) {
        return response.status(401).json({ message: "Sign in with a valid user account to check out." });
      }

      const cartItems = await getCheckoutItems(request);
      const coupon = await getAppliedCoupon(request, cartItems);
      const taxSettings = await taxSettingsService.getSettings();
      const appliedTaxSettings = {
        gst_rate: taxSettings.gst_enabled ? taxSettings.gst_rate : 0,
        tax_mode: taxSettings.tax_mode,
      };
      const delivery = await getDeliveryPricing(request.body, cartItems, coupon);
      const orderData = checkoutPayload(
        stripCheckoutMode(request.body),
        request.auth.user_id,
        cartItems,
        "Online",
        appliedTaxSettings,
        coupon,
        delivery,
      );
      normalizeOrder(orderData);
      const totals = calculateCartTotals(
        cartItems,
        appliedTaxSettings.gst_rate,
        appliedTaxSettings.tax_mode,
        Number(coupon?.discount_amount || 0),
        delivery.delivery_charge,
      );
      const amount = Math.round(totals.totalAmount * 100);
      if (amount < 100) {
        return response.status(400).json({ message: "Online payment must be at least ₹1." });
      }
      const cartHash = getCartFingerprint(cartItems);
      const gatewayOrder = await razorpayService.createOrder(amount, crypto.randomUUID().replace(/-/g, ""), {
        user_id: String(request.auth.user_id),
        cart_hash: cartHash,
        gst_rate: String(appliedTaxSettings.gst_rate),
        tax_mode: appliedTaxSettings.tax_mode,
        fulfillment_type: orderData.fulfillment_type,
        coupon_code: coupon?.code || "",
        coupon_id: coupon ? String(coupon.id) : "",
        coupon_discount_amount: coupon ? String(coupon.discount_amount) : "0",
        coupon_discount_type: coupon?.discount_type || "",
        coupon_discount_value: coupon ? String(coupon.discount_value) : "0",
        delivery_charge: String(delivery.delivery_charge),
        delivery_distance_km: delivery.delivery_distance_km == null
          ? ""
          : String(delivery.delivery_distance_km),
        express_delivery: delivery.express_delivery ? "1" : "0",
        delivery_hash: getDeliveryFingerprint(request.body),
      });

      return response.status(201).json({
        key_id: razorpayService.getKeyId(),
        order_id: gatewayOrder.id,
        amount: gatewayOrder.amount,
        currency: gatewayOrder.currency,
      });
    } catch (error) {
      if ([400, 404, 409, 502, 503].includes(error.status)) {
        return response.status(error.status).json({ message: error.message });
      }
      return next(error);
    }
  });

  router.post("/checkout/verify-payment", requireAuthentication, async (request, response, next) => {
    try {
      if (!request.body || typeof request.body !== "object" || Array.isArray(request.body)) {
        return response.status(400).json({ message: "Payment data must be an object." });
      }
      const userId = request.auth?.user_id;
      if (!userId) {
        return response.status(401).json({ message: "Sign in with a valid user account to check out." });
      }

      const paymentId = request.body.razorpay_payment_id;
      if (typeof request.body.razorpay_order_id !== "string" ||
          typeof paymentId !== "string" ||
          typeof request.body.razorpay_signature !== "string") {
        return response.status(400).json({ message: "Razorpay payment details are incomplete." });
      }
      const existingOrder = await orderService.getByRazorpayPaymentId(paymentId);
      if (existingOrder) {
        if (String(existingOrder.user_id) !== String(userId)) {
          return response.status(409).json({ message: "This payment is already linked to another order." });
        }
        return response.json(existingOrder);
      }

      const cartItems = await getCheckoutItems({
        auth: { user_id: userId },
        body: request.body,
      });
      let coupon = null;
      let appliedTaxSettings;
      let fulfillmentType;
      let verifiedDelivery;
      const { payment, order: gatewayOrder } = await razorpayService.verifyPayment({
        orderId: request.body.razorpay_order_id,
        paymentId,
        signature: request.body.razorpay_signature,
        getExpectedAmount: (gatewayOrder) => {
          if (gatewayOrder.notes?.user_id !== String(userId) ||
              gatewayOrder.notes?.cart_hash !== getCartFingerprint(cartItems)) {
            const error = new Error("The cart changed after payment was started. Please contact support.");
            error.status = 409;
            throw error;
          }
          coupon = couponFromPaymentOrder(gatewayOrder);
          const gstRate = Number(gatewayOrder.notes?.gst_rate);
          const taxMode = gatewayOrder.notes?.tax_mode;
          const paymentFulfillmentType = gatewayOrder.notes?.fulfillment_type;
          const deliveryCharge = Number(gatewayOrder.notes?.delivery_charge);
          const deliveryDistance = gatewayOrder.notes?.delivery_distance_km === ""
            ? null
            : Number(gatewayOrder.notes?.delivery_distance_km);
          const expressDelivery = gatewayOrder.notes?.express_delivery === "1";
          if (!Number.isFinite(gstRate) || gstRate < 0 || gstRate > 100 ||
              !["Tax Exclusive", "Tax Inclusive"].includes(taxMode) ||
              !["Delivery", "Pickup"].includes(paymentFulfillmentType) ||
              !Number.isFinite(deliveryCharge) || deliveryCharge < 0 ||
              (deliveryDistance != null &&
                (!Number.isFinite(deliveryDistance) || deliveryDistance < 0 || deliveryDistance > 20015)) ||
              !["0", "1"].includes(gatewayOrder.notes?.express_delivery) ||
              gatewayOrder.notes?.delivery_hash !== getDeliveryFingerprint(request.body)) {
            const error = new Error("The payment order has invalid tax or delivery settings. Please contact support.");
            error.status = 409;
            throw error;
          }
          appliedTaxSettings = { gst_rate: gstRate, tax_mode: taxMode };
          fulfillmentType = paymentFulfillmentType;
          verifiedDelivery = {
            delivery_charge: deliveryCharge,
            delivery_distance_km: deliveryDistance,
            express_delivery: expressDelivery,
          };
          const totals = calculateCartTotals(
            cartItems,
            gstRate,
            taxMode,
            Number(coupon?.discount_amount || 0),
            deliveryCharge,
          );
          return Math.round(totals.totalAmount * 100);
        },
      });

      if (gatewayOrder.notes?.user_id !== String(userId) ||
          gatewayOrder.notes?.cart_hash !== getCartFingerprint(cartItems)) {
        return response.status(409).json({ message: "The cart changed after payment was started. Please contact support." });
      }

      const orderData = checkoutPayload(
        stripCheckoutMode({ ...request.body, fulfillment_type: fulfillmentType }),
        userId,
        cartItems,
        "Online",
        appliedTaxSettings,
        coupon,
        verifiedDelivery,
      );
      normalizeOrder(orderData);
      const paymentMethod = ["upi", "card"].includes(String(payment.method).toLowerCase())
        ? String(payment.method).toLowerCase() === "upi" ? "UPI" : "Card"
        : "Online";
      let order;
      try {
        order = await orderService.create(
          { ...orderData, payment_method: paymentMethod },
          {
            useCartPrices: true,
            paymentStatus: "Paid",
            razorpayOrderId: gatewayOrder.id,
            razorpayPaymentId: payment.id,
            ...(coupon ? { coupon } : {}),
            ...(coupon ? { couponSnapshot: true } : {}),
          },
        );
      } catch (error) {
        if (error.code !== "ER_DUP_ENTRY") throw error;
        order = await orderService.getByRazorpayPaymentId(payment.id);
        if (!order || String(order.user_id) !== String(userId)) throw error;
      }
      return response.status(201).json(order);
    } catch (error) {
      if ([400, 404, 409, 502, 503].includes(error.status)) {
        return response.status(error.status).json({ message: error.message });
      }
      return next(error);
    }
  });

  router.get("/mine", requireAuthentication, async (request, response, next) => {
    try {
      if (!request.auth?.user_id) {
        return response.status(401).json({ message: "Sign in with a valid user account to view your orders." });
      }
      return response.json(await orderService.listForUser(request.auth.user_id));
    } catch (error) {
      return next(error);
    }
  });

  router.get("/", ...requireAdminAccess, async (request, response, next) => {
    try {
      return response.json(await orderService.list(request.query.status));
    } catch (error) {
      return next(error);
    }
  });

  router.post("/", ...requireAdminAccess, async (request, response, next) => {
    try {
      const order = await orderService.create(request.body);
      return response.status(201).json(order);
    } catch (error) {
      if (error.status === 400 || error.status === 404 || error.status === 409) {
        return response.status(error.status).json({ message: error.message });
      }
      return next(error);
    }
  });

  router.put("/:id/status", ...requireAdminAccess, async (request, response, next) => {
    try {
      const order = await orderService.updateStatus(parseId(request.params.id), request.body);
      return response.json(order);
    } catch (error) {
      if ([400, 404, 409].includes(error.status)) {
        return response.status(error.status).json({ message: error.message });
      }
      return next(error);
    }
  });

  router.get("/:id", ...requireAdminAccess, async (request, response, next) => {
    try {
      const order = await orderService.getById(parseId(request.params.id));
      if (!order) return response.status(404).json({ message: "Order was not found." });
      return response.json(order);
    } catch (error) {
      if (error.status === 400) return response.status(400).json({ message: error.message });
      return next(error);
    }
  });

  return router;
}

module.exports = createOrderRouter;
