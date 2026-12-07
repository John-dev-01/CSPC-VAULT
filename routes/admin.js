const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const { passwordPolicyError } = require('../middleware/password-policy');
const { notify } = require('../middleware/notifications');
const { availableCopies } = require('../middleware/availability');
const csrfProtection = require('../middleware/csrf');
const db = require('../middleware/db');
const { esc, badge, stats } = require('../middleware/views');
const filterDropdown = require('../middleware/filter-dropdown');
const equipmentImage = require('../middleware/equipment-images');
const { requirePermission, isSystemAdmin, requireSystemAdmin } = require('../middleware/auth');
const router = express.Router();
const departmentAdminOnly = (req, res, next) => isSystemAdmin(req.session.user) ? res.redirect('/admin/department-admins') : next();
router.use('/admin/requests', departmentAdminOnly, requirePermission('requests:review'));
router.use('/admin/equipment', departmentAdminOnly, requirePermission('equipment:manage'));
router.use('/admin/categories', departmentAdminOnly, requirePermission('equipment:manage'));
router.use('/admin/department-admins', requireSystemAdmin);
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const flash = (req, type, msg) => (req.session.flash = { type, msg });
const departments = () => require('../middleware/departments');
const DEPARTMENT_ADMIN_DEFAULT_PASSWORDS = Object.freeze({
  'cea.admin@my.cspc.edu.ph': 'cea123123',
  'ccs.admin@my.cspc.edu.ph': 'ccs123123',
  'chs.admin@my.cspc.edu.ph': 'chs123123',
  'cas.admin@my.cspc.edu.ph': 'cas123123',
  'thbm.admin@my.cspc.edu.ph': 'thbm123123',
  'ctde.admin@my.cspc.edu.ph': 'ctde123123',
  'buhi.admin@my.cspc.edu.ph': 'buhi123123',
  'gs.admin@my.cspc.edu.ph': 'gs123123',
});
const defaultDepartmentAdminPassword = email => DEPARTMENT_ADMIN_DEFAULT_PASSWORDS[String(email || '').trim().toLowerCase()] || '';
function invalidateUserSessions(userId) {
  const remove = db.prepare('DELETE FROM app_sessions WHERE sid = ?');
  for (const row of db.prepare('SELECT sid,data FROM app_sessions').all()) {
    try { if (JSON.parse(row.data)?.user?.id === userId) remove.run(row.sid); } catch {}
  }
}
const uploadDir = path.join(__dirname, '..', 'public', 'uploads', 'equipment');
fs.mkdirSync(uploadDir, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({ destination: uploadDir, filename: (req, file, cb) => {
    const ext = ({'image/jpeg':'.jpg','image/png':'.png','image/gif':'.gif','image/webp':'.webp'})[file.mimetype] || '.bin';
    cb(null, `${Date.now()}-${Math.random().toString(36).slice(2, 9)}${ext}`);
  }}),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => ['image/jpeg','image/png','image/gif','image/webp'].includes(file.mimetype) ? cb(null,true) : cb(new Error('Only JPEG, PNG, GIF, or WebP images are allowed.')),
});

function imageContentMatches(file) {
  if (!file || !file.path) return true;
  let fd;
  const header=Buffer.alloc(16);
  try { fd=fs.openSync(file.path,'r'); fs.readSync(fd,header,0,header.length,0); }
  catch { return false; }
  finally { if(fd!==undefined)fs.closeSync(fd); }
  if (file.mimetype === 'image/jpeg') return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  if (file.mimetype === 'image/png') return header.subarray(0,8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]));
  if (file.mimetype === 'image/gif') return ['GIF87a','GIF89a'].includes(header.subarray(0,6).toString('ascii'));
  if (file.mimetype === 'image/webp') return header.subarray(0,4).toString('ascii') === 'RIFF' && header.subarray(8,12).toString('ascii') === 'WEBP';
  return false;
}
function removeUploaded(files) {
  for (const file of files || []) if (file?.path) { try { fs.unlinkSync(file.path); } catch {} }
}
function removeEquipmentImage(imageUrl) {
  if (typeof imageUrl !== 'string' || !imageUrl.startsWith('/uploads/equipment/')) return;
  const root = path.resolve(uploadDir);
  const filePath = path.resolve(root, path.basename(imageUrl));
  if (path.dirname(filePath) !== root) return;
  try { fs.unlinkSync(filePath); } catch {}
}

const imageUpload = (req, res, next) => upload.single('image')(req, res, err => {
  if (err) { flash(req, 'error', err.code === 'LIMIT_FILE_SIZE' ? 'Image must be 5 MB or smaller.' : 'Upload a valid image file.'); return res.redirect('/admin/equipment'); }
  if (!csrfProtection.validCsrfToken(req)) { removeUploaded(req.file?[req.file]:[]); return res.status(403).send(req.app.locals.page(req,'Request blocked','<h1>Security check failed</h1><p>Refresh the page and try again.</p>')); }
  if (req.file && !imageContentMatches(req.file)) { removeUploaded([req.file]); flash(req,'error','The uploaded file is not a valid JPEG, PNG, GIF, or WebP image.'); return res.redirect('/admin/equipment'); }
  next();
});
const bulkImageUpload = (req, res, next) => upload.any()(req, res, err => {
  if (err) { flash(req, 'error', err.code === 'LIMIT_FILE_SIZE' ? 'Image must be 5 MB or smaller.' : 'Upload valid image files.'); return res.redirect('/admin/equipment'); }
  const files=req.files||[];
  if(!csrfProtection.validCsrfToken(req)){removeUploaded(files);return res.status(403).send(req.app.locals.page(req,'Request blocked','<h1>Security check failed</h1><p>Refresh the page and try again.</p>'));}
  if(files.some(file=>!imageContentMatches(file))){removeUploaded(files);flash(req,'error','One or more files are not valid JPEG, PNG, GIF, or WebP images.');return res.redirect('/admin/equipment');}
  next();
});

