-- BIG CART INDIA v4: addresses, payments, order tracking, sales report, reviews.
-- Run AFTER images_variants_migration.sql, once, in EdgeOne PostgreSQL > SQL Editor (safe to run again).
create table if not exists public.addresses(
  id serial primary key,
  user_id int not null references public.users(id) on delete cascade,
  name text not null, phone text not null, line1 text not null, line2 text not null default '',
  city text not null, state text not null, pincode text not null,
  is_default boolean not null default false, created_at timestamptz not null default now());
create index if not exists addr_user on public.addresses(user_id);

alter table public.orders add column if not exists status text not null default 'placed';
alter table public.orders add column if not exists payment_method text not null default 'cod';
alter table public.orders add column if not exists payment_status text not null default 'cod';
alter table public.orders add column if not exists ship_to jsonb;
alter table public.orders add column if not exists rzp_order_id text;
alter table public.orders add column if not exists rzp_payment_id text;
alter table public.order_items add column if not exists status text not null default 'placed';

create table if not exists public.reviews(
  id serial primary key,
  product_id int not null references public.products(id) on delete cascade,
  user_id int not null references public.users(id) on delete cascade,
  rating int not null check (rating between 1 and 5),
  title text not null default '', body text not null default '',
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (product_id, user_id));
create index if not exists rev_prod on public.reviews(product_id, id desc);

drop function if exists public.bc_place_order(int, jsonb);

create or replace function public.bc_cancel_order(p_order int) returns void language plpgsql as $$
begin
  update variants v set stock = v.stock + s.q
  from (select variant_id, sum(qty) as q from order_items where order_id = p_order and status <> 'cancelled' group by variant_id) s
  where v.id = s.variant_id;
  update order_items set status = 'cancelled' where order_id = p_order;
  update orders set status = 'cancelled',
    payment_status = case when payment_status in ('paid','cod') then payment_status else 'failed' end
  where id = p_order;
end $$;

create or replace function public.bc_expire_unpaid() returns int language plpgsql as $$
declare o record; n int := 0;
begin
  for o in select id from orders where status = 'awaiting_payment' and created_at < now() - interval '30 minutes' loop
    perform bc_cancel_order(o.id); n := n + 1;
  end loop;
  return n;
end $$;

create or replace function public.bc_place_order(cid int, items jsonb, addr jsonb, method text) returns jsonb language plpgsql as $$
declare v_order int; tot int := 0; it jsonb; v variants%rowtype; p products%rowtype; qty int;
begin
  perform bc_expire_unpaid();
  insert into orders(customer_id, total, ship_to, payment_method, payment_status, status)
  values (cid, 0, addr, method,
          case when method = 'online' then 'pending' else 'cod' end,
          case when method = 'online' then 'awaiting_payment' else 'placed' end)
  returning id into v_order;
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

create or replace function public.bc_mark_paid(p_order int, pay_id text) returns void language plpgsql as $$
begin
  update orders set status = 'placed', payment_status = 'paid', rzp_payment_id = pay_id where id = p_order and status = 'awaiting_payment';
  if not found then raise exception 'Order expired or already processed. If money was deducted, contact support for a refund.'; end if;
end $$;

create or replace function public.bc_customer_cancel(p_order int, cid int) returns void language plpgsql as $$
declare o orders%rowtype;
begin
  select * into o from orders where id = p_order and customer_id = cid for update;
  if not found then raise exception 'Order not found'; end if;
  if o.status = 'cancelled' then raise exception 'Order is already cancelled'; end if;
  if o.payment_status = 'paid' then raise exception 'Paid orders cannot be cancelled here. Contact support for a refund.'; end if;
  if exists (select 1 from order_items where order_id = p_order and status in ('shipped','delivered')) then raise exception 'This order has already been shipped'; end if;
  perform bc_cancel_order(p_order);
end $$;

create or replace function public.bc_set_item_status(iid int, uid int, adm boolean, st text) returns void language plpgsql as $$
declare r record;
begin
  select oi.status as istatus, oi.vendor_id, o.status as ostatus into r
    from order_items oi join orders o on o.id = oi.order_id where oi.id = iid;
  if not found then raise exception 'Order line not found'; end if;
  if not adm and r.vendor_id <> uid then raise exception 'Not your order'; end if;
  if r.ostatus <> 'placed' then raise exception 'This order is not confirmed (unpaid or cancelled)'; end if;
  if st = 'shipped' and r.istatus <> 'placed' then raise exception 'Only new lines can be marked as shipped'; end if;
  if st = 'delivered' and r.istatus not in ('placed','shipped') then raise exception 'Cannot mark this line as delivered'; end if;
  if st not in ('shipped','delivered') then raise exception 'Invalid status'; end if;
  update order_items set status = st where id = iid;
end $$;

create or replace function public.bc_my_orders(cid int) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(t order by t.id desc), '[]'::jsonb) from (
    select o.id, o.total, o.status, o.payment_method, o.payment_status, o.created_at, o.ship_to,
      (select jsonb_agg(jsonb_build_object('id', oi.id, 'product_id', oi.product_id, 'name', p.name, 'label', coalesce(v.label,'Default'),
                'qty', oi.qty, 'price', oi.price, 'status', oi.status, 'image', coalesce(v.image, p.images->>0)) order by oi.id)
       from order_items oi join products p on p.id = oi.product_id left join variants v on v.id = oi.variant_id
       where oi.order_id = o.id) as items
    from orders o where o.customer_id = cid order by o.id desc limit 50) t
$$;

