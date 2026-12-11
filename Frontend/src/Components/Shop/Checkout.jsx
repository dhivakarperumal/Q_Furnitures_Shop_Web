import { useContext, useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import {
  Check,
  CreditCard,
  Banknote,
  Info,
  LoaderCircle,
  LocateFixed,
  LockKeyhole,
  MapPin,
  Search,
  ShieldCheck,
  ShoppingBag,
  Store,
  Truck,
  UserRound,
} from "lucide-react";
import { toast } from "react-hot-toast";
import api from "../../api";
import { AuthContext } from "../../PrivateRouter/AuthContext";
import { StoreContext } from "../../PrivateRouter/StoreContext";
import PageContainer from "../CommenComponents/PageContainer";
import PageHeader from "../CommenComponents/PageHeader";
import { INDIAN_STATES, INDIAN_UNION_TERRITORIES } from "../../utils/indianStates";
import { BUY_NOW_STORAGE_KEY } from "../../utils/buyNow";

const RAZORPAY_SCRIPT_URL = "https://checkout.razorpay.com/v1/checkout.js";
const checkoutAmountFormatter = new Intl.NumberFormat("en-IN", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
let razorpayScriptPromise;

function formatCheckoutAmount(value) {
  const amount = Number(value || 0);
  return `₹${checkoutAmountFormatter.format(Number.isFinite(amount) ? amount : 0)}`;
}

function getDistanceInKilometres(originLatitude, originLongitude, latitude, longitude) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const latitudeDelta = radians(latitude - originLatitude);
  const longitudeDelta = radians(longitude - originLongitude);
  const a = Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(radians(originLatitude)) * Math.cos(radians(latitude)) *
    Math.sin(longitudeDelta / 2) ** 2;
  const distance = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round((distance + Number.EPSILON) * 100) / 100;
}

function roundCheckoutAmount(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function loadRazorpay() {
  if (window.Razorpay) return Promise.resolve(true);
  if (!razorpayScriptPromise) {
    razorpayScriptPromise = new Promise((resolve) => {
      const script = document.createElement("script");
      script.src = RAZORPAY_SCRIPT_URL;
      script.onload = () => resolve(true);
      script.onerror = () => {
        razorpayScriptPromise = null;
        resolve(false);
      };
      document.body.appendChild(script);
    });
  }
  return razorpayScriptPromise;
}

const Checkout = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const { user } = useContext(AuthContext);
  const { cart, loadingCart, clearCart } = useContext(StoreContext);
  const [buyNowItem, setBuyNowItem] = useState(() => {
    if (location.state?.buyNowItem) return location.state.buyNowItem;
    try {
      const stored = sessionStorage.getItem(BUY_NOW_STORAGE_KEY);
      return stored ? JSON.parse(stored) : null;
    } catch {
      return null;
    }
  });
  const [submitting, setSubmitting] = useState(false);
  const [locating, setLocating] = useState(false);
  const [calculatingDelivery, setCalculatingDelivery] = useState(false);
  const [savedAddresses, setSavedAddresses] = useState([]);
  const [isLoadingAddresses, setIsLoadingAddresses] = useState(false);
  const [addressSearch, setAddressSearch] = useState("");
  const [selectedAddressId, setSelectedAddressId] = useState(null);
  const [taxSettings, setTaxSettings] = useState(null);
  const [taxSettingsLoading, setTaxSettingsLoading] = useState(true);
  const [taxSettingsError, setTaxSettingsError] = useState("");
  const [taxSettingsLoadKey, setTaxSettingsLoadKey] = useState(0);
  const [deliverySettings, setDeliverySettings] = useState(null);
  const [deliverySettingsLoading, setDeliverySettingsLoading] = useState(true);
  const [deliverySettingsError, setDeliverySettingsError] = useState("");
  const [deliverySettingsLoadKey, setDeliverySettingsLoadKey] = useState(0);
  const [deliveryCoordinates, setDeliveryCoordinates] = useState(null);
  const [expressDelivery, setExpressDelivery] = useState(false);
  const [couponInput, setCouponInput] = useState("");
  const [appliedCoupon, setAppliedCoupon] = useState(null);
  const [couponLoading, setCouponLoading] = useState(false);
  const [form, setForm] = useState({
    customer_name: user?.name || user?.username || "",
    customer_email: user?.email || "",
    customer_phone: user?.phone || "",
    fulfillment_type: "Delivery",
    street_address: "",
    city: "",
    district: "",
    state: "",
    country: "India",
    zip_code: "",
    payment_method: "Razorpay",
  });

  useEffect(() => {
    if (buyNowItem) {
      sessionStorage.setItem(BUY_NOW_STORAGE_KEY, JSON.stringify(buyNowItem));
    } else {
      sessionStorage.removeItem(BUY_NOW_STORAGE_KEY);
    }
  }, [buyNowItem]);

  useEffect(() => {
    if (location.state?.buyNowItem) {
      setBuyNowItem(location.state.buyNowItem);
    }
    if (location.state?.cartCheckout) {
      setBuyNowItem(null);
    }
  }, [location.state]);

  const checkoutItems = useMemo(
    () => buyNowItem ? [buyNowItem] : cart,
    [buyNowItem, cart],
  );
  const checkoutItemsSignature = JSON.stringify(checkoutItems.map((item) => [
    item.id,
    item.product_id,
    item.combo_id,
    item.quantity,
    item.price,
    item.colorName || item.variant_color || "",
    item.size || item.variant_size || "",
  ]));

  useEffect(() => {
    let active = true;
    api.get("/settings/gst/public").then(({ data }) => {
      const gstRate = Number(data?.gst_rate);
      if (typeof data?.gst_enabled !== "boolean" || !Number.isFinite(gstRate) || gstRate < 0 || gstRate > 100 ||
          !["Tax Exclusive", "Tax Inclusive"].includes(data?.tax_mode)) {
        throw new Error("The GST settings response was invalid.");
      }
      if (active) {
        setTaxSettings({
          gst_enabled: data.gst_enabled,
          gst_rate: gstRate,
          tax_mode: data.tax_mode,
        });
        setTaxSettingsError("");
      }
    }).catch((error) => {
      if (active) {
        setTaxSettings(null);
        setTaxSettingsError(error.response?.data?.message || error.message || "Unable to load current GST settings.");
      }
    }).finally(() => {
      if (active) setTaxSettingsLoading(false);
    });
    return () => { active = false; };
  }, [taxSettingsLoadKey]);

  useEffect(() => {
    let active = true;
    api.get("/settings/delivery/public").then(({ data }) => {
      const numericFields = [
        data?.base_delivery_charge,
        data?.free_delivery_minimum,
        data?.per_km_charge,
        data?.max_delivery_distance,
        data?.express_charge,
      ].map(Number);
      if (
        numericFields.some((value) => !Number.isFinite(value) || value < 0) ||
        typeof data?.express_delivery !== "boolean" ||
        typeof data?.estimated_delivery !== "string" ||
        !["Local", "City", "Custom radius"].includes(data?.delivery_area)
      ) {
        throw new Error("The delivery settings response was invalid.");
      }
      const storeLatitude = data.store_latitude == null ? null : Number(data.store_latitude);
      const storeLongitude = data.store_longitude == null ? null : Number(data.store_longitude);
      if (
        (storeLatitude != null && (!Number.isFinite(storeLatitude) || storeLatitude < -90 || storeLatitude > 90)) ||
        (storeLongitude != null && (!Number.isFinite(storeLongitude) || storeLongitude < -180 || storeLongitude > 180)) ||
        ((storeLatitude == null) !== (storeLongitude == null))
      ) {
        throw new Error("The saved store coordinates were invalid.");
      }
      if (active) {
        setDeliverySettings({
          base_delivery_charge: numericFields[0],
          free_delivery_minimum: numericFields[1],
          per_km_charge: numericFields[2],
          max_delivery_distance: numericFields[3],
          express_delivery: data.express_delivery,
          express_charge: numericFields[4],
          delivery_area: data.delivery_area,
          estimated_delivery: data.estimated_delivery,
          store_latitude: storeLatitude,
          store_longitude: storeLongitude,
        });
        setDeliverySettingsError("");
      }
    }).catch((error) => {
      if (active) {
        setDeliverySettings(null);
        setDeliverySettingsError(error.response?.data?.message || error.message || "Unable to load current delivery settings.");
      }
    }).finally(() => {
      if (active) setDeliverySettingsLoading(false);
    });
    return () => { active = false; };
  }, [deliverySettingsLoadKey]);

  useEffect(() => {
    let active = true;
    const loadSavedAddresses = async () => {
      setIsLoadingAddresses(true);
      try {
        const [savedResponse, ordersResponse] = await Promise.all([
          api.get("/users/me/addresses"),
          api.get("/orders/mine"),
        ]);
        if (!Array.isArray(savedResponse.data) || !Array.isArray(ordersResponse.data)) {
          throw new Error("The server returned invalid saved addresses or orders.");
        }

        const uniqueAddresses = new Map();
        savedResponse.data.forEach((address) => {
          const savedAddress = {
            ...address,
            customer_email: "",
            country: address.country || "India",
          };
          const signature = [
            savedAddress.street_address,
            savedAddress.city,
            savedAddress.district,
            savedAddress.state,
            savedAddress.country,
            savedAddress.zip_code,
          ].map((value) => String(value || "").trim().toLowerCase().replace(/\s+/g, " ")).join("|");
          if (savedAddress.street_address && !uniqueAddresses.has(signature)) {
            uniqueAddresses.set(signature, savedAddress);
          }
        });
        ordersResponse.data.forEach((order) => {
          const address = order.shipping_address || order;
          const savedAddress = {
            id: order.order_id || order.id || "",
            customer_name: address.customer_name || order.customer_name || "",
            customer_email: address.customer_email || order.customer_email || "",
            customer_phone: address.customer_phone || order.customer_phone || "",
            street_address: address.street_address || address.address || "",
            city: address.city || "",
            district: address.district || "",
            state: address.state || "",
            country: address.country || "India",
            zip_code: address.zip_code || "",
          };
          const signature = [
            savedAddress.street_address,
            savedAddress.city,
            savedAddress.district,
            savedAddress.state,
            savedAddress.country,
            savedAddress.zip_code,
          ].map((value) => String(value || "").trim().toLowerCase().replace(/\s+/g, " ")).join("|");
          if (savedAddress.street_address && !uniqueAddresses.has(signature)) {
            if (!savedAddress.id) savedAddress.id = signature;
            uniqueAddresses.set(signature, savedAddress);
          }
        });

        if (active) setSavedAddresses([...uniqueAddresses.values()]);
      } catch (error) {
        if (active) {
          console.error("Could not load saved delivery addresses:", error);
          toast.error(error.response?.data?.message || "Could not load saved delivery addresses.");
        }
      } finally {
        if (active) setIsLoadingAddresses(false);
      }
    };

    if (user?.user_id) loadSavedAddresses();
    return () => {
      active = false;
    };
  }, [user?.user_id]);

  const filteredAddresses = useMemo(() => {
    const query = addressSearch.trim().toLowerCase();
    if (!query) return [];
    return savedAddresses.filter((address) =>
      [
        address.customer_name,
        address.customer_email,
        address.customer_phone,
        address.street_address,
        address.city,
        address.district,
        address.state,
        address.country,
        address.zip_code,
      ].some((value) => String(value || "").toLowerCase().includes(query)),
    );
  }, [addressSearch, savedAddresses]);

  const subtotal = checkoutItems.reduce((total, item) => {
    const lineTotal = Math.round(
      (Number(item.price || 0) * Number(item.quantity || 0) + Number.EPSILON) * 100,
    ) / 100;
    return Math.round((total + lineTotal + Number.EPSILON) * 100) / 100;
  }, 0);
  const hasComboItems = checkoutItems.some((item) => item.item_type === "combo" || item.combo_id != null);
  const hasProductItems = checkoutItems.some((item) => item.item_type !== "combo" && item.combo_id == null);
  const orderComposition = hasComboItems && hasProductItems
    ? "Mixed"
    : hasComboItems
      ? "Combo"
      : hasProductItems
        ? "Single"
        : "Select items";
  const appliedGstRate = taxSettings?.gst_enabled ? taxSettings.gst_rate : 0;
  const isCouponApplied = appliedCoupon?.cartSignature === checkoutItemsSignature &&
    couponInput.trim().toUpperCase() === appliedCoupon.code;
  const couponDiscount = isCouponApplied
    ? Number(appliedCoupon.discount_amount || 0)
    : 0;
  const discountedSubtotal = Math.max(0, Math.round((subtotal - couponDiscount + Number.EPSILON) * 100) / 100);
  const deliveryDistanceKm = deliverySettings &&
    deliveryCoordinates &&
    deliverySettings.store_latitude != null &&
    deliverySettings.store_longitude != null
    ? getDistanceInKilometres(
      deliverySettings.store_latitude,
      deliverySettings.store_longitude,
      deliveryCoordinates.latitude,
      deliveryCoordinates.longitude,
    )
    : null;
  const deliveryOutsideRange = form.fulfillment_type === "Delivery" &&
    deliveryDistanceKm != null &&
    deliverySettings?.max_delivery_distance > 0 &&
    deliveryDistanceKm > deliverySettings.max_delivery_distance;
  const qualifiesForFreeDelivery = deliverySettings?.free_delivery_minimum > 0 &&
    discountedSubtotal >= deliverySettings.free_delivery_minimum;
  const standardDeliveryCharge = form.fulfillment_type === "Pickup" || qualifiesForFreeDelivery
    ? 0
    : roundCheckoutAmount(
      (deliverySettings?.base_delivery_charge || 0) +
      (deliveryDistanceKm == null
        ? 0
        : deliveryDistanceKm * (deliverySettings?.per_km_charge || 0)),
    );
  const expressDeliveryCharge = form.fulfillment_type === "Delivery" &&
    deliverySettings?.express_delivery &&
    expressDelivery
    ? deliverySettings.express_charge
    : 0;
  const deliveryCharge = roundCheckoutAmount(standardDeliveryCharge + expressDeliveryCharge);
  const gstAmount = taxSettings
    ? Math.round((discountedSubtotal * appliedGstRate /
      (taxSettings.tax_mode === "Tax Inclusive" ? 100 + appliedGstRate : 100) + Number.EPSILON) * 100) / 100
    : null;
  const total = taxSettings && deliverySettings
    ? roundCheckoutAmount((taxSettings.tax_mode === "Tax Inclusive"
      ? discountedSubtotal
      : Math.round((discountedSubtotal + gstAmount + Number.EPSILON) * 100) / 100) + deliveryCharge)
    : null;

  const updateForm = (event) => {
    const field = event.target.name;
    if (["street_address", "city", "district", "state", "country", "zip_code", "fulfillment_type"].includes(field)) {
      setDeliveryCoordinates(null);
    }
    if (field === "fulfillment_type" && event.target.value === "Pickup") {
      setExpressDelivery(false);
    }
    setSelectedAddressId(null);
    setForm((current) => ({ ...current, [field]: event.target.value }));
  };

  const selectSavedAddress = (address) => {
    setSelectedAddressId(address.id);
    setDeliveryCoordinates(null);
    setForm((current) => ({
      ...current,
      customer_name: address.customer_name || current.customer_name,
      customer_email: address.customer_email || current.customer_email,
      customer_phone: address.customer_phone || current.customer_phone,
      street_address: address.street_address,
      city: address.city,
      district: address.district,
      state: address.state,
      country: address.country,
      zip_code: address.zip_code,
    }));
    toast.success("Saved delivery address selected.");
  };

  const useCurrentLocation = async () => {
    if (!navigator.geolocation) {
      toast.error("Location is not supported by this browser.");
      return;
    }

    setLocating(true);
    try {
      const position = await new Promise((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(resolve, reject, {
          enableHighAccuracy: true,
          timeout: 15000,
          maximumAge: 60000,
        });
      });
      const { latitude, longitude } = position.coords;
      const response = await fetch(
        `https://nominatim.openstreetmap.org/reverse?format=jsonv2&addressdetails=1&lat=${encodeURIComponent(latitude)}&lon=${encodeURIComponent(longitude)}`,
        { headers: { "Accept-Language": "en" } },
      );
      if (!response.ok) throw new Error("Address lookup failed. Please enter your address manually.");

      const result = await response.json();
      const address = result.address;
      if (!address) throw new Error("Could not find an address for your current location.");

      const city = address.city || address.town || address.village || address.municipality || address.suburb || "";
      const streetAddress = [
        address.house_number,
        address.road || address.pedestrian || address.footway,
        address.neighbourhood || address.suburb,
      ].filter(Boolean).join(", ");
      const locationFields = {
        street_address: (streetAddress || result.name || "").slice(0, 255),
        city,
        district: address.state_district || address.county || "",
        state: address.state || "",
        country: address.country || "",
        zip_code: address.postcode || "",
      };
      if (!Object.values(locationFields).some(Boolean)) {
        throw new Error("Could not find delivery address details for your current location.");
      }

      setForm((current) => ({
        ...current,
        ...Object.fromEntries(Object.entries(locationFields).filter(([, value]) => value)),
      }));
      setDeliveryCoordinates({ latitude, longitude });
      setSelectedAddressId(null);
      toast.success("Delivery address filled from your current location.");
    } catch (error) {
      if (error && typeof error.code === "number") {
        const messages = {
          1: "Location permission was denied. Allow location access or enter your address manually.",
          2: "Your current location is unavailable. Please try again or enter your address manually.",
          3: "Location request timed out. Please try again.",
        };
        toast.error(messages[error.code] || "Unable to get your current location.");
      } else {
        toast.error(error.message || "Unable to look up your current address.");
      }
    } finally {
      setLocating(false);
    }
  };

  const calculateDeliveryFromAddress = async () => {
    if (
      !deliverySettings ||
      deliverySettings.store_latitude == null ||
      deliverySettings.store_longitude == null
    ) {
      toast.error("Store coordinates are not set, so distance-based delivery charges cannot be calculated.");
      return;
    }

    const requiredFields = ["street_address", "city", "state", "country", "zip_code"];
    if (requiredFields.some((field) => !form[field].trim())) {
      toast.error("Enter the street address, city, state, country, and PIN code before calculating delivery charges.");
      return;
    }

    setCalculatingDelivery(true);
    try {
      const query = [
        form.street_address,
        form.city,
        form.district,
        form.state,
        form.zip_code,
        form.country,
      ].filter(Boolean).join(", ");
      const response = await fetch(
        `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=1&q=${encodeURIComponent(query)}`,
        { headers: { "Accept-Language": "en" } },
      );
      if (!response.ok) {
        throw new Error("Address lookup failed. Please check the address and try again.");
      }

      const results = await response.json();
      const latitude = Number(results?.[0]?.lat);
      const longitude = Number(results?.[0]?.lon);
      if (
        !Number.isFinite(latitude) ||
        latitude < -90 ||
        latitude > 90 ||
        !Number.isFinite(longitude) ||
        longitude < -180 ||
        longitude > 180
      ) {
        throw new Error("Could not locate that address. Check the details or use your current location.");
      }

      setDeliveryCoordinates({ latitude, longitude });
      toast.success("Delivery charge calculated from the entered address.");
    } catch (error) {
      toast.error(error.message || "Unable to calculate delivery charges for this address.");
    } finally {
      setCalculatingDelivery(false);
    }
  };

  const finishOrder = async (data) => {
    if (!data?.order_id) {
      throw new Error("The order was created but no order number was returned.");
    }
    if (!buyNowItem) {
      await clearCart();
    } else {
      sessionStorage.removeItem("qf_buy_now_item");
      setBuyNowItem(null);
    }
    toast.success("Your order has been placed.");
    navigate("/account?tab=orders", { replace: true });
  };

  const getCheckoutPayload = () => ({
    ...form,
    ...(buyNowItem ? {
      buy_now_items: [{
        product_id: buyNowItem.product_id,
        combo_id: buyNowItem.combo_id,
        quantity: buyNowItem.quantity,
        variant_color: buyNowItem.variant_color,
        variant_size: buyNowItem.variant_size,
      }].map((item) => Object.fromEntries(
        Object.entries(item).filter(([, value]) => value !== undefined && value !== null),
      )),
    } : {}),
    ...(form.fulfillment_type === "Pickup" ? {
      street_address: "",
      city: "",
      district: "",
      state: "",
      country: "",
      zip_code: "",
    } : {}),
    delivery_latitude: deliveryCoordinates?.latitude ?? null,
    delivery_longitude: deliveryCoordinates?.longitude ?? null,
    express_delivery: form.fulfillment_type === "Delivery" && expressDelivery,
    coupon_code: isCouponApplied
      ? appliedCoupon.code
      : "",
  });

  const applyCoupon = async () => {
    const code = couponInput.trim();
    if (!code || couponLoading || submitting) return;
    setCouponLoading(true);
    try {
      const { data } = await api.post("/orders/checkout/apply-coupon", {
        ...getCheckoutPayload(),
        coupon_code: code,
      });
      if (!data?.coupon?.code || !Number.isFinite(Number(data.coupon.discount_amount))) {
        throw new Error("The server returned an invalid coupon response.");
      }
      setAppliedCoupon({
        ...data.coupon,
        cartSignature: checkoutItemsSignature,
      });
      setCouponInput(data.coupon.code);
      toast.success("Coupon applied successfully.");
    } catch (error) {
      setAppliedCoupon(null);
      toast.error(error.response?.data?.message || error.message || "Could not apply this coupon.");
    } finally {
      setCouponLoading(false);
    }
  };

  const removeCoupon = () => {
    setAppliedCoupon(null);
    setCouponInput("");
  };

  const verifyRazorpayPayment = async (paymentResponse) => {
    setSubmitting(true);
    try {
      const { data } = await api.post("/orders/checkout/verify-payment", {
        ...getCheckoutPayload(),
        ...paymentResponse,
      });
      await finishOrder(data);
    } catch (error) {
      console.error("Razorpay payment verification failed:", error);
      toast.error(error.response?.data?.message || "Payment was received but order verification failed. Please contact support.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (submitting || checkoutItems.length === 0) return;
    if (!taxSettings) {
      toast.error("Current GST settings are unavailable. Please retry before placing your order.");
      return;
    }
    if (!deliverySettings) {
      toast.error("Current delivery settings are unavailable. Please retry before placing your order.");
      return;
    }
    if (deliveryOutsideRange) {
      toast.error(`Delivery is available only within ${deliverySettings.max_delivery_distance} km of our store.`);
      return;
    }

    setSubmitting(true);
    let paymentModalOpened = false;
    const checkoutPayload = getCheckoutPayload();
    try {
      if (form.payment_method === "Cash") {
        const { data } = await api.post("/orders/checkout", checkoutPayload);
        await finishOrder(data);
        return;
      }

      const { data: paymentOrder } = await api.post("/orders/checkout/payment-order", checkoutPayload);
      if (!await loadRazorpay()) {
        throw new Error("Could not load Razorpay checkout. Please try again.");
      }
      const checkout = new window.Razorpay({
        key: paymentOrder.key_id,
        amount: paymentOrder.amount,
        currency: paymentOrder.currency,
        name: "Q Living Furniture",
        description: "Furniture order payment",
        order_id: paymentOrder.order_id,
        prefill: {
          name: form.customer_name,
          email: form.customer_email,
          contact: form.customer_phone,
        },
        theme: { color: "#351d0e" },
        handler: verifyRazorpayPayment,
        modal: {
          ondismiss: () => {
            paymentModalOpened = false;
            setSubmitting(false);
            toast("Payment cancelled. Your cart is unchanged.");
          },
        },
      });
      checkout.on("payment.failed", (event) => {
        toast.error(event.error?.description || "Payment failed. Please try again.");
        paymentModalOpened = false;
        setSubmitting(false);
      });
      paymentModalOpened = true;
      checkout.open();
    } catch (error) {
      paymentModalOpened = false;
      console.error("Checkout failed:", error);
      toast.error(error.response?.data?.message || error.message || "Could not place your order.");
    } finally {
      if (!paymentModalOpened) setSubmitting(false);
    }
  };

  const fieldClass = "mt-1.5 w-full rounded-lg border border-[#e5d8ca] bg-white px-3 py-2.5 text-sm text-[#351d0e] outline-none transition focus:border-[#ef7412] focus:ring-2 focus:ring-[#ef7412]/10";
  const labelClass = "block text-xs font-semibold text-[#4c3525]";

  return (
    <>
      <PageHeader title="Checkout" />
      <main className="relative min-h-[65vh] overflow-x-clip bg-[#fbf6f1] py-6 sm:py-8">
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
          <div className="absolute -left-24 bottom-8 h-64 w-64 rounded-full bg-[#f4d8bd]/35 blur-3xl" />
          <div className="absolute -right-24 top-10 h-72 w-72 rounded-full bg-[#ffdfc5]/40 blur-3xl" />
        </div>
        <PageContainer>
          {loadingCart && !buyNowItem ? (
            <div className="mt-6 rounded-xl border border-[#e5d8ca] bg-white p-8 text-center text-sm text-[#8b735e]">Loading checkout...</div>
          ) : checkoutItems.length === 0 ? (
            <section className="mx-auto mt-8 max-w-xl rounded-2xl border border-dashed border-[#d9c4aa] bg-white px-5 py-14 text-center">
              <h1 className="text-xl font-semibold text-[#351d0e]">Your cart is empty</h1>
              <p className="mt-2 text-sm text-[#8b735e]">Add something beautiful before checking out.</p>
              <Link to="/shop" className="mt-6 inline-flex rounded-lg bg-[#351d0e] px-5 py-3 text-sm font-semibold text-white transition hover:bg-[#a34720]">
                Browse furniture
              </Link>
            </section>
          ) : (
            <>
              <header className="mb-6 flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
                <div>
                  <h1 className="font-serif text-2xl font-bold leading-tight text-[#351d0e] sm:text-3xl">Complete Your Order</h1>
                  <p className="mt-1 text-sm text-[#725d4b]">Review your details, choose a payment method and place your order.</p>
                </div>
                <ol aria-label="Checkout progress" className="flex w-full max-w-[500px] items-center justify-between gap-2 sm:gap-4 lg:ml-auto">
                  <li className="flex shrink-0 flex-col items-center gap-1 text-[11px] font-semibold text-[#a34720] sm:text-xs">
                    <span className="flex h-9 w-9 items-center justify-center rounded-full bg-[#ef7412] text-white shadow-sm"><ShoppingBag size={16} /></span>
                    Cart
                  </li>
                  <li aria-hidden="true" className="h-px flex-1 bg-[#ef7412]" />
                  <li aria-current="step" className="flex shrink-0 flex-col items-center gap-1 text-[11px] font-bold text-[#351d0e] sm:text-xs">
                    <span className="flex h-9 w-9 items-center justify-center rounded-full bg-[#ef7412] text-white shadow-sm">
                      {form.fulfillment_type === "Pickup" ? <Store size={17} /> : <MapPin size={17} />}
                    </span>
                    {form.fulfillment_type}
                  </li>
                  <li aria-hidden="true" className="h-px flex-1 bg-[#d9c9b9]" />
                  <li className="flex shrink-0 flex-col items-center gap-1 text-[11px] text-[#8b735e] sm:text-xs">
                    <span className="flex h-9 w-9 items-center justify-center rounded-full border border-[#d9c9b9] bg-white"><CreditCard size={16} /></span>
                    Payment
                  </li>
                  <li aria-hidden="true" className="h-px flex-1 bg-[#d9c9b9]" />
                  <li className="flex shrink-0 flex-col items-center gap-1 text-[11px] text-[#8b735e] sm:text-xs">
                    <span className="flex h-9 w-9 items-center justify-center rounded-full border border-[#d9c9b9] bg-white"><Check size={16} /></span>
                    Complete
                  </li>
                </ol>
              </header>

            <form onSubmit={handleSubmit} className="grid items-start gap-5 lg:grid-cols-[minmax(0,1.62fr)_minmax(330px,0.95fr)]">
              <section className="overflow-hidden rounded-2xl border border-[#eadccd] bg-white/95 shadow-[0_8px_28px_rgba(74,38,19,0.07)]">
                <fieldset className="border-b border-[#eee4d8] px-4 py-5 sm:px-6 sm:py-6">
                  <legend className="flex pt-4 items-center gap-2 text-sm font-bold text-[#351d0e]">
                    <MapPin size={17} className="text-[#ef7412]" /> Delivery Option
                  </legend>
                  <div className="mt-1 grid gap-4 sm:grid-cols-2">
                    {[
                      { value: "Delivery", label: "Delivery", description: "Deliver to my address", Icon: Truck },
                      { value: "Pickup", label: "Pickup", description: "I will collect my order", Icon: Store },
                    ].map(({ value, label, description, Icon }) => (
                      <label
                        key={value}
                        className={`flex cursor-pointer items-center gap-3 rounded-xl border p-3 transition ${
                          form.fulfillment_type === value
                            ? "border-[#ef7412] bg-[#fff7ef] shadow-sm"
                            : "border-[#e5d8ca] bg-white hover:border-[#ef7412]/60"
                        } ${submitting ? "cursor-not-allowed opacity-60" : ""}`}
                      >
                        <input
                          type="radio"
                          name="fulfillment_type"
                          value={value}
                          checked={form.fulfillment_type === value}
                          onChange={updateForm}
                          disabled={submitting}
                          className="sr-only"
                        />
                        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#fff0df] text-[#ef7412]">
                          <Icon size={20} />
                        </span>
                        <span>
                          <span className="block text-sm font-bold text-[#351d0e]">{label}</span>
                          <span className="mt-0.5 block text-xs text-[#8b735e]">{description}</span>
                        </span>
                        <span className={`ml-auto flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${
                          form.fulfillment_type === value
                            ? "border-[#ef7412] bg-[#ef7412] text-white"
                            : "border-[#d9c9b9] bg-white text-transparent"
                        }`}>
                          <Check size={12} />
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>
                {form.fulfillment_type === "Delivery" && (
                  <section className="border-b border-[#eee4d8] px-4 py-4 sm:px-6">
                    <h3 className="mb-3 flex items-center gap-2 text-sm font-bold text-[#351d0e]">
                      <MapPin size={17} className="text-[#ef7412]" /> Select Address
                    </h3>
                    <div className="relative">
                      <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[#8b735e]" size={16} />
                      <input
                        type="search"
                        value={addressSearch}
                        onChange={(event) => setAddressSearch(event.target.value)}
                        placeholder="Search saved address..."
                        aria-label="Search saved delivery addresses"
                        className={`${fieldClass} mt-0 py-2.5 pl-9`}
                      />
                    </div>
                    {isLoadingAddresses ? (
                      <p className="mt-2 text-xs text-[#8b735e]">Loading saved addresses...</p>
                    ) : savedAddresses.length === 0 ? (
                      <p className="mt-2 text-xs text-[#8b735e]">No saved addresses yet. Add your delivery address below.</p>
                    ) : addressSearch.trim() && filteredAddresses.length === 0 ? (
                      <p className="mt-2 text-xs text-[#8b735e]">No saved addresses match your search.</p>
                    ) : addressSearch.trim() ? (
                      <div className="mt-2 grid max-h-36 gap-2 overflow-y-auto sm:grid-cols-2">
                        {filteredAddresses.map((address) => (
                          <button
                            key={address.id}
                            type="button"
                            onClick={() => selectSavedAddress(address)}
                            aria-pressed={selectedAddressId === address.id}
                            className={`flex w-full items-start gap-2 rounded-lg border p-2.5 text-left transition ${
                              selectedAddressId === address.id
                                ? "border-[#ef7412] bg-[#fff7ef]"
                                : "border-[#e5d8ca] hover:border-[#ef7412]/60"
                            }`}
                          >
                            <span className="mt-0.5 text-[#ef7412]"><MapPin size={15} /></span>
                            <span className="min-w-0 text-xs">
                              <span className="block font-bold text-[#351d0e]">{address.customer_name || "Saved address"}</span>
                              <span className="mt-0.5 block text-[#8b735e]">
                                {[address.street_address, address.city, address.state, address.zip_code].filter(Boolean).join(", ")}
                              </span>
                            </span>
                            {selectedAddressId === address.id && <Check size={15} className="ml-auto shrink-0 text-[#ef7412]" />}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <p className="mt-2 text-xs text-[#8b735e]">
                        {savedAddresses.length} saved address{savedAddresses.length === 1 ? "" : "es"} available — search to select one.
                      </p>
                    )}
                  </section>
                )}

                <div className="p-4 sm:p-5 sm:px-6">
                  <div className="mb-3 flex items-center gap-2 text-sm font-bold text-[#351d0e]">
                    <UserRound size={17} className="text-[#ef7412]" /> Customer Details
                  </div>
                  <div className="grid gap-3 sm:grid-cols-3">
                    <label className={labelClass}>
                      Full Name *
                      <input className={fieldClass} name="customer_name" value={form.customer_name} onChange={updateForm} autoComplete="name" required maxLength={191} />
                    </label>
                    <label className={labelClass}>
                      Phone Number *
                      <input className={fieldClass} name="customer_phone" value={form.customer_phone} onChange={updateForm} type="tel" autoComplete="tel" required maxLength={32} />
                    </label>
                    <label className={labelClass}>
                      Email Address
                      <input className={fieldClass} name="customer_email" value={form.customer_email} onChange={updateForm} type="email" autoComplete="email" maxLength={191} />
                    </label>
                  </div>

                  {form.fulfillment_type === "Delivery" && (
                    <section className="mt-5 border-t border-[#eee4d8] pt-4">
                      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                        <h3 className="flex items-center gap-2 text-sm font-bold text-[#351d0e]">
                          <MapPin size={17} className="text-[#ef7412]" /> Delivery Address
                        </h3>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={useCurrentLocation}
                            disabled={locating || calculatingDelivery || submitting}
                            className="inline-flex items-center gap-1.5 rounded-full border border-[#ef7412]/50 px-3 py-1.5 text-xs font-bold text-[#ef7412] transition hover:bg-[#fff7ef] disabled:cursor-not-allowed disabled:opacity-60"
                          >
                            {locating ? <LoaderCircle className="animate-spin" size={14} /> : <LocateFixed size={14} />}
                            {locating ? "Finding..." : "Use Current Location"}
                          </button>
                        </div>
                      </div>
                      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                        <label className={`${labelClass} sm:col-span-2 lg:col-span-4`}>
                          Street Address *
                          <textarea className={fieldClass} name="street_address" value={form.street_address} onChange={updateForm} autoComplete="street-address" placeholder="House/flat no., street, and landmark" rows={2} required maxLength={255} disabled={calculatingDelivery} />
                        </label>
                        <label className={labelClass}>
                          City *
                          <input className={fieldClass} name="city" value={form.city} onChange={updateForm} autoComplete="address-level2" placeholder="e.g. Chennai" required maxLength={191} disabled={calculatingDelivery} />
                        </label>
                        <label className={labelClass}>
                          District
                          <input className={fieldClass} name="district" value={form.district} onChange={updateForm} placeholder="e.g. Chennai" maxLength={191} disabled={calculatingDelivery} />
                        </label>
                        <label className={labelClass}>
                          State *
                          <select className={fieldClass} name="state" value={form.state} onChange={updateForm} autoComplete="address-level1" required disabled={calculatingDelivery}>
                            <option value="" disabled>Select state / UT</option>
                            <optgroup label="States">
                              {INDIAN_STATES.map((state) => <option key={state} value={state}>{state}</option>)}
                            </optgroup>
                            <optgroup label="Union territories">
                              {INDIAN_UNION_TERRITORIES.map((state) => <option key={state} value={state}>{state}</option>)}
                            </optgroup>
                          </select>
                        </label>
                        <label className={labelClass}>
                          PIN Code *
                          <input className={fieldClass} name="zip_code" value={form.zip_code} onChange={updateForm} autoComplete="postal-code" placeholder="e.g. 600001" required maxLength={32} disabled={calculatingDelivery} />
                        </label>
                        <label className={`${labelClass} sm:col-span-2 lg:col-span-2`}>
                          Country *
                          <input className={fieldClass} name="country" value={form.country} onChange={updateForm} autoComplete="country-name" required maxLength={191} disabled={calculatingDelivery} />
                        </label>
                        <div className="flex items-end justify-end sm:col-span-2 lg:col-span-2">
                          <button
                            type="button"
                            onClick={calculateDeliveryFromAddress}
                            disabled={calculatingDelivery || locating || submitting}
                            className="inline-flex items-center gap-1.5 rounded-full border border-[#ef7412]/50 px-3 py-1.5 text-xs font-bold text-[#ef7412] transition hover:bg-[#fff7ef] disabled:cursor-not-allowed disabled:opacity-60"
                          >
                            {calculatingDelivery
                              ? <LoaderCircle className="animate-spin" size={14} />
                              : <Truck size={14} />}
                            {calculatingDelivery ? "Calculating..." : "Calculate Delivery Charge"}
                          </button>
                        </div>
                      </div>
                    </section>
                  )}

                  <section className="mt-5 border-t border-[#eee4d8] pt-4">
                    <h3 className="mb-3 flex items-center gap-2 text-sm font-bold text-[#351d0e]">
                      <CreditCard size={17} className="text-[#ef7412]" /> Payment Method
                    </h3>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <label className={`flex cursor-pointer items-center gap-3 rounded-xl border p-3 transition ${
                        form.payment_method === "Razorpay" ? "border-[#ef7412] bg-[#fff7ef]" : "border-[#e5d8ca] hover:border-[#ef7412]/60"
                      } ${submitting ? "cursor-not-allowed opacity-60" : ""}`}>
                        <input type="radio" name="payment_method" value="Razorpay" checked={form.payment_method === "Razorpay"} onChange={updateForm} disabled={submitting} className="sr-only" />
                        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[#fff0df] text-[#ef7412]"><CreditCard size={20} /></span>
                        <span>
                          <span className="block text-sm font-bold text-[#351d0e]">Pay Online</span>
                          <span className="mt-0.5 block text-xs text-[#8b735e]">UPI, cards and netbanking</span>
                        </span>
                        {form.payment_method === "Razorpay" && <Check size={17} className="ml-auto shrink-0 text-[#ef7412]" />}
                      </label>
                      <label className={`flex cursor-pointer items-center gap-3 rounded-xl border p-3 transition ${
                        form.payment_method === "Cash" ? "border-[#ef7412] bg-[#fff7ef]" : "border-[#e5d8ca] hover:border-[#ef7412]/60"
                      } ${submitting ? "cursor-not-allowed opacity-60" : ""}`}>
                        <input type="radio" name="payment_method" value="Cash" checked={form.payment_method === "Cash"} onChange={updateForm} disabled={submitting} className="sr-only" />
                        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[#fff0df] text-[#ef7412]"><Banknote size={20} /></span>
                        <span>
                          <span className="block text-sm font-bold text-[#351d0e]">Cash on Delivery</span>
                          <span className="mt-0.5 block text-xs text-[#8b735e]">Pay when your order arrives</span>
                        </span>
                        {form.payment_method === "Cash" && <Check size={17} className="ml-auto shrink-0 text-[#ef7412]" />}
                      </label>
                    </div>
                  </section>
                </div>
              </section>

              <aside className="self-start lg:sticky lg:top-24">
                <section className="overflow-hidden rounded-2xl border border-[#eadccd] bg-white/95 shadow-[0_8px_28px_rgba(74,38,19,0.07)]">
                  <div className="flex items-center justify-between gap-3 border-b border-[#eee4d8] px-4 py-4 sm:px-5">
                    <div className="flex items-center gap-3">
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#fff0df] text-[#ef7412]"><ShoppingBag size={19} /></span>
                    <div>
                      <h2 className="font-serif text-lg font-bold text-[#351d0e] sm:text-xl">Order Summary</h2>
                      <p className="text-xs text-[#8b735e]">
                        Order type: <span className="font-bold text-[#a34720]">{orderComposition}</span>
                      </p>
                    </div>
                    </div>
                    <span className="text-xs font-semibold text-[#725d4b]">{checkoutItems.length} {checkoutItems.length === 1 ? "item" : "items"}</span>
                  </div>
                  <div className="p-4 sm:p-5">
                    <ul className="max-h-[360px] space-y-3 overflow-y-auto pr-1">
                      {checkoutItems.map((item) => (
                        <li key={item.id} className="flex items-center justify-between gap-3 border-b border-[#f0e8df] pb-3 last:border-0">
                          <div className="flex min-w-0 items-center gap-3">
                            <img src={item.image || "/images/logo.png"} alt="" className="h-16 w-16 shrink-0 rounded-lg bg-[#f7efe5] p-1 object-contain" />
                            <div className="min-w-0">
                              <p className="line-clamp-1 text-sm font-bold text-[#351d0e]">{item.name}</p>
                              <p className="mt-1 text-[11px] text-[#8b735e]">
                                {item.colorName || item.size
                                  ? [item.colorName, item.size].filter(Boolean).join(" · ")
                                  : item.item_type === "combo" ? "Furniture combo" : "Furniture"}
                                {" · "}Qty {item.quantity}
                              </p>
                              {item.item_type === "combo" && item.combo_items?.length > 0 && (
                                <p className="mt-0.5 text-[10px] text-[#8b735e]">
                                  Includes {item.combo_items.length} {item.combo_items.length === 1 ? "product" : "products"}
                                </p>
                              )}
                            </div>
                          </div>
                          <span className="shrink-0 text-sm font-extrabold text-[#351d0e]">
                            {formatCheckoutAmount(Number(item.price || 0) * Number(item.quantity || 0))}
                          </span>
                        </li>
                      ))}
                    </ul>
                    <div className="mt-3 space-y-2 border-t border-[#eee4d8] pt-3 text-xs sm:text-sm">
                      <div className="rounded-xl border border-[#eee4d8] bg-[#fffaf4] p-3">
                        <label htmlFor="checkout-coupon" className="mb-2 block font-bold text-[#351d0e]">
                          Coupon code
                        </label>
                        <div className="flex gap-2">
                          <input
                            id="checkout-coupon"
                            type="text"
                            value={couponInput}
                            onChange={(event) => setCouponInput(event.target.value.toUpperCase())}
                            placeholder="Enter coupon code"
                            maxLength={64}
                            disabled={couponLoading || submitting}
                            className="min-w-0 flex-1 rounded-lg border border-[#e5d8ca] bg-white px-3 py-2 text-sm uppercase outline-none focus:border-[#ef7412] disabled:opacity-60"
                          />
                          {isCouponApplied ? (
                            <button
                              type="button"
                              onClick={removeCoupon}
                              disabled={submitting}
                              className="rounded-lg border border-[#e5d8ca] px-3 py-2 text-xs font-bold text-[#725d4b] hover:bg-white disabled:opacity-60"
                            >
                              Remove
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={applyCoupon}
                              disabled={!couponInput.trim() || couponLoading || submitting}
                              className="inline-flex items-center gap-1 rounded-lg bg-[#351d0e] px-3 py-2 text-xs font-bold text-white hover:bg-[#a34720] disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              {couponLoading && <LoaderCircle size={13} className="animate-spin" />}
                              Apply
                            </button>
                          )}
                        </div>
                        {isCouponApplied && (
                          <p className="mt-2 text-xs font-semibold text-[#278044]">
                            {appliedCoupon.name} applied
                          </p>
                        )}
                      </div>
                      {form.fulfillment_type === "Delivery" && deliverySettings?.express_delivery && (
                        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-[#e5d8ca] bg-white px-3 py-2.5 text-[#4c3525]">
                          <span>
                            <span className="block font-bold">Express delivery</span>
                            <span className="mt-0.5 block text-[11px] text-[#8b735e]">
                              Estimated: {deliverySettings.estimated_delivery}
                            </span>
                          </span>
                          <span className="flex shrink-0 items-center gap-2">
                            <span className="text-xs font-bold">{formatCheckoutAmount(deliverySettings.express_charge)}</span>
                            <input
                              type="checkbox"
                              checked={expressDelivery}
                              onChange={(event) => setExpressDelivery(event.target.checked)}
                              disabled={submitting}
                              className="h-4 w-4 accent-[#ef7412]"
                            />
                          </span>
                        </label>
                      )}
                      <div className="flex justify-between text-[#725d4b]">
                        <span>Subtotal ({checkoutItems.length} {checkoutItems.length === 1 ? "item" : "items"})</span>
                        <span className="font-semibold text-[#351d0e]">{formatCheckoutAmount(subtotal)}</span>
                      </div>
                      {couponDiscount > 0 && (
                        <div className="flex justify-between font-semibold text-[#278044]">
                          <span>Coupon discount ({appliedCoupon.code})</span>
                          <span>−{formatCheckoutAmount(couponDiscount)}</span>
                        </div>
                      )}
                      {couponDiscount > 0 && (
                        <div className="flex justify-between text-[#725d4b]">
                          <span>Amount after discount</span>
                          <span className="font-semibold text-[#351d0e]">{formatCheckoutAmount(discountedSubtotal)}</span>
                        </div>
                      )}
                      <div className="flex justify-between text-[#725d4b]">
                        <span className="flex items-center gap-1.5">
                          {taxSettings
                            ? !taxSettings.gst_enabled
                              ? "GST (disabled)"
                              : `${taxSettings.tax_mode === "Tax Inclusive" ? "GST included" : "GST"} (${taxSettings.gst_rate}%)`
                            : "GST settings"}
                          <Info size={14} className="text-[#8b735e]" />
                        </span>
                        <span>{taxSettings ? formatCheckoutAmount(gstAmount) : taxSettingsLoading ? "Loading..." : "Unavailable"}</span>
                      </div>
                      <div className="flex justify-between text-[#725d4b]">
                        <span>
                          {form.fulfillment_type === "Pickup"
                            ? "Pickup Charges"
                            : deliveryDistanceKm == null
                              ? "Delivery Charges"
                              : `Delivery (${deliveryDistanceKm} km)`}
                        </span>
                        <span className="font-semibold text-[#351d0e]">
                          {form.fulfillment_type === "Pickup"
                            ? "None"
                            : standardDeliveryCharge === 0
                              ? "Free"
                              : formatCheckoutAmount(standardDeliveryCharge)}
                        </span>
                      </div>
                      {expressDeliveryCharge > 0 && (
                        <div className="flex justify-between text-[#725d4b]">
                          <span>Express delivery</span>
                          <span className="font-semibold text-[#351d0e]">{formatCheckoutAmount(expressDeliveryCharge)}</span>
                        </div>
                      )}
                      {form.fulfillment_type === "Delivery" && deliverySettings?.estimated_delivery && (
                        <div className="flex justify-between text-[#725d4b]">
                          <span>Estimated delivery</span>
                          <span className="font-semibold text-[#351d0e]">{deliverySettings.estimated_delivery}</span>
                        </div>
                      )}
                      {form.fulfillment_type === "Delivery" && deliverySettings?.delivery_area && (
                        <div className="flex justify-between text-[#725d4b]">
                          <span>Delivery service area</span>
                          <span className="font-semibold text-[#351d0e]">{deliverySettings.delivery_area}</span>
                        </div>
                      )}
                      {form.fulfillment_type === "Delivery" && !deliveryCoordinates &&
                        (deliverySettings?.per_km_charge > 0 || deliverySettings?.max_delivery_distance > 0) && (
                        <p className="rounded-lg bg-[#fff7ef] px-3 py-2 text-[11px] leading-5 text-[#8b5a35]">
                          {deliverySettings.store_latitude == null
                            ? "Store coordinates are not set, so distance fees and range checks are unavailable."
                            : "Use Current Location or Calculate Delivery Charge to apply distance fees and check the delivery range. Manual addresses without a lookup use the base charge."}
                        </p>
                      )}
                      {deliveryOutsideRange && (
                        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700">
                          Delivery is available only within {deliverySettings.max_delivery_distance} km of our store.
                        </p>
                      )}
                      <div className="flex items-center justify-between rounded-xl bg-[#fff0df] px-3.5 py-3 font-bold text-[#351d0e]">
                        <span className="font-serif text-base sm:text-lg">Total Amount</span>
                        <span className="text-lg font-extrabold text-[#ef7412] sm:text-xl">{taxSettings ? formatCheckoutAmount(total) : "Unavailable"}</span>
                      </div>
                    </div>
                    {taxSettingsError && (
                      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700">
                        <p role="alert">Could not load current GST settings: {taxSettingsError}</p>
                        <button
                          type="button"
                          onClick={() => {
                            setTaxSettingsLoading(true);
                            setTaxSettingsError("");
                            setTaxSettingsLoadKey((key) => key + 1);
                          }}
                          className="rounded-md bg-white px-3 py-1.5 font-bold text-red-700 shadow-sm hover:bg-red-100"
                        >
                          Retry
                        </button>
                      </div>
                    )}
                    {deliverySettingsError && (
                      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700">
                        <p role="alert">Could not load current delivery settings: {deliverySettingsError}</p>
                        <button
                          type="button"
                          onClick={() => {
                            setDeliverySettingsLoading(true);
                            setDeliverySettingsError("");
                            setDeliverySettingsLoadKey((key) => key + 1);
                          }}
                          className="rounded-md bg-white px-3 py-1.5 font-bold text-red-700 shadow-sm hover:bg-red-100"
                        >
                          Retry
                        </button>
                      </div>
                    )}
                    <button
                      type="submit"
                      disabled={submitting || !checkoutItems.length || !taxSettings || !deliverySettings || deliveryOutsideRange}
                      className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#351d0e] px-5 py-3.5 text-sm font-semibold text-white shadow-sm transition hover:bg-[#a34720] disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      <LockKeyhole size={16} />
                      {submitting ? "Processing..." : !deliverySettings
                        ? deliverySettingsLoading ? "Loading delivery settings..." : "Delivery settings unavailable"
                        : deliveryOutsideRange
                          ? "Outside delivery range"
                          : !taxSettings
                        ? taxSettingsLoading ? "Loading tax settings..." : "Tax settings unavailable"
                        : form.payment_method === "Cash"
                          ? `Place Order · ${formatCheckoutAmount(total)}`
                          : `Pay Securely · ${formatCheckoutAmount(total)}`}
                      <span aria-hidden="true">→</span>
                    </button>
                    <p className="mt-3 flex items-center justify-center gap-2 text-center text-[11px] text-[#725d4b]">
                      <ShieldCheck size={15} className="text-[#a34720]" />
                      Secure Checkout <span className="text-[#d9c9b9]">|</span> Your information is safe with us.
                    </p>
                  </div>
                </section>
              </aside>
            </form>

            </>
          )}
        </PageContainer>
      </main>
    </>
  );
};

export default Checkout;