router.get('/admin/department-admins', (req, res) => {
  const rows = db.prepare("SELECT id,department,email FROM users WHERE role='admin' AND admin_scope='department' ORDER BY department COLLATE NOCASE").all();
  const borrowerCounts = db.prepare(`SELECT d.department, COUNT(DISTINCT u.id) AS borrower_count
    FROM (
      SELECT name AS department FROM departments
      UNION SELECT DISTINCT department FROM users
        WHERE department IS NOT NULL AND trim(department) <> ''
          AND (role='borrower' OR (role='admin' AND admin_scope='department'))
    ) d
    LEFT JOIN users u ON u.department=d.department COLLATE NOCASE AND u.role='borrower'
      AND EXISTS (SELECT 1 FROM borrow_requests r WHERE r.user_id=u.id AND r.status IN ('approved','returned'))
    GROUP BY d.department ORDER BY d.department COLLATE NOCASE`).all();
  const borrowerStats = `<section class="department-borrower-stats" aria-labelledby="department-borrower-stats-title">
      <h2 id="department-borrower-stats-title">Borrowers by department</h2>
      <div class="department-borrower-grid">${borrowerCounts.map(row => `<article class="department-borrower-card"><span>${esc(row.department)}</span><strong>${row.borrower_count}</strong></article>`).join('')}</div>
    </section>`;
  const createDialog = `<dialog class="department-admin-dialog" data-department-admin-dialog aria-labelledby="department-admin-dialog-title">
    <form class="password-dialog-content" method="post" action="/admin/department-admins">
      <div class="password-dialog-heading"><div><span class="catalog-kicker">DEPARTMENT ACCESS</span><h2 id="department-admin-dialog-title">Create department account</h2></div><button class="password-dialog-close" type="button" data-close-department-admin-dialog aria-label="Close">×</button></div>
      <label>Full name<input name="name" required maxlength="120" autocomplete="name"></label>
      <label>CSPC email<input type="email" name="email" required placeholder="name@my.cspc.edu.ph" autocomplete="email"></label>
      <label>College name<input name="department" required maxlength="120" placeholder="Engineering and Architecture" autocomplete="organization"></label>
      <p class="field-note">The system saves this as “College of …”. Department admins can manage only their assigned college’s equipment, requests, and borrower chats.</p>
      <label>Password<input type="password" name="password" minlength="12" maxlength="72" required autocomplete="new-password"></label>
      <label>Repeat password<input type="password" name="password_confirm" minlength="12" maxlength="72" required autocomplete="new-password"></label>
      <p class="field-note">Use 12+ characters with uppercase, lowercase, a number, and a symbol.</p>
      <div class="password-dialog-actions"><button class="password-dialog-cancel" type="button" data-close-department-admin-dialog>Cancel</button><button class="department-admin-create-submit" type="submit">Create account</button></div>
    </form>
  </dialog>`;
  const body = `<div class="admin-stock-heading"><div><span class="catalog-kicker">DEPARTMENT ACCESS</span><h1>Department accounts</h1></div><span class="catalog-count">${rows.length} accounts</span></div>
    <p class="muted">Create department logins using any college name. Department admins can manage only their assigned college’s equipment, requests, and borrower chats.</p>
    ${borrowerStats}
    <section class="card department-admin-create-card"><div><h2>Create department admin account</h2><p class="field-note">Open the form in a popup to create a new department account.</p></div><button type="button" data-open-department-admin-dialog>Create department account</button></section>
    <h2>Account status</h2><table><thead><tr><th>College</th><th>Admin email</th><th>Status</th><th>Security</th></tr></thead><tbody>${rows.length ? rows.map(row => `<tr><td>${esc(row.department)}</td><td>${esc(row.email)}</td><td>Account created</td><td><form class="department-password-reset-request" method="post" action="/admin/department-admins/${row.id}/reset-password"><button class="department-password-reset-button" type="submit">Reset password</button></form></td></tr>`).join('') : '<tr><td colspan="4" class="muted">No department accounts have been created yet.</td></tr>'}</tbody></table>${createDialog}`;
  res.send(req.app.locals.page(req, 'Department accounts', body));
});

router.post('/admin/department-admins', (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const passwordConfirm = String(req.body.password_confirm || '');
  const rawCollege = String(req.body.department || '').trim().replace(/\s+/g, ' ');
  const department = rawCollege.replace(/^college\s+of\s+/i, '').trim()
    ? `College of ${rawCollege.replace(/^college\s+of\s+/i, '').trim()}` : '';
  if (name.length < 2 || name.length > 120) flash(req, 'error', 'Enter a valid full name.');
  else if (!/^[^\s@]+@my\.cspc\.edu\.ph$/.test(email)) flash(req, 'error', 'Use a @my.cspc.edu.ph email address.');
  else if (passwordPolicyError(password)) flash(req, 'error', passwordPolicyError(password));
  else if (password !== passwordConfirm) flash(req, 'error', 'Passwords do not match.');
  else if (rawCollege.length < 2 || rawCollege.length > 120 || !department) flash(req, 'error', 'Enter a valid college name.');
  else if (db.prepare("SELECT 1 FROM users WHERE email = ?").get(email)) flash(req, 'error', 'That email address is already registered.');
  else if (db.prepare("SELECT 1 FROM users WHERE role='admin' AND admin_scope='department' AND department=?").get(department)) flash(req, 'error', 'That department already has an admin account.');
  else {
    db.prepare('INSERT INTO users (name,email,password_hash,role,department,admin_scope,email_verified,must_change_password) VALUES (?,?,?,?,?,?,1,0)')
      .run(name, email, bcrypt.hashSync(password, 12), 'admin', department, 'department');
    flash(req, 'ok', `Admin account created for ${department}.`);
  }
  res.redirect('/admin/department-admins');
});

