# BIG CART INDIA - Backend API

## Run
    npm install
    JWT_SECRET="<long random string>" ADMIN_EMAIL=you@example.com ADMIN_PASSWORD="<strong password>" \
    CORS_ORIGIN="https://your-site.edgeone.app" npm start

The only admin account is created from ADMIN_EMAIL / ADMIN_PASSWORD on first start. Nobody can register as admin.

## Rules enforced on the server
- Margin must be 10-50 (also a database CHECK). Selling price = cost x (1 + margin/100), always computed by the server.
- Vendors register, then wait for admin approval. Vendor listings start as "pending"; admin listings are approved at once.
- Admin and vendors can create categories; only admin can delete one (and only if empty).
- Bulk: POST /api/products/bulk with {"rows":[{name,category,cost,margin,stock,icon}]} - up to 5000 rows per request, valid rows import, bad rows are reported.
- Orders re-read prices from the database and reduce stock atomically.

## Endpoints
POST /api/auth/register, /api/auth/login | GET /api/categories | POST /api/categories | DELETE /api/categories/:id
GET /api/products?category=&q=&page=&limit= | POST /api/products | POST /api/products/bulk | GET /api/my/products
GET /api/admin/products?status= | PATCH /api/admin/products/:id | POST /api/admin/products/approve-all
GET /api/admin/vendors | PATCH /api/admin/vendors/:id | PUT /api/admin/commission | GET /api/admin/stats
POST /api/orders | GET /api/orders/me | GET /api/vendor/orders
Send "Authorization: Bearer <token>" for protected routes.

## Hosting
Frontend: EdgeOne Pages (static). This API needs a Node server with a persistent disk (for example Tencent Lighthouse or any VPS), behind HTTPS. Set CORS_ORIGIN to your EdgeOne site URL.

## Before real customers
Add rate limiting on login, payment gateway, image upload, email verification, regular database backups, and move SQLite to PostgreSQL when traffic grows.