create or replace function public.bc_vendor_orders(vid int) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(t), '[]'::jsonb) from (
    select oi.id, oi.order_id, oi.qty, oi.price, oi.status,
           p.name || case when v.label is not null and v.label <> 'Default' then ' (' || v.label || ')' else '' end as name,
           o.payment_method, o.payment_status, o.created_at, o.ship_to
    from order_items oi join orders o on o.id = oi.order_id join products p on p.id = oi.product_id
         left join variants v on v.id = oi.variant_id
    where oi.vendor_id = vid and o.status = 'placed' and oi.status <> 'cancelled'
    order by oi.id desc limit 100) t
$$;

create or replace function public.bc_vendor_report(vid int, d_from date, d_to date) returns jsonb language sql stable as $$
  with cfg as (
    select coalesce(d_from, (now() at time zone 'Asia/Kolkata')::date - 29) as f,
           coalesce(d_to, (now() at time zone 'Asia/Kolkata')::date) as t,
           (select v::numeric from settings where k = 'commission') as c),
  l as (
    select oi.id, o.id as order_id, (o.created_at at time zone 'Asia/Kolkata')::date as day,
           p.name as pname,
           p.name || case when v.label is not null and v.label <> 'Default' then ' (' || v.label || ')' else '' end as name,
           oi.qty, oi.price, oi.cost, oi.status, o.payment_method, o.payment_status
    from order_items oi join orders o on o.id = oi.order_id join products p on p.id = oi.product_id
         left join variants v on v.id = oi.variant_id, cfg
    where (vid is null or oi.vendor_id = vid) and o.status = 'placed' and oi.status <> 'cancelled'
      and (o.created_at at time zone 'Asia/Kolkata')::date between cfg.f and cfg.t)
  select jsonb_build_object(
    'from', (select f from cfg), 'to', (select t from cfg), 'commission_percent', (select c from cfg),
    'orders', (select count(distinct order_id) from l),
    'units', (select coalesce(sum(qty), 0) from l),
    'sales', (select coalesce(sum(qty * price), 0) from l),
    'cost', (select coalesce(sum(qty * cost), 0) from l),
    'daily', coalesce((select jsonb_agg(d order by d.day) from (
        select day, count(distinct order_id) as orders, sum(qty) as units, sum(qty * price) as sales from l group by day) d), '[]'::jsonb),
    'top', coalesce((select jsonb_agg(x) from (
        select pname as name, sum(qty) as units, sum(qty * price) as sales from l group by pname order by sum(qty * price) desc limit 10) x), '[]'::jsonb),
    'lines', coalesce((select jsonb_agg(z) from (
        select day, order_id, name, qty, price, cost, status, payment_method, payment_status from l order by id desc limit 3000) z), '[]'::jsonb))
$$;

create or replace function public.bc_reviews(pid int, lim int, off int) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'avg', (select round(avg(rating)::numeric, 1) from reviews where product_id = pid),
    'count', (select count(*) from reviews where product_id = pid),
    'dist', (select jsonb_build_object('1', count(*) filter (where rating = 1), '2', count(*) filter (where rating = 2),
              '3', count(*) filter (where rating = 3), '4', count(*) filter (where rating = 4), '5', count(*) filter (where rating = 5))
             from reviews where product_id = pid),
    'items', coalesce((select jsonb_agg(t) from (
        select r.id, r.user_id as uid, r.rating, r.title, r.body, u.name, r.created_at
        from reviews r join users u on u.id = r.user_id where r.product_id = pid order by r.id desc limit lim offset off) t), '[]'::jsonb))
$$;

create or replace function public.bc_can_review(uid int, pid int) returns boolean language sql stable as $$
  select exists (select 1 from order_items oi join orders o on o.id = oi.order_id
                 where o.customer_id = uid and oi.product_id = pid and oi.status <> 'cancelled' and o.status = 'placed')
$$;

create or replace function public.bc_list_products(cat int, q text, lim int, off int) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(t), '[]'::jsonb) from (
    select p.id, p.name, p.icon, (p.images->>0) as image, c.name as category, u.name as vendor,
           min(v.price) as price, max(v.price) as price_max, sum(v.stock)::int as stock, count(v.id)::int as nv,
           (select round(avg(rv.rating)::numeric, 1) from reviews rv where rv.product_id = p.id) as rating,
           (select count(*) from reviews rv where rv.product_id = p.id)::int as rcount
    from products p join categories c on c.id = p.category_id join users u on u.id = p.vendor_id
         join variants v on v.product_id = p.id
    where p.status = 'approved' and u.approved and v.stock > 0
      and (cat is null or p.category_id = cat) and (q is null or p.name ilike '%' || q || '%')
    group by p.id, c.name, u.name
    order by p.id desc limit lim offset off) t
$$;

create or replace function public.bc_stats() returns jsonb language sql stable as $$
  select jsonb_build_object(
    'commission_percent', (select v::int from settings where k = 'commission'),
    'sales', (select coalesce(sum(oi.qty * oi.price), 0) from order_items oi join orders o on o.id = oi.order_id where o.status = 'placed' and oi.status <> 'cancelled'),
    'commission_earned', (select round(coalesce(sum(oi.qty * oi.price), 0) * (select v::numeric from settings where k = 'commission') / 100)::int
                          from order_items oi join orders o on o.id = oi.order_id where o.status = 'placed' and oi.status <> 'cancelled'),
    'vendors', (select count(*) from users where role = 'vendor'),
    'customers', (select count(*) from users where role = 'customer'),
    'products', (select count(*) from products))
$$;
