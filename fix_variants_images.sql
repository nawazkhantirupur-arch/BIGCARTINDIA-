-- BIG CART INDIA: ONE script that brings the database up to date for variants + images (v3.1).
-- Run it once in EdgeOne PostgreSQL > SQL Editor. It is safe to run again and does not delete your data.

-- BIG CART INDIA: product variants. Run once in EdgeOne PostgreSQL > SQL Editor (safe to run again).
create table if not exists public.variants(
  id serial primary key,
  product_id int not null references public.products(id) on delete cascade,
  label text not null default 'Default',
  options jsonb not null default '{}'::jsonb,
  sku text,
  cost int not null check (cost > 0),
  margin int not null check (margin between 10 and 50),
  price int generated always as ((round(cost * (100 + margin) / 100.0))::int) stored,
  stock int not null check (stock >= 0),
  created_at timestamptz not null default now());
create index if not exists v_prod on public.variants(product_id);

alter table public.categories add column if not exists option_names text[] not null default '{}';
alter table public.products add column if not exists description text not null default '';
alter table public.products add column if not exists option_names text[] not null default '{}';
alter table public.order_items add column if not exists variant_id int references public.variants(id);

do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'products' and column_name = 'cost') then
    insert into variants(product_id, label, cost, margin, stock) select id, 'Default', cost, margin, stock from products;
    alter table products drop column price;
    alter table products drop column cost;
    alter table products drop column margin;
    alter table products drop column stock;
  end if;
end $$;

update order_items oi set variant_id = (select min(v.id) from variants v where v.product_id = oi.product_id) where variant_id is null;

-- starter categories with suggested variant options
insert into categories(name, option_names) values
  ('Electronics','{Storage,Color}'), ('Fashion','{Size,Color}'), ('Home','{Color,Size}'),
  ('Grocery','{Pack size}'), ('Books','{Format,Language}'), ('Beauty','{Shade,Size}')
on conflict do nothing;
update categories c set option_names = d.o
from (values ('electronics','{Storage,Color}'::text[]), ('fashion','{Size,Color}'), ('home','{Color,Size}'),
             ('grocery','{Pack size}'), ('books','{Format,Language}'), ('beauty','{Shade,Size}')) d(n, o)
where lower(c.name) = d.n and c.option_names = '{}';

create or replace function public.bc_import(vid int, adm boolean, rows jsonb) returns int language plpgsql as $$
declare r jsonb; v jsonb; pid int; n int := 0;
begin
  for r in select * from jsonb_array_elements(rows) loop
    insert into products(vendor_id, category_id, name, icon, description, option_names, status)
    values (vid, bc_cat(r->>'category'), trim(r->>'name'), coalesce(nullif(r->>'icon',''),'📦'), coalesce(r->>'description',''),
            array(select jsonb_array_elements_text(coalesce(r->'option_names','[]'::jsonb))),
            case when adm then 'approved' else 'pending' end)
    returning id into pid;
    for v in select * from jsonb_array_elements(r->'variants') loop
      insert into variants(product_id, label, options, sku, cost, margin, stock)
      values (pid, coalesce(nullif(v->>'label',''),'Default'), coalesce(v->'options','{}'::jsonb), nullif(v->>'sku',''),
              (v->>'cost')::int, (v->>'margin')::int, (v->>'stock')::int);
    end loop;
    n := n + 1;
  end loop;
  return n;
end $$;

create or replace function public.bc_list_products(cat int, q text, lim int, off int) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(t), '[]'::jsonb) from (
    select p.id, p.name, p.icon, c.name as category, u.name as vendor,
           min(v.price) as price, max(v.price) as price_max, sum(v.stock)::int as stock, count(v.id)::int as nv
    from products p join categories c on c.id = p.category_id join users u on u.id = p.vendor_id
         join variants v on v.product_id = p.id
    where p.status = 'approved' and u.approved and v.stock > 0
      and (cat is null or p.category_id = cat) and (q is null or p.name ilike '%' || q || '%')
    group by p.id, c.name, u.name
    order by p.id desc limit lim offset off) t
$$;

