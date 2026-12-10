require('dotenv').config();

const path = require('path');
const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const { Pool } = require('pg');

const app = express();
const port = process.env.PORT || 3000;

const databaseUrl = process.env.DATABASE_PUBLIC_URL || process.env.DATABASE_URL;
const usesRailwayPrivateHost = databaseUrl?.includes('.railway.internal');

const pool = new Pool({
  connectionString: databaseUrl,
  ssl: process.env.NODE_ENV === 'production' && !usesRailwayPrivateHost
    ? { rejectUnauthorized: false }
    : false
});

const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public'), { dotfiles: 'allow' }));

function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function signSession(user) {
  return jwt.sign(
    { id: user.id, email: user.email, name: user.full_name },
    process.env.JWT_SECRET,
    { expiresIn: '7d' }
  );
}

function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Authentication required' });

  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch (error) {
    return res.status(401).json({ error: 'Invalid or expired session' });
  }
}

app.get('/api/config', (req, res) => {
  res.json({ googleClientId: process.env.GOOGLE_CLIENT_ID || '' });
});

app.post('/api/auth/google', asyncRoute(async (req, res) => {
  const { credential } = req.body;
  if (!credential) return res.status(400).json({ error: 'Google credential is required' });
  if (!process.env.GOOGLE_CLIENT_ID) return res.status(500).json({ error: 'GOOGLE_CLIENT_ID is not configured' });

  const ticket = await googleClient.verifyIdToken({
    idToken: credential,
    audience: process.env.GOOGLE_CLIENT_ID
  });
  const payload = ticket.getPayload();
  if (!payload || !payload.sub || !payload.email) {
    return res.status(401).json({ error: 'Could not verify Google account' });
  }

  const result = await pool.query(
    `INSERT INTO users (google_id, email, full_name, avatar_url)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (google_id) DO UPDATE SET
       email = EXCLUDED.email,
       full_name = EXCLUDED.full_name,
       avatar_url = EXCLUDED.avatar_url
     RETURNING id, google_id, email, full_name, avatar_url, phone, campus, dept, year,
               is_profile_complete, created_at`,
    [payload.sub, payload.email, payload.name || payload.email.split('@')[0], payload.picture || null]
  );

  const user = result.rows[0];
  res.json({ token: signSession(user), user });
}));

app.put('/api/users/profile', authenticate, asyncRoute(async (req, res) => {
  const { campus, dept, year, phone } = req.body;
  if (!campus || !dept || !year || !phone) {
    return res.status(400).json({ error: 'Campus, department, academic year, and phone are required' });
  }

  const result = await pool.query(
    `UPDATE users
     SET campus = $1, dept = $2, year = $3, phone = $4, is_profile_complete = TRUE
     WHERE id = $5
     RETURNING id, google_id, email, full_name, avatar_url, phone, campus, dept, year,
               is_profile_complete, created_at`,
    [campus.trim(), dept.trim(), year.trim(), phone.trim(), req.user.id]
  );
  if (!result.rows.length) return res.status(404).json({ error: 'User not found' });

  const user = result.rows[0];
  res.json({ user, token: signSession(user) });
}));

