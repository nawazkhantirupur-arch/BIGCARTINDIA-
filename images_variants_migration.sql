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
