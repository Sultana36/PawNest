require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const crypto = require('crypto');
const helmet = require('helmet');
const { v2: cloudinary } = require('cloudinary');
const { rateLimit } = require('express-rate-limit');
const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { MongoClient, ServerApiVersion, ObjectId } = require('mongodb');

const app = express();
const PORT = process.env.PORT || 5000;
// CLIENT_URL can hold one website address, or several separated by commas
const ALLOWED_ORIGINS = (process.env.CLIENT_URL || 'http://localhost:5173')
  .split(',').map((x) => x.trim().replace(/\/+$/, '')).filter(Boolean);
const CLIENT_URL = ALLOWED_ORIGINS[0]; // payment pages send people back here
const BACKEND_URL = (process.env.BACKEND_URL || 'http://localhost:5000').replace(/\/+$/, '');
const SSL_SESSION_URL = 'https://sandbox.sslcommerz.com/gwprocess/v4/api.php';
const SSL_VALIDATE_URL = 'https://sandbox.sslcommerz.com/validator/api/validationserverAPI.php';

// Stop at startup with a clear message if a setting is missing
const missing = [
  'MONGODB_URI', 'FIREBASE_PROJECT_ID', 'CLOUDINARY_CLOUD_NAME',
  'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET', 'SSL_STORE_ID', 'SSL_STORE_PASS',
].filter((key) => !process.env[key]);
if (missing.length) {
  console.error(`Missing environment variables: ${missing.join(', ')}`);
  process.exit(1);
}

// Only the project ID is needed to verify Firebase login tokens (no service account file)
initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID });

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
  secure: true,
});

const client = new MongoClient(process.env.MONGODB_URI, {
  serverApi: { version: ServerApiVersion.v1, strict: true, deprecationErrors: true },
});

const db = client.db(process.env.DB_NAME || 'PawNest');
const pets = db.collection('pet-list');
const adoptions = db.collection('adopt');
const campaigns = db.collection('donationcampaigns');
const donations = db.collection('donation');
const users = db.collection('user');
const products = db.collection('products');
const carts = db.collection('cart');
const orders = db.collection('order');
const orderHistory = db.collection('order-history');

/* ------------------------------ global middleware ------------------------------ */

app.set('trust proxy', 1); // Render sits behind a proxy; needed for correct client IPs
app.disable('x-powered-by');
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({
  origin: (origin, cb) => cb(null, !origin || ALLOWED_ORIGINS.includes(origin)),
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

const limiter = (limit, minutes) => rateLimit({
  windowMs: minutes * 60 * 1000,
  limit,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many requests. Please try again later.' },
});
app.use(limiter(600, 15));
const writeLimit = limiter(30, 15);      // image upload, adoption, order
const paymentLimit = limiter(15, 15);    // starting a payment
const signupLimit = limiter(30, 60);     // creating profiles
const changeLimit = limiter(150, 15);    // every change (POST, PATCH, PUT, DELETE)
app.use((req, res, next) => (req.method === 'GET' ? next() : changeLimit(req, res, next)));

app.use(express.urlencoded({ extended: false, limit: '100kb' }));
app.use(express.json({ limit: '100kb' }));
app.use((req, res, next) => { req.body ??= {}; next(); });

/* ------------------------------ helpers ------------------------------ */

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };

const toId = (id) =>
  (typeof id === 'string' && /^[a-f\d]{24}$/i.test(id)) ? new ObjectId(id) : fail(400, 'Invalid id');

// Accepts only plain text/numbers, so objects like { "$ne": null } can never reach MongoDB
const text = (value, field, { max = 200, required = true } = {}) => {
  if (value === undefined || value === null || value === '') {
    return required ? fail(400, `${field} is required`) : '';
  }
  if (typeof value !== 'string' && typeof value !== 'number') fail(400, `Invalid ${field}`);
  const clean = String(value).trim();
  if (required && !clean) fail(400, `${field} is required`);
  if (clean.length > max) fail(400, `${field} is too long`);
  return clean;
};

const number = (value, field, { min = 0, max = 10_000_000, integer = false } = {}) => {
  const n = typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    fail(400, `Invalid ${field}`);
  }
  return n;
};

