/************************************
 * JanMitra Backend - server.js
 ************************************/

const express = require('express');
const mysql = require('mysql2/promise');
const multer = require('multer');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
require('dotenv').config();

/* Node fetch support (for HuggingFace API) */
const fetch = (...args) =>
  import('node-fetch').then(({ default: fetch }) => fetch(...args));

const app = express();
const PORT = process.env.PORT || 3001;

/* =========================
   Middleware
========================= */

app.use(cors({
  origin: ['http://localhost:3000', 'http://127.0.0.1:3000'],
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  credentials: true
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

/* =========================
   Multer Configuration
========================= */

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(__dirname, 'uploads');
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    cb(null, Date.now() + path.extname(file.originalname));
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    const allowed = /jpeg|jpg|png|gif/;
    const isValid =
      allowed.test(file.mimetype) &&
      allowed.test(path.extname(file.originalname).toLowerCase());

    if (isValid) cb(null, true);
    else cb(new Error('Only image files allowed'));
  }
});

/* =========================
   Database Connection
========================= */

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'janmitra',
  waitForConnections: true,
  connectionLimit: 10
});

async function testConnection() {
  try {
    const conn = await pool.getConnection();
    console.log('✅ Database connected');
    conn.release();
  } catch (err) {
    console.error('❌ Database connection failed:', err.message);
    process.exit(1);
  }
}

testConnection();

/* =========================
   AI Classification
========================= */

async function classifyIssue(description) {
  const apiKey = process.env.HUGGINGFACE_API_KEY;
  const departments = ['Roads', 'Sanitation', 'Water Supply', 'Electricity'];

  try {
    const response = await fetch(
      'https://api-inference.huggingface.co/models/facebook/bart-large-mnli',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          inputs: description,
          parameters: { candidate_labels: departments }
        })
      }
    );

    const result = await response.json();
    return result.labels?.[0] || 'Roads';
  } catch (err) {
    console.error('AI error, using fallback:', err.message);
    return keywordClassification(description);
  }
}

function keywordClassification(desc) {
  const d = desc.toLowerCase();
  if (d.includes('road') || d.includes('pothole')) return 'Roads';
  if (d.includes('garbage') || d.includes('trash')) return 'Sanitation';
  if (d.includes('water') || d.includes('leak')) return 'Water Supply';
  if (d.includes('electric') || d.includes('light')) return 'Electricity';
  return 'Roads';
}

/* =========================
   Routes
========================= */

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'OK', message: 'JanMitra API running' });
});

// Submit grievance
app.post('/api/grievances', upload.single('photo'), async (req, res) => {
  try {
    const { name, email, phone, description, latitude, longitude, isAnonymous } = req.body;

    if (!description || !latitude || !longitude) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    // User handling
    let userId;
    const [user] = await pool.query(
      'SELECT id FROM users WHERE email = ?',
      [email]
    );

    if (user.length) {
      userId = user[0].id;
    } else {
      const [result] = await pool.query(
        'INSERT INTO users (name, email, phone) VALUES (?, ?, ?)',
        [name, email, phone]
      );
      userId = result.insertId;
    }

    const department = await classifyIssue(description);

    const [dept] = await pool.query(
      'SELECT id FROM departments WHERE name = ?',
      [department]
    );
    const departmentId = dept[0]?.id || 1;

    const photoUrl = req.file ? `/uploads/${req.file.filename}` : null;

    const [grievance] = await pool.query(
      `INSERT INTO grievances
       (user_id, department_id, description, photo_url, latitude, longitude, is_anonymous, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Pending')`,
      [userId, departmentId, description, photoUrl, latitude, longitude, isAnonymous ? 1 : 0]
    );

    res.status(201).json({
      message: 'Grievance submitted successfully',
      grievanceId: grievance.insertId,
      department
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to submit grievance' });
  }
});

// Admin – all grievances
app.get('/api/grievances', async (req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT g.id, g.description, g.status, g.is_anonymous, g.created_at,
             u.name AS user_name, d.name AS department
      FROM grievances g
      JOIN users u ON g.user_id = u.id
      JOIN departments d ON g.department_id = d.id
      ORDER BY g.created_at DESC
    `);
    res.json(rows);
  } catch {
    res.status(500).json({ error: 'Failed to fetch grievances' });
  }
});

// User grievances
app.get('/api/grievances/user/:email', async (req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT g.id, g.description, g.status, g.created_at, d.name AS department
      FROM grievances g
      JOIN users u ON g.user_id = u.id
      JOIN departments d ON g.department_id = d.id
      WHERE u.email = ?
    `, [req.params.email]);

    res.json(rows);
  } catch {
    res.status(500).json({ error: 'Failed to fetch user grievances' });
  }
});

// Update status
app.put('/api/grievances/:id/status', async (req, res) => {
  const { status } = req.body;
  if (!['Pending', 'Resolved'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }

  await pool.query(
    'UPDATE grievances SET status = ? WHERE id = ?',
    [status, req.params.id]
  );

  res.json({ message: 'Status updated' });
});

/* =========================
   Error Handler
========================= */

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

/* =========================
   Server Startup (Safe)
========================= */

const server = app.listen(PORT, () => {
  console.log(`🚀 Server running on http://localhost:${PORT}`);
});

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`❌ Port ${PORT} already in use`);
    process.exit(1);
  }
});
