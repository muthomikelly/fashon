const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const nodemailer = require('nodemailer');
const axios = require('axios');
const uuid = require('uuid');
const path = require('path');
const fs = require('fs');

const { getDb } = require('./db/init');
const { requireAuth, requireAdmin } = require('./middleware/auth');

const router = express.Router();
router.use(express.json());

const JWT_SECRET = process.env.JWT_SECRET || 'dev_secret_change_me';
const UPLOADS_DIR = process.env.UPLOADS_DIR
  ? path.resolve(process.env.UPLOADS_DIR)
  : path.join(__dirname, '..', 'uploads');

// M-Pesa configuration
const MPESA_CONSUMER_KEY = process.env.MPESA_CONSUMER_KEY;
const MPESA_CONSUMER_SECRET = process.env.MPESA_CONSUMER_SECRET;
const MPESA_SHORTCODE = process.env.MPESA_SHORTCODE;
const MPESA_PASSKEY = process.env.MPESA_PASSKEY;
const MPESA_CALLBACK_URL = process.env.MPESA_CALLBACK_URL;
const MPESA_ENV = process.env.MPESA_ENV;
const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';

// File upload configuration
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    cb(null, UPLOADS_DIR);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`);
  },
});
const upload = multer({ storage });

// SMTP transporter
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT) || 587,
  secure: false,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

// Helper function to get M-Pesa access token
async function getMpesaAccessToken() {
  try {
    const auth = Buffer.from(`${MPESA_CONSUMER_KEY}:${MPESA_CONSUMER_SECRET}`).toString('base64');
    const response = await axios.get(
      MPESA_ENV === 'sandbox'
        ? 'https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials'
        : 'https://api.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials',
      {
        headers: {
          Authorization: `Basic ${auth}`,
        },
      }
    );
    return response.data.access_token;
  } catch (error) {
    console.error('Failed to get M-Pesa access token:', error.message);
    throw new Error('M-Pesa service unavailable');
  }
}

// Helper function to generate M-Pesa password
function generateMpesaPassword() {
  const timestamp = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14);
  const password = Buffer.from(`${MPESA_SHORTCODE}${MPESA_PASSKEY}${timestamp}`).toString('base64');
  return { password, timestamp };
}

// Auth routes
router.post('/api/auth/register', async (req, res) => {
  try {
    const { name, email, password, phone } = req.body;
    if (!name || !email || !password) {
      return res.status(400).json({ error: 'Name, email and password are required' });
    }
    if (!phone || phone.trim().length < 9) {
      return res.status(400).json({ error: 'A valid phone number is required' });
    }

    const db = getDb();
    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existing) {
      return res.status(409).json({ error: 'Email already registered' });
    }

    const hashed = await bcrypt.hash(password, 12);
    const result = db
      .prepare('INSERT INTO users (name, email, password, role, phone) VALUES (?, ?, ?, ?, ?)')
      .run(name, email, hashed, 'customer', phone.trim());

    const token = jwt.sign(
      { id: result.lastInsertRowid, name, email, role: 'customer' },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.cookie('token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    res.json({ user: { id: result.lastInsertRowid, name, email, role: 'customer', phone: phone.trim() } });
  } catch (error) {
    console.error('Registration error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const db = getDb();
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = jwt.sign(
      { id: user.id, name: user.name, email: user.email, role: user.role },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.cookie('token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    const { password: _, ...userData } = user;
    res.json({ user: userData });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/api/auth/logout', (req, res) => {
  res.clearCookie('token');
  res.json({ message: 'Logged out' });
});

router.get('/api/auth/me', requireAuth, (req, res) => {
  const db = getDb();
  const user = db.prepare('SELECT id, name, email, role, phone FROM users WHERE id = ?').get(req.user.id);
  res.json({ user });
});

router.get('/api/auth/chat-token', requireAuth, (req, res) => {
  const token = jwt.sign(
    { id: req.user.id, name: req.user.name, role: req.user.role },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
  res.json({ token });
});

// Products routes
router.get('/api/products', (req, res) => {
  try {
    const db = getDb();
    const { category, search } = req.query;

    let query = 'SELECT * FROM products WHERE 1=1';
    const params = [];

    if (category) {
      query += ' AND category = ?';
      params.push(category);
    }

    if (search) {
      query += ' AND (name LIKE ? OR description LIKE ?)';
      const searchTerm = `%${search}%`;
      params.push(searchTerm, searchTerm);
    }

    query += ' ORDER BY created_at DESC';

    const products = db.prepare(query).all(...params);
    res.json({ products });
  } catch (error) {
    console.error('Products error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/api/products/:id', (req, res) => {
  try {
    const db = getDb();
    const product = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
    if (!product) {
      return res.status(404).json({ error: 'Product not found' });
    }
    res.json({ product });
  } catch (error) {
    console.error('Product error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/api/products', requireAuth, requireAdmin, upload.single('image'), (req, res) => {
  try {
    const { name, description, price, stock, category, item_type, sizes, colors } = req.body;
    if (!name || !description || !price || !stock || !category || !item_type) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const image_url = req.file ? `/uploads/${req.file.filename}` : null;

    const db = getDb();
    const result = db
      .prepare(
        `INSERT INTO products 
         (name, description, price, stock, image_url, category, item_type, sizes, colors)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(name, description, Number(price), stock, image_url, category, item_type, sizes || null, colors || null);

    const product = db.prepare('SELECT * FROM products WHERE id = ?').get(result.lastInsertRowid);
    res.status(201).json({ product });
  } catch (error) {
    console.error('Create product error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.put('/api/products/:id', requireAuth, requireAdmin, upload.single('image'), (req, res) => {
  try {
    const { name, description, price, stock, category, item_type, sizes, colors } = req.body;
    if (!name || !description || !price || !stock || !category || !item_type) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const db = getDb();
    const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Product not found' });

    const image_url = req.file ? `/uploads/${req.file.filename}` : existing.image_url;

    db.prepare(
      `UPDATE products SET
        name = ?, description = ?, price = ?, stock = ?,
        image_url = ?, category = ?, item_type = ?,
        sizes = ?, colors = ?, updated_at = unixepoch()
       WHERE id = ?`
    ).run(name, description, Number(price), stock, image_url, category, item_type, sizes || null, colors || null, req.params.id);

    const product = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
    res.json({ product });
  } catch (error) {
    console.error('Update product error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/api/products/:id', requireAuth, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Product not found' });
    db.prepare('DELETE FROM products WHERE id = ?').run(req.params.id);
    res.json({ message: 'Product deleted' });
  } catch (error) {
    console.error('Delete product error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Orders routes — GET /api/orders (admin gets items too)
router.get('/api/orders', requireAuth, (req, res) => {
  try {
    const db = getDb();
    let orders;

    if (req.user.role === 'admin') {
      orders = db.prepare(`
        SELECT o.*, u.name as customer_name, u.email as customer_email, u.phone as customer_phone
        FROM orders o
        LEFT JOIN users u ON o.user_id = u.id
        ORDER BY o.created_at DESC
      `).all();
    } else {
      orders = db.prepare(`
        SELECT o.* FROM orders o
        WHERE o.user_id = ?
        ORDER BY o.created_at DESC
      `).all(req.user.id);
    }

    // Always attach items to every order
    for (const order of orders) {
      order.items = db.prepare(`
        SELECT oi.*, p.name, p.image_url
        FROM order_items oi
        JOIN products p ON oi.product_id = p.id
        WHERE oi.order_id = ?
      `).all(order.id);
    }

    res.json({ orders });
  } catch (error) {
    console.error('Orders error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/api/orders/:id', requireAuth, (req, res) => {
  try {
    const db = getDb();
    const order = db.prepare(`
      SELECT o.* FROM orders o
      WHERE o.id = ? AND (o.user_id = ? OR ? = 'admin')
    `).get(req.params.id, req.user.id, req.user.role);

    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const items = db.prepare(`
      SELECT oi.*, p.name, p.image_url, p.price as unit_price
      FROM order_items oi
      JOIN products p ON oi.product_id = p.id
      WHERE oi.order_id = ?
    `).all(req.params.id);

    res.json({ order, items });
  } catch (error) {
    console.error('Order error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/api/orders', requireAuth, async (req, res) => {
  try {
    const { items, shipping_address } = req.body;
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'At least one item is required' });
    }

    const db = getDb();
    let total = 0;

    // Calculate total and validate stock
    for (const item of items) {
      const product = db.prepare('SELECT price, stock FROM products WHERE id = ?').get(item.product_id);
      if (!product) {
        return res.status(400).json({ error: `Product ${item.product_id} not found` });
      }
      if (product.stock < item.quantity) {
        return res.status(400).json({ error: `Insufficient stock for product ${item.product_id}` });
      }
      total += product.price * item.quantity;
    }

    const total_kes = Math.ceil(total); // Price is already in KES

    const orderResult = db
      .prepare(
        `INSERT INTO orders 
         (user_id, total, total_kes, shipping_address, status)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(req.user.id, total, total_kes, shipping_address || null, 'pending');

    const orderId = orderResult.lastInsertRowid;

    // Insert order items and update stock
    const insertItem = db.prepare(`
      INSERT INTO order_items (order_id, product_id, quantity, size, color, unit_price)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    const updateStock = db.prepare('UPDATE products SET stock = stock - ? WHERE id = ?');

    for (const item of items) {
      const product = db.prepare('SELECT price FROM products WHERE id = ?').get(item.product_id);
      insertItem.run(orderId, item.product_id, item.quantity, item.size || null, item.color || null, product.price);
      updateStock.run(item.quantity, item.product_id);
    }

    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    res.status(201).json({ order });
  } catch (error) {
    console.error('Create order error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Payment routes
router.post('/api/payments/stk-push', requireAuth, async (req, res) => {
  try {
    const { order_id, phone } = req.body;
    if (!order_id || !phone) {
      return res.status(400).json({ error: 'Order ID and phone number are required' });
    }

    const db = getDb();
    const order = db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(order_id, req.user.id);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (order.status !== 'pending') {
      return res.status(400).json({ error: 'Order is not pending payment' });
    }

    // Format phone number (254XXXXXXXXX)
    let formattedPhone = phone.replace(/\D/g, '');
    if (formattedPhone.startsWith('0')) {
      formattedPhone = '254' + formattedPhone.substring(1);
    } else if (formattedPhone.startsWith('+')) {
      formattedPhone = formattedPhone.substring(1);
    }

    if (formattedPhone.length !== 12 || !formattedPhone.startsWith('254')) {
      return res.status(400).json({ error: 'Invalid phone number format. Use 07XXXXXXXX or 2547XXXXXXXX' });
    }

    const accessToken = await getMpesaAccessToken();
    const { password, timestamp } = generateMpesaPassword();

    const checkoutId = uuid.v4();

    // For sandbox testing, use a callback URL that M-Pesa sandbox accepts
    // M-Pesa sandbox requires a valid HTTPS URL that it can reach
    const callbackUrl = MPESA_ENV === 'sandbox' 
      ? 'https://mydomain.com'  // M-Pesa sandbox accepts this for testing
      : MPESA_CALLBACK_URL;
    
    const response = await axios.post(
      MPESA_ENV === 'sandbox'
        ? 'https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest'
        : 'https://api.safaricom.co.ke/mpesa/stkpush/v1/processrequest',
      {
        BusinessShortCode: MPESA_SHORTCODE,
        Password: password,
        Timestamp: timestamp,
        TransactionType: 'CustomerPayBillOnline',
        Amount: order.total_kes,
        PartyA: formattedPhone,
        PartyB: MPESA_SHORTCODE,
        PhoneNumber: formattedPhone,
        CallBackURL: callbackUrl,
        AccountReference: `ORDER-${order_id}`,
        TransactionDesc: `Payment for order #${order_id}`,
      },
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
      }
    );

    if (response.data.ResponseCode === '0') {
      // Update order with checkout ID
      db.prepare('UPDATE orders SET mpesa_checkout_id = ?, status = ? WHERE id = ?').run(
        checkoutId,
        'processing',
        order_id
      );

      res.json({
        checkoutId,
        message: 'Payment request sent to your phone. Please check your M-Pesa menu.',
      });
    } else {
      console.error('M-Pesa STK Push error:', response.data);
      res.status(400).json({ error: 'Failed to initiate payment. Please try again.' });
    }
  } catch (error) {
    console.error('STK Push error:', error.message);
    if (error.response) {
      console.error('M-Pesa API response:', error.response.data);
      // Return the actual M-Pesa error message
      const mpesaError = error.response.data.errorMessage || error.response.data.error || 'Payment service error';
      return res.status(500).json({ error: mpesaError });
    }
    res.status(500).json({ error: 'Payment service error. Please try again.' });
  }
});

router.get('/api/payments/status/:orderId', requireAuth, (req, res) => {
  try {
    const db = getDb();
    const order = db.prepare('SELECT id, status, total_kes, mpesa_receipt, mpesa_phone, created_at FROM orders WHERE id = ? AND user_id = ?').get(req.params.orderId, req.user.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    res.json({
      status:        order.status,
      orderId:       order.id,
      total_kes:     order.total_kes,
      mpesa_receipt: order.mpesa_receipt,
      mpesa_phone:   order.mpesa_phone,
      created_at:    order.created_at,
    });
  } catch (error) {
    console.error('Payment status error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/api/payments/mpesa-callback', async (req, res) => {
  try {
    const data = req.body;
    console.log('M-Pesa callback received:', JSON.stringify(data, null, 2));

    if (data.Body.stkCallback.ResultCode === 0) {
      const meta      = data.Body.stkCallback.CallbackMetadata.Item;
      const checkoutId    = data.Body.stkCallback.CheckoutRequestID;
      const amount        = meta.find(i => i.Name === 'Amount')?.Value;
      const mpesaReceipt  = meta.find(i => i.Name === 'MpesaReceiptNumber')?.Value;
      const mpesaPhone    = meta.find(i => i.Name === 'PhoneNumber')?.Value;
      const transDate     = meta.find(i => i.Name === 'TransactionDate')?.Value;

      const db    = getDb();
      const order = db.prepare('SELECT * FROM orders WHERE mpesa_checkout_id = ?').get(checkoutId);

      if (order) {
        db.prepare(`
          UPDATE orders SET status = 'paid', mpesa_receipt = ?, mpesa_phone = ?, updated_at = unixepoch()
          WHERE id = ?
        `).run(mpesaReceipt || null, String(mpesaPhone || ''), order.id);

        const user = db.prepare('SELECT * FROM users WHERE id = ?').get(order.user_id);
        const items = db.prepare(`
          SELECT oi.quantity, oi.unit_price, oi.size, oi.color, p.name
          FROM order_items oi JOIN products p ON oi.product_id = p.id
          WHERE oi.order_id = ?
        `).all(order.id);

        if (user?.email) {
          const itemRows = items.map(i =>
            `<tr>
              <td style="padding:.5rem .75rem;border-bottom:1px solid #f0f0f0;">${i.name}${i.size ? ` (${i.size})` : ''}${i.color ? ` / ${i.color}` : ''}</td>
              <td style="padding:.5rem .75rem;border-bottom:1px solid #f0f0f0;text-align:center;">${i.quantity}</td>
              <td style="padding:.5rem .75rem;border-bottom:1px solid #f0f0f0;text-align:right;">KES ${Math.ceil(i.unit_price * i.quantity).toLocaleString()}</td>
            </tr>`
          ).join('');

          transporter.sendMail({
            from:    process.env.EMAIL_FROM,
            to:      user.email,
            subject: `✅ Payment Receipt — Order #${order.id} | GtecnoBoutique`,
            html: `
              <div style="font-family:sans-serif;max-width:580px;margin:auto;border:1px solid #e2e2e8;border-radius:12px;overflow:hidden;">
                <div style="background:#e94560;padding:1.5rem 2rem;text-align:center;">
                  <h1 style="color:#fff;margin:0;font-size:1.5rem;letter-spacing:1px;">🛍️ GtecnoBoutique</h1>
                  <p style="color:rgba(255,255,255,.85);margin:.4rem 0 0;font-size:.95rem;">Payment Receipt</p>
                </div>
                <div style="padding:2rem;">
                  <div style="background:#f0fdf4;border:1.5px solid #86efac;border-radius:8px;padding:1rem 1.25rem;margin-bottom:1.5rem;text-align:center;">
                    <div style="font-size:2rem;margin-bottom:.4rem;">✅</div>
                    <strong style="color:#166534;font-size:1.1rem;">Payment Confirmed!</strong>
                    <p style="color:#374151;margin:.4rem 0 0;font-size:.9rem;">Your M-Pesa payment was received successfully.</p>
                  </div>

                  <table style="width:100%;border-collapse:collapse;margin-bottom:1.5rem;font-size:.9rem;">
                    <tr><td style="padding:.4rem 0;color:#6b7280;width:50%;">Order Number</td><td style="font-weight:700;">#${order.id}</td></tr>
                    <tr><td style="padding:.4rem 0;color:#6b7280;">M-Pesa Receipt</td><td style="font-weight:700;color:#166534;">${mpesaReceipt || 'N/A'}</td></tr>
                    <tr><td style="padding:.4rem 0;color:#6b7280;">Amount Paid</td><td style="font-weight:700;">KES ${Math.ceil(amount || order.total_kes).toLocaleString()}</td></tr>
                    <tr><td style="padding:.4rem 0;color:#6b7280;">Phone</td><td>${mpesaPhone || '—'}</td></tr>
                    <tr><td style="padding:.4rem 0;color:#6b7280;">Date</td><td>${new Date().toLocaleDateString('en-KE',{day:'numeric',month:'long',year:'numeric',hour:'2-digit',minute:'2-digit'})}</td></tr>
                    ${order.shipping_address ? `<tr><td style="padding:.4rem 0;color:#6b7280;">Shipping / Pickup</td><td>${order.shipping_address}</td></tr>` : ''}
                  </table>

                  <h3 style="font-size:.95rem;font-weight:700;margin-bottom:.75rem;border-bottom:2px solid #f0f0f0;padding-bottom:.5rem;">Items Ordered</h3>
                  <table style="width:100%;border-collapse:collapse;font-size:.88rem;margin-bottom:1.5rem;">
                    <thead>
                      <tr style="background:#f4f4f8;">
                        <th style="padding:.5rem .75rem;text-align:left;font-weight:700;">Item</th>
                        <th style="padding:.5rem .75rem;text-align:center;font-weight:700;">Qty</th>
                        <th style="padding:.5rem .75rem;text-align:right;font-weight:700;">Total</th>
                      </tr>
                    </thead>
                    <tbody>${itemRows}</tbody>
                    <tfoot>
                      <tr style="background:#fafafa;">
                        <td colspan="2" style="padding:.6rem .75rem;font-weight:800;text-align:right;">TOTAL PAID</td>
                        <td style="padding:.6rem .75rem;font-weight:800;color:#e94560;text-align:right;">KES ${Math.ceil(order.total_kes).toLocaleString()}</td>
                      </tr>
                    </tfoot>
                  </table>

                  <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:1rem 1.25rem;margin-bottom:1.5rem;font-size:.88rem;">
                    <strong style="color:#92400e;">📦 What happens next?</strong>
                    <ol style="margin:.5rem 0 0;padding-left:1.25rem;color:#374151;line-height:1.8;">
                      <li>We will confirm your order and prepare it for dispatch.</li>
                      <li>You will receive an email when your order is on the way.</li>
                      <li>When it reaches your pickup point, we will notify you immediately.</li>
                      <li>Bring this receipt or your order number when collecting.</li>
                    </ol>
                  </div>

                  <div style="text-align:center;">
                    <a href="${BASE_URL}/orders.html" style="display:inline-block;background:#e94560;color:#fff;padding:.75rem 2rem;border-radius:8px;text-decoration:none;font-weight:700;font-size:.95rem;">Track Your Order</a>
                  </div>
                </div>
                <div style="background:#f4f4f8;padding:1rem 2rem;text-align:center;font-size:.8rem;color:#6b7280;border-top:1px solid #e2e2e8;">
                  <p style="margin:0;">© 2026 GtecnoBoutique — Keep this email as proof of payment.</p>
                </div>
              </div>
            `,
          }).catch(err => console.error('Receipt email failed:', err));
        }
      }
    }

    res.json({ ResultCode: 0, ResultDesc: 'Success' });
  } catch (error) {
    console.error('M-Pesa callback error:', error);
    res.status(500).json({ ResultCode: 1, ResultDesc: 'Failed' });
  }
});

// Admin routes
router.get('/api/admin/stats', requireAuth, requireAdmin, (req, res) => {
  try {
    const db = getDb();

    const totalSales = db.prepare(`
      SELECT COALESCE(SUM(total), 0) as total
      FROM orders 
      WHERE status = 'paid'
    `).get();

    const totalOrders = db.prepare(`
      SELECT COUNT(*) as count FROM orders
    `).get();

    const totalProducts = db.prepare(`
      SELECT COUNT(*) as count FROM products
    `).get();

    const totalUsers = db.prepare(`
      SELECT COUNT(*) as count FROM users
    `).get();

    const recentOrders = db.prepare(`
      SELECT o.*, u.name as customer_name
      FROM orders o
      LEFT JOIN users u ON o.user_id = u.id
      ORDER BY o.created_at DESC
      LIMIT 5
    `).all();

    res.json({
      stats: {
        totalSales: totalSales.total,
        totalOrders: totalOrders.count,
        totalProducts: totalProducts.count,
        totalUsers: totalUsers.count,
      },
      recentOrders,
    });
  } catch (error) {
    console.error('Admin stats error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Password reset routes
router.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ error: 'Email is required' });
    }

    const db = getDb();
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!user) {
      // Don't reveal if user exists
      return res.json({ message: 'If an account exists, a reset link has been sent.' });
    }

    const resetToken = jwt.sign({ id: user.id, email }, JWT_SECRET, { expiresIn: '1h' });
    const resetLink = `${BASE_URL}/reset-password.html?token=${resetToken}`;

    try {
      await transporter.sendMail({
        from: process.env.EMAIL_FROM,
        to: email,
        subject: 'Password Reset - LuxeBoutique',
        html: `
          <h2>Password Reset Request</h2>
          <p>Click the link below to reset your password. This link expires in 1 hour.</p>
          <a href="${resetLink}">Reset Password</a>
          <p>If you didn't request this, please ignore this email.</p>
        `,
      });
    } catch (emailError) {
      console.error('Failed to send reset email:', emailError);
      return res.status(500).json({ error: 'Failed to send reset email' });
    }

    res.json({ message: 'If an account exists, a reset link has been sent.' });
  } catch (error) {
    console.error('Forgot password error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/api/auth/reset-password', async (req, res) => {
  try {
    const { token, password } = req.body;
    if (!token || !password) {
      return res.status(400).json({ error: 'Token and password are required' });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch {
      return res.status(400).json({ error: 'Invalid or expired token' });
    }

    const db = getDb();
    const user = db.prepare('SELECT * FROM users WHERE id = ? AND email = ?').get(decoded.id, decoded.email);
    if (!user) {
      return res.status(400).json({ error: 'Invalid token' });
    }

    const hashed = await bcrypt.hash(password, 12);
    db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hashed, user.id);

    res.json({ message: 'Password reset successful. You can now login.' });
  } catch (error) {
    console.error('Reset password error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Delivery tracking stages (Jumia-style) ────────────────────────────────────
// Stages: order_placed → confirmed → packed → shipped → at_pickup → delivered
const DELIVERY_STAGES = ['order_placed', 'confirmed', 'packed', 'shipped', 'at_pickup', 'delivered'];

const STAGE_LABELS = {
  order_placed: 'Order Placed',
  confirmed:    'Order Confirmed',
  packed:       'Packed & Ready',
  shipped:      'On the Way',
  at_pickup:    'Ready for Pickup',
  delivered:    'Delivered',
};

const STAGE_EMAILS = {
  confirmed:  { subject: 'Your order has been confirmed! 🎉', heading: 'Order Confirmed', body: 'Great news! Your order has been confirmed and is being prepared.' },
  packed:     { subject: 'Your order is packed and ready! 📦', heading: 'Packed & Ready', body: 'Your order has been packed and will be dispatched soon.' },
  shipped:    { subject: 'Your order is on the way! 🚚', heading: 'On the Way', body: 'Your order is en route to your pickup point. It should arrive soon.' },
  at_pickup:  { subject: '📍 Your order has arrived at the pickup point!', heading: 'Ready for Pickup', body: 'Your order has arrived at your pickup point and is ready for collection. Please bring your order confirmation.' },
  delivered:  { subject: 'Order delivered! Thank you 🙏', heading: 'Delivered', body: 'Your order has been delivered. Thank you for shopping with GtecnoBoutique!' },
};

// GET /api/orders/my  — customer's own orders with items
router.get('/api/orders/my', requireAuth, (req, res) => {
  try {
    const db = getDb();
    const orders = db.prepare(`
      SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC
    `).all(req.user.id);

    for (const order of orders) {
      order.items = db.prepare(`
        SELECT oi.*, p.name, p.image_url
        FROM order_items oi
        JOIN products p ON oi.product_id = p.id
        WHERE oi.order_id = ?
      `).all(order.id);
    }

    res.json({ orders });
  } catch (err) {
    console.error('My orders error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/orders/:id/tracking  — public tracking info for one order
router.get('/api/orders/:id/tracking', requireAuth, (req, res) => {
  try {
    const db = getDb();
    const order = db.prepare(`
      SELECT id, status, delivery_stage, pickup_point, tracking_note, shipping_address, created_at, updated_at
      FROM orders WHERE id = ? AND user_id = ?
    `).get(req.params.id, req.user.id);

    if (!order) return res.status(404).json({ error: 'Order not found' });

    const stageIndex = DELIVERY_STAGES.indexOf(order.delivery_stage || 'order_placed');
    const timeline = DELIVERY_STAGES.map((stage, i) => ({
      stage,
      label: STAGE_LABELS[stage],
      done:    i <= stageIndex,
      current: i === stageIndex,
    }));

    res.json({ order, timeline, stageLabels: STAGE_LABELS });
  } catch (err) {
    console.error('Tracking error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PATCH /api/orders/:id/status  — admin updates status + delivery stage
router.patch('/api/orders/:id/status', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { status, delivery_stage, pickup_point, tracking_note } = req.body;
    const db = getDb();

    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const updates = [];
    const params  = [];

    if (status) {
      if (!['pending','paid','processing','shipped','delivered','cancelled'].includes(status)) {
        return res.status(400).json({ error: 'Invalid status' });
      }
      updates.push('status = ?'); params.push(status);
    }

    if (delivery_stage) {
      if (!DELIVERY_STAGES.includes(delivery_stage)) {
        return res.status(400).json({ error: 'Invalid delivery stage' });
      }
      updates.push('delivery_stage = ?'); params.push(delivery_stage);
    }

    if (pickup_point !== undefined) { updates.push('pickup_point = ?'); params.push(pickup_point); }
    if (tracking_note !== undefined) { updates.push('tracking_note = ?'); params.push(tracking_note); }

    updates.push('updated_at = unixepoch()');
    params.push(req.params.id);

    db.prepare(`UPDATE orders SET ${updates.join(', ')} WHERE id = ?`).run(...params);

    // Send notification email if the stage has an email template
    const stage = delivery_stage || order.delivery_stage;
    if (delivery_stage && STAGE_EMAILS[delivery_stage]) {
      const user = db.prepare('SELECT name, email FROM users WHERE id = ?').get(order.user_id);
      const tpl  = STAGE_EMAILS[delivery_stage];
      const pickupLine = (delivery_stage === 'at_pickup' && (pickup_point || order.pickup_point))
        ? `<p><strong>📍 Pickup Point:</strong> ${pickup_point || order.pickup_point}</p>` : '';
      const noteLine = tracking_note
        ? `<p><em>${tracking_note}</em></p>` : '';

      if (user?.email) {
        transporter.sendMail({
          from:    process.env.EMAIL_FROM,
          to:      user.email,
          subject: `${tpl.subject} — Order #${order.id}`,
          html: `
            <div style="font-family:sans-serif;max-width:560px;margin:auto;border:1px solid #e2e2e8;border-radius:10px;overflow:hidden;">
              <div style="background:#e94560;padding:1.5rem;text-align:center;">
                <h1 style="color:#fff;margin:0;font-size:1.4rem;">🛍️ GtecnoBoutique</h1>
              </div>
              <div style="padding:2rem;">
                <h2 style="color:#1a1a2e;">${tpl.heading}</h2>
                <p>Hi <strong>${user.name}</strong>,</p>
                <p>${tpl.body}</p>
                ${pickupLine}
                ${noteLine}
                <table style="width:100%;border-collapse:collapse;margin:1rem 0;font-size:.9rem;">
                  <tr><td style="padding:.3rem 0;color:#6b7280;">Order</td><td><strong>#${order.id}</strong></td></tr>
                  <tr><td style="padding:.3rem 0;color:#6b7280;">Amount</td><td><strong>KES ${Math.ceil(order.total_kes).toLocaleString()}</strong></td></tr>
                  ${order.mpesa_receipt ? `<tr><td style="padding:.3rem 0;color:#6b7280;">M-Pesa Ref</td><td><strong style="color:#166534;">${order.mpesa_receipt}</strong></td></tr>` : ''}
                </table>
                <a href="${BASE_URL}/orders.html" style="display:inline-block;background:#e94560;color:#fff;padding:.75rem 1.5rem;border-radius:8px;text-decoration:none;font-weight:700;margin-top:.5rem;">Track Your Order</a>
              </div>
              <div style="background:#f4f4f8;padding:1rem;text-align:center;font-size:.8rem;color:#6b7280;">
                © 2026 GtecnoBoutique — This is an automated notification.
              </div>
            </div>
          `,
        }).catch(err => console.error('Notification email failed:', err));
      }
    }

    const updated = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    res.json({ order: updated });
  } catch (err) {
    console.error('Update order status error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/orders/:orderId/items/:itemId — remove item from pending order
router.delete('/api/orders/:orderId/items/:itemId', requireAuth, (req, res) => {
  try {
    const db = getDb();
    const order = db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(req.params.orderId, req.user.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.status !== 'pending') return res.status(400).json({ error: 'Cannot modify a non-pending order' });

    const item = db.prepare('SELECT * FROM order_items WHERE id = ? AND order_id = ?').get(req.params.itemId, req.params.orderId);
    if (!item) return res.status(404).json({ error: 'Item not found' });

    // Restore stock
    db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(item.quantity, item.product_id);
    db.prepare('DELETE FROM order_items WHERE id = ?').run(req.params.itemId);

    // Recalculate order total
    const remaining = db.prepare('SELECT SUM(unit_price * quantity) as total FROM order_items WHERE order_id = ?').get(req.params.orderId);
    const newTotal = remaining.total || 0;
    db.prepare('UPDATE orders SET total = ?, total_kes = ? WHERE id = ?').run(newTotal, Math.ceil(newTotal), req.params.orderId);

    res.json({ message: 'Item removed' });
  } catch (err) {
    console.error('Remove order item error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/payments/simulate/:orderId — simulate payment confirmation (dev/testing only)
router.post('/api/payments/simulate/:orderId', requireAuth, async (req, res) => {
  try {
    const db    = getDb();
    const order = db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(req.params.orderId, req.user.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const fakeReceipt = `SIM${Date.now()}`;
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(order.user_id);
    db.prepare(`UPDATE orders SET status='paid', mpesa_receipt=?, mpesa_phone=?, updated_at=unixepoch() WHERE id=?`)
      .run(fakeReceipt, req.user.email, order.id);

    res.json({ success: true, orderId: order.id, receipt: fakeReceipt, total_kes: order.total_kes });
  } catch (err) {
    console.error('Simulate payment error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

function registerRoutes(app) {
  app.use(router);
}

module.exports = { registerRoutes };