// Only pictures stored in OUR Cloudinary account are accepted
const imageUrl = (value, field = 'image') => {
  const url = text(value, field, { max: 1000 });
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' && u.hostname === 'res.cloudinary.com' &&
        u.pathname.startsWith(`/${process.env.CLOUDINARY_CLOUD_NAME}/image/upload/`)) return url;
  } catch { /* fall through */ }
  return fail(400, `Invalid ${field}`);
};

const date = (value, field) => {
  const d = new Date(text(value, field, { max: 40 }));
  if (Number.isNaN(d.getTime())) fail(400, `Invalid ${field}`);
  return d.toISOString();
};

const without = (doc, ...keys) => {
  const copy = { ...doc };
  keys.forEach((k) => delete copy[k]);
  return copy;
};

/* ------------------------------ authentication ------------------------------ */

async function readToken(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return null;
  try {
    return await getAuth().verifyIdToken(header.slice(7));
  } catch {
    return null;
  }
}

async function attachUser(req, decoded) {
  const record = await users.findOne({ email: decoded.email });
  req.user = {
    email: decoded.email,
    name: decoded.name || record?.name || '',
    verified: decoded.email_verified === true,
    role: record?.role === 'admin' ? 'admin' : 'user', // role comes from the DATABASE only
  };
}

// Logged in (email may still be unverified)
async function signedIn(req, res, next) {
  const decoded = await readToken(req);
  if (!decoded?.email) return res.status(401).json({ message: 'Please log in' });
  await attachUser(req, decoded);
  next();
}

// Logged in AND email verified
const auth = [signedIn, (req, res, next) =>
  req.user.verified ? next() : res.status(403).json({ message: 'Please verify your email first' })];

const admin = [...auth, (req, res, next) =>
  req.user.role === 'admin' ? next() : res.status(403).json({ message: 'Admins only' })];

// Login is optional (public pages that show more to the owner)
async function optionalAuth(req, res, next) {
  const decoded = await readToken(req);
  if (decoded?.email && decoded.email_verified) await attachUser(req, decoded);
  next();
}

const isOwnerOrAdmin = (req, ownerEmail) =>
  Boolean(req.user) && (req.user.role === 'admin' || req.user.email === ownerEmail);

// Load a document and make sure the caller owns it (or is admin)
async function owned(collection, id, req, ownerField) {
  const doc = await collection.findOne({ _id: toId(id) });
  if (!doc) fail(404, 'Not found');
  if (!isOwnerOrAdmin(req, doc[ownerField])) fail(403, 'You do not have permission to do this');
  return doc;
}

/* ------------------------------ image upload ------------------------------ */

// Checks the real file bytes, not the file name or the Content-Type header
const isRealImage = (b) =>
  b.length > 12 && (
    (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) ||                          // JPEG
    b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) || // PNG
    ['GIF87a', 'GIF89a'].includes(b.toString('ascii', 0, 6)) ||                   // GIF
    (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP')
  );

app.post('/upload', auth, writeLimit,
  express.raw({ type: () => true, limit: '5mb' }),
  async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !isRealImage(req.body)) {
      fail(400, 'Only JPG, PNG, GIF or WEBP images are allowed');
    }
    const uploaded = await new Promise((resolve, reject) => {
      cloudinary.uploader.upload_stream(
        {
          folder: 'pawnest',
          resource_type: 'image',
          allowed_formats: ['jpg', 'png', 'gif', 'webp'],
          transformation: [{ width: 1600, height: 1600, crop: 'limit' }], // shrink huge photos
          timeout: 30000,
        },
        (error, result) => (error ? reject(new Error(error.message)) : resolve(result)),
      ).end(req.body);
    });
    // f_auto and q_auto: each browser gets a small, suitable format
    res.json({
      url: cloudinary.url(uploaded.public_id, {
        version: uploaded.version, fetch_format: 'auto', quality: 'auto',
      }),
    });
  });

