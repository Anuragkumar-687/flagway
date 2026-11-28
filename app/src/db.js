import pg from 'pg';

export const pool = new pg.Pool({
  connectionString: process.env.ORDERS_DATABASE_URL ?? 'postgres://orders:orders@localhost:5433/orders',
  max: 20,
});
