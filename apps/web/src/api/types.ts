/** The parts of the API contract this client reads. See docs/API_CONTRACT.md. */
export type OrderStatus =
  'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';
export type Role = 'CUSTOMER' | 'RESTAURANT' | 'RIDER' | 'ADMIN';
export type Point = { lat: number; lng: number };

export type Eta = {
  stage:
    | 'AWAITING_PAYMENT'
    | 'AWAITING_ACCEPTANCE'
    | 'PREPARING'
    | 'AWAITING_RIDER'
    | 'TO_RESTAURANT'
    | 'TO_CUSTOMER'
    | 'DELIVERED'
    | 'CANCELLED';
  method: 'GEOGRAPHIC_ESTIMATE' | 'ACTUAL' | 'UNAVAILABLE';
  confidence: 'LOW' | 'MEDIUM' | null;
  reason: string | null;
  remaining_seconds: number | null;
  lower_seconds: number | null;
  upper_seconds: number | null;
  estimated_arrival_at: string | null;
  updated_at: string;
  shared_delivery?: true;
};

export type Item = { name: string; quantity: number; unit_price: number };
export type Order = {
  id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  currency: 'INR';
  items: Item[];
  restaurant_id: string;
  rider_id?: string;
  created_at: string;
  updated_at: string;
  refund_required: boolean;
  eta?: Eta;
};

export type Offer = { offer_id: string; order_id: string };
export type Stop = Point & { order_id: string; type: 'PICKUP' | 'DELIVERY' };
export type RiderRoute = {
  state: 'ACTIVE' | 'INDEPENDENT' | 'NONE';
  intelligent_batch: boolean;
  order_ids: string[];
  stops: Stop[];
  next_stop: Stop | null;
  remaining_meters: number | null;
  remaining_seconds: number | null;
};
export type Receipt = Point & { received_at: string; online: boolean };

export type DemoActor = { id: string; token: string; location: Point };
export type DemoSession = {
  session_id: string;
  expires_at: string;
  max_orders: number;
  customer: DemoActor;
  restaurant: DemoActor;
  rider: DemoActor & { capacity: number };
};
export type DemoStatus = {
  enabled: boolean;
  session_seconds: number | null;
  max_orders: number;
  features: { batching: boolean; surge: boolean; support_ai: boolean };
  /** How many questions of one demonstration a hosted model may read. */
  support_ai_questions: number;
};

export type SupportAnswer = {
  order_id: string;
  status: OrderStatus;
  answer: string;
  intent: string;
  eta: Eta;
  delay: { code: string; is_delayed: boolean | null };
  mode: 'AI_ASSISTED' | 'DETERMINISTIC';
  tools_used: string[];
  as_of: string;
};

export type Level = 'NORMAL' | 'ELEVATED' | 'HIGH' | 'CRITICAL';
export type Zone = {
  zone_id: string;
  center: Point;
  polygon: Point[];
  waiting_orders: number;
  due_orders: number;
  online_riders: number;
  effective_available_slots: number;
  pressure_ratio: number;
  level: Level;
  no_supply: boolean;
  oldest_wait_seconds: number;
  priority_boost_seconds: number;
};
export type Pressure = {
  enabled: boolean;
  as_of: string;
  snapshot_age_seconds: number;
  total_waiting_orders: number;
  unique_available_slots: number;
  online_riders: number;
  zones: Zone[];
  next_after: string | null;
};
export type DelayItem = {
  order_id: string;
  status: OrderStatus;
  code: string;
  is_delayed: boolean | null;
  stage: Eta['stage'];
  observed_seconds: number | null;
  threshold_seconds: number | null;
  quality: string;
  action: string;
  eta_available: boolean;
};
export type Delays = {
  items: DelayItem[];
  page_counts: { code: string; count: number }[];
  next_after: string | null;
  as_of: string | null;
};
