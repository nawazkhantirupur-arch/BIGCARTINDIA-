-- BIG CART INDIA: run this once in EdgeOne Storage > PostgreSQL > SQL Editor.
create table if not exists public.users(
  id serial primary key,
  role text not null check (role in ('admin','vendor','customer')),
  name text not null, email text not null, pw text not null,
  approved boolean not null default false,
  created_at timestamptz not null default now(),
  unique (email, role));
create unique index if not exists one_admin on public.users(role) where role = 'admin';

create table if not exists public.categories(id serial primary key, name text not null);
create unique index if not exists cat_lower on public.categories(lower(name));

create table if not exists public.products(
  id serial primary key,
  vendor_id int not null references public.users(id),
  category_id int not null references public.categories(id),
  name text not null, icon text default '📦',
  cost int not null check (cost > 0),
  margin int not null check (margin between 10 and 50),
  price int generated always as ((round(cost * (100 + margin) / 100.0))::int) stored,
  stock int not null check (stock >= 0),
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  created_at timestamptz not null default now());
create index if not exists p_list on public.products(status, category_id, id);
create index if not exists p_vendor on public.products(vendor_id, id);

create table if not exists public.orders(
  id serial primary key, customer_id int not null references public.users(id),
  total int not null, created_at timestamptz not null default now());
create table if not exists public.order_items(
  id serial primary key, order_id int not null references public.orders(id),
  product_id int not null references public.products(id), vendor_id int not null,
  qty int not null check (qty > 0), price int not null, cost int not null);
create table if not exists public.settings(k text primary key, v text);
insert into public.settings values ('commission','8') on conflict do nothing;

create or replace function public.bc_cat(n text) returns int language plpgsql as $$
declare i int;
begin
  insert into categories(name) values (trim(n)) on conflict do nothing;
  select id into i from categories where lower(name) = lower(trim(n));
  return i;
end $$;

create or replace function public.bc_import(vid int, adm boolean, rows jsonb) returns int language plpgsql as $$
declare r jsonb; n int := 0;
begin
  for r in select * from jsonb_array_elements(rows) loop
    insert into products(vendor_id, category_id, name, icon, cost, margin, stock, status)
    values (vid, bc_cat(r->>'category'), trim(r->>'name'), coalesce(nullif(r->>'icon',''),'📦'),
            (r->>'cost')::int, (r->>'margin')::int, (r->>'stock')::int,
            case when adm then 'approved' else 'pending' end);
    n := n + 1;
  end loop;
  return n;
end $$;

create or replace function public.bc_list_products(cat int, q text, lim int, off int) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(t), '[]'::jsonb) from (
    select p.id, p.name, p.icon, p.price, p.stock, c.name as category, u.name as vendor
    from products p join categories c on c.id = p.category_id join users u on u.id = p.vendor_id
    where p.status = 'approved' and u.approved and p.stock > 0
      and (cat is null or p.category_id = cat) and (q is null or p.name ilike '%' || q || '%')
    order by p.id desc limit lim offset off) t
$$;

create or replace function public.bc_admin_products(st text, lim int, off int) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(t), '[]'::jsonb) from (
    select p.id, p.name, p.icon, p.cost, p.margin, p.price, p.stock, p.status, u.name as vendor
    from products p join users u on u.id = p.vendor_id
    where (st is null or st = '' or p.status = st)
    order by (p.status = 'pending') desc, p.id desc limit lim offset off) t
$$;

create or replace function public.bc_approve_all() returns int language sql as $$
  with u as (update products set status = 'approved' where status = 'pending' returning 1)
  select count(*)::int from u
$$;

create or replace function public.bc_place_order(cid int, items jsonb) returns jsonb language plpgsql as $$
declare v_order int; tot int := 0; it jsonb; p products%rowtype; qty int;
begin
  insert into orders(customer_id, total) values (cid, 0) returning id into v_order;
  for it in select * from jsonb_array_elements(items) loop
    qty := (it->>'qty')::int;
    if qty is null or qty < 1 then raise exception 'Invalid quantity'; end if;
    select pr.* into p from products pr join users u on u.id = pr.vendor_id
      where pr.id = (it->>'product_id')::int and pr.status = 'approved' and u.approved for update of pr;
    if not found then raise exception 'Invalid item'; end if;
    if p.stock < qty then raise exception '% is out of stock', p.name; end if;
    update products set stock = stock - qty where id = p.id;
    insert into order_items(order_id, product_id, vendor_id, qty, price, cost) values (v_order, p.id, p.vendor_id, qty, p.price, p.cost);
    tot := tot + p.price * qty;
  end loop;
  update orders set total = tot where id = v_order;
  return jsonb_build_object('order_id', v_order, 'total', tot);
end $$;

create or replace function public.bc_vendor_orders(vid int) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(t), '[]'::jsonb) from (
    select oi.id, oi.order_id, oi.qty, oi.price, p.name from order_items oi join products p on p.id = oi.product_id
    where oi.vendor_id = vid order by oi.id desc limit 100) t
$$;

create or replace function public.bc_stats() returns jsonb language sql stable as $$
  select jsonb_build_object(
    'commission_percent', (select v::int from settings where k = 'commission'),
    'sales', (select coalesce(sum(qty * price), 0) from order_items),
    'commission_earned', (select round(coalesce(sum(qty * price), 0) * (select v::numeric from settings where k = 'commission') / 100)::int from order_items),
    'vendors', (select count(*) from users where role = 'vendor'),
    'customers', (select count(*) from users where role = 'customer'),
    'products', (select count(*) from products))
$$;