router.post('/admin/department-admins/:userId/reset-password', (req, res) => {
  const targetId = Number(req.params.userId);
  if (!Number.isSafeInteger(targetId) || targetId < 1) {
    flash(req, 'error', 'Select a valid department admin account.');
    return res.redirect('/admin/department-admins');
  }
  const target = db.prepare("SELECT id,name,email,department FROM users WHERE id=? AND role='admin' AND admin_scope='department'").get(targetId);
  if (!target) {
    flash(req, 'error', 'Department admin account not found.');
    return res.redirect('/admin/department-admins');
  }
  const temporaryPassword = defaultDepartmentAdminPassword(target.email);
  if (!temporaryPassword) {
    flash(req, 'error', `No default temporary password is configured for ${target.email}.`);
    return res.redirect('/admin/department-admins');
  }
  db.transaction(() => {
    const update = db.prepare("UPDATE users SET password_hash=?,must_change_password=1 WHERE id=? AND role='admin' AND admin_scope='department'")
      .run(bcrypt.hashSync(temporaryPassword, 12), target.id);
    if (update.changes !== 1) throw new Error('Department admin account could not be reset.');
    db.prepare('DELETE FROM admin_password_reset_tokens WHERE target_user_id=?').run(target.id);
  })();
  invalidateUserSessions(target.id);
  flash(req, 'ok', `Password reset for ${target.name} (${target.email}). Temporary password: ${temporaryPassword}. They must change it at their next sign-in.`);
  res.redirect('/admin/department-admins');
});

function requestScope(req) {
  if (!isSystemAdmin(req.session.user)) return { sql: ' WHERE e.department = ?', params: [req.session.user.department], selected: req.session.user.department };
  const requested = typeof req.query.department === 'string' ? req.query.department : '';
  const selected = departments().includes(requested) ? requested : '';
  return selected ? { sql: ' WHERE e.department = ?', params: [selected], selected } : { sql: '', params: [], selected: '' };
}

router.get('/admin/requests', (req, res) => {
  const scope = requestScope(req);
  const search = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
  const statuses = ['pending', 'approved', 'rejected', 'returned', 'cancelled'];
  const status = typeof req.query.status === 'string' && statuses.includes(req.query.status) ? req.query.status : '';
  const conditions = [];
  const params = [...scope.params];
  if (search) {
    conditions.push('(u.name LIKE ? OR u.email LIKE ? OR e.name LIKE ? OR r.purpose LIKE ?)');
    const term = `%${search}%`;
    params.push(term, term, term, term);
  }
  if (status) { conditions.push('r.status = ?'); params.push(status); }
  const where = scope.sql
    ? `${scope.sql}${conditions.length ? ` AND ${conditions.join(' AND ')}` : ''}`
    : conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  const rows = db.prepare(`SELECT r.*,e.name AS item,e.department,e.condition,u.name AS borrower
    FROM borrow_requests r JOIN equipment e ON e.id=r.equipment_id JOIN users u ON u.id=r.user_id${where}
    ORDER BY CASE r.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END,r.id DESC`).all(...params);
  const act = (id, action, label) => `<form method="post" action="/admin/requests/${id}/${action}"><button class="link">${label}</button></form>`;
  const reject = id => `<button class="link request-reject-trigger" type="button" data-reject-open data-request-id="${id}">Reject</button>`;
  const rejectionDialog = `<dialog class="rejection-reason-dialog" data-rejection-dialog aria-labelledby="rejection-dialog-title">
    <form class="password-dialog-content" method="post" action="/admin/requests/0/reject" data-rejection-form>
      <div class="password-dialog-heading"><div><span class="catalog-kicker">REQUEST ACTION</span><h2 id="rejection-dialog-title">Reject request</h2></div><button class="password-dialog-close" type="button" data-rejection-dialog-close aria-label="Close">×</button></div>
      <p class="field-note">The borrower will see this explanation.</p>
      <label for="rejection-dialog-reason">Reason for rejection<textarea id="rejection-dialog-reason" name="reason" maxlength="300" placeholder="Explain why this request cannot be approved" required></textarea></label>
      <div class="password-dialog-actions"><button class="password-dialog-cancel" type="button" data-rejection-dialog-close>Cancel</button><button type="submit">Reject request</button></div>
    </form>
  </dialog>`;
  const count = predicate => rows.filter(predicate).length;
  const requestSearchForm = `<form class="admin-stock-search request-queue-search" method="get" action="/admin/requests" role="search"><label class="sr-only" for="admin-request-search">Search requests</label><input id="admin-request-search" data-equipment-search name="q" type="search" placeholder="Search requests…" value="${esc(search)}"><kbd aria-hidden="true">/</kbd>${status ? `<input type="hidden" name="status" value="${esc(status)}">` : ''}${scope.selected ? `<input type="hidden" name="department" value="${esc(scope.selected)}">` : ''}</form>`;
  const requestFilters = `<section class="sidebar-controls" aria-labelledby="request-filter-heading">
    <div class="sidebar-controls-heading"><h2 id="request-filter-heading">Filters</h2></div>
    <form class="sidebar-filter-form" method="get" action="/admin/requests">
      ${search ? `<input type="hidden" name="q" value="${esc(search)}">` : ''}
      ${filterDropdown('status','Status',status,[{value:'',label:'All statuses'},...statuses.map(name=>({value:name,label:name.charAt(0).toUpperCase()+name.slice(1)}))])}
      ${isSystemAdmin(req.session.user) ? filterDropdown('department','Department',scope.selected,[{value:'',label:'All departments'},...departments().map(name=>({value:name,label:name}))]) : ''}
      <button>Apply filters</button><a class="sidebar-filter-clear" href="/admin/requests">Clear</a>
    </form>
  </section>`;
  const emptyMessage = search || status || scope.selected ? 'No requests match these filters.' : 'No requests yet.';
  const body = `<div class="admin-stock-heading"><div><span class="catalog-kicker">${scope.selected ? esc(scope.selected) : 'ALL DEPARTMENTS'}</span><h1>Request queue</h1></div><div class="request-queue-heading-meta"><span class="catalog-count">${rows.length} requests</span>${requestSearchForm}</div></div>
    ${stats([['Matching requests',rows.length,true],['Pending',count(r=>r.status==='pending')],['On loan',count(r=>r.status==='approved')],['Overdue',count(r=>r.status==='approved'&&r.due_date<today())]])}
    ${rows.length ? `<div class="request-table-wrap"><table class="request-table"><thead><tr><th>Borrower</th><th>Department</th><th>Item</th><th>Qty</th><th>Dates</th><th>Purpose</th><th>Status</th><th>Actions</th></tr></thead><tbody>${rows.map(r=>`<tr><td>${esc(r.borrower)}</td><td>${esc(r.department)}</td><td>${esc(r.item)}${r.condition==='Needs repair'?' · Needs repair':''}</td><td>${r.quantity}</td><td>${esc(r.borrow_date)} → ${esc(r.due_date)}</td><td>${esc(r.purpose)}</td><td>${badge(r.status)}${r.status==='approved'&&r.due_date<today()?' <span class="badge rejected">overdue</span>':''}${r.status==='rejected'&&r.rejection_reason?`<small class="rejection-reason">${esc(r.rejection_reason)}</small>`:''}</td><td class="acts">${r.status==='pending'?act(r.id,'approve','Approve')+reject(r.id):''}${r.status==='approved'?act(r.id,'return','Mark returned'):''}</td></tr>`).join('')}</tbody></table></div>`:`<p class="muted">${emptyMessage}</p>`}`;
  const dialog = rows.some(r => r.status === 'pending') ? rejectionDialog : '';
  res.send(req.app.locals.page(req, 'Request queue', `${body}${dialog}`, { sidebarControls: requestFilters }));
});