create or replace function public.bc_product(pid int) returns jsonb language sql stable as $$
  select jsonb_build_object('id', p.id, 'name', p.name, 'icon', p.icon, 'description', p.description,
    'category', c.name, 'vendor', u.name, 'option_names', to_jsonb(p.option_names),
    'variants', coalesce((select jsonb_agg(jsonb_build_object('id', v.id, 'label', v.label, 'options', v.options,
                'price', v.price, 'stock', v.stock) order by v.id) from variants v where v.product_id = p.id), '[]'::jsonb))
  from products p join categories c on c.id = p.category_id join users u on u.id = p.vendor_id
  where p.id = pid and p.status = 'approved' and u.approved
$$;

create or replace function public.bc_admin_products(st text, lim int, off int) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(t), '[]'::jsonb) from (
    select p.id, p.name, p.icon, p.status, u.name as vendor, min(v.price) as price, max(v.price) as price_max,
           min(v.margin) as margin_min, max(v.margin) as margin_max, sum(v.stock)::int as stock, count(v.id)::int as nv
    from products p join users u on u.id = p.vendor_id join variants v on v.product_id = p.id
    where (st is null or st = '' or p.status = st)
    group by p.id, u.name
    order by (p.status = 'pending') desc, p.id desc limit lim offset off) t
$$;

create or replace function public.bc_my_products(vid int, lim int, off int) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(t), '[]'::jsonb) from (
    select p.id, p.name, p.icon, p.status, c.name as category,
      (select jsonb_agg(jsonb_build_object('id', v.id, 'label', v.label, 'cost', v.cost, 'margin', v.margin,
                'price', v.price, 'stock', v.stock) order by v.id) from variants v where v.product_id = p.id) as variants
    from products p join categories c on c.id = p.category_id
    where p.vendor_id = vid order by p.id desc limit lim offset off) t
$$;

create or replace function public.bc_place_order(cid int, items jsonb) returns jsonb language plpgsql as $$
declare v_order int; tot int := 0; it jsonb; v variants%rowtype; p products%rowtype; qty int;
begin
  insert into orders(customer_id, total) values (cid, 0) returning id into v_order;
  for it in select * from jsonb_array_elements(items) loop
    qty := (it->>'qty')::int;
    if qty is null or qty < 1 then raise exception 'Invalid quantity'; end if;
    select vv.* into v from variants vv join products pr on pr.id = vv.product_id join users u on u.id = pr.vendor_id
      where vv.id = (it->>'variant_id')::int and pr.status = 'approved' and u.approved for update of vv;
    if not found then raise exception 'Invalid item'; end if;
    select * into p from products where id = v.product_id;
    if v.stock < qty then raise exception '% (%) is out of stock', p.name, v.label; end if;
    update variants set stock = stock - qty where id = v.id;
    insert into order_items(order_id, product_id, variant_id, vendor_id, qty, price, cost)
      values (v_order, p.id, v.id, p.vendor_id, qty, v.price, v.cost);
    tot := tot + v.price * qty;
  end loop;
  update orders set total = tot where id = v_order;
  return jsonb_build_object('order_id', v_order, 'total', tot);
end $$;

create or replace function public.bc_vendor_orders(vid int) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(t), '[]'::jsonb) from (
    select oi.id, oi.order_id, oi.qty, oi.price,
           p.name || case when v.label is not null and v.label <> 'Default' then ' (' || v.label || ')' else '' end as name
    from order_items oi join products p on p.id = oi.product_id left join variants v on v.id = oi.variant_id
    where oi.vendor_id = vid order by oi.id desc limit 100) t
$$;

-- BIG CART INDIA v3: product images (up to 12), variant SKU/barcode/image.
-- Run AFTER variants_migration.sql, once, in EdgeOne PostgreSQL > SQL Editor (safe to run again).
alter table public.products add column if not exists images jsonb not null default '[]'::jsonb;
alter table public.variants add column if not exists barcode text;
alter table public.variants add column if not exists image text;