/* ------------------------------ users ------------------------------ */

app.post('/users', signupLimit, signedIn, async (req, res) => {
  const { email } = req.user; // from the verified token, never from the body
  const profile = {
    name: text(req.body.name, 'name', { max: 80 }),
    phone: text(req.body.phone, 'phone', { max: 20, required: false }),
    city: text(req.body.city, 'city', { max: 80, required: false }),
  };
  const result = await users.updateOne(
    { email },
    { $setOnInsert: { ...profile, email, image: null, role: 'user', createdAt: new Date() } },
    { upsert: true },
  );
  if (!result.upsertedId) return res.send({ message: 'User already exists' });
  res.send({ insertedId: result.upsertedId });
});

app.get('/users/me', auth, async (req, res) => {
  const record = await users.findOne({ email: req.user.email });
  res.send(record || { email: req.user.email, name: req.user.name, role: 'user' });
});

app.get('/users', admin, async (req, res) => {
  res.send(await users.find().toArray());
});

app.put('/users/admin/:id', admin, async (req, res) => {
  const id = toId(req.params.id);
  const result = await users.updateOne({ _id: id }, { $set: { role: 'admin' } });
  await db.collection('audit-log').insertOne({ action: 'make-admin', target: id, by: req.user.email, at: new Date() });
  res.send(result);
});

app.put('/users/remove-admin/:id', admin, async (req, res) => {
  const target = await users.findOne({ _id: toId(req.params.id) });
  if (!target) fail(404, 'User not found');
  if (target.email === req.user.email) fail(400, 'You cannot remove your own admin role');
  if (await users.countDocuments({ role: 'admin' }) <= 1) fail(400, 'There must be at least one admin');
  const result = await users.updateOne({ _id: target._id }, { $set: { role: 'user' } });
  await db.collection('audit-log').insertOne({ action: 'remove-admin', target: target._id, by: req.user.email, at: new Date() });
  res.send(result);
});

/* ------------------------------ pets ------------------------------ */

const petFields = (body) => ({
  name: text(body.name, 'name', { max: 80 }),
  age: text(body.age, 'age', { max: 30 }),
  category: text(body.category, 'category', { max: 40 }),
  location: text(body.location, 'location', { max: 120 }),
});

app.get('/pet-list', async (req, res) => {
  const list = await pets.find({ approve: 'Accepted' }).toArray();
  res.send(list.map((p) => without(p, 'userEmail')));
});

app.get('/pet-list/:id', optionalAuth, async (req, res) => {
  const pet = await pets.findOne({ _id: toId(req.params.id) });
  const mine = pet && isOwnerOrAdmin(req, pet.userEmail);
  if (!pet || (pet.approve !== 'Accepted' && !mine)) fail(404, 'Pet not found');
  res.send(mine ? pet : without(pet, 'userEmail'));
});

app.get('/pet-list-email', auth, async (req, res) => {
  res.send(await pets.find({ userEmail: req.user.email }).toArray());
});

app.post('/pet-list', auth, writeLimit, async (req, res) => {
  const result = await pets.insertOne({
    ...petFields(req.body),
    description: text(req.body.description, 'description', { max: 3000, required: false }),
    image: imageUrl(req.body.image),
    userName: req.user.name,
    userEmail: req.user.email,
    addedAt: new Date().toISOString(),
    adopted: false,
    approve: 'No',
  });
  res.status(201).send({ message: 'Pet added successfully', insertedId: result.insertedId });
});

app.patch('/pet-list/:id', auth, async (req, res) => {
  const pet = await owned(pets, req.params.id, req, 'userEmail');
  const update = {
    ...petFields(req.body),
    description: text(req.body.description, 'description', { max: 3000, required: false }),
    image: imageUrl(req.body.image),
  };
  // An owner's edit must be reviewed again, otherwise approved content can be swapped later
  const changed = Object.keys(update).some((k) => String(update[k]) !== String(pet[k] ?? ''));
  if (changed && req.user.role !== 'admin') update.approve = 'No';
  await pets.updateOne({ _id: pet._id }, { $set: update });
  res.json({ message: 'Pet updated successfully' });
});

