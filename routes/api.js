// Tech Savvies ERP Support Call CRM - Complete REST API Router
const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const { getDb, generateTicketNo, generateCode, logAudit } = require('../config/database');
const {
  sendResolutionNotification,
  sendComplaintRegistrationNotification,
  sendEscalationNotification,
  sendSMS
} = require('../config/notifications');
const {
  signToken,
  requireAuth,
  requireAdmin,
  requireEmployee,
  requireCustomer
} = require('../middleware/jwtAuth');

// Helper: ensure employee row exists for staff user
function getOrCreateEmployee(db, user) {
  let emp = db.prepare('SELECT * FROM employees WHERE user_id = ?').get(user.id);
  if (!emp) {
    const empCode = generateCode('EMP', 'employees', 'emp_code');
    db.prepare(`
      INSERT INTO employees (user_id, emp_code, name, email, designation, department)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(user.id, empCode, user.username, user.email || `${user.username}@techsavvies.com`, 'Support Executive', 'Support');
    emp = db.prepare('SELECT * FROM employees WHERE user_id = ?').get(user.id);
  }
  return emp;
}

// ═══════════════════════════════════════════════════
//  HEALTH CHECK
// ═══════════════════════════════════════════════════
router.get('/health', (req, res) => {
  try {
    const db = getDb();
    db.prepare('SELECT 1 as ok').get();
    res.json({ success: true, status: 'online', service: 'Tech Savvies CRM API', timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════
//  STAFF / ADMIN AUTHENTICATION
// ═══════════════════════════════════════════════════
router.post('/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ success: false, error: 'Username and password are required.' });
    }
    const db = getDb();
    const user = db.prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?)').get(username.trim());
    if (!user) {
      return res.status(401).json({ success: false, error: 'Invalid username or password.' });
    }
    const valid = await bcrypt.compare(password, user.password);
    if (!valid) {
      return res.status(401).json({ success: false, error: 'Invalid username or password.' });
    }
    if (user.status === 'pending') {
      return res.status(403).json({ success: false, error: 'Your account is pending Admin approval.' });
    }
    if (user.status === 'rejected' || user.status === 'blocked') {
      return res.status(403).json({ success: false, error: `Your account is ${user.status}. Please contact Admin.` });
    }

    const emp = db.prepare('SELECT id, emp_code, name FROM employees WHERE user_id = ?').get(user.id);
    const payload = {
      type: 'staff',
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role,
      employee_id: emp ? emp.id : null,
      emp_code: emp ? emp.emp_code : null,
      name: emp ? emp.name : user.username
    };

    const token = signToken(payload);
    logAudit(user.id, 'LOGIN', `User ${user.username} logged in via API`, req.ip);
    res.json({ success: true, token, user: payload });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/auth/register', async (req, res) => {
  try {
    const { username, email, password, name, phone, designation } = req.body;
    if (!username || !email || !password) {
      return res.status(400).json({ success: false, error: 'Username, email, and password are required.' });
    }
    const db = getDb();
    const exists = db.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)').get(username.trim(), email.trim());
    if (exists) {
      return res.status(409).json({ success: false, error: 'Username or email already exists.' });
    }
    const hashed = await bcrypt.hash(password, 10);
    const info = db.prepare(`
      INSERT INTO users (username, email, password, role, status)
      VALUES (?, ?, ?, 'employee', 'pending')
    `).run(username.trim(), email.trim(), hashed);

    const empCode = generateCode('EMP', 'employees', 'emp_code');
    db.prepare(`
      INSERT INTO employees (user_id, emp_code, name, email, phone, designation, department)
      VALUES (?, ?, ?, ?, ?, ?, 'Support')
    `).run(info.lastInsertRowid, empCode, (name || username).trim(), email.trim(), phone || '', designation || 'Support Executive');

    logAudit(info.lastInsertRowid, 'REGISTER', `New user registered: ${username} (pending approval)`, req.ip);
    res.json({ success: true, message: 'Registration submitted! Please wait for Admin approval before logging in.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/auth/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    const db = getDb();
    const user = db.prepare('SELECT id, username, email FROM users WHERE LOWER(email) = LOWER(?)').get((email || '').trim());
    if (!user) {
      return res.status(404).json({ success: false, error: 'No account found with that email.' });
    }
    // Create an admin password reset notification / change request
    logAudit(user.id, 'FORGOT_PASSWORD_REQUEST', `Password reset requested for ${user.username}`, req.ip);
    res.json({ success: true, message: 'Password reset request logged. Please contact Admin to reset or approve your credentials.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/auth/me', requireAuth, (req, res) => {
  res.json({ success: true, user: req.user });
});

router.post('/auth/change-request', requireAuth, async (req, res) => {
  try {
    const { requested_username, requested_password, reason } = req.body;
    const db = getDb();
    let reqType = 'username';
    if (requested_username && requested_password) reqType = 'both';
    else if (requested_password) reqType = 'password';

    if (!requested_username && !requested_password) {
      return res.status(400).json({ success: false, error: 'Provide a new username and/or password.' });
    }

    const hashedPwd = requested_password ? await bcrypt.hash(requested_password, 10) : null;
    db.prepare(`
      INSERT INTO change_requests (user_id, request_type, requested_username, requested_password, reason, status)
      VALUES (?, ?, ?, ?, ?, 'pending')
    `).run(req.user.id, reqType, requested_username ? requested_username.trim() : null, hashedPwd, reason || '');

    logAudit(req.user.id, 'CHANGE_REQUEST', `Submitted credential change request (${reqType})`, req.ip);
    res.json({ success: true, message: 'Credential change request submitted for Admin authorization.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════
//  CUSTOMER PORTAL & REGISTER SUPPORT CALL (PUBLIC / CUSTOMER)
// ═══════════════════════════════════════════════════
router.get('/customer/meta', (req, res) => {
  try {
    const db = getDb();
    const plans = db.prepare('SELECT id, plan_code, plan_name, version_no FROM plan_versions WHERE is_active = 1 ORDER BY plan_name').all();
    const issues = db.prepare('SELECT id, issue_code, category, sub_category, description, priority, estimated_time FROM issues_master WHERE is_active = 1 ORDER BY category, sub_category').all();
    res.json({ success: true, plans, issues });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/customer/login', async (req, res) => {
  try {
    const { identifier, password } = req.body;
    if (!identifier || !password) {
      return res.status(400).json({ success: false, error: 'Mobile / Customer Code / Email and Password are required.' });
    }
    const db = getDb();
    const cleanId = identifier.trim();
    const customer = db.prepare(`
      SELECT * FROM customers
      WHERE is_active = 1 AND (mobile = ? OR customer_code = ? OR email = ? OR portal_username = ?)
    `).get(cleanId, cleanId, cleanId, cleanId);

    if (!customer) {
      return res.status(404).json({ success: false, error: 'Customer account not found.' });
    }
    if (customer.portal_enabled === 0) {
      return res.status(403).json({ success: false, error: 'Customer portal access is disabled.' });
    }

    let valid = false;
    if (customer.password) {
      valid = await bcrypt.compare(password, customer.password);
    } else if (password === customer.mobile || password === 'Customer@123') {
      valid = true;
      const hashed = await bcrypt.hash(password, 10);
      db.prepare('UPDATE customers SET password = ? WHERE id = ?').run(hashed, customer.id);
    }

    if (!valid) {
      return res.status(401).json({ success: false, error: 'Invalid password (default password is your mobile number).' });
    }

    const payload = {
      type: 'customer',
      id: customer.id,
      customer_code: customer.customer_code,
      name: customer.name,
      company: customer.company,
      email: customer.email,
      mobile: customer.mobile,
      plan_version: customer.plan_version
    };
    const token = signToken(payload);
    logAudit(null, 'CUSTOMER_LOGIN', `Customer ${customer.name} (${customer.customer_code}) logged in`, req.ip);
    res.json({ success: true, token, customer: payload });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/customer/register', async (req, res) => {
  try {
    const { name, company, mobile, email, plan_version, city, password } = req.body;
    if (!name || !mobile || !password) {
      return res.status(400).json({ success: false, error: 'Name, Mobile, and Password are required.' });
    }
    const db = getDb();
    const cleanMobile = mobile.trim();
    const cleanEmail = email ? email.trim() : null;
    const existing = db.prepare('SELECT * FROM customers WHERE mobile = ? OR (email IS NOT NULL AND email != "" AND email = ?)').get(cleanMobile, cleanEmail);
    const hashed = await bcrypt.hash(password, 10);

    let customerId, customerCode;
    if (existing) {
      db.prepare(`
        UPDATE customers
        SET name = COALESCE(?, name), company = COALESCE(?, company), email = COALESCE(?, email),
            plan_version = COALESCE(?, plan_version), city = COALESCE(?, city),
            password = ?, portal_enabled = 1, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(name.trim(), company || null, cleanEmail, plan_version || null, city || null, hashed, existing.id);
      customerId = existing.id;
      customerCode = existing.customer_code;
    } else {
      customerCode = generateCode('CUS', 'customers', 'customer_code');
      const info = db.prepare(`
        INSERT INTO customers (customer_code, name, company, email, mobile, plan_version, city, password, portal_enabled)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
      `).run(customerCode, name.trim(), company || '', cleanEmail || '', cleanMobile, plan_version || 'ERP Standard', city || '', hashed);
      customerId = info.lastInsertRowid;
    }

    const payload = {
      type: 'customer',
      id: customerId,
      customer_code: customerCode,
      name: name.trim(),
      company: company || '',
      email: cleanEmail || '',
      mobile: cleanMobile,
      plan_version: plan_version || 'ERP Standard'
    };
    const token = signToken(payload);
    logAudit(null, 'CUSTOMER_REGISTER', `Customer registered: ${name} (${customerCode})`, req.ip);
    res.json({ success: true, token, customer: payload });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Public / Logged-in Customer: Register Support Call (Auto-fills Call Records!)
router.post('/customer/complaint', async (req, res) => {
  try {
    const db = getDb();
    const { name, company, mobile, email, plan_version, issue_id, issue_description, preferred_contact_time } = req.body;

    if (!name || !mobile || !issue_description) {
      return res.status(400).json({ success: false, error: 'Name, Mobile Number, and Issue Description are required.' });
    }

    const cleanMobile = mobile.trim();
    const cleanName = name.trim();
    const cleanEmail = email ? email.trim() : '';
    const cleanCompany = company ? company.trim() : '';
    let customerPlan = plan_version || 'ERP Standard';

    let existing = db.prepare('SELECT * FROM customers WHERE mobile = ?').get(cleanMobile);
    let customerId;
    if (existing) {
      customerId = existing.id;
      if (!plan_version && existing.plan_version) customerPlan = existing.plan_version;
    } else {
      const customer_code = generateCode('CUS', 'customers', 'customer_code');
      const ins = db.prepare(`
        INSERT INTO customers (customer_code, name, company, email, mobile, plan_version)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(customer_code, cleanName, cleanCompany, cleanEmail, cleanMobile, customerPlan);
      customerId = ins.lastInsertRowid;
    }

    let categoryName = 'ERP Support';
    if (issue_id) {
      const iss = db.prepare('SELECT * FROM issues_master WHERE id = ?').get(issue_id);
      if (iss) categoryName = `${iss.category} - ${iss.sub_category || iss.description}`;
    }

    const ticket_no = generateTicketNo();
    const today = new Date().toISOString().slice(0, 10);
    const nowTime = new Date().toTimeString().slice(0, 5);
    let fullDesc = issue_description.trim();
    if (preferred_contact_time) {
      fullDesc += `\n[Preferred Callback: ${preferred_contact_time}]`;
    }

    db.prepare(`
      INSERT INTO call_records (ticket_no, customer_id, call_date, call_time, duration, plan_version, issue_id, issue_description, status, source)
      VALUES (?, ?, ?, ?, 0, ?, ?, ?, 'open', 'customer_portal')
    `).run(ticket_no, customerId, today, nowTime, customerPlan, issue_id || null, fullDesc);

    logAudit(null, 'CUSTOMER_COMPLAINT_REGISTERED', `Customer ${cleanName} (${cleanMobile}) registered support call #${ticket_no}`, req.ip);

    if (cleanEmail) {
      sendComplaintRegistrationNotification({ name: cleanName, email: cleanEmail }, ticket_no, categoryName, fullDesc).catch(() => {});
    }
    sendSMS(cleanMobile, `Tech Savvies Support: Your support call is registered with Ticket #${ticket_no}.`).catch(() => {});

    const created = db.prepare(`
      SELECT cr.*, c.name as customer_name, c.mobile as customer_mobile, c.company as customer_company,
             im.category, im.sub_category
      FROM call_records cr
      LEFT JOIN customers c ON cr.customer_id = c.id
      LEFT JOIN issues_master im ON cr.issue_id = im.id
      WHERE cr.ticket_no = ?
    `).get(ticket_no);

    res.json({ success: true, ticket_no, ticket: created });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/customer/tickets', requireCustomer, (req, res) => {
  try {
    const db = getDb();
    const tickets = db.prepare(`
      SELECT cr.*, im.category, im.sub_category, e.name as employee_name, rb.name as resolved_by_name
      FROM call_records cr
      LEFT JOIN issues_master im ON cr.issue_id = im.id
      LEFT JOIN employees e ON cr.employee_id = e.id
      LEFT JOIN employees rb ON cr.resolved_by = rb.id
      WHERE cr.customer_id = ?
      ORDER BY cr.created_at DESC
    `).all(req.customer.id);
    res.json({ success: true, tickets });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/customer/track', (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    if (!q) return res.status(400).json({ success: false, error: 'Provide a ticket number or mobile number.' });
    const db = getDb();
    const tickets = db.prepare(`
      SELECT cr.*, c.name as customer_name, c.mobile as customer_mobile, c.company as customer_company,
             im.category, im.sub_category, e.name as employee_name, rb.name as resolved_by_name
      FROM call_records cr
      LEFT JOIN customers c ON cr.customer_id = c.id
      LEFT JOIN issues_master im ON cr.issue_id = im.id
      LEFT JOIN employees e ON cr.employee_id = e.id
      LEFT JOIN employees rb ON cr.resolved_by = rb.id
      WHERE UPPER(cr.ticket_no) = UPPER(?) OR c.mobile = ? OR UPPER(c.customer_code) = UPPER(?)
      ORDER BY cr.created_at DESC
    `).all(q, q, q);
    res.json({ success: true, tickets });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════
//  ADMIN ROUTES
// ═══════════════════════════════════════════════════
router.get('/admin/dashboard', requireAuth, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const today = new Date().toISOString().slice(0, 10);
    const stats = {
      totalCallsToday: db.prepare('SELECT COUNT(*) as c FROM call_records WHERE call_date = ?').get(today)?.c || 0,
      pendingCalls: db.prepare("SELECT COUNT(*) as c FROM call_records WHERE status IN ('open','assigned','in_progress')").get()?.c || 0,
      resolvedCalls: db.prepare("SELECT COUNT(*) as c FROM call_records WHERE status = 'resolved'").get()?.c || 0,
      escalatedCalls: db.prepare("SELECT COUNT(*) as c FROM call_records WHERE status = 'escalated'").get()?.c || 0,
      totalCustomers: db.prepare('SELECT COUNT(*) as c FROM customers WHERE is_active = 1').get()?.c || 0,
      totalEmployees: db.prepare('SELECT COUNT(*) as c FROM employees WHERE is_active = 1').get()?.c || 0,
      pendingUsers: db.prepare("SELECT COUNT(*) as c FROM users WHERE status = 'pending'").get()?.c || 0,
      pendingChangeRequests: db.prepare("SELECT COUNT(*) as c FROM change_requests WHERE status = 'pending'").get()?.c || 0
    };
    const recentCalls = db.prepare(`
      SELECT cr.*, c.name as customer_name, c.mobile as customer_mobile, e.name as employee_name,
             im.category, im.sub_category
      FROM call_records cr
      LEFT JOIN customers c ON cr.customer_id = c.id
      LEFT JOIN employees e ON cr.employee_id = e.id
      LEFT JOIN issues_master im ON cr.issue_id = im.id
      ORDER BY cr.created_at DESC LIMIT 10
    `).all();
    res.json({ success: true, stats, recentCalls });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Plan Versions CRUD
router.get('/admin/plans', requireAuth, requireAdmin, (req, res) => {
  const plans = getDb().prepare('SELECT * FROM plan_versions ORDER BY id DESC').all();
  res.json({ success: true, plans });
});
router.post('/admin/plans', requireAuth, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const { plan_name, description, version_no } = req.body;
    const plan_code = generateCode('PLN', 'plan_versions', 'plan_code');
    db.prepare('INSERT INTO plan_versions (plan_code, plan_name, description, version_no) VALUES (?, ?, ?, ?)').run(plan_code, plan_name.trim(), description || '', version_no || 'v1.0');
    logAudit(req.user.id, 'CREATE_PLAN', `Created plan ${plan_code} - ${plan_name}`, req.ip);
    res.json({ success: true, message: `Plan "${plan_name}" created.` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});
router.put('/admin/plans/:id', requireAuth, requireAdmin, (req, res) => {
  try {
    const { plan_name, description, version_no, is_active } = req.body;
    getDb().prepare('UPDATE plan_versions SET plan_name=?, description=?, version_no=?, is_active=?, updated_at=CURRENT_TIMESTAMP WHERE id=?')
      .run(plan_name.trim(), description || '', version_no || 'v1.0', is_active ? 1 : 0, req.params.id);
    logAudit(req.user.id, 'UPDATE_PLAN', `Updated plan #${req.params.id}`, req.ip);
    res.json({ success: true, message: 'Plan updated.' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Customers CRUD (Admin)
router.get('/admin/customers', requireAuth, requireAdmin, (req, res) => {
  const customers = getDb().prepare('SELECT * FROM customers ORDER BY created_at DESC').all();
  res.json({ success: true, customers });
});
router.post('/admin/customers', requireAuth, requireAdmin, (req, res) => {
  try {
    const { name, company, email, mobile, phone, plan_version, address, city, state, pincode, gst_no } = req.body;
    const customer_code = generateCode('CUS', 'customers', 'customer_code');
    getDb().prepare(`
      INSERT INTO customers (customer_code, name, company, email, mobile, phone, plan_version, address, city, state, pincode, gst_no)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(customer_code, name, company || '', email || '', mobile, phone || '', plan_version || 'ERP Standard', address || '', city || '', state || '', pincode || '', gst_no || '');
    logAudit(req.user.id, 'CREATE_CUSTOMER', `Created customer ${customer_code} - ${name}`, req.ip);
    res.json({ success: true, message: `Customer ${name} added (${customer_code}).` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});
router.put('/admin/customers/:id', requireAuth, requireAdmin, (req, res) => {
  try {
    const { name, company, email, mobile, phone, plan_version, address, city, state, pincode, gst_no } = req.body;
    getDb().prepare(`
      UPDATE customers SET name=?, company=?, email=?, mobile=?, phone=?, plan_version=?, address=?, city=?, state=?, pincode=?, gst_no=?, updated_at=CURRENT_TIMESTAMP WHERE id=?
    `).run(name, company || '', email || '', mobile, phone || '', plan_version || 'ERP Standard', address || '', city || '', state || '', pincode || '', gst_no || '', req.params.id);
    logAudit(req.user.id, 'UPDATE_CUSTOMER', `Updated customer #${req.params.id}`, req.ip);
    res.json({ success: true, message: 'Customer updated.' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Employees CRUD (Admin Only)
router.get('/admin/employees', requireAuth, requireAdmin, (req, res) => {
  const db = getDb();
  const employees = db.prepare(`
    SELECT e.*, u.username FROM employees e LEFT JOIN users u ON e.user_id = u.id ORDER BY e.created_at DESC
  `).all();
  const unmappedUsers = db.prepare(`
    SELECT u.id, u.username, u.email FROM users u LEFT JOIN employees e ON u.id = e.user_id WHERE e.id IS NULL AND u.role != 'admin'
  `).all();
  res.json({ success: true, employees, unmappedUsers });
});
router.post('/admin/employees', requireAuth, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const { name, email, phone, designation, department, address, user_id } = req.body;
    const emp_code = generateCode('EMP', 'employees', 'emp_code');
    const uid = user_id ? parseInt(user_id) : null;
    db.prepare(`
      INSERT INTO employees (emp_code, name, email, phone, designation, department, address, user_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(emp_code, name, email, phone || '', designation || '', department || 'Support', address || '', uid);
    if (uid) db.prepare("UPDATE users SET role='employee', status='approved' WHERE id=?").run(uid);
    logAudit(req.user.id, 'CREATE_EMPLOYEE', `Created employee ${emp_code} - ${name}`, req.ip);
    res.json({ success: true, message: `Employee ${name} created (${emp_code}).` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});
router.put('/admin/employees/:id', requireAuth, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const { name, email, phone, designation, department, address, user_id } = req.body;
    const uid = user_id ? parseInt(user_id) : null;
    db.prepare(`
      UPDATE employees SET name=?, email=?, phone=?, designation=?, department=?, address=?, user_id=?, updated_at=CURRENT_TIMESTAMP WHERE id=?
    `).run(name, email, phone || '', designation || '', department || 'Support', address || '', uid, req.params.id);
    if (uid) db.prepare("UPDATE users SET role='employee', status='approved' WHERE id=?").run(uid);
    logAudit(req.user.id, 'UPDATE_EMPLOYEE', `Updated employee #${req.params.id}`, req.ip);
    res.json({ success: true, message: 'Employee updated.' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Issues Master CRUD
router.get('/admin/issues', requireAuth, requireAdmin, (req, res) => {
  const issues = getDb().prepare('SELECT * FROM issues_master ORDER BY category, sub_category').all();
  res.json({ success: true, issues });
});
router.post('/admin/issues', requireAuth, requireAdmin, (req, res) => {
  try {
    const { category, sub_category, description, priority, estimated_time } = req.body;
    const issue_code = generateCode('ISS', 'issues_master', 'issue_code');
    getDb().prepare('INSERT INTO issues_master (issue_code, category, sub_category, description, priority, estimated_time) VALUES (?, ?, ?, ?, ?, ?)')
      .run(issue_code, category, sub_category || '', description, priority || 'medium', parseInt(estimated_time) || 30);
    logAudit(req.user.id, 'CREATE_ISSUE', `Created issue ${issue_code}`, req.ip);
    res.json({ success: true, message: `Issue ${issue_code} added.` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});
router.put('/admin/issues/:id', requireAuth, requireAdmin, (req, res) => {
  try {
    const { category, sub_category, description, priority, estimated_time } = req.body;
    getDb().prepare('UPDATE issues_master SET category=?, sub_category=?, description=?, priority=?, estimated_time=? WHERE id=?')
      .run(category, sub_category || '', description, priority || 'medium', parseInt(estimated_time) || 30, req.params.id);
    logAudit(req.user.id, 'UPDATE_ISSUE', `Updated issue #${req.params.id}`, req.ip);
    res.json({ success: true, message: 'Issue updated.' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Call Records CRUD (Admin)
router.get('/admin/calls', requireAuth, requireAdmin, (req, res) => {
  const db = getDb();
  const { date, status, employee_id } = req.query;
  let sql = `
    SELECT cr.*, c.name as customer_name, c.company, c.mobile as customer_mobile,
           e.name as employee_name, im.category, im.sub_category, im.description as issue_name
    FROM call_records cr
    LEFT JOIN customers c ON cr.customer_id = c.id
    LEFT JOIN employees e ON cr.employee_id = e.id
    LEFT JOIN issues_master im ON cr.issue_id = im.id
    WHERE 1=1
  `;
  const params = [];
  if (date) { sql += ' AND cr.call_date = ?'; params.push(date); }
  if (status) { sql += ' AND cr.status = ?'; params.push(status); }
  if (employee_id) { sql += ' AND cr.employee_id = ?'; params.push(employee_id); }
  sql += ' ORDER BY cr.created_at DESC';
  const calls = db.prepare(sql).all(...params);
  res.json({ success: true, calls });
});

router.post('/admin/calls', requireAuth, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const { customer_id, employee_id, call_date, call_time, duration, plan_version, issue_id, issue_description } = req.body;
    const ticket_no = generateTicketNo();
    db.prepare(`
      INSERT INTO call_records (ticket_no, customer_id, employee_id, call_date, call_time, duration, plan_version, issue_id, issue_description, status, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      ticket_no, customer_id, employee_id || null,
      call_date || new Date().toISOString().slice(0, 10),
      call_time || new Date().toTimeString().slice(0, 5),
      parseInt(duration) || 0, plan_version || null, issue_id || null, issue_description || '',
      employee_id ? 'assigned' : 'open', req.user.id
    );
    logAudit(req.user.id, 'CREATE_CALL', `Created ticket #${ticket_no}`, req.ip);
    res.json({ success: true, ticket_no, message: `Call record created (${ticket_no}).` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.put('/admin/calls/:id', requireAuth, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const { customer_id, employee_id, call_date, call_time, duration, plan_version, issue_id, issue_description, status, resolution_notes } = req.body;
    const existing = db.prepare('SELECT * FROM call_records WHERE id = ?').get(req.params.id);
    if (!existing) return res.status(404).json({ success: false, error: 'Call record not found.' });

    let resolvedAt = existing.resolved_at;
    let resolvedBy = existing.resolved_by;
    if (status === 'resolved' && existing.status !== 'resolved') {
      resolvedAt = new Date().toISOString();
      resolvedBy = employee_id || req.user.employee_id || null;
    }

    db.prepare(`
      UPDATE call_records
      SET customer_id=?, employee_id=?, call_date=?, call_time=?, duration=?, plan_version=?, issue_id=?, issue_description=?, status=?, resolution_notes=?, resolved_at=?, resolved_by=?, updated_at=CURRENT_TIMESTAMP
      WHERE id=?
    `).run(customer_id, employee_id || null, call_date, call_time, parseInt(duration) || 0, plan_version || null, issue_id || null, issue_description || '', status, resolution_notes || null, resolvedAt, resolvedBy, req.params.id);

    logAudit(req.user.id, 'EDIT_CALL', `Updated ticket #${existing.ticket_no}`, req.ip);
    res.json({ success: true, message: 'Call record updated.' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/admin/calls/:id/resolve', requireAuth, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const { resolution_notes } = req.body;
    const emp = db.prepare('SELECT id FROM employees WHERE user_id = ?').get(req.user.id);
    db.prepare("UPDATE call_records SET status='resolved', resolution_notes=?, resolved_at=datetime('now'), resolved_by=?, updated_at=CURRENT_TIMESTAMP WHERE id=?")
      .run(resolution_notes || 'Resolved', emp ? emp.id : null, req.params.id);

    const callRecord = db.prepare('SELECT cr.ticket_no, cr.issue_description, c.name, c.email, c.mobile FROM call_records cr LEFT JOIN customers c ON cr.customer_id = c.id WHERE cr.id = ?').get(req.params.id);
    if (callRecord && callRecord.email) {
      sendResolutionNotification({ name: callRecord.name, email: callRecord.email }, callRecord.ticket_no, callRecord.issue_description || 'Support', resolution_notes || 'Resolved').catch(() => {});
    }
    if (callRecord && callRecord.mobile) {
      sendSMS(callRecord.mobile, `Tech Savvies Support: Your Ticket #${callRecord.ticket_no} has been resolved.`).catch(() => {});
    }
    logAudit(req.user.id, 'RESOLVE_CALL', `Admin resolved ticket #${callRecord?.ticket_no || req.params.id}`, req.ip);
    res.json({ success: true, message: 'Call resolved and notification sent.' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/admin/calls/:id', requireAuth, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const call = db.prepare('SELECT ticket_no FROM call_records WHERE id = ?').get(req.params.id);
    if (!call) return res.status(404).json({ success: false, error: 'Call not found.' });
    const tx = db.transaction(() => {
      db.prepare('DELETE FROM escalations WHERE call_record_id = ?').run(req.params.id);
      db.prepare('DELETE FROM call_allocations WHERE call_record_id = ?').run(req.params.id);
      db.prepare('DELETE FROM notifications WHERE call_record_id = ?').run(req.params.id);
      db.prepare('DELETE FROM call_records WHERE id = ?').run(req.params.id);
    });
    tx();
    logAudit(req.user.id, 'DELETE_CALL_TRANSACTION', `Deleted call #${call.ticket_no}`, req.ip);
    res.json({ success: true, message: `Deleted ticket ${call.ticket_no}.` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Call Allocations
router.get('/admin/allocations', requireAuth, requireAdmin, (req, res) => {
  const db = getDb();
  const openCalls = db.prepare(`
    SELECT cr.*, c.name as customer_name, c.company, im.category, im.sub_category
    FROM call_records cr
    LEFT JOIN customers c ON cr.customer_id = c.id
    LEFT JOIN issues_master im ON cr.issue_id = im.id
    WHERE cr.status = 'open' OR cr.employee_id IS NULL
    ORDER BY cr.created_at DESC
  `).all();
  res.json({ success: true, openCalls });
});

router.post('/admin/allocations/assign', requireAuth, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const { call_id, employee_id } = req.body;
    const tx = db.transaction(() => {
      db.prepare('INSERT INTO call_allocations (call_record_id, allocated_to, allocated_by) VALUES (?, ?, ?)').run(call_id, employee_id, req.user.id);
      db.prepare("UPDATE call_records SET employee_id=?, status='assigned', updated_at=CURRENT_TIMESTAMP WHERE id=?").run(employee_id, call_id);
    });
    tx();
    logAudit(req.user.id, 'ALLOCATE_CALL', `Assigned call #${call_id} to employee #${employee_id}`, req.ip);
    res.json({ success: true, message: 'Call allocated successfully.' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Escalations
router.get('/admin/escalations', requireAuth, requireAdmin, (req, res) => {
  const escalations = getDb().prepare(`
    SELECT esc.*, cr.ticket_no, cr.issue_description, c.name as customer_name,
           ef.name as escalated_from_name, et.name as escalated_to_name
    FROM escalations esc
    LEFT JOIN call_records cr ON esc.call_record_id = cr.id
    LEFT JOIN customers c ON cr.customer_id = c.id
    LEFT JOIN employees ef ON esc.escalated_from = ef.id
    LEFT JOIN employees et ON esc.escalated_to = et.id
    ORDER BY esc.escalated_at DESC
  `).all();
  res.json({ success: true, escalations });
});

router.post('/admin/escalations/assign', requireAuth, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const { escalation_id, escalated_to } = req.body;
    const esc = db.prepare('SELECT call_record_id FROM escalations WHERE id = ?').get(escalation_id);
    const tx = db.transaction(() => {
      db.prepare("UPDATE escalations SET escalated_to=?, status='assigned' WHERE id=?").run(escalated_to, escalation_id);
      if (esc) db.prepare('UPDATE call_records SET employee_id=?, updated_at=CURRENT_TIMESTAMP WHERE id=?').run(escalated_to, esc.call_record_id);
    });
    tx();
    logAudit(req.user.id, 'ASSIGN_ESCALATION', `Assigned escalation #${escalation_id} to employee #${escalated_to}`, req.ip);
    res.json({ success: true, message: 'Escalation assigned.' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/admin/escalations/:id/resolve', requireAuth, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const { resolution_notes } = req.body;
    const esc = db.prepare('SELECT call_record_id FROM escalations WHERE id = ?').get(req.params.id);
    const tx = db.transaction(() => {
      db.prepare("UPDATE escalations SET status='resolved', resolution_notes=?, resolved_at=datetime('now') WHERE id=?").run(resolution_notes || 'Resolved', req.params.id);
      if (esc) db.prepare("UPDATE call_records SET status='resolved', resolution_notes=?, resolved_at=datetime('now'), updated_at=CURRENT_TIMESTAMP WHERE id=?").run(resolution_notes || 'Resolved', esc.call_record_id);
    });
    tx();
    logAudit(req.user.id, 'RESOLVE_ESCALATION', `Resolved escalation #${req.params.id}`, req.ip);
    res.json({ success: true, message: 'Escalation resolved.' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/admin/escalations/:id', requireAuth, requireAdmin, (req, res) => {
  try {
    getDb().prepare('DELETE FROM escalations WHERE id = ?').run(req.params.id);
    logAudit(req.user.id, 'DELETE_ESCALATION', `Deleted escalation #${req.params.id}`, req.ip);
    res.json({ success: true, message: 'Escalation deleted.' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// User Management & Credential Change Requests
router.get('/admin/users', requireAuth, requireAdmin, (req, res) => {
  const users = getDb().prepare(`
    SELECT u.id, u.username, u.email, u.role, u.status, u.created_at, e.id as employee_id, e.emp_code, e.name as employee_name
    FROM users u LEFT JOIN employees e ON u.id = e.user_id ORDER BY u.created_at DESC
  `).all();
  res.json({ success: true, users });
});

router.post('/admin/users/:id/status', requireAuth, requireAdmin, (req, res) => {
  try {
    const { status } = req.body;
    getDb().prepare('UPDATE users SET status=?, updated_at=CURRENT_TIMESTAMP WHERE id=?').run(status, req.params.id);
    logAudit(req.user.id, 'USER_STATUS_UPDATE', `Updated user #${req.params.id} status to ${status}`, req.ip);
    res.json({ success: true, message: `User status updated to ${status}.` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/admin/users/:id/map-employee', requireAuth, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const { employee_id } = req.body;
    const tx = db.transaction(() => {
      db.prepare('UPDATE employees SET user_id = NULL WHERE user_id = ?').run(req.params.id);
      if (employee_id) {
        db.prepare('UPDATE employees SET user_id = ? WHERE id = ?').run(req.params.id, employee_id);
      }
    });
    tx();
    logAudit(req.user.id, 'MAP_USER_EMPLOYEE', `Mapped user #${req.params.id} to employee #${employee_id || 'none'}`, req.ip);
    res.json({ success: true, message: 'User-Employee mapping updated.' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/admin/change-requests', requireAuth, requireAdmin, (req, res) => {
  const requests = getDb().prepare(`
    SELECT cr.*, u.username as current_username, u.email
    FROM change_requests cr JOIN users u ON cr.user_id = u.id ORDER BY cr.created_at DESC
  `).all();
  res.json({ success: true, requests });
});

router.post('/admin/change-requests/:id/approve', requireAuth, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const reqRow = db.prepare('SELECT * FROM change_requests WHERE id = ?').get(req.params.id);
    if (!reqRow) return res.status(404).json({ success: false, error: 'Request not found.' });
    const tx = db.transaction(() => {
      if (reqRow.requested_username) {
        db.prepare('UPDATE users SET username=?, updated_at=CURRENT_TIMESTAMP WHERE id=?').run(reqRow.requested_username, reqRow.user_id);
      }
      if (reqRow.requested_password) {
        db.prepare('UPDATE users SET password=?, updated_at=CURRENT_TIMESTAMP WHERE id=?').run(reqRow.requested_password, reqRow.user_id);
      }
      db.prepare("UPDATE change_requests SET status='approved', reviewed_by=?, reviewed_at=CURRENT_TIMESTAMP WHERE id=?").run(req.user.id, reqRow.id);
    });
    tx();
    logAudit(req.user.id, 'APPROVE_CHANGE_REQUEST', `Approved change request #${reqRow.id}`, req.ip);
    res.json({ success: true, message: 'Credential change approved.' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/admin/change-requests/:id/reject', requireAuth, requireAdmin, (req, res) => {
  try {
    getDb().prepare("UPDATE change_requests SET status='rejected', reviewed_by=?, reviewed_at=CURRENT_TIMESTAMP WHERE id=?").run(req.user.id, req.params.id);
    logAudit(req.user.id, 'REJECT_CHANGE_REQUEST', `Rejected change request #${req.params.id}`, req.ip);
    res.json({ success: true, message: 'Credential change rejected.' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════
//  EMPLOYEE ROUTES (SELF-SERVICE, CALLS, CUSTOMER MASTER)
// ═══════════════════════════════════════════════════
router.get('/employee/dashboard', requireAuth, requireEmployee, (req, res) => {
  try {
    const db = getDb();
    const emp = getOrCreateEmployee(db, req.user);
    const today = new Date().toISOString().slice(0, 10);
    const stats = {
      assigned: db.prepare("SELECT COUNT(*) as c FROM call_records WHERE employee_id = ? AND status = 'assigned'").get(emp.id)?.c || 0,
      inProgress: db.prepare("SELECT COUNT(*) as c FROM call_records WHERE employee_id = ? AND status = 'in_progress'").get(emp.id)?.c || 0,
      resolvedToday: db.prepare("SELECT COUNT(*) as c FROM call_records WHERE employee_id = ? AND status = 'resolved' AND date(resolved_at) = ?").get(emp.id, today)?.c || 0,
      escalated: db.prepare("SELECT COUNT(*) as c FROM call_records WHERE employee_id = ? AND status = 'escalated'").get(emp.id)?.c || 0
    };
    const recentCalls = db.prepare(`
      SELECT cr.*, c.name as customer_name, c.mobile as customer_mobile, im.category, im.sub_category
      FROM call_records cr
      LEFT JOIN customers c ON cr.customer_id = c.id
      LEFT JOIN issues_master im ON cr.issue_id = im.id
      WHERE cr.employee_id = ?
      ORDER BY cr.created_at DESC LIMIT 10
    `).all(emp.id);
    res.json({ success: true, employee: emp, stats, recentCalls });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/employee/calls', requireAuth, requireEmployee, (req, res) => {
  const db = getDb();
  const emp = getOrCreateEmployee(db, req.user);
  const calls = db.prepare(`
    SELECT cr.*, c.name as customer_name, c.company, c.mobile as customer_mobile, im.category, im.sub_category
    FROM call_records cr
    LEFT JOIN customers c ON cr.customer_id = c.id
    LEFT JOIN issues_master im ON cr.issue_id = im.id
    WHERE cr.employee_id = ?
    ORDER BY cr.created_at DESC
  `).all(emp.id);
  res.json({ success: true, calls });
});

router.post('/employee/calls/log', requireAuth, requireEmployee, (req, res) => {
  try {
    const db = getDb();
    const emp = getOrCreateEmployee(db, req.user);
    const { customer_id, call_date, call_time, duration, plan_version, issue_id, issue_description, status, resolution_notes } = req.body;
    const ticket_no = generateTicketNo();
    const finalStatus = status || 'in_progress';
    const resolvedAt = finalStatus === 'resolved' ? new Date().toISOString() : null;
    const resolvedBy = finalStatus === 'resolved' ? emp.id : null;

    db.prepare(`
      INSERT INTO call_records (ticket_no, customer_id, employee_id, call_date, call_time, duration, plan_version, issue_id, issue_description, status, resolution_notes, resolved_at, resolved_by, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      ticket_no, customer_id, emp.id,
      call_date || new Date().toISOString().slice(0, 10),
      call_time || new Date().toTimeString().slice(0, 5),
      parseInt(duration) || 0, plan_version || null, issue_id || null, issue_description || '',
      finalStatus, resolution_notes || null, resolvedAt, resolvedBy, req.user.id
    );
    logAudit(req.user.id, 'SELF_LOG_CALL', `Employee ${emp.emp_code} logged call #${ticket_no}`, req.ip);
    res.json({ success: true, ticket_no, message: `Call recorded (${ticket_no}).` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/employee/calls/:id/update-status', requireAuth, requireEmployee, (req, res) => {
  try {
    const db = getDb();
    const emp = getOrCreateEmployee(db, req.user);
    const { status, duration, resolution_notes } = req.body;
    const call = db.prepare('SELECT * FROM call_records WHERE id = ?').get(req.params.id);
    if (!call) return res.status(404).json({ success: false, error: 'Call not found.' });

    const resolvedAt = status === 'resolved' ? new Date().toISOString() : call.resolved_at;
    const resolvedBy = status === 'resolved' ? emp.id : call.resolved_by;
    db.prepare('UPDATE call_records SET status=?, duration=?, resolution_notes=?, resolved_at=?, resolved_by=?, updated_at=CURRENT_TIMESTAMP WHERE id=?')
      .run(status, parseInt(duration) || call.duration, resolution_notes || call.resolution_notes, resolvedAt, resolvedBy, req.params.id);

    if (status === 'resolved') {
      const cust = db.prepare('SELECT name, email, mobile FROM customers WHERE id = ?').get(call.customer_id);
      if (cust && cust.email) {
        sendResolutionNotification({ name: cust.name, email: cust.email }, call.ticket_no, call.issue_description || 'Support', resolution_notes || 'Resolved').catch(() => {});
      }
      if (cust && cust.mobile) {
        sendSMS(cust.mobile, `Tech Savvies Support: Your Ticket #${call.ticket_no} has been resolved.`).catch(() => {});
      }
    }
    logAudit(req.user.id, 'UPDATE_CALL_STATUS', `Updated ticket #${call.ticket_no} to ${status}`, req.ip);
    res.json({ success: true, message: 'Call status updated.' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/employee/calls/:id/escalate', requireAuth, requireEmployee, (req, res) => {
  try {
    const db = getDb();
    const emp = getOrCreateEmployee(db, req.user);
    const { reason, priority } = req.body;
    const tx = db.transaction(() => {
      db.prepare("INSERT INTO escalations (call_record_id, escalated_from, reason, priority, status) VALUES (?, ?, ?, ?, 'pending')").run(req.params.id, emp.id, reason, priority || 'high');
      db.prepare("UPDATE call_records SET status='escalated', updated_at=CURRENT_TIMESTAMP WHERE id=?").run(req.params.id);
    });
    tx();
    logAudit(req.user.id, 'ESCALATE_CALL', `Escalated call #${req.params.id}`, req.ip);
    res.json({ success: true, message: 'Call escalated to senior support.' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Employee Customer Master
router.get('/employee/customers', requireAuth, requireEmployee, (req, res) => {
  const q = (req.query.search || '').trim();
  const db = getDb();
  let sql = 'SELECT * FROM customers WHERE 1=1';
  const params = [];
  if (q) {
    sql += ' AND (customer_code LIKE ? OR name LIKE ? OR company LIKE ? OR mobile LIKE ? OR email LIKE ?)';
    params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
  }
  sql += ' ORDER BY created_at DESC';
  res.json({ success: true, customers: db.prepare(sql).all(...params) });
});

router.post('/employee/customers', requireAuth, requireEmployee, (req, res) => {
  try {
    const { name, company, email, mobile, phone, plan_version, address, city, state, pincode, gst_no } = req.body;
    if (!name || !mobile) return res.status(400).json({ success: false, error: 'Name and Mobile are required.' });
    const customer_code = generateCode('CUS', 'customers', 'customer_code');
    const info = getDb().prepare(`
      INSERT INTO customers (customer_code, name, company, email, mobile, phone, plan_version, address, city, state, pincode, gst_no)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(customer_code, name.trim(), company || '', email || '', mobile.trim(), phone || '', plan_version || 'ERP Standard', address || '', city || '', state || '', pincode || '', gst_no || '');
    logAudit(req.user.id, 'CREATE_CUSTOMER', `Employee ${req.user.username} created customer ${customer_code} - ${name}`, req.ip);
    res.json({ success: true, id: info.lastInsertRowid, customer_code, message: `Customer ${name} added (${customer_code}).` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.put('/employee/customers/:id', requireAuth, requireEmployee, (req, res) => {
  try {
    const { name, company, email, mobile, phone, plan_version, address, city, state, pincode, gst_no } = req.body;
    getDb().prepare(`
      UPDATE customers SET name=?, company=?, email=?, mobile=?, phone=?, plan_version=?, address=?, city=?, state=?, pincode=?, gst_no=?, updated_at=CURRENT_TIMESTAMP WHERE id=?
    `).run(name.trim(), company || '', email || '', mobile.trim(), phone || '', plan_version || 'ERP Standard', address || '', city || '', state || '', pincode || '', gst_no || '', req.params.id);
    logAudit(req.user.id, 'UPDATE_CUSTOMER', `Employee ${req.user.username} updated customer #${req.params.id}`, req.ip);
    res.json({ success: true, message: 'Customer updated.' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/employee/profile', requireAuth, requireEmployee, (req, res) => {
  const emp = getOrCreateEmployee(getDb(), req.user);
  res.json({ success: true, employee: emp });
});

router.put('/employee/profile', requireAuth, requireEmployee, (req, res) => {
  try {
    const db = getDb();
    const emp = getOrCreateEmployee(db, req.user);
    const { name, phone, address, designation } = req.body;
    db.prepare('UPDATE employees SET name=?, phone=?, address=?, designation=?, updated_at=CURRENT_TIMESTAMP WHERE id=?')
      .run(name || emp.name, phone || '', address || '', designation || emp.designation, emp.id);
    logAudit(req.user.id, 'UPDATE_PROFILE', `Updated profile for ${emp.emp_code}`, req.ip);
    res.json({ success: true, message: 'Profile updated.' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════
//  REPORTS (ADMIN & EMPLOYEE)
// ═══════════════════════════════════════════════════
router.get('/reports/:type', requireAuth, (req, res) => {
  try {
    const db = getDb();
    const type = req.params.type;
    const isAdm = req.user.role === 'admin';
    const emp = isAdm ? null : getOrCreateEmployee(db, req.user);
    const empFilter = isAdm ? '' : ' AND cr.employee_id = ?';
    const empParam = isAdm ? [] : [emp.id];

    const baseSelect = `
      SELECT cr.*, c.name as customer_name, c.mobile as customer_mobile, c.company,
             e.name as employee_name, im.category, im.sub_category
      FROM call_records cr
      LEFT JOIN customers c ON cr.customer_id = c.id
      LEFT JOIN employees e ON cr.employee_id = e.id
      LEFT JOIN issues_master im ON cr.issue_id = im.id
    `;

    if (type === 'daily') {
      const date = req.query.date || new Date().toISOString().slice(0, 10);
      const rows = db.prepare(`${baseSelect} WHERE cr.call_date = ? ${empFilter} ORDER BY cr.call_time DESC`).all(date, ...empParam);
      return res.json({ success: true, rows });
    }
    if (type === 'issued') {
      const rows = db.prepare(`${baseSelect} WHERE 1=1 ${empFilter} ORDER BY cr.created_at DESC`).all(...empParam);
      return res.json({ success: true, rows });
    }
    if (type === 'resolved') {
      const rows = db.prepare(`${baseSelect} WHERE cr.status = 'resolved' ${empFilter} ORDER BY cr.resolved_at DESC`).all(...empParam);
      return res.json({ success: true, rows });
    }
    if (type === 'pending') {
      const rows = db.prepare(`${baseSelect} WHERE cr.status IN ('open','assigned','in_progress') ${empFilter} ORDER BY cr.created_at DESC`).all(...empParam);
      return res.json({ success: true, rows });
    }
    if (type === 'escalated') {
      const rows = db.prepare(`${baseSelect} WHERE cr.status = 'escalated' ${empFilter} ORDER BY cr.updated_at DESC`).all(...empParam);
      return res.json({ success: true, rows });
    }
    if (type === 'employee-wise') {
      if (!isAdm) return res.status(403).json({ success: false, error: 'Admin only.' });
      const rows = db.prepare(`
        SELECT e.emp_code, e.name, e.designation,
               COUNT(cr.id) as total_calls,
               SUM(CASE WHEN cr.status = 'resolved' THEN 1 ELSE 0 END) as resolved_calls,
               SUM(CASE WHEN cr.status IN ('open','assigned','in_progress') THEN 1 ELSE 0 END) as pending_calls,
               SUM(CASE WHEN cr.status = 'escalated' THEN 1 ELSE 0 END) as escalated_calls
        FROM employees e LEFT JOIN call_records cr ON e.id = cr.employee_id
        GROUP BY e.id ORDER BY total_calls DESC
      `).all();
      return res.json({ success: true, rows });
    }
    if (type === 'audit-log') {
      if (!isAdm) return res.status(403).json({ success: false, error: 'Admin only.' });
      const rows = db.prepare(`
        SELECT al.*, u.username FROM activity_log al LEFT JOIN users u ON al.user_id = u.id ORDER BY al.created_at DESC LIMIT 200
      `).all();
      return res.json({ success: true, rows });
    }
    res.status(404).json({ success: false, error: 'Unknown report type.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