app.get('/api/items', asyncRoute(async (req, res) => {
  const { type, category, status, search } = req.query;
  const clauses = [];
  const values = [];

  if (type && ['lost', 'found'].includes(type.toLowerCase())) {
    values.push(type.toLowerCase()); clauses.push(`i.report_type = $${values.length}`);
  }
  if (category) {
    values.push(category); clauses.push(`i.category = $${values.length}`);
  }
  if (status && ['active', 'claimed', 'returned'].includes(status.toLowerCase())) {
    values.push(status.toLowerCase()); clauses.push(`i.status = $${values.length}`);
  }
  if (search) {
    values.push(`%${search}%`);
    const n = values.length;
    clauses.push(`(i.title ILIKE $${n} OR i.description ILIKE $${n} OR i.location ILIKE $${n} OR i.category ILIKE $${n})`);
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const result = await pool.query(
    `SELECT i.*, u.full_name AS poster_name, u.campus AS poster_campus, u.dept AS poster_dept,
            u.year AS poster_year, u.avatar_url AS poster_avatar
     FROM items i
     JOIN users u ON u.id = i.user_id
     ${where}
     ORDER BY i.created_at DESC NULLS LAST, i.id DESC`,
    values
  );
  res.json(result.rows);
}));

app.post('/api/items', authenticate, asyncRoute(async (req, res) => {
  const { report_type, title, category, location, date_reported, identifying_mark, contact_info, description } = req.body;
  if (!['lost', 'found'].includes(report_type) || !title || !category || !location || !date_reported || !description) {
    return res.status(400).json({ error: 'Report type, title, category, location, date, and description are required' });
  }

  const result = await pool.query(
    `INSERT INTO items (user_id, report_type, title, category, location, date_reported,
                       identifying_mark, contact_info, description, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active')
     RETURNING *`,
    [req.user.id, report_type, title.trim(), category.trim(), location.trim(), date_reported,
     identifying_mark?.trim() || null, contact_info?.trim() || null, description.trim()]
  );
  res.status(201).json(result.rows[0]);
}));

app.patch('/api/items/:id/status', authenticate, asyncRoute(async (req, res) => {
  const itemId = Number(req.params.id);
  const { status } = req.body;
  if (!['active', 'claimed', 'returned'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }

  const owner = await pool.query('SELECT user_id FROM items WHERE id = $1', [itemId]);
  if (!owner.rows.length) return res.status(404).json({ error: 'Item not found' });
  if (owner.rows[0].user_id !== req.user.id) return res.status(403).json({ error: 'Only the owner can change this status' });

  const result = await pool.query('UPDATE items SET status = $1 WHERE id = $2 RETURNING *', [status, itemId]);
  res.json(result.rows[0]);
}));

app.post('/api/items/:id/claims', authenticate, asyncRoute(async (req, res) => {
  const itemId = Number(req.params.id);
  const { claimant_contact, verification_message } = req.body;
  if (!claimant_contact || !verification_message) {
    return res.status(400).json({ error: 'Contact and verification details are required' });
  }

  const item = await pool.query('SELECT id, status FROM items WHERE id = $1', [itemId]);
  if (!item.rows.length) return res.status(404).json({ error: 'Item not found' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claim = await client.query(
      `INSERT INTO claims (item_id, claimant_id, claimant_contact, verification_message, status)
       VALUES ($1, $2, $3, $4, 'pending') RETURNING *`,
      [itemId, req.user.id, claimant_contact.trim(), verification_message.trim()]
    );
    if (item.rows[0].status === 'active') {
      await client.query("UPDATE items SET status = 'claimed' WHERE id = $1", [itemId]);
    }
    await client.query('COMMIT');
    res.status(201).json(claim.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/users/me/dashboard', authenticate, asyncRoute(async (req, res) => {
  const profile = await pool.query(
    `SELECT id, full_name, email, avatar_url, campus, dept, year, phone, is_profile_complete
     FROM users WHERE id = $1`,
    [req.user.id]
  );
  if (!profile.rows.length) return res.status(404).json({ error: 'User not found' });

  const listings = await pool.query(
    `SELECT i.*,
       COALESCE(json_agg(json_build_object(
         'id', c.id,
         'claimant_id', c.claimant_id,
         'claimant_contact', c.claimant_contact,
         'verification_message', c.verification_message,
         'status', c.status,
         'created_at', c.created_at,
         'claimant_name', cu.full_name,
         'claimant_dept', cu.dept,
         'claimant_year', cu.year,
         'claimant_avatar', cu.avatar_url
       ) ORDER BY c.created_at DESC) FILTER (WHERE c.id IS NOT NULL), '[]') AS claims
     FROM items i
     LEFT JOIN claims c ON c.item_id = i.id
     LEFT JOIN users cu ON cu.id = c.claimant_id
     WHERE i.user_id = $1
     GROUP BY i.id
     ORDER BY i.created_at DESC NULLS LAST, i.id DESC`,
    [req.user.id]
  );

  const myClaims = await pool.query(
    `SELECT c.id AS claim_id, c.claimant_contact, c.verification_message, c.status AS claim_status,
            c.created_at AS claim_created_at, i.*
     FROM claims c
     JOIN items i ON i.id = c.item_id
     WHERE c.claimant_id = $1
     ORDER BY c.created_at DESC`,
    [req.user.id]
  );

  res.json({
    profile: profile.rows[0],
    my_listings: listings.rows,
    my_claims: myClaims.rows
  });
}));

app.patch('/api/claims/:id', authenticate, asyncRoute(async (req, res) => {
  const claimId = Number(req.params.id);
  const { status } = req.body;
  if (!['approved', 'rejected'].includes(status)) {
    return res.status(400).json({ error: 'Status must be approved or rejected' });
  }

  const claimItem = await pool.query(
    `SELECT c.id, c.item_id, i.user_id
     FROM claims c JOIN items i ON i.id = c.item_id
     WHERE c.id = $1`,
    [claimId]
  );
  if (!claimItem.rows.length) return res.status(404).json({ error: 'Claim not found' });
  if (claimItem.rows[0].user_id !== req.user.id) {
    return res.status(403).json({ error: 'Only the item owner can review this claim' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claim = await client.query(
      'UPDATE claims SET status = $1 WHERE id = $2 RETURNING *',
      [status, claimId]
    );
    if (status === 'approved') {
      await client.query("UPDATE items SET status = 'returned' WHERE id = $1", [claimItem.rows[0].item_id]);
    } else {
      await client.query("UPDATE items SET status = 'active' WHERE id = $1", [claimItem.rows[0].item_id]);
    }
    await client.query('COMMIT');
    res.json(claim.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

app.get('/api/health', (req, res) => res.json({ ok: true }));

app.get('/api/health/db', asyncRoute(async (req, res) => {
  const result = await pool.query(
    "SELECT NOW() AS now, current_database() AS database, current_user AS user_name"
  );
  res.json({ ok: true, ...result.rows[0] });
}));

app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'API route not found' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.use((error, req, res, next) => {
  console.error('API error:', {
    message: error.message,
    code: error.code,
    detail: error.detail,
    constraint: error.constraint
  });
  if (error.message && error.message.includes('NoPem')) {
    return res.status(401).json({ error: 'Google token verification failed' });
  }
  res.status(500).json({
    error: 'A server error occurred',
    code: error.code || 'SERVER_ERROR',
    detail: error.detail || error.message || 'Unknown server error'
  });
});

app.listen(port, () => {
  console.log(`CampusFinds listening on port ${port}`);
});