const findRequest = (id, req) => isSystemAdmin(req.session.user)
  ? db.prepare('SELECT r.*,e.department,e.name AS item,u.name AS borrower FROM borrow_requests r JOIN equipment e ON e.id=r.equipment_id JOIN users u ON u.id=r.user_id WHERE r.id=?').get(id)
  : db.prepare('SELECT r.*,e.department,e.name AS item,u.name AS borrower FROM borrow_requests r JOIN equipment e ON e.id=r.equipment_id JOIN users u ON u.id=r.user_id WHERE r.id=? AND e.department=?').get(id, req.session.user.department);
const approve = db.transaction((id, user) => {
  const request = isSystemAdmin(user)
    ? db.prepare("SELECT r.*,e.name AS item,e.condition,e.quantity AS stock,e.archived_at,e.department FROM borrow_requests r JOIN equipment e ON e.id=r.equipment_id WHERE r.id=? AND r.status='pending'").get(id)
    : db.prepare("SELECT r.*,e.name AS item,e.condition,e.quantity AS stock,e.archived_at,e.department FROM borrow_requests r JOIN equipment e ON e.id=r.equipment_id WHERE r.id=? AND r.status='pending' AND e.department=?").get(id,user.department);
  if (!request) return 'This request is no longer pending or is outside your department.';
  if (request.archived_at) return 'Cannot approve: this item has been archived.';
  if (request.condition === 'Needs repair') return 'Cannot approve: this item needs repair.';
  if (request.due_date < today()) return 'Cannot approve: this request’s return date has passed.';
  const remaining = availableCopies({id:request.equipment_id,quantity:request.stock},request.borrow_date,request.due_date,request.id);
  if (remaining < request.quantity) return `Cannot approve: only ${remaining} copies are available for those dates.`;
  db.prepare("UPDATE borrow_requests SET status='approved' WHERE id=? AND status='pending'").run(id);
  notify(request.user_id,'request-approved',`${request.quantity} × ${request.item} approved for ${request.borrow_date} to ${request.due_date}.`,id);
});
const giveBack = db.transaction((id, user) => {
  const request = isSystemAdmin(user)
    ? db.prepare("SELECT r.*,e.name AS item FROM borrow_requests r JOIN equipment e ON e.id=r.equipment_id WHERE r.id=? AND r.status='approved'").get(id)
    : db.prepare("SELECT r.*,e.name AS item FROM borrow_requests r JOIN equipment e ON e.id=r.equipment_id WHERE r.id=? AND r.status='approved' AND e.department=?").get(id,user.department);
  if (!request) return 'This request is not currently on loan or is outside your department.';
  db.prepare("UPDATE borrow_requests SET status='returned' WHERE id=? AND status='approved'").run(id);
  notify(request.user_id,'item-returned',`${request.quantity} × ${request.item} was marked returned.`,id);
});
router.post('/admin/requests/:id/approve', (req,res) => {
  const error=approve(req.params.id,req.session.user);
  req.session.flash={type:error?'error':'ok',msg:error||'Request approved. Availability recalculated for the requested dates.'};
  res.redirect('/admin/requests');
});
router.post('/admin/requests/:id/reject', (req,res) => {
  const reason=typeof req.body.reason==='string'?req.body.reason.trim():'';
  const request=findRequest(req.params.id,req);
  if(!reason||reason.length>300){flash(req,'error','Enter a rejection reason of 1 to 300 characters.');return res.redirect('/admin/requests');}
  const changed=request?db.prepare("UPDATE borrow_requests SET status='rejected',rejection_reason=? WHERE id=? AND status='pending'").run(reason,req.params.id):{changes:0};
  if(changed.changes){notify(request.user_id,'request-rejected',`Your request for ${request.item} was rejected: ${reason}`,request.id);flash(req,'ok','Request rejected and borrower notified.');}
  else flash(req,'error','This request is no longer pending or is outside your department.');
  res.redirect('/admin/requests');
});
router.post('/admin/requests/:id/return',(req,res)=>{const error=giveBack(req.params.id,req.session.user);flash(req,error?'error':'ok',error||'Item marked returned. Availability recalculated.');res.redirect('/admin/requests');});

