CREATE TABLE monthly_email_deliveries (
  user_id text NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  delivery_month date NOT NULL CHECK (extract(day FROM delivery_month) = 1),
  claim_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('PREPARING', 'DISPATCHING', 'SENT', 'FAILED', 'UNKNOWN', 'SKIPPED')),
  attempts integer NOT NULL DEFAULT 1 CHECK (attempts > 0),
  retryable boolean NOT NULL DEFAULT false,
  error_code text,
  provider_message_id text,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, delivery_month)
);

CREATE INDEX monthly_email_deliveries_active_idx ON monthly_email_deliveries (claimed_at)
  WHERE status IN ('PREPARING', 'DISPATCHING');