app.delete('/pet-list/:id', auth, async (req, res) => {
  const pet = await owned(pets, req.params.id, req, 'userEmail');
  await pets.deleteOne({ _id: pet._id });
  res.send({ message: 'Pet deleted successfully' });
});

// admin
app.get(['/petlist', '/petlist-admin'], admin, async (req, res) => {
  res.send(await pets.find().toArray());
});

app.patch('/petlist/:id', admin, async (req, res) => {
  res.send(await pets.updateOne({ _id: toId(req.params.id) }, { $set: petFields(req.body) }));
});

app.delete('/petlist/:id', admin, async (req, res) => {
  res.send(await pets.deleteOne({ _id: toId(req.params.id) }));
});

const approval = (value) =>
  ['Accepted', 'Rejected', 'No'].includes(value) ? value : fail(400, 'Invalid status');

app.patch('/petlist-admin/:id', admin, async (req, res) => {
  res.send(await pets.updateOne({ _id: toId(req.params.id) }, { $set: { approve: approval(req.body.approve) } }));
});

/* ------------------------------ adoption ------------------------------ */

app.post('/adopt', auth, writeLimit, async (req, res) => {
  const pet = await pets.findOne({ _id: toId(req.body.petId), approve: 'Accepted' });
  if (!pet) fail(404, 'Pet not found');
  if (pet.userEmail === req.user.email) fail(400, 'You cannot adopt your own pet');
  const petId = pet._id.toString();
  if (await adoptions.findOne({ petId, adopterEmail: req.user.email })) {
    fail(409, 'You already requested this pet');
  }
  res.send(await adoptions.insertOne({
    petId,
    petName: pet.name,
    petImage: pet.image,
    petAge: pet.age,
    petCategory: pet.category,
    petLocation: pet.location,
    PetDescription: pet.description,
    adopterName: req.user.name,
    adopterEmail: req.user.email,
    ownerEmail: pet.userEmail,
    phone: text(req.body.phone, 'phone', { max: 20 }),
    address: text(req.body.address, 'address', { max: 300 }),
    createdAt: new Date(),
  }));
});

app.get('/adopt', auth, async (req, res) => {
  res.send(await adoptions.find({ ownerEmail: req.user.email }).toArray());
});

app.patch('/adopt/:id', auth, async (req, res) => {
  const request = await owned(adoptions, req.params.id, req, 'ownerEmail');
  const status = text(req.body.status, 'status', { max: 30 });
  await adoptions.updateOne({ _id: request._id }, { $set: { status } });
  res.send({ success: true, message: 'Status updated successfully' });
});

app.delete('/adopt-request/:id', auth, async (req, res) => {
  const request = await owned(adoptions, req.params.id, req, 'ownerEmail');
  await adoptions.deleteOne({ _id: request._id });
  res.send({ success: true, message: 'Request deleted successfully' });
});

/* ------------------------------ donation campaigns ------------------------------ */

app.post('/donation-campaign', auth, writeLimit, async (req, res) => {
  const result = await campaigns.insertOne({
    petName: text(req.body.petName, 'pet name', { max: 80 }),
    petImage: imageUrl(req.body.petImage, 'pet image'),
    maxAmount: number(req.body.maxAmount, 'maximum amount', { min: 10 }),
    deadline: date(req.body.deadline, 'deadline'),
    description: text(req.body.description, 'description', { max: 3000, required: false }),
    userEmail: req.user.email,
    donatedAmount: 0,
    createdAt: new Date().toISOString(),
    approve: 'No',
  });
  res.status(201).send({ message: 'Donation campaign created', insertedId: result.insertedId });
});

app.get('/donation-campaign', async (req, res) => {
  const list = await campaigns.find({ approve: 'Accepted' }).toArray();
  res.send(list.map((c) => without(c, 'userEmail')));
});

