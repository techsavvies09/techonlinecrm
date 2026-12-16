// Tech Savvies ERP Support Call CRM - Standalone REST API Server
require('dotenv').config();
const express = require('express');
const { initializeDatabase } = require('./config/database');

const app = express();
const PORT = process.env.PORT || 5050;

app.set('trust proxy', 1);

// Initialize SQLite Database
initializeDatabase();

// CORS Middleware (Allows separated static frontend on Netlify/Vercel/Cloudflare/localhost)
app.use((req, res, next) => {
  const allowedOrigin = process.env.ALLOWED_ORIGIN || '*';
  const origin = req.headers.origin;
  if (allowedOrigin === '*') {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
  } else {
    const list = allowedOrigin.split(',').map(s => s.trim());
    if (origin && list.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
    }
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));

// API Routes
app.use('/api', require('./routes/api'));

// Root Status
app.get('/', (req, res) => {
  res.json({
    service: 'Tech Savvies ERP Support Call CRM - Backend API',
    status: 'running',
    health: '/api/health',
    docs: 'Connect your static frontend (Netlify / Vercel / Cloudflare Pages) to this API base URL.'
  });
});

// 404 JSON handler
app.use((req, res) => {
  res.status(404).json({ success: false, error: 'API endpoint not found' });
});

// Error handler
app.use((err, req, res, next) => {
  console.error('API Error:', err.stack);
  res.status(500).json({ success: false, error: err.message || 'Internal server error' });
});

app.listen(PORT, () => {
  console.log(`
╔══════════════════════════════════════════════════════════════╗
║  🚀 Tech Savvies CRM Backend API Running                     ║
║  URL: http://localhost:${PORT}                                   ║
║  Health: http://localhost:${PORT}/api/health                     ║
║  Default Admin: ADMIN / Admin@123                            ║
╚══════════════════════════════════════════════════════════════╝
  `);
});

module.exports = app;
