-- BIG CART INDIA: mobile number for customer and vendor accounts.
-- Run once in EdgeOne PostgreSQL > SQL editor. Safe to run again; existing accounts are not changed.
alter table public.users add column if not exists phone text;
create unique index if not exists users_phone_role on public.users(phone, role) where phone is not null;