app.get('/donation-campaign/:id', optionalAuth, async (req, res) => {
  const campaign = await campaigns.findOne({ _id: toId(req.params.id) });
  if (!campaign || (campaign.approve !== 'Accepted' && !isOwnerOrAdmin(req, campaign.userEmail))) {
    fail(404, 'Campaign not found');
  }
  // Only this campaign's creator contact is shared, never the whole user list
  const creator = await users.findOne(
    { email: campaign.userEmail },
    { projection: { _id: 0, name: 1, email: 1, phone: 1, city: 1 } },
  );
  res.send({ ...campaign, creator });
});

app.get('/donation-campaigns', auth, async (req, res) => {
  res.send(await campaigns.find({ userEmail: req.user.email }).toArray());
});

app.get('/donation-campaigns/:id', auth, async (req, res) => {
  res.send(await owned(campaigns, req.params.id, req, 'userEmail'));
});

app.patch('/donation-campaigns/:id', auth, async (req, res) => {
  const campaign = await owned(campaigns, req.params.id, req, 'userEmail');
  const update = { maxAmount: number(req.body.maxAmount, 'maximum amount', { min: 10 }) };
  if (typeof req.body.paused === 'boolean') update.paused = req.body.paused;
  res.send(await campaigns.updateOne({ _id: campaign._id }, { $set: update }));
});

// donor list: campaign owner or admin only, and only completed payments
app.get('/donations/:campaignId', auth, async (req, res) => {
  const campaign = await owned(campaigns, req.params.campaignId, req, 'userEmail');
  res.send(await donations
    .find({ campaignId: campaign._id.toString(), status: 'success' })
    .project({ email: 1, amount: 1, _id: 0 })
    .toArray());
});

app.get('/donations', auth, async (req, res) => {
  res.send(await donations.find({ email: req.user.email }).toArray());
});

// admin
app.get(['/donationcampaigns', '/donation-campaign-admin'], admin, async (req, res) => {
  res.send(await campaigns.find().toArray());
});

app.patch('/donationcampaigns/:id', admin, async (req, res) => {
  const b = req.body;
  const set = {};
  if (b.petName) set.petName = text(b.petName, 'pet name', { max: 80 });
  if (b.petImage) set.petImage = imageUrl(b.petImage, 'pet image');
  if (b.maxAmount) set.maxAmount = number(b.maxAmount, 'maximum amount', { min: 10 });
  if (b.deadline) set.deadline = date(b.deadline, 'deadline');
  if (b.userEmail) set.userEmail = text(b.userEmail, 'email');
  if (b.description) set.description = text(b.description, 'description', { max: 3000 });
  if (b.status) set.status = ['Active', 'Paused'].includes(b.status) ? b.status : fail(400, 'Invalid status');
  if (!Object.keys(set).length) fail(400, 'Nothing to update');
  res.send(await campaigns.updateOne({ _id: toId(req.params.id) }, { $set: set }));
});

app.delete('/donationcampaigns/:id', admin, async (req, res) => {
  res.send(await campaigns.deleteOne({ _id: toId(req.params.id) }));
});

app.patch('/donation-campaign-admin/:id', admin, async (req, res) => {
  res.send(await campaigns.updateOne({ _id: toId(req.params.id) }, { $set: { approve: approval(req.body.approve) } }));
});

app.get('/donations-admin', admin, async (req, res) => {
  res.send(await donations.find().toArray());
});

/* ------------------------------ payment (SSLCommerz sandbox) ------------------------------ */