const equipmentDropdown = (name, label, selected, choices, id, required = false) => {
  const current = choices.find(choice => choice.value === selected) || choices[0] || { value: '', label: `Select ${label.toLowerCase()}` };
  const value = current.value;
  return `<div class="department-select equipment-custom-select${value ? ' has-value' : ''}" data-department-select${required ? ' data-required-selection' : ''}>
    <input type="hidden" name="${esc(name)}" value="${esc(value)}" data-department-value>
    <button class="department-select-trigger" type="button" data-department-trigger role="combobox" aria-label="${esc(label)}" aria-haspopup="listbox" aria-expanded="false" aria-controls="${esc(id)}"${required ? ' aria-required="true"' : ''}><span data-department-label>${esc(current.label)}</span><span class="department-select-chevron" aria-hidden="true"></span></button>
    <div class="department-select-menu" id="${esc(id)}" data-department-options role="listbox" aria-label="${esc(label)} options" hidden>${choices.map(choice => `<button type="button" class="department-option" data-department-option data-value="${esc(choice.value)}" role="option" aria-selected="${choice.value === value}">${esc(choice.label)}</button>`).join('')}</div>
    ${required ? `<span class="department-error" data-department-error hidden>Please choose ${esc(label.toLowerCase())}.</span>` : ''}
  </div>`;
};
const equipmentCategories = categories => categories.map(category => ({ value: category.name, label: category.name }));
const equipmentConditions = ['Good', 'Fair', 'Needs repair'].map(value => ({ value, label: value }));
const equipForm = (e = {}, action = '/admin/equipment', label = 'Add item', categories = [], departmentList = [], className = 'inline', canChooseDepartment = false) => `<form method="post" action="${action}" enctype="multipart/form-data" class="${className}">
<input name="name" placeholder="Name" required value="${esc(e.name)}">${equipmentDropdown('category', 'Category', e.category, equipmentCategories(categories), 'add-item-category-options', true)}
${canChooseDepartment ? equipmentDropdown('department', 'Department', e.department, departmentList.map(value => ({ value, label: value })), 'add-item-department-options', true) : ''}
<input type="number" name="quantity" min="0" required value="${esc(e.quantity ?? 1)}" style="width:5rem">${equipmentDropdown('condition', 'Condition', e.condition, equipmentConditions, 'add-item-condition-options')}
<label class="image-upload-field">Image<input type="file" name="image" accept="image/jpeg,image/png,image/gif,image/webp"><small>Upload JPG, PNG, GIF, or WebP images up to 5 MB${e.image_url ? ' or keep the current image below.' : '.'}</small></label>
<input name="image_url" placeholder="Image URL (optional)" aria-label="Image URL" value="${esc(e.image_url)}"><button>${label}</button></form>`;

