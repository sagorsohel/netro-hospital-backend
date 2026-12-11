/**
 * Online order steps. Delivery: pending -> confirmed -> packed -> out_for_delivery -> completed.
 * Pickup:   pending -> confirmed -> packed -> ready_for_pickup -> completed.
 * The pharmacy can cancel any time before completed; the customer only while pending.
 */
export const ORDER_STATUS = {
  pending: { label: "Order placed", bn: "অর্ডার করা হয়েছে" },
  confirmed: { label: "Confirmed", bn: "নিশ্চিত হয়েছে" },
  packed: { label: "Packed", bn: "প্যাক করা হয়েছে" },
  out_for_delivery: { label: "Out for delivery", bn: "ডেলিভারিতে বের হয়েছে" },
  ready_for_pickup: { label: "Ready for pickup", bn: "নিতে আসুন" },
  completed: { label: "Delivered", bn: "পৌঁছে গেছে" },
  cancelled: { label: "Cancelled", bn: "বাতিল" },
};

export const ACTIVE_STATUSES = ["pending", "confirmed", "packed", "out_for_delivery", "ready_for_pickup"];

/** the next steps the pharmacy may choose from this status */
export const nextStatuses = (status, fulfillment) => {
  const ship = fulfillment === "pickup" ? "ready_for_pickup" : "out_for_delivery";
  switch (status) {
    case "pending":
      return ["confirmed", "cancelled"];
    case "confirmed":
      return ["packed", "cancelled"];
    case "packed":
      return [ship, "cancelled"];
    case "out_for_delivery":
    case "ready_for_pickup":
      return ["completed", "cancelled"];
    default:
      return [];
  }
};

/** push message the customer gets when the order reaches this status */
export const customerMessage = (order, status) => {
  const no = `#${order.orderNo}`;
  switch (status) {
    case "confirmed":
      return { title: "Order confirmed ✅", body: `Your order ${no} is confirmed. We are preparing your medicines.` };
    case "packed":
      return { title: "Order packed 📦", body: `Your order ${no} is packed.` };
    case "out_for_delivery":
      return { title: "On the way 🛵", body: `Your order ${no} is out for delivery. Please keep ৳${Number(order.total).toFixed(0)} ready.` };
    case "ready_for_pickup":
      return { title: "Ready for pickup 🏥", body: `Your order ${no} is ready. Please collect it from the pharmacy counter.` };
    case "completed":
      return { title: "Order delivered 🎉", body: `Your order ${no} is complete. Thank you! Get well soon.` };
    case "cancelled":
      return { title: "Order cancelled", body: `Your order ${no} was cancelled.${order.cancelReason ? ` Reason: ${order.cancelReason}` : ""}` };
    default:
      return { title: "Order update", body: `Your order ${no}: ${ORDER_STATUS[status]?.label || status}` };
  }
};