app.post('/api/payment', paymentLimit, auth, async (req, res) => {
  const amount = number(req.body.amount, 'amount (minimum 10 BDT)', { min: 10, max: 500000 });
  const campaign = await campaigns.findOne({ _id: toId(req.body.campaignId), approve: 'Accepted' });
  if (!campaign) fail(404, 'Campaign not found');
  if (campaign.paused === true || campaign.status === 'Paused') fail(400, 'Campaign is paused');
  if (new Date(campaign.deadline) < new Date()) fail(400, 'The deadline has passed');
  if (amount > Number(campaign.maxAmount) - Number(campaign.donatedAmount || 0)) {
    fail(400, 'Amount is more than the campaign still needs');
  }

  const donor = await users.findOne({ email: req.user.email });
  const tran_id = crypto.randomBytes(12).toString('hex'); // cannot be guessed

  const { data } = await axios.post(SSL_SESSION_URL, {
    store_id: process.env.SSL_STORE_ID,
    store_passwd: process.env.SSL_STORE_PASS,
    total_amount: amount,
    currency: 'BDT',
    tran_id,
    success_url: `${BACKEND_URL}/api/payment/success`,
    fail_url: `${BACKEND_URL}/api/payment/fail`,
    cancel_url: `${BACKEND_URL}/api/payment/cancel`,
    ipn_url: `${BACKEND_URL}/api/payment/ipn`,
    emi_option: 0,
    cus_name: req.user.name || 'Anonymous Donor',
    cus_email: req.user.email,
    cus_phone: donor?.phone || '01700000000',
    cus_add1: 'Dhaka',
    cus_city: 'Dhaka',
    cus_country: 'Bangladesh',
    shipping_method: 'NO',
    product_name: 'Donation',
    product_category: 'Charity',
    product_profile: 'non-physical-goods',
  }, { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 20000 });

  if (!data?.GatewayPageURL) {
    console.error('SSLCommerz session failed:', data?.failedreason);
    fail(502, 'Payment could not be started');
  }

  await donations.insertOne({
    tran_id,
    amount,
    name: req.user.name || 'Anonymous Donor',
    email: req.user.email,
    phone: donor?.phone || '',
    campaignId: campaign._id.toString(),
    petImage: campaign.petImage,
    petName: campaign.petName,
    status: 'pending',
    createdAt: new Date(),
  });

  res.json({ url: data.GatewayPageURL, tran_id });
});

// Confirms a payment with SSLCommerz and counts it exactly once
async function confirmPayment(body) {
  const tran_id = text(body.tran_id, 'tran_id', { max: 60 });
  const val_id = text(body.val_id, 'val_id', { max: 80 });

  const donation = await donations.findOne({ tran_id });
  if (!donation) return false;
  if (donation.status === 'success') return true; // already counted

  const { data: v } = await axios.get(SSL_VALIDATE_URL, {
    params: {
      val_id,
      store_id: process.env.SSL_STORE_ID,
      store_passwd: process.env.SSL_STORE_PASS,
      format: 'json',
    },
    timeout: 20000,
  });

  const genuine =
    ['VALID', 'VALIDATED'].includes(v.status) &&
    v.tran_id === tran_id &&                                    // proof belongs to THIS order
    (v.currency_type || v.currency) === 'BDT' &&
    Math.abs(Number(v.currency_amount || v.amount) - Number(donation.amount)) < 0.01;

  if (!genuine) return false;

  // The status filter makes this atomic: 100 repeated requests add the money only once
  const claimed = await donations.updateOne(
    { _id: donation._id, status: { $ne: 'success' } },
    { $set: { status: 'success', val_id, card_type: v.card_type, updatedAt: new Date() } },
  );
  if (claimed.modifiedCount === 1) {
    await campaigns.updateOne(
      { _id: toId(donation.campaignId) },
      { $inc: { donatedAmount: Number(donation.amount) } },
    );
  }
  return true;
}

app.post('/api/payment/success', async (req, res) => {
  let ok = false;
  try {
    ok = await confirmPayment(req.body || {});
  } catch (error) {
    console.error('Validation error:', error.message);
  }
  res.redirect(303, `${CLIENT_URL}/${ok ? 'success' : 'donationcampaigns'}`);
});

// Customer pressed Cancel or the payment failed: close the pending donation
const closePending = (newStatus) => async (req, res) => {
  try {
    const tran_id = typeof req.body?.tran_id === 'string' ? req.body.tran_id.slice(0, 64) : '';
    if (tran_id) {
      await donations.updateOne({ tran_id, status: 'pending' }, { $set: { status: newStatus, updatedAt: new Date() } });
    }
  } catch (error) {
    console.error('Payment close error:', error.message);
  }
  res.redirect(303, `${CLIENT_URL}/donationcampaigns`);
};
app.post('/api/payment/fail', closePending('failed'));
app.post('/api/payment/cancel', closePending('cancelled'));

