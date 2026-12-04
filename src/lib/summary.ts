/** Aggregates TikTok Shop order objects (202309 shape) into a compact sales report. */

type Money = string | number | undefined | null;
const num = (v: Money): number => (v === undefined || v === null || v === "" ? 0 : Number(v) || 0);

export type RawOrder = {
  id: string;
  status: string;
  create_time: number;
  user_id?: string;
  is_cod?: boolean;
  payment_method_name?: string;
  shipping_provider?: string;
  delivery_option_name?: string;
  cancel_reason?: string;
  cancellation_initiator?: string;
  recipient_address?: { district_info?: { address_level?: string; address_name?: string }[] };
  payment?: {
    original_total_product_price?: Money;
    seller_discount?: Money;
    platform_discount?: Money;
    sub_total?: Money;
    total_amount?: Money;
    shipping_fee?: Money;
  };
  line_items?: {
    product_id?: string;
    product_name?: string;
    seller_sku?: string;
    sku_name?: string;
    original_price?: Money;
    sale_price?: Money;
    seller_discount?: Money;
    platform_discount?: Money;
    is_gift?: boolean;
    display_status?: string;
  }[];
};

/** TikTok mixes English and Indonesian province names; fold them to Indonesian. */
const PROVINCE_ID: Record<string, string> = {
  "west java": "Jawa Barat", "central java": "Jawa Tengah", "east java": "Jawa Timur", "special region of yogyakarta": "DI Yogyakarta",
  "yogyakarta": "DI Yogyakarta", "jakarta": "DKI Jakarta", "special capital region of jakarta": "DKI Jakarta", "north sumatra": "Sumatera Utara",
  "west sumatra": "Sumatera Barat", "south sumatra": "Sumatera Selatan", "bangka belitung islands": "Kepulauan Bangka Belitung",
  "riau islands": "Kepulauan Riau", "west kalimantan": "Kalimantan Barat", "central kalimantan": "Kalimantan Tengah",
  "south kalimantan": "Kalimantan Selatan", "east kalimantan": "Kalimantan Timur", "north kalimantan": "Kalimantan Utara",
  "north sulawesi": "Sulawesi Utara", "central sulawesi": "Sulawesi Tengah", "south sulawesi": "Sulawesi Selatan",
  "southeast sulawesi": "Sulawesi Tenggara", "west sulawesi": "Sulawesi Barat", "west nusa tenggara": "Nusa Tenggara Barat",
  "east nusa tenggara": "Nusa Tenggara Timur", "north maluku": "Maluku Utara", "west papua": "Papua Barat",
};
export const provinceId = (name: string) => PROVINCE_ID[name.trim().toLowerCase()] ?? name.trim();

const JKT_OFFSET_S = 7 * 3600;
const jktDate = (unix: number) => new Date((unix + JKT_OFFSET_S) * 1000).toISOString().slice(0, 10);
const jktHour = (unix: number) => new Date((unix + JKT_OFFSET_S) * 1000).getUTCHours();

/** GMV as TikTok's Seller Center shows it: product price after seller discount, before platform subsidies. */
function orderGmv(o: RawOrder): number {
  const p = o.payment ?? {};
  return num(p.original_total_product_price) - num(p.seller_discount);
}

const isCancelled = (o: RawOrder) => o.status === "CANCELLED";
const isUnpaid = (o: RawOrder) => o.status === "UNPAID";

function bump<K>(m: Map<K, number[]>, k: K, vals: number[]) {
  const cur = m.get(k);
  if (!cur) m.set(k, [...vals]);
  else vals.forEach((v, i) => (cur[i] += v));
}
const top = <K>(m: Map<K, number[]>, by: number, n: number) =>
  [...m.entries()].sort((a, b) => b[1][by] - a[1][by]).slice(0, n);

