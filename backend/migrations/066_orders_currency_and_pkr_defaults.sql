-- Snapshot currency on orders at checkout time, and default NEW restaurants to PKR.
-- Does NOT rewrite existing restaurant or order currency values.

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS currency varchar(3) DEFAULT 'PKR';

-- Default for newly inserted rows only (no mass UPDATE of existing restaurants/settings)
ALTER TABLE restaurant_settings
  ALTER COLUMN currency SET DEFAULT 'PKR';

ALTER TABLE restaurants
  ALTER COLUMN currency SET DEFAULT 'PKR';