app.post('/api/payment/ipn', async (req, res) => {
  await confirmPayment(req.body || {});
  res.send('OK');
});

/* ------------------------------ products ------------------------------ */

app.post('/products', auth, writeLimit, async (req, res) => {
  res.send(await products.insertOne({
    name: text(req.body.name, 'name', { max: 120 }),
    price: String(number(req.body.price, 'price', { min: 1 })),
    size: text(req.body.size, 'size', { max: 40, required: false }),
    stock: String(number(req.body.stock, 'stock', { min: 0, max: 100000, integer: true })),
    description: text(req.body.description, 'description', { max: 3000, required: false }),
    image: imageUrl(req.body.image),
    adderName: req.user.name,
    adderEmail: req.user.email,
    approve: 'no',
    createdAt: new Date(),
  }));
});

app.get('/products', admin, async (req, res) => {
  res.send(await products.find().toArray());
});

app.get('/products/approved', async (req, res) => {
  const list = await products.find({ approve: 'Accepted' }).toArray();
  res.send(list.map((p) => without(p, 'adderEmail')));
});

app.get(['/products/user/:email', '/my-products/:email'], auth, async (req, res) => {
  if (!isOwnerOrAdmin(req, req.params.email)) fail(403, 'Forbidden');
  res.send(await products.find({ adderEmail: req.params.email }).sort({ createdAt: -1 }).toArray());
});

app.patch('/products/approve/:id', admin, async (req, res) => {
  res.send(await products.updateOne({ _id: toId(req.params.id) }, { $set: { approve: 'Accepted' } }));
});

app.patch('/products/reject/:id', admin, async (req, res) => {
  res.send(await products.updateOne({ _id: toId(req.params.id) }, { $set: { approve: 'Rejected' } }));
});

app.delete('/products/:id', auth, async (req, res) => {
  const product = await owned(products, req.params.id, req, 'adderEmail');
  res.send(await products.deleteOne({ _id: product._id }));
});

/* ------------------------------ cart ------------------------------ */

app.post('/cart', auth, async (req, res) => {
  const product = await products.findOne({ _id: toId(req.body.productId), approve: 'Accepted' });
  if (!product) fail(404, 'Product not found');
  const inCart = await carts.find({ userEmail: req.user.email }).toArray();
  const productId = product._id.toString();
  if (inCart.length >= 50 || inCart.filter((i) => i.productId === productId).length >= Number(product.stock)) {
    fail(400, 'Not enough stock');
  }
  // price, seller etc. are copied from the database, whatever the browser sends is ignored
  res.send(await carts.insertOne({
    productId,
    name: product.name,
    size: product.size,
    price: product.price,
    image: product.image,
    adderEmail: product.adderEmail,
    userEmail: req.user.email,
  }));
});

app.get(['/cart/:email', '/cart-user'], auth, async (req, res) => {
  res.send(await carts.find({ userEmail: req.user.email }).toArray());
});

app.delete('/cart/:id', auth, async (req, res) => {
  const item = await owned(carts, req.params.id, req, 'userEmail');
  res.send(await carts.deleteOne({ _id: item._id }));
});

/* ------------------------------ orders ------------------------------ */

