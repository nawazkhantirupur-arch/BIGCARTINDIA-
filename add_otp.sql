-- BIG CART INDIA: OTP (mobile verification). Run once in EdgeOne PostgreSQL > SQL editor. Safe to run again.
alter table public.users add column if not exists phone_verified boolean not null default false;
create table if not exists public.otp_sends(
  id serial primary key,
  phone text not null,
  ip text,
  purpose text,
  created_at timestamptz not null default now());
create index if not exists otp_sends_phone on public.otp_sends(phone, created_at);
create index if not exists otp_sends_ip on public.otp_sends(ip, created_at);
