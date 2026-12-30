-- BIG CART INDIA: mobile number at signup + vendor business profile (GSTIN or small-seller PAN, and full address).
-- Run once in EdgeOne PostgreSQL > SQL editor. Safe to run again; existing data is kept.
alter table public.users add column if not exists phone text;
alter table public.users add column if not exists business_name text;
alter table public.users add column if not exists gstin text;
alter table public.users add column if not exists addr_line1 text;
alter table public.users add column if not exists addr_line2 text;
alter table public.users add column if not exists city text;
alter table public.users add column if not exists state text;
alter table public.users add column if not exists pincode text;
alter table public.users add column if not exists gst_status text;
alter table public.users add column if not exists pan text;
alter table public.users add column if not exists gst_enrolment text;
alter table public.users add column if not exists profile_done boolean not null default false;
create unique index if not exists users_phone_role on public.users(phone, role) where phone is not null;
create unique index if not exists users_gstin_uq on public.users(gstin) where gstin is not null;
create unique index if not exists users_pan_unreg on public.users(pan) where gst_status = 'unregistered' and pan is not null;
create unique index if not exists users_enrol_uq on public.users(gst_enrolment) where gst_enrolment is not null;
-- only sellers must complete the business profile
update public.users set profile_done = true where role <> 'vendor';

-- product page: also return the seller information
create or replace function public.bc_product(pid int) returns jsonb language sql stable as $$
  select jsonb_build_object('id', p.id, 'name', p.name, 'icon', p.icon, 'description', p.description, 'images', p.images,
    'category', c.name, 'vendor', u.name, 'option_names', to_jsonb(p.option_names),
    'seller', jsonb_build_object('name', coalesce(nullif(u.business_name, ''), u.name), 'gstin', u.gstin,
        'gst_status', coalesce(u.gst_status, 'registered'), 'state', u.state,
        'address', nullif(concat_ws(', ', u.addr_line1, nullif(u.addr_line2, ''), u.city, u.state || coalesce(' - ' || u.pincode, '')), '')),
    'variants', coalesce((select jsonb_agg(jsonb_build_object('id', v.id, 'label', v.label, 'options', v.options, 'sku', v.sku,
                'barcode', v.barcode, 'image', v.image, 'price', v.price, 'stock', v.stock) order by v.id)
                from variants v where v.product_id = p.id), '[]'::jsonb))
  from products p join categories c on c.id = p.category_id join users u on u.id = p.vendor_id
  where p.id = pid and p.status = 'approved' and u.approved
$$;