function adminFilters(categories, query, deptList, isSystem) {
  const q = typeof query.q === 'string' ? query.q.trim() : '';
  const category = typeof query.category === 'string' ? query.category : '';
  const condition = typeof query.condition === 'string' ? query.condition : '';
  const availability = typeof query.availability === 'string' ? query.availability : '';
  const chosenDepartment = typeof query.department === 'string' && deptList.includes(query.department) ? query.department : '';
  return `<section class="sidebar-controls" aria-labelledby="filter-heading"><div class="sidebar-controls-heading"><h2 id="filter-heading">Filters</h2></div><form class="sidebar-filter-form" method="get" action="/admin/equipment">
${isSystem ? `<label>Search<input name="q" aria-label="Search equipment" placeholder="Name or category" value="${esc(q)}"></label>` : ''}${filterDropdown('category', 'Category', category, [{ value: '', label: 'All categories' }, ...categories.map(({ name }) => ({ value: name, label: name }))])}
${isSystem ? filterDropdown('department', 'Department', chosenDepartment, [{ value: '', label: 'All departments' }, ...deptList.map(name => ({ value: name, label: name }))]) : ''}
${filterDropdown('condition', 'Condition', condition, [{ value: '', label: 'All conditions' }, ...['Good', 'Fair', 'Needs repair'].map(value => ({ value, label: value }))])}${filterDropdown('availability', 'Availability', availability, [{ value: '', label: 'All availability' }, { value: 'available', label: 'Available' }, { value: 'unavailable', label: 'Unavailable' }])}<button>Apply filters</button><a class="sidebar-filter-clear" href="/admin/equipment">Clear</a></form></section>`;
}
function equipmentScope(req, requestedDepartment = '') {
  if (!isSystemAdmin(req.session.user)) return req.session.user.department;
  return departments().includes(requestedDepartment) ? requestedDepartment : '';
}
router.get('/admin/equipment', (req, res) => {
  const deptList = departments();
  const systemAdmin = isSystemAdmin(req.session.user);
  const dept = equipmentScope(req, typeof req.query.department === 'string' ? req.query.department : '');
  const categories = db.prepare('SELECT name FROM categories ORDER BY name COLLATE NOCASE').all();
  const categoryChoices = equipmentCategories(categories);
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const category = categories.some(c => c.name === req.query.category) ? req.query.category : '';
  const condition = ['Good', 'Fair', 'Needs repair'].includes(req.query.condition) ? req.query.condition : '';
  const availability = ['available', 'unavailable'].includes(req.query.availability) ? req.query.availability : '';
  const filters = [], params = [];
  if (dept) { filters.push('department = ?'); params.push(dept); }
  if (q) { filters.push('(name LIKE ? OR category LIKE ?)'); params.push(`%${q}%`, `%${q}%`); }
  if (category) { filters.push('category = ?'); params.push(category); }
  if (condition) { filters.push('condition = ?'); params.push(condition); }
  filters.push('archived_at IS NULL');
  const rows = db.prepare(`SELECT * FROM equipment${filters.length ? ` WHERE ${filters.join(' AND ')}` : ''} ORDER BY name`).all(...params)
    .map(item => ({...item, available_now:item.condition==='Needs repair'?0:availableCopies(item,today(),today())}))
    .filter(item => availability==='available'?item.available_now>0:availability==='unavailable'?item.available_now===0:true);
  const archivedRows = dept
    ? db.prepare('SELECT * FROM equipment WHERE department=? AND archived_at IS NOT NULL ORDER BY archived_at DESC, name COLLATE NOCASE').all(dept)
    : [];
  const archiveIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16v13H4z"/><path d="M3 4h18v3H3zM9 11v5m6-5v5"/></svg>';
  const trashIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m-9 0 1 13h10l1-13M10 11v5m4-5v5"/></svg>';
  const restoreIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7v5h5"/><path d="M5.2 12A7.5 7.5 0 1 0 7 6.4L4 9"/><path d="M12 8v4l3 2"/></svg>';
  const cards = rows.map(e => `<article class="admin-equipment-card"><div class="equipment-card-image"><img src="${esc(equipmentImage(e))}" alt="${esc(e.name)}" loading="lazy"></div><div class="admin-equipment-editor"><div class="admin-item-fields">
    <label>Name<input name="item_${e.id}_name" required value="${esc(e.name)}"></label><label>Category${equipmentDropdown(`item_${e.id}_category`, 'Category', e.category, categoryChoices, `item-${e.id}-category-options`, true)}</label>
    <label>Total copies<input type="number" name="item_${e.id}_quantity" min="0" required value="${esc(e.quantity)}"><small>${e.available_now} available today</small></label><label>Condition${equipmentDropdown(`item_${e.id}_condition`, 'Condition', e.condition, equipmentConditions, `item-${e.id}-condition-options`)}</label>
    <label>Department<input value="${esc(e.department)}" disabled></label><label class="image-upload-field">Replace image<input type="file" name="item_${e.id}_image" accept="image/jpeg,image/png,image/gif,image/webp"><small>Leave empty to keep the current image.</small></label>
    <label>Image URL<input name="item_${e.id}_image_url" value="${esc(e.image_url)}"></label></div><div class="admin-items-actions admin-equipment-actions"><span class="admin-action-link" role="button" tabindex="0" data-equipment-action data-form-action="/admin/equipment/${e.id}/archive" title="Archive item">${archiveIcon}<span>Archive</span></span><span class="admin-action-link" role="button" tabindex="0" data-equipment-action data-form-action="/admin/equipment/${e.id}/permanent-delete" data-confirm-permanent-delete data-item-name="${esc(e.name)}" title="Permanently delete item">${trashIcon}<span>Permanent Delete</span></span></div></div></article>`).join('');
  const archivedCards = archivedRows.length ? archivedRows.map(e => `<article class="archived-equipment-item"><div class="archived-equipment-image"><img src="${esc(equipmentImage(e))}" alt="${esc(e.name)}" loading="lazy"></div><div class="archived-equipment-details"><div><h3>${esc(e.name)}</h3><p>${esc(e.category)} · ${esc(e.condition)} · ${e.quantity} ${e.quantity === 1 ? 'copy' : 'copies'}</p><p class="field-note">Archived ${esc(e.archived_at || 'date unavailable')}</p>${e.description ? `<p class="archived-equipment-description">${esc(e.description)}</p>` : ''}</div><div class="archived-equipment-actions"><form method="post" action="/admin/equipment/${e.id}/restore"><button type="submit" class="admin-restore-button">${restoreIcon}<span>Restore</span></button></form><form method="post" action="/admin/equipment/${e.id}/archived-permanent-delete"><span class="admin-archive-delete" role="button" tabindex="0" data-equipment-action data-form-action="/admin/equipment/${e.id}/archived-permanent-delete" data-confirm-permanent-delete data-item-name="${esc(e.name)}" title="Permanently delete item">${trashIcon}<span>Delete</span></span></form></div></div></article>`).join('') : '<p class="muted">No archived items in this department.</p>';
  const archivedDialog = dept ? `<button type="button" class="floating-archive-button" data-manage-equipment-archive data-open-archived-items aria-controls="archived-items-dialog" aria-keyshortcuts="Alt+Shift+C" title="View archived items (Alt + Shift + C)" aria-label="View archived items (Alt + Shift + C)">${archiveIcon}<strong aria-label="${archivedRows.length} archived items">${archivedRows.length > 99 ? '99+' : archivedRows.length}</strong></button><dialog class="admin-add-dialog archived-items-dialog" id="archived-items-dialog" data-archived-items-dialog data-archived-count="${archivedRows.length}" aria-labelledby="archived-items-title"><div class="admin-add-dialog-content archived-items-content"><div class="admin-add-dialog-heading archived-items-heading"><div><span class="catalog-kicker">${esc(dept)}</span><h2 id="archived-items-title">Archived items</h2><p>Archived items are hidden from active inventory and cannot be borrowed.</p></div><button type="button" class="admin-add-dialog-close archived-items-close" data-close-archived-items aria-label="Close archived items">×</button></div><div class="archived-items-list">${archivedCards}</div></div></dialog><dialog class="logout-confirmation-dialog" data-permanent-delete-confirmation aria-labelledby="permanent-delete-confirmation-title"><div class="logout-confirmation-content"><button class="logout-confirmation-close" type="button" data-cancel-permanent-delete aria-label="Close">×</button><h2 id="permanent-delete-confirmation-title">Permanently Delete Item?</h2><p data-permanent-delete-message>Are you sure you want to permanently delete this item? This action cannot be undone.</p><div class="logout-confirmation-actions"><button class="logout-confirmation-cancel" type="button" data-cancel-permanent-delete>Cancel</button><button class="logout-confirmation-confirm" type="button" data-confirm-permanent-delete>Delete Permanently</button></div></div></dialog>` : '';
  const deptLabel = dept || 'All departments';
  const searchForm = !systemAdmin ? `<form class="admin-stock-search" method="get" action="/admin/equipment" role="search"><label class="sr-only" for="admin-equipment-search">Search equipment</label><input id="admin-equipment-search" data-equipment-search name="q" type="search" placeholder="Search equipment…" value="${esc(q)}"><kbd aria-hidden="true">/</kbd>${category ? `<input type="hidden" name="category" value="${esc(category)}">` : ''}${condition ? `<input type="hidden" name="condition" value="${esc(condition)}">` : ''}${availability ? `<input type="hidden" name="availability" value="${esc(availability)}">` : ''}</form>` : '';
  const body = `<div class="admin-stock-heading"><div><span class="catalog-kicker">${esc(deptLabel)}</span><h1>Manage stock</h1></div><span class="catalog-count">${rows.length} ${rows.length === 1 ? 'item' : 'items'}</span></div>
    <div class="admin-items-toolbar"><h2>Items</h2><div class="admin-items-actions">${searchForm}<button type="button" data-open-add-item>Add Item</button>${rows.length ? '<button type="submit" form="bulk-equipment-form">Save changes</button>' : ''}</div></div>
    ${rows.length ? `<form id="bulk-equipment-form" method="post" action="/admin/equipment/bulk" enctype="multipart/form-data"><input type="hidden" name="department" value="${esc(dept)}"><section class="admin-equipment-grid" aria-label="Edit equipment">${cards}</section></form>` : '<p class="muted">No equipment matches these filters.</p>'}
    <dialog class="admin-add-dialog" data-add-item-dialog aria-labelledby="add-item-dialog-title"><div class="admin-add-dialog-content"><div class="admin-add-dialog-heading"><div><span class="catalog-kicker">${esc(deptLabel)}</span><h2 id="add-item-dialog-title">Add Item</h2></div><button type="button" class="admin-add-dialog-close" data-close-add-item aria-label="Close add item dialog" title="Close">×</button></div>${equipForm({ department: dept || deptList[0] }, '/admin/equipment', 'Add Item', categories, deptList, 'admin-item-form', systemAdmin)}</div></dialog>${archivedDialog}`;
  res.send(req.app.locals.page(req, 'Manage stock', body, { sidebarControls: adminFilters(categories, req.query, deptList, systemAdmin) }));
});