create or replace function public.bc_import(vid int, adm boolean, rows jsonb) returns int language plpgsql as $$
declare r jsonb; v jsonb; pid int; n int := 0;
begin
  for r in select * from jsonb_array_elements(rows) loop
    insert into products(vendor_id, category_id, name, icon, description, option_names, images, status)
    values (vid, bc_cat(r->>'category'), trim(r->>'name'), coalesce(nullif(r->>'icon',''),'📦'), coalesce(r->>'description',''),
            array(select jsonb_array_elements_text(coalesce(r->'option_names','[]'::jsonb))),
            coalesce(r->'images','[]'::jsonb),
            case when adm then 'approved' else 'pending' end)
    returning id into pid;
    for v in select * from jsonb_array_elements(r->'variants') loop
      insert into variants(product_id, label, options, sku, barcode, image, cost, margin, stock)
      values (pid, coalesce(nullif(v->>'label',''),'Default'), coalesce(v->'options','{}'::jsonb), nullif(v->>'sku',''),
              nullif(v->>'barcode',''), nullif(v->>'image',''), (v->>'cost')::int, (v->>'margin')::int, (v->>'stock')::int);
    end loop;
    n := n + 1;
  end loop;
  return n;
end $$;

create or replace function public.bc_list_products(cat int, q text, lim int, off int) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(t), '[]'::jsonb) from (
    select p.id, p.name, p.icon, (p.images->>0) as image, c.name as category, u.name as vendor,
           min(v.price) as price, max(v.price) as price_max, sum(v.stock)::int as stock, count(v.id)::int as nv
    from products p join categories c on c.id = p.category_id join users u on u.id = p.vendor_id
         join variants v on v.product_id = p.id
    where p.status = 'approved' and u.approved and v.stock > 0
      and (cat is null or p.category_id = cat) and (q is null or p.name ilike '%' || q || '%')
    group by p.id, c.name, u.name
    order by p.id desc limit lim offset off) t
$$;

create or replace function public.bc_product(pid int) returns jsonb language sql stable as $$
  select jsonb_build_object('id', p.id, 'name', p.name, 'icon', p.icon, 'description', p.description, 'images', p.images,
    'category', c.name, 'vendor', u.name, 'option_names', to_jsonb(p.option_names),
    'variants', coalesce((select jsonb_agg(jsonb_build_object('id', v.id, 'label', v.label, 'options', v.options, 'sku', v.sku,
                'barcode', v.barcode, 'image', v.image, 'price', v.price, 'stock', v.stock) order by v.id)
                from variants v where v.product_id = p.id), '[]'::jsonb))
  from products p join categories c on c.id = p.category_id join users u on u.id = p.vendor_id
  where p.id = pid and p.status = 'approved' and u.approved
$$;

create or replace function public.bc_admin_products(st text, lim int, off int) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(t), '[]'::jsonb) from (
    select p.id, p.name, p.icon, (p.images->>0) as image, p.status, u.name as vendor, min(v.price) as price, max(v.price) as price_max,
           min(v.margin) as margin_min, max(v.margin) as margin_max, sum(v.stock)::int as stock, count(v.id)::int as nv
    from products p join users u on u.id = p.vendor_id join variants v on v.product_id = p.id
    where (st is null or st = '' or p.status = st)
    group by p.id, u.name
    order by (p.status = 'pending') desc, p.id desc limit lim offset off) t
$$;

create or replace function public.bc_my_products(vid int, lim int, off int) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(t), '[]'::jsonb) from (
    select p.id, p.name, p.icon, p.status, p.description, p.images, to_jsonb(p.option_names) as option_names, c.name as category,
      (select jsonb_agg(jsonb_build_object('id', v.id, 'label', v.label, 'options', v.options, 'sku', v.sku, 'barcode', v.barcode,
                'image', v.image, 'cost', v.cost, 'margin', v.margin, 'price', v.price, 'stock', v.stock) order by v.id)
       from variants v where v.product_id = p.id) as variants
    from products p join categories c on c.id = p.category_id
    where p.vendor_id = vid order by p.id desc limit lim offset off) t
$$;

-- fallback storage for product images (used automatically if EdgeOne Blob is unavailable)
create table if not exists public.image_files(
  key text primary key,
  user_id int not null,
  data text not null,
  created_at timestamptz not null default now());
