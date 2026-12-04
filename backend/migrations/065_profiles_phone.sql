-- Staff / user mobile number on profiles (waiter app profile edit).
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS phone text;