function validImageUrl(imageUrl) { return !imageUrl || (imageUrl.length <= 2048 && ((imageUrl.startsWith('/') && !imageUrl.startsWith('//')) || /^https?:\/\//i.test(imageUrl))); }
function clean(body, file, department, existingImage = '') {
  const quantity = Number(body.quantity);
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const category = typeof body.category === 'string' ? body.category.trim() : '';
  const condition = typeof body.condition === 'string' ? body.condition : '';
  const imageUrl = file ? `/uploads/equipment/${file.filename}` : (typeof body.image_url === 'string' ? body.image_url.trim() : existingImage);
  if (!name || name.length > 120 || !category || category.length > 80 || !db.prepare('SELECT 1 FROM categories WHERE name = ?').get(category) ||
      !Number.isInteger(quantity) || quantity < 0 || !['Good','Fair','Needs repair'].includes(condition) || !departments().includes(department) || !validImageUrl(imageUrl)) return null;
  return [name, category, quantity, condition, imageUrl];
}
const BAD = 'Enter a name (max 120), category, whole-number quantity, valid condition, department, and local path or HTTP(S) image URL.';
router.post('/admin/categories', (req, res) => {
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  if (!name || name.length > 80) flash(req, 'error', 'Enter a category name of 1 to 80 characters.');
  else { const result = db.prepare('INSERT OR IGNORE INTO categories (name) VALUES (?)').run(name); flash(req, result.changes ? 'ok' : 'error', result.changes ? 'Category added.' : 'That category already exists.'); }
  res.redirect('/admin/equipment');
});
router.post('/admin/equipment', imageUpload, (req, res) => {
  const systemAdmin = isSystemAdmin(req.session.user);
  const department = systemAdmin ? String(req.body.department || '').trim() : req.session.user.department;
  const values = clean(req.body, req.file, department);
  if (!values) flash(req, 'error', BAD);
  else { db.prepare('INSERT INTO equipment (name,category,quantity,condition,image_url,department) VALUES (?,?,?,?,?,?)').run(...values, department); flash(req, 'ok', `Item added to ${department}.`); }
  res.redirect('/admin/equipment');
});
router.post('/admin/equipment/bulk', bulkImageUpload, (req, res) => {
  const systemAdmin = isSystemAdmin(req.session.user);
  const selectedDepartment = systemAdmin ? equipmentScope(req, String(req.body.department || '')) : req.session.user.department;
  const rows = selectedDepartment
    ? db.prepare('SELECT * FROM equipment WHERE department = ? AND archived_at IS NULL ORDER BY name').all(selectedDepartment)
    : db.prepare('SELECT * FROM equipment WHERE archived_at IS NULL ORDER BY name').all();
  const files = new Map((req.files || []).map(file => [file.fieldname, file]));
  try {
    db.transaction(() => {
      for (const row of rows) {
        const prefix = `item_${row.id}_`;
        const fields = { name: req.body[`${prefix}name`], category: req.body[`${prefix}category`], quantity: req.body[`${prefix}quantity`], condition: req.body[`${prefix}condition`], image_url: req.body[`${prefix}image_url`] };
        const values = clean(fields, files.get(`${prefix}image`), row.department, row.image_url);
        if (!values) throw new Error(`Invalid fields for ${row.name}.`);
        db.prepare('UPDATE equipment SET name=?,category=?,quantity=?,condition=?,image_url=? WHERE id=? AND department=?').run(...values, row.id, row.department);
      }
    })();
    flash(req, 'ok', 'Equipment changes saved.');
  } catch (error) { removeUploaded(req.files||[]); flash(req, 'error', error.message || BAD); }
  res.redirect('/admin/equipment');
});
router.post('/admin/equipment/:id/archive', bulkImageUpload, (req,res)=>{
  removeUploaded(req.files||[]);
  const result=isSystemAdmin(req.session.user)
    ?db.prepare('UPDATE equipment SET archived_at=CURRENT_TIMESTAMP WHERE id=? AND archived_at IS NULL').run(req.params.id)
    :db.prepare('UPDATE equipment SET archived_at=CURRENT_TIMESTAMP WHERE id=? AND department=? AND archived_at IS NULL').run(req.params.id,req.session.user.department);
  if(result.changes)flash(req,'ok','Item archived. Existing borrowing history is preserved.');
  else flash(req,'error','Active item not found in your department.');
  res.redirect('/admin/equipment');
});
router.post('/admin/equipment/:id/delete', (req, res) => res.redirect(`/admin/equipment/${encodeURIComponent(req.params.id)}/archive`));
router.post('/admin/equipment/:id/restore', (req, res) => {
  const result = db.prepare('UPDATE equipment SET archived_at=NULL WHERE id=? AND department=? AND archived_at IS NOT NULL')
    .run(req.params.id, req.session.user.department);
  if (result.changes) flash(req, 'ok', 'Item restored to active inventory and is available according to its normal stock rules.');
  else flash(req, 'error', 'Archived item not found in your department.');
  res.redirect('/admin/equipment');
});
router.post('/admin/equipment/:id/permanent-delete', bulkImageUpload, (req, res) => {
  removeUploaded(req.files || []);
  const item = db.prepare('SELECT id,name FROM equipment WHERE id=? AND department=? AND archived_at IS NULL')
    .get(req.params.id, req.session.user.department);
  if (!item) {
    flash(req, 'error', 'Active item not found in your department.');
    return res.redirect('/admin/equipment');
  }
  const borrowingHistory = db.prepare('SELECT COUNT(*) AS count FROM borrow_requests WHERE equipment_id=?').get(item.id).count;
  const chatReferences = db.prepare('SELECT COUNT(*) AS count FROM chat_message_equipment WHERE equipment_id=?').get(item.id).count;
  if (borrowingHistory || chatReferences) {
    flash(req, 'error', `“${item.name}” cannot be permanently deleted because it has ${borrowingHistory ? 'borrowing history' : 'linked chat history'}. Archive it instead to preserve those records.`);
    return res.redirect('/admin/equipment');
  }
  try {
    const result = db.prepare('DELETE FROM equipment WHERE id=? AND department=? AND archived_at IS NULL').run(item.id, req.session.user.department);
    flash(req, 'ok', result.changes === 1 ? `“${item.name}” was permanently deleted. This action cannot be undone.` : 'The item could not be permanently deleted.');
  } catch (error) {
    flash(req, 'error', error.code === 'SQLITE_CONSTRAINT_FOREIGNKEY' ? 'This item still has linked records and cannot be permanently deleted. Archive it instead.' : 'The item could not be permanently deleted.');
  }
  res.redirect('/admin/equipment');
});
router.post('/admin/equipment/:id/archived-permanent-delete', (req, res) => {
  const item = db.prepare('SELECT id,name,image_url FROM equipment WHERE id=? AND department=? AND archived_at IS NOT NULL')
    .get(req.params.id, req.session.user.department);
  if (!item) {
    flash(req, 'error', 'Archived item not found in your department.');
    return res.redirect('/admin/equipment');
  }
  const borrowingHistory = db.prepare('SELECT COUNT(*) AS count FROM borrow_requests WHERE equipment_id=?').get(item.id).count;
  const chatReferences = db.prepare('SELECT COUNT(*) AS count FROM chat_message_equipment WHERE equipment_id=?').get(item.id).count;
  if (borrowingHistory || chatReferences) {
    flash(req, 'error', `“${item.name}” cannot be permanently deleted because it has ${borrowingHistory ? 'borrowing history' : 'linked chat history'}.`);
    return res.redirect('/admin/equipment');
  }
  try {
    const result = db.prepare('DELETE FROM equipment WHERE id=? AND department=? AND archived_at IS NOT NULL').run(item.id, req.session.user.department);
    if (result.changes === 1) {
      removeEquipmentImage(item.image_url);
      flash(req, 'ok', `“${item.name}” was permanently deleted. This action cannot be undone.`);
    } else flash(req, 'error', 'The archived item could not be permanently deleted.');
  } catch (error) {
    flash(req, 'error', error.code === 'SQLITE_CONSTRAINT_FOREIGNKEY' ? 'This item still has linked records and cannot be permanently deleted.' : 'The archived item could not be permanently deleted.');
  }
  res.redirect('/admin/equipment');
});
module.exports = router;