app.post('/orders', auth, writeLimit, async (req, res) => {
  const name = text(req.body.name, 'name', { max: 80 });
  const phone = text(req.body.phone, 'phone', { max: 20 });
  const address = text(req.body.address, 'address', { max: 300 });

  // Items come from the server-side cart, not from the request
  const cart = await carts.find({ userEmail: req.user.email }).toArray();
  if (!cart.length) fail(400, 'Your cart is empty');

  const quantities = new Map();
  cart.forEach((i) => quantities.set(i.productId, (quantities.get(i.productId) || 0) + 1));

  const taken = [];
  const changeStock = (id, by) => products.updateOne({ _id: id }, [{
    $set: { stock: { $toString: { $add: [{ $toInt: '$stock' }, by] } } },
  }]);

  const items = [];
  try {
    for (const [productId, qty] of quantities) {
      const product = await products.findOne({ _id: toId(productId), approve: 'Accepted' });
      const price = Number(product?.price);
      if (!product || !(price > 0)) fail(400, 'A product in your cart is no longer available');

      // check and reduce in ONE step so two buyers cannot take the same last item
      const reserved = await products.updateOne(
        {
          _id: product._id,
          $expr: { $gte: [{ $convert: { input: '$stock', to: 'int', onError: 0, onNull: 0 } }, qty] },
        },
        [{ $set: { stock: { $toString: { $subtract: [{ $toInt: '$stock' }, qty] } } } }],
      );
      if (reserved.modifiedCount !== 1) fail(400, `Not enough stock for ${product.name}`);
      taken.push([product._id, qty]);

      for (let n = 0; n < qty; n += 1) {
        items.push({
          productId,
          name: product.name,
          size: product.size,
          price: product.price,
          image: product.image,
          adderEmail: product.adderEmail,
          userEmail: req.user.email,
        });
      }
    }

    const order = {
      name,
      email: req.user.email,
      phone,
      address,
      items,
      totalPrice: items.reduce((sum, i) => sum + Number(i.price), 0),
      paymentMethod: 'Cash On Delivery',
      orderDate: new Date().toISOString(),
      buyerName: name,
      buyerEmail: req.user.email,
      buyerPhone: phone,
    };
    await orders.insertOne({ ...order, createdAt: new Date() });
    await orderHistory.insertOne({ ...order });
  } catch (error) {
    for (const [id, qty] of taken) await changeStock(id, qty); // give stock back
    throw error;
  }

  await carts.deleteMany({ userEmail: req.user.email });
  res.send({ message: 'Order placed successfully' });
});

app.get('/seller-orders/:email', auth, async (req, res) => {
  const { email } = req.user;
  const list = await orders.find({ 'items.adderEmail': email }).sort({ orderDate: -1 }).toArray();
  // a seller sees only their own items from each order
  res.send(list.map((o) => {
    const items = o.items.filter((i) => i.adderEmail === email);
    return { ...o, items, totalPrice: items.reduce((sum, i) => sum + Number(i.price), 0) };
  }));
});

app.delete('/order/:id', auth, async (req, res) => {
  const order = await orders.findOne({ _id: toId(req.params.id) });
  if (!order) fail(404, 'Order not found');
  const others = order.items.filter((i) => i.adderEmail !== req.user.email);
  const isSeller = others.length < order.items.length;
  if (!isSeller && req.user.role !== 'admin') fail(403, 'Forbidden');

  // in a multi-seller order, remove only this seller's items
  if (isSeller && others.length) {
    await orders.updateOne({ _id: order._id }, { $set: { items: others } });
    return res.send({ deletedCount: 1 });
  }
  res.send(await orders.deleteOne({ _id: order._id }));
});

app.get('/order-history', admin, async (req, res) => {
  res.send(await orderHistory.find({}).sort({ orderDate: -1 }).toArray());
});

/* ------------------------------ root + errors ------------------------------ */

app.get('/', (req, res) => {
  res.send('Welcome to the Paw Nest server side');
});

app.use((req, res) => res.status(404).json({ message: 'Not found' }));

// never send internal error details to the browser
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(`${req.method} ${req.path}:`, err.message);
  if (res.headersSent) return next(err);
  res.status(status).json({ message: status >= 500 ? 'Something went wrong' : err.message });
});

async function start() {
  await client.connect();
  try {
    // one profile per email, upper/lower case treated the same
    await users.createIndex({ email: 1 }, { unique: true, name: 'email_ci_unique', collation: { locale: 'en', strength: 2 } });
  } catch (error) {
    console.warn('Could not create the unique email index:', error.message);
  }
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

start().catch((error) => {
  console.error('Failed to start the server:', error.message);
  process.exit(1);
});