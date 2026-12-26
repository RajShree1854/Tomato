CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  email text UNIQUE,
  password_hash text,
  lat double precision,
  lng double precision
);

CREATE TABLE riders (
  user_id uuid PRIMARY KEY REFERENCES users(id),
  capacity int NOT NULL CHECK (capacity > 0),
  active_count int NOT NULL DEFAULT 0 CHECK (active_count >= 0),
  reserved_count int NOT NULL DEFAULT 0 CHECK (reserved_count >= 0),
  CHECK (active_count + reserved_count <= capacity)
);

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users(id),
  restaurant_id uuid NOT NULL REFERENCES users(id),
  rider_id uuid REFERENCES riders(user_id),
  status text NOT NULL DEFAULT 'PLACED' CHECK (
    status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')
  ),
  payment_status text NOT NULL DEFAULT 'PENDING' CHECK (
    payment_status IN ('PENDING', 'PAID', 'REFUND_PENDING')
  ),
  total integer NOT NULL CHECK (total >= 0),
  items jsonb NOT NULL DEFAULT '[]',
  drop_lat double precision NOT NULL,
  drop_lng double precision NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  ready_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (customer_id, idempotency_key)
);

CREATE TABLE offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  rider_id uuid NOT NULL REFERENCES riders(user_id),
  status text NOT NULL DEFAULT 'PENDING' CHECK (
    status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'DECLINED', 'REVOKED')
  ),
  round int NOT NULL DEFAULT 1 CHECK (round > 0),
  expires_at timestamptz NOT NULL,
  UNIQUE (order_id, rider_id, round)
);

CREATE UNIQUE INDEX one_live_offer ON offers (order_id)
  WHERE status IN ('PENDING', 'ACCEPTED');

CREATE INDEX pending_by_rider ON offers (rider_id)
  WHERE status = 'PENDING';

CREATE INDEX waiting_orders ON orders (ready_at)
  WHERE status = 'READY' AND rider_id IS NULL;

CREATE INDEX orders_by_rider ON orders (rider_id)
  WHERE status IN ('READY', 'PICKED_UP');

CREATE TABLE payment_events (
  event_id text PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE order_events (
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  type text NOT NULL,
  actor_id uuid,
  data jsonb,
  at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX order_events_by_order ON order_events (order_id, at);