export function summarizeOrders(orders: RawOrder[], topN = { products: 60, skus: 80 }) {
  const buyers = new Set<string>();
  const tot = { orders: 0, valid: 0, cancelled: 0, cancelled_gmv: 0, unpaid: 0, unpaid_gmv: 0, gmv: 0, paid_by_buyer: 0,
    gross_price: 0, seller_discount: 0, platform_discount: 0, units: 0, multi_unit_orders: 0, cod: 0 };
  const byDay = new Map<string, number[]>(); // orders, valid, gmv, units, cancelled, cancelled_gmv
  const byHour = new Map<number, number[]>(); // orders, valid
  const byStatus = new Map<string, number[]>(); // orders, gmv
  const pay = new Map<string, number[]>(); // valid orders, gmv
  const prov = new Map<string, number[]>();
  const ship = new Map<string, number[]>();
  const reasons = new Map<string, number[]>(); // count, gmv
  const reasonWho = new Map<string, string>();
  const prods = new Map<string, number[]>(); // units, gmv, cancelled_units, seller_disc, platform_disc, orders
  const prodName = new Map<string, string>();
  const prodVariants = new Map<string, Map<string, number>>();
  const skus = new Map<string, number[]>(); // units, gmv, cancelled_units
  const skuInfo = new Map<string, [string, string]>();

  for (const o of orders) {
    const gmv = orderGmv(o);
    const day = jktDate(o.create_time);
    const cancelled = isCancelled(o);
    const unpaid = isUnpaid(o);
    const valid = !cancelled && !unpaid;
    const items = (o.line_items ?? []).filter((li) => !li.is_gift);
    tot.orders++;
    bump(byStatus, o.status, [1, gmv]);
    bump(byHour, jktHour(o.create_time), [1, valid ? 1 : 0]);
    bump(byDay, day, [1, valid ? 1 : 0, valid ? gmv : 0, valid ? items.length : 0, cancelled ? 1 : 0, cancelled ? gmv : 0]);
    if (cancelled) {
      tot.cancelled++;
      tot.cancelled_gmv += gmv;
      const r = o.cancel_reason || "(tanpa alasan)";
      bump(reasons, r, [1, gmv]);
      if (o.cancellation_initiator) reasonWho.set(r, o.cancellation_initiator);
    } else if (unpaid) {
      tot.unpaid++;
      tot.unpaid_gmv += gmv;
    } else {
      const p = o.payment ?? {};
      tot.valid++;
      tot.gmv += gmv;
      tot.paid_by_buyer += num(p.total_amount);
      tot.gross_price += num(p.original_total_product_price);
      tot.seller_discount += num(p.seller_discount);
      tot.platform_discount += num(p.platform_discount);
      tot.units += items.length;
      if (items.length > 1) tot.multi_unit_orders++;
      if (o.is_cod) tot.cod++;
      if (o.user_id) buyers.add(o.user_id);
      bump(pay, o.payment_method_name || "-", [1, gmv]);
      const province = provinceId(o.recipient_address?.district_info?.find((d) => d.address_level === "L1")?.address_name || "-");
      bump(prov, province, [1, gmv]);
      bump(ship, o.shipping_provider || "-", [1, gmv]);
    }
    const seenProd = new Set<string>();
    for (const li of items) {
      const pid = li.product_id || li.product_name || "-";
      const liGmv = num(li.original_price) - num(li.seller_discount);
      prodName.set(pid, li.product_name || pid);
      if (valid) {
        bump(prods, pid, [1, liGmv, 0, num(li.seller_discount), num(li.platform_discount), seenProd.has(pid) ? 0 : 1]);
        seenProd.add(pid);
        const v = prodVariants.get(pid) ?? new Map<string, number>();
        v.set(li.sku_name || "-", (v.get(li.sku_name || "-") ?? 0) + 1);
        prodVariants.set(pid, v);
      } else if (cancelled) bump(prods, pid, [0, 0, 1, 0, 0, 0]);
      const sku = li.seller_sku || li.sku_name || "-";
      skuInfo.set(sku, [li.product_name || "", li.sku_name || ""]);
      bump(skus, sku, valid ? [1, liGmv, 0] : [0, 0, cancelled ? 1 : 0]);
    }
  }

  const r = (n: number) => Math.round(n);
  return {
    totals: { ...(Object.fromEntries(Object.entries(tot).map(([k, v]) => [k, r(v)])) as Record<keyof typeof tot, number>), buyers: buyers.size,
      aov: tot.valid ? r(tot.gmv / tot.valid) : 0 },
    by_day: [...byDay.entries()].sort().map(([d, v]) => [d, ...v.map(r)]),
    by_hour: Array.from({ length: 24 }, (_, h) => [h, ...(byHour.get(h) ?? [0, 0])]),
    by_status: Object.fromEntries([...byStatus.entries()].map(([k, v]) => [k, v.map(r)])),
    payment: top(pay, 0, 12).map(([k, v]) => [k, ...v.map(r)]),
    provinces: top(prov, 0, 12).map(([k, v]) => [k, ...v.map(r)]),
    shipping: top(ship, 0, 8).map(([k, v]) => [k, ...v.map(r)]),
    cancel_reasons: top(reasons, 0, 15).map(([k, v]) => [k, ...v.map(r), reasonWho.get(k) ?? ""]),
    products: top(prods, 1, topN.products).map(([pid, v]) => {
      const variants = [...(prodVariants.get(pid) ?? new Map()).entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
      return [prodName.get(pid), pid, ...v.map(r), variants.map(([n, c]) => `${n} (${c})`).join("; ")];
    }),
    skus: top(skus, 0, topN.skus).map(([sku, v]) => [sku, ...(skuInfo.get(sku) ?? ["", ""]), ...v.map(r)]),
    columns: {
      by_day: ["date", "orders", "valid_orders", "gmv", "units", "cancelled", "cancelled_gmv"],
      by_hour: ["hour_wib", "orders", "valid_orders"],
      by_status: ["orders", "gmv"],
      payment: ["method", "valid_orders", "gmv"],
      provinces: ["province", "valid_orders", "gmv"],
      shipping: ["provider", "valid_orders", "gmv"],
      cancel_reasons: ["reason", "orders", "gmv", "initiator"],
      products: ["product_name", "product_id", "units", "gmv", "cancelled_units", "seller_discount", "platform_discount", "orders", "top_variants"],
      skus: ["seller_sku", "product_name", "sku_name", "units", "gmv", "cancelled_units"],
    },
    notes: [
      "Dates and hours are Asia/Jakarta, by order create_time.",
      "gmv = product price after seller discount, before platform subsidies (Seller Center GMV). Counted for valid orders (not cancelled, not unpaid).",
      "paid_by_buyer = payment.total_amount after platform discounts and shipping.",
      "Each line item is one unit; gift items are excluded.",
    ],
  };
}

/** Per-day breakdown so a page can re-aggregate any date range (Seller Center style period picker). */
export function summarizeByDay(orders: RawOrder[]) {
  type Day = {
    t: number[]; // orders, valid, gmv, units, cancelled, cancelled_gmv, seller_disc, platform_disc, paid, gross, multi, unpaid
    h: number[]; // orders per WIB hour
    s: Record<string, number>;
    pm: Record<string, number[]>;
    pv: Record<string, number[]>;
    sh: Record<string, number[]>;
    r: Record<string, number[]>;
    p: Record<string, number[]>; // units, gmv, cancelled_units, seller_disc, platform_disc, orders
    v: Record<string, Record<string, number>>;
    k: Record<string, number[]>; // units, gmv, cancelled_units
  };
  const days: Record<string, Day> = {};
  const pname: Record<string, string> = {};
  const sinfo: Record<string, [string, string]> = {};
  const rwho: Record<string, string> = {};
  const add = (m: Record<string, number[]>, k: string, vals: number[]) => {
    const c = m[k];
    if (!c) m[k] = [...vals];
    else vals.forEach((x, i) => (c[i] += x));
  };
  for (const o of orders) {
    const d = jktDate(o.create_time);
    const D = (days[d] ??= { t: Array(12).fill(0), h: Array(24).fill(0), s: {}, pm: {}, pv: {}, sh: {}, r: {}, p: {}, v: {}, k: {} });
    const p = o.payment ?? {};
    const gmv = orderGmv(o);
    const cancelled = isCancelled(o), unpaid = isUnpaid(o), valid = !cancelled && !unpaid;
    const items = (o.line_items ?? []).filter((li) => !li.is_gift);
    D.t[0]++;
    D.h[jktHour(o.create_time)]++;
    D.s[o.status] = (D.s[o.status] ?? 0) + 1;
    if (cancelled) {
      D.t[4]++; D.t[5] += gmv;
      const r = o.cancel_reason || "(tanpa alasan)";
      add(D.r, r, [1, gmv]);
      if (o.cancellation_initiator) rwho[r] = o.cancellation_initiator;
    } else if (unpaid) D.t[11]++;
    else {
      D.t[1]++; D.t[2] += gmv; D.t[3] += items.length;
      D.t[6] += num(p.seller_discount); D.t[7] += num(p.platform_discount); D.t[8] += num(p.total_amount); D.t[9] += num(p.original_total_product_price);
      if (items.length > 1) D.t[10]++;
      add(D.pm, o.payment_method_name || "-", [1, gmv]);
      add(D.pv, provinceId(o.recipient_address?.district_info?.find((x) => x.address_level === "L1")?.address_name || "-"), [1, gmv]);
      add(D.sh, o.shipping_provider || "-", [1, gmv]);
    }
    const seen = new Set<string>();
    for (const li of items) {
      const pid = li.product_id || li.product_name || "-";
      pname[pid] = li.product_name || pid;
      const sku = li.seller_sku || li.sku_name || "-";
      sinfo[sku] = [pid, li.sku_name || ""];
      const g = num(li.original_price) - num(li.seller_discount);
      if (valid) {
        add(D.p, pid, [1, g, 0, num(li.seller_discount), num(li.platform_discount), seen.has(pid) ? 0 : 1]);
        seen.add(pid);
        const vv = (D.v[pid] ??= {});
        vv[li.sku_name || "-"] = (vv[li.sku_name || "-"] ?? 0) + 1;
        add(D.k, sku, [1, g, 0]);
      } else if (cancelled) {
        add(D.p, pid, [0, 0, 1, 0, 0, 0]);
        add(D.k, sku, [0, 0, 1]);
      }
    }
  }
  const r = (x: number) => Math.round(x);
  for (const D of Object.values(days)) {
    D.t = D.t.map(r);
    for (const m of [D.pm, D.pv, D.sh, D.r, D.p, D.k]) for (const k of Object.keys(m)) m[k] = m[k].map(r);
  }
  return {
    days,
    names: { products: pname, skus: sinfo, reason_initiator: rwho },
    columns: {
      t: ["orders", "valid", "gmv", "units", "cancelled", "cancelled_gmv", "seller_discount", "platform_discount", "paid_by_buyer", "gross_price", "multi_unit_orders", "unpaid"],
      p: ["units", "gmv", "cancelled_units", "seller_discount", "platform_discount", "orders"],
      k: ["units", "gmv", "cancelled_units"],
      pm_pv_sh: ["valid_orders", "gmv"],
      r: ["orders", "gmv"],
    },
  };
}
