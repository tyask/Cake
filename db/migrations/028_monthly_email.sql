-- Delivery preferences belong to the account, independently of workspace metadata.
ALTER TABLE app_users ADD COLUMN monthly_email_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE app_users ADD COLUMN monthly_email_start_month date;
ALTER TABLE app_users ADD CONSTRAINT app_users_monthly_email_start_month_check
  CHECK (monthly_email_start_month IS NULL OR EXTRACT(DAY FROM monthly_email_start_month) = 1);
