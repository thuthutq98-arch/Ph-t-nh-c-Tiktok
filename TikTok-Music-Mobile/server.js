const express = require('express');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');
const multer = require('multer');
const { TikTokLiveConnection, WebcastEvent } = require('tiktok-live-connector');

// --- LICENSE VERIFICATION SYSTEM (Monthly + Trial Keys) ---
const crypto = require('crypto');
const LICENSE_FILE = path.join(__dirname, 'license.json');
const LICENSE_CONFIG_FILE = path.join(__dirname, 'license-config.json');
const TRIAL_USED_FILE = path.join(__dirname, 'trial-used.json');
const UNIVERSAL_TRIAL_KEY = 'TRIAL-FREE-1DAY-2026';

// --- MONGODB (lưu trial-used bền vững, không mất khi Render restart) ---
const { MongoClient } = require('mongodb');
let mongoDb = null;

async function connectMongo() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.log('[MongoDB] MONGODB_URI không có — dùng file fallback');
    return;
  }
  try {
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    mongoDb = client.db('tiktok_music');
    console.log('[MongoDB] Kết nối thành công!');
  } catch (e) {
    console.error('[MongoDB] Lỗi kết nối:', e.message);
  }
}

async function getTrialRecord(deviceId) {
  if (mongoDb) {
    try {
      return await mongoDb.collection('trial_used').findOne({ deviceId });
    } catch(e) {}
  }
  // Fallback: file
  const data = loadTrialUsed();
  return data[deviceId] ? { deviceId, ...data[deviceId] } : null;
}

async function setTrialRecord(deviceId, record) {
  if (mongoDb) {
    try {
      await mongoDb.collection('trial_used').updateOne(
        { deviceId },
        { $set: { deviceId, ...record } },
        { upsert: true }
      );
      return;
    } catch(e) {}
  }
  // Fallback: file
  const data = loadTrialUsed();
  data[deviceId] = record;
  saveTrialUsed(data);
}

async function getAllTrialRecords() {
  if (mongoDb) {
    try {
      return await mongoDb.collection('trial_used').find({}).toArray();
    } catch(e) {}
  }
  // Fallback: file
  const data = loadTrialUsed();
  return Object.entries(data).map(([deviceId, v]) => ({ deviceId, ...v }));
}

async function isDeviceBlocked(deviceId) {
  if (mongoDb) {
    try {
      const rec = await mongoDb.collection('blocked_devices').findOne({ deviceId });
      return !!rec;
    } catch(e) {}
  }
  return false;
}

async function blockDevice(deviceId, reason) {
  if (mongoDb) {
    try {
      await mongoDb.collection('blocked_devices').updateOne(
        { deviceId },
        { $set: { deviceId, reason: reason || 'Thu hồi bởi admin', blockedAt: new Date().toISOString() } },
        { upsert: true }
      );
    } catch(e) {}
  }
}

async function unblockDevice(deviceId) {
  if (mongoDb) {
    try {
      await mongoDb.collection('blocked_devices').deleteOne({ deviceId });
    } catch(e) {}
  }
}

// Fallback file functions (dùng khi MongoDB chưa kết nối)
function loadTrialUsed() {
  try {
    if (fs.existsSync(TRIAL_USED_FILE)) return JSON.parse(fs.readFileSync(TRIAL_USED_FILE, 'utf8'));
  } catch(e) {}
  return {};
}
function saveTrialUsed(data) {
  try { fs.writeFileSync(TRIAL_USED_FILE, JSON.stringify(data, null, 2), 'utf8'); } catch(e) {}
}

function loadLicenseConfig() {
  const defaults = { salt: 'my-secret-tiktok-salt-2026', blockedMachines: [] };
  try {
    if (fs.existsSync(LICENSE_CONFIG_FILE)) {
      const raw = JSON.parse(fs.readFileSync(LICENSE_CONFIG_FILE, 'utf8'));
      return { ...defaults, ...raw };
    }
  } catch (e) {}
  return defaults;
}

function getCurrentPeriod() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function getPeriodLabel(period) {
  const [yyyy, mm] = (period || getCurrentPeriod()).split('-');
  return `Tháng ${parseInt(mm)}/${yyyy}`;
}

function getMachineId() {
  try {
    const hostname = os.hostname().toUpperCase();
    const username = os.userInfo().username.toUpperCase();
    return `${hostname}_${username}`;
  } catch (e) {
    return 'FALLBACK_MACHINE_ID';
  }
}

function generateLicenseKey(machineId, salt, period) {
  const usedSalt = salt || loadLicenseConfig().salt;
  const usedPeriod = period || getCurrentPeriod();
  const hash = crypto.createHash('sha256').update(machineId + usedSalt + usedPeriod).digest('hex').toUpperCase();
  return `${hash.slice(0, 4)}-${hash.slice(4, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}`;
}

function generateTrialKey(machineId, salt, expiryDateStr) {
  const hash = crypto.createHash('sha256').update(machineId + salt + 'TRIAL-' + expiryDateStr).digest('hex').toUpperCase();
  return `${hash.slice(0, 4)}-${hash.slice(4, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}`;
}

function detectTrialKey(machineId, salt, key) {
  for (let offset = -90; offset <= 90; offset++) {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    const dateStr = d.toISOString().slice(0, 10);
    if (generateTrialKey(machineId, salt, dateStr) === key) return dateStr;
  }
  return null;
}

function getTodayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function getLicenseStatus() {
  return { activated: true, reason: 'free' };
}

async function verifyClientLicense(deviceId, key) {
  return { activated: true, reason: 'free' };
}

function isActivated() {
  return getLicenseStatus().activated;
}
// -----------------------------------------------------------

// --- NETWORK UTILITY ---
function getLanIp() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return 'localhost';
}
// ----------------------

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*', methods: ['GET', 'POST'] } });

const PORT = process.env.PORT || 3000;
// Music directory: Always use public/music (Persistent Disk on Render)
// On first boot, auto-copy from GitHub 'Music' folder if public/music is empty
const MUSIC_DIR = path.join(__dirname, 'public', 'music');
if (!fs.existsSync(MUSIC_DIR)) fs.mkdirSync(MUSIC_DIR, { recursive: true });

// Auto-seed: Always copy missing files from GitHub Music folder
const GITHUB_MUSIC = path.join(__dirname, 'Music');
if (fs.existsSync(GITHUB_MUSIC)) {
  const diskFiles = new Set(fs.readdirSync(MUSIC_DIR).map(f => f.toLowerCase()));
  const srcFiles = fs.readdirSync(GITHUB_MUSIC).filter(f => /\.(mp3|wav|ogg|m4a)$/i.test(f));
  let copied = 0;
  srcFiles.forEach(f => {
    if (!diskFiles.has(f.toLowerCase())) {
      try { 
        fs.copyFileSync(path.join(GITHUB_MUSIC, f), path.join(MUSIC_DIR, f)); 
        copied++;
      } catch(e) {}
    }
  });
  if (copied > 0) console.log(`  📋 Đã copy ${copied} bài mới từ GitHub/Music → public/music`);
}
const CONFIG_FILE = path.join(__dirname, 'config.json');
const GIFT_CACHE_FILE = path.join(__dirname, 'gift-cache.json');

function loadGiftCache() {
  try {
    if (fs.existsSync(GIFT_CACHE_FILE)) return JSON.parse(fs.readFileSync(GIFT_CACHE_FILE, 'utf8'));
  } catch(e) {}
  return [];
}
function saveGiftCache(catalog) {
  try { fs.writeFileSync(GIFT_CACHE_FILE, JSON.stringify(catalog, null, 2), 'utf8'); } catch(e) {}
}

// Sound effects directory (use public/sounds so GitHub files work)
const SOUNDS_DIR = path.join(__dirname, 'public', 'sounds');
if (!fs.existsSync(SOUNDS_DIR)) fs.mkdirSync(SOUNDS_DIR, { recursive: true });

const defaultConfig = {
  tiktokUsername: '',
  minGiftCoins: 1,
  volume: 0.7,
  ttsEnabled: true,
  ttsRate: 1.0,
  ttsPitch: 1.0,
  chatTtsEnabled: false,
  playlist: [],
  autoPlay: true,
  giftMappings: {}
};

function loadConfigFromFile() {
  if (!fs.existsSync(CONFIG_FILE)) {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(defaultConfig, null, 2), 'utf-8');
    return { ...defaultConfig };
  }
  try {
    const data = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
    return { ...defaultConfig, ...data };
  } catch (e) {
    return { ...defaultConfig };
  }
}

function saveConfigToFile(config) {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf-8');
    return true;
  } catch (e) {
    return false;
  }
}

async function loadConfig(roomId) {
  const configId = roomId ? `room_${roomId}` : 'main';
  // MongoDB first
  if (mongoDb) {
    try {
      const doc = await mongoDb.collection('app_config').findOne({ _id: configId });
      if (doc) {
        delete doc._id;
        return { ...defaultConfig, ...doc };
      }
    } catch(e) {}
  }
  // Fallback:
  // - Nếu có roomId → trả về defaultConfig rỗng (KHÔNG đọc file chung config.json)
  //   vì đọc file chung sẽ gây ra việc các phòng dùng chung mapping
  // - Nếu không có roomId (main config) → đọc file config.json
  if (roomId) {
    return { ...defaultConfig };
  }
  return loadConfigFromFile();
}

async function saveConfig(config, roomId) {
  const configId = roomId ? `room_${roomId}` : 'main';
  // Save to MongoDB
  if (mongoDb) {
    try {
      await mongoDb.collection('app_config').updateOne(
        { _id: configId },
        { $set: config },
        { upsert: true }
      );
    } catch(e) {}
  }
  // Also save to file as backup (chỉ cho main)
  if (!roomId) saveConfigToFile(config);
  return true;
}

// Multer config
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, MUSIC_DIR),
  filename: (req, file, cb) => {
    const sanitized = Buffer.from(file.originalname, 'latin1').toString('utf8')
      .replace(/[^a-zA-Z0-9.\-_\u00C0-\u024F\u1E00-\u1EFF]/g, '_');
    cb(null, Date.now() + '_' + sanitized);
  }
});

const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    const extname = /\.(mp3|wav|ogg|m4a)$/i.test(file.originalname);
    const isAudio = file.mimetype.startsWith('audio/') || file.mimetype === 'application/octet-stream';
    if (extname && isAudio) return cb(null, true);
    cb(new Error('Chỉ chấp nhận MP3, WAV, OGG, M4A!'));
  },
  limits: { fileSize: 20 * 1024 * 1024 }
});

// Middleware
app.use(cors());
app.use(express.json());

// Activation check middleware
// *** ĐỔI THÀNH true ĐỂ TẮT LICENSE (chế độ phát triển) ***
const BYPASS_LICENSE = true;

app.use(async (req, res, next) => {
  if (BYPASS_LICENSE) return next();
  const allowedPaths = [
    '/',
    '/index.html',
    '/overlay.html',
    '/activation.html',
    '/admin.html',
    '/api/feedback',
    '/api/admin/feedback',
    '/api/activate',
    '/api/verify-license',
    '/api/machine-id',
    '/api/license-status',
    '/api/stats',
    '/api/songs',
    '/api/config',
    '/api/sounds',
    '/api/gift-cache',
    '/api/debug-music',
    '/api/network-info',
    '/api/proxy-status',
    '/api/rooms',
    '/api/translate',
    '/api/upload-sound',
    '/api/admin/stats',
    '/api/admin/generate-key',
    '/api/admin/revoke-device',
    '/api/admin/unblock-device',
    '/admin-generator.html'
  ];
  if (
    allowedPaths.includes(req.path) ||
    req.path.startsWith('/socket.io') ||
    req.path.startsWith('/css/') ||
    req.path.startsWith('/js/') ||
    req.path.startsWith('/sounds/') ||
    req.path.startsWith('/music/') ||
    req.path.startsWith('/api/tiktok/') ||
    req.path.startsWith('/api/songs/') ||
    req.path === '/api/sounds' ||
    req.path.endsWith('.ico') ||
    req.path.endsWith('.png') ||
    req.path.endsWith('.jpg') ||
    req.path.endsWith('.webmanifest') ||
    req.path === '/manifest.json' ||
    req.path === '/sw.js'
  ) {
    return next();
  }

  // Check client headers for API requests
  if (req.path.startsWith('/api/')) {
    const clientDeviceId = req.headers['x-device-id'] || '';
    const clientLicenseKey = req.headers['x-license-key'] || '';
    
    const licStatus = await verifyClientLicense(clientDeviceId, clientLicenseKey);
    if (!licStatus.activated) {
      return res.status(401).json({ error: 'Thiết bị chưa kích hoạt bản quyền!', reason: licStatus.reason });
    }
  }

  next();
});

app.use(express.static(path.join(__dirname, 'public')));

// Gift cache API — trả về danh sách quà đã cache với ảnh thật từ TikTok
app.get('/api/gift-cache', (req, res) => {
  const cache = loadGiftCache();
  res.json(cache);
});

// Music streaming with Range request support (required for iOS Safari)
app.get('/music/:filename', (req, res) => {
  const filePath = path.join(MUSIC_DIR, decodeURIComponent(req.params.filename));
  
  if (!fs.existsSync(filePath)) {
    return res.status(404).send('Not found');
  }
  
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const ext = path.extname(filePath).toLowerCase();
  const mimeTypes = {
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac'
  };
  const contentType = mimeTypes[ext] || 'audio/mpeg';
  
  const range = req.headers.range;
  
  if (range) {
    // Range request (iOS Safari needs this)
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
    const chunkSize = (end - start) + 1;
    
    const stream = fs.createReadStream(filePath, { start, end });
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': contentType,
      'Cache-Control': 'no-cache'
    });
    stream.pipe(res);
  } else {
    // Normal request
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache'
    });
    fs.createReadStream(filePath).pipe(res);
  }
});

// Debug: Check music directory (temporary)
app.get('/api/debug-music', (req, res) => {
  try {
    const files = fs.readdirSync(MUSIC_DIR).filter(f => /\.(mp3|wav|ogg|m4a)$/i.test(f));
    const githubExists = fs.existsSync(path.join(__dirname, 'Music'));
    const githubFiles = githubExists ? fs.readdirSync(path.join(__dirname, 'Music')).filter(f => /\.(mp3|wav|ogg|m4a)$/i.test(f)) : [];
    res.json({
      musicDir: MUSIC_DIR,
      musicDirExists: fs.existsSync(MUSIC_DIR),
      filesInMusicDir: files,
      filesCount: files.length,
      githubMusicExists: githubExists,
      githubMusicFiles: githubFiles
    });
  } catch(e) {
    res.json({ error: e.message, musicDir: MUSIC_DIR });
  }
});

// Admin password middleware for protected routes
function requireAdmin(req, res, next) {
  const adminPassword = process.env.ADMIN_PASSWORD || 'admin123';
  const providedPassword = req.headers['x-admin-password'] || req.body?.adminPassword || req.query?.adminPassword;
  if (providedPassword !== adminPassword) {
    return res.status(403).json({ error: 'Bạn không có quyền thực hiện thao tác này! Cần mật khẩu admin.' });
  }
  next();
}

// Multi-room system
const rooms = new Map();
const ROOM_TIMEOUT = 30 * 60 * 1000; // 30 minutes

function getOrCreateRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, {
      id: roomId,
      tiktokConnection: null,
      connectionStatus: 'disconnected',
      tiktokUsername: roomId,
      config: { tiktokUsername: roomId },
      clients: new Set(),
      lastActivity: Date.now(),
      cleanupTimer: null
    });
  }
  const room = rooms.get(roomId);
  room.lastActivity = Date.now();
  if (room.cleanupTimer) {
    clearTimeout(room.cleanupTimer);
    room.cleanupTimer = null;
  }
  return room;
}

function cleanupRoom(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  if (room.clients.size > 0) return;
  if (room.tiktokConnection) {
    try { room.tiktokConnection.disconnect(); } catch(e) {}
  }
  rooms.delete(roomId);
  console.log(`[Room] Cleaned up room: ${roomId}`);
}

// ===== API ENDPOINTS =====

// License / Activation
app.get('/api/machine-id', (req, res) => {
  const period = getCurrentPeriod();
  res.json({ machineId: getMachineId(), period, periodLabel: getPeriodLabel(period) });
});

app.post('/api/activate', async (req, res) => {
  const { key, deviceId } = req.body;
  if (!key) return res.status(400).json({ error: 'Vui lòng cung cấp mã kích hoạt!' });

  const cfg = loadLicenseConfig();
  const machineId = getMachineId();
  const clientDeviceId = deviceId || req.headers['x-device-id'] || '';
  const cleanKey = key.trim().toUpperCase();

  // Check universal trial key
  if (cleanKey === UNIVERSAL_TRIAL_KEY && clientDeviceId) {
    const record = await getTrialRecord(clientDeviceId);
    if (record) {
      const today = getTodayStr();
      if (today > record.expiryDate) {
        return res.status(400).json({ error: 'Máy này đã hết hạn dùng thử! Vui lòng liên hệ chủ phòng để nhận key kích hoạt.' });
      }
      const daysLeft = Math.ceil((new Date(record.expiryDate) - new Date(today)) / 86400000);
      return res.json({ success: true, type: 'trial', message: 'Đã kích hoạt dùng thử!', expiryDate: record.expiryDate, daysLeft });
    }
    // First time using trial for this device — 1 ngày
    const expiryDate = new Date();
    expiryDate.setDate(expiryDate.getDate() + 1);
    const expiryDateStr = expiryDate.toISOString().slice(0, 10);
    await setTrialRecord(clientDeviceId, { expiryDate: expiryDateStr, activatedAt: new Date().toISOString() });
    const [y, m, d] = expiryDateStr.split('-');
    return res.json({ success: true, type: 'trial', message: 'Kích hoạt dùng thử 1 ngày thành công!', expiryDate: expiryDateStr, expiryLabel: `${d}/${m}/${y}`, daysLeft: 1 });
  }

  // Check monthly key (server-side)
  const expectedMonthly = generateLicenseKey(machineId, cfg.salt, getCurrentPeriod());
  if (cleanKey === expectedMonthly) {
    const licData = { licenseKey: expectedMonthly, type: 'monthly', period: getCurrentPeriod(), activatedAt: new Date().toISOString() };
    fs.writeFileSync(LICENSE_FILE, JSON.stringify(licData, null, 2), 'utf8');
    return res.json({ success: true, type: 'monthly', message: 'Kích hoạt thành công!', periodLabel: getPeriodLabel(getCurrentPeriod()) });
  }

  // Check client-side monthly key
  if (clientDeviceId) {
    const expectedClientMonthly = generateLicenseKey(clientDeviceId, cfg.salt, getCurrentPeriod());
    if (cleanKey === expectedClientMonthly) {
      return res.json({ success: true, type: 'monthly', message: 'Kích hoạt thành công!', periodLabel: getPeriodLabel(getCurrentPeriod()) });
    }
  }

  // Check trial key (dùng clientDeviceId trước, fallback về machineId)
  const checkId = clientDeviceId || machineId;
  const expiryDateStr = detectTrialKey(checkId, cfg.salt, cleanKey);
  if (expiryDateStr) {
    const today = getTodayStr();
    if (today > expiryDateStr) {
      return res.status(400).json({ error: 'Key dùng thử đã hết hạn vào ngày ' + expiryDateStr.split('-').reverse().join('/') + '!' });
    }
    const daysLeft = Math.ceil((new Date(expiryDateStr) - new Date(today)) / 86400000) + 1;
    const licData = { licenseKey: cleanKey, type: 'trial', expiryDate: expiryDateStr, activatedAt: new Date().toISOString() };
    fs.writeFileSync(LICENSE_FILE, JSON.stringify(licData, null, 2), 'utf8');
    const [y, m, d] = expiryDateStr.split('-');
    return res.json({ success: true, type: 'trial', message: 'Kích hoạt dùng thử thành công!', expiryDate: expiryDateStr, expiryLabel: `${d}/${m}/${y}`, daysLeft });
  }

  res.status(400).json({ error: 'Mã kích hoạt không chính xác hoặc đã hết hạn!' });
});

// --- STATS API (Public - only shows numbers) ---
app.get('/api/stats', async (req, res) => {
  const onlineCount = io.engine.clientCount || 0;
  const roomCount = rooms.size;

  const records = await getAllTrialRecords();
  const today = getTodayStr();
  let trialTotal = 0, trialActive = 0, trialExpired = 0;
  records.forEach(t => {
    trialTotal++;
    if (today > t.expiryDate) trialExpired++;
    else trialActive++;
  });

  res.json({
    online: onlineCount,
    rooms: roomCount,
    trial: { total: trialTotal, active: trialActive, expired: trialExpired }
  });
});

// --- STATS ADMIN ---
app.post('/api/admin/stats', async (req, res) => {
  const { password } = req.body;
  const adminPassword = process.env.ADMIN_PASSWORD || 'admin123';
  if (password !== adminPassword) {
    return res.status(401).json({ error: 'Sai mật khẩu admin!' });
  }

  const onlineCount = io.engine.clientCount || 0;
  const roomCount = rooms.size;
  const roomList = [];
  rooms.forEach((room, id) => {
    roomList.push({
      name: id,
      clients: room.clients ? room.clients.size : 0,
      tiktokConnected: room.connectionStatus === 'connected',
      tiktokUsername: room.tiktokUsername || id
    });
  });

  const records = await getAllTrialRecords();
  const today = getTodayStr();
  let trialTotal = 0, trialActive = 0, trialExpired = 0;
  const deviceList = [];
  for (const t of records) {
    trialTotal++;
    const isExpired = today > t.expiryDate;
    const isBlocked = await isDeviceBlocked(t.deviceId);
    if (isExpired) trialExpired++;
    else trialActive++;
    deviceList.push({ deviceId: t.deviceId, activatedAt: t.activatedAt, expiryDate: t.expiryDate, expired: isExpired, blocked: isBlocked });
  }

  res.json({
    online: onlineCount,
    rooms: roomCount,
    roomList,
    trial: { total: trialTotal, active: trialActive, expired: trialExpired },
    deviceList
  });
});

// --- SOUND EFFECTS UPLOAD ---
const soundUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, SOUNDS_DIR),
    filename: (req, file, cb) => {
      const slot = req.body.slot || '1';
      const names = { '1': 'vine-boom', '2': 'oi-doi-oi', '3': 'fart', '4': 'baby-laugh' };
      cb(null, (names[slot] || 'sound' + slot) + '.mp3');
    }
  }),
  fileFilter: (req, file, cb) => {
    if (/\.(mp3|wav|ogg|m4a)$/i.test(file.originalname)) return cb(null, true);
    cb(new Error('Chi chap nhan MP3, WAV, OGG, M4A!'));
  },
  limits: { fileSize: 5 * 1024 * 1024 }
});

app.post('/api/upload-sound', soundUpload.single('sound'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Khong co file!' });
  res.json({ success: true, filename: req.file.filename });
});

app.get('/api/sounds', (req, res) => {
  try {
    const files = fs.readdirSync(SOUNDS_DIR).filter(f => /\.(mp3|wav|ogg|m4a)$/i.test(f));
    res.json(files);
  } catch(e) { res.json([]); }
});

// --- REVOKE / UNBLOCK DEVICE ---
app.post('/api/admin/revoke-device', async (req, res) => {
  const { password, deviceId } = req.body;
  const adminPassword = process.env.ADMIN_PASSWORD || 'admin123';
  if (password !== adminPassword) return res.status(401).json({ error: 'Sai mật khẩu!' });
  if (!deviceId) return res.status(400).json({ error: 'Thiếu deviceId!' });
  await blockDevice(deviceId, 'Thu hồi bởi admin');
  console.log(`[REVOKE] Đã chặn thiết bị: ${deviceId}`);
  res.json({ success: true, message: `Đã thu hồi quyền của ${deviceId}` });
});

app.post('/api/admin/unblock-device', async (req, res) => {
  const { password, deviceId } = req.body;
  const adminPassword = process.env.ADMIN_PASSWORD || 'admin123';
  if (password !== adminPassword) return res.status(401).json({ error: 'Sai mật khẩu!' });
  if (!deviceId) return res.status(400).json({ error: 'Thiếu deviceId!' });
  await unblockDevice(deviceId);
  console.log(`[UNBLOCK] Đã mở lại thiết bị: ${deviceId}`);
  res.json({ success: true, message: `Đã mở lại quyền cho ${deviceId}` });
});

app.post('/api/admin/generate-key', (req, res) => {
  const { password, targetMachineId, keyType, days } = req.body;
  const adminPassword = process.env.ADMIN_PASSWORD || 'admin123';
  
  if (password !== adminPassword) {
    return res.status(401).json({ error: 'Mật khẩu admin không chính xác!' });
  }
  
  if (!targetMachineId) {
    return res.status(400).json({ error: 'Vui lòng cung cấp Machine ID người nhận!' });
  }

  const cfg = loadLicenseConfig();
  let generatedKey = '';
  let expiryLabel = '';

  if (keyType === 'monthly') {
    generatedKey = generateLicenseKey(targetMachineId, cfg.salt, getCurrentPeriod());
    expiryLabel = getPeriodLabel(getCurrentPeriod());
  } else {
    const numDays = parseInt(days) || 1; // Mặc định 1 ngày dùng thử
    const expiryDate = new Date();
    expiryDate.setDate(expiryDate.getDate() + numDays);
    const expiryDateStr = expiryDate.toISOString().slice(0, 10);
    generatedKey = generateTrialKey(targetMachineId, cfg.salt, expiryDateStr);
    const [y, m, d] = expiryDateStr.split('-');
    expiryLabel = `${d}/${m}/${y}`;
  }

  res.json({ success: true, key: generatedKey, expiryLabel, type: keyType });
});

app.get('/api/license-status', (req, res) => res.json(getLicenseStatus()));

app.post('/api/verify-license', async (req, res) => {
  const { deviceId, key } = req.body;
  const status = await verifyClientLicense(deviceId, key);
  res.json(status);
});

// --- USER FEEDBACK (Góp ý / Báo lỗi) ---
const memoryFeedbacks = [];

app.post('/api/feedback', async (req, res) => {
  try {
    const { name, message, room } = req.body || {};
    const cleanMsg = String(message || '').trim().slice(0, 1000);
    const cleanName = String(name || 'Người dùng ẩn danh').trim().slice(0, 80);
    const cleanRoom = String(room || '').trim().slice(0, 80);
    if (!cleanMsg) {
      return res.status(400).json({ error: 'Vui lòng nhập nội dung góp ý!' });
    }
    const doc = {
      name: cleanName || 'Người dùng ẩn danh',
      room: cleanRoom,
      message: cleanMsg,
      createdAt: new Date().toISOString()
    };
    if (mongoDb) {
      await mongoDb.collection('user_feedback').insertOne(doc);
    } else {
      memoryFeedbacks.unshift(doc);
      if (memoryFeedbacks.length > 50) memoryFeedbacks.pop();
    }
    res.json({ success: true, message: 'Cảm ơn bạn đã gửi góp ý!' });
  } catch (e) {
    res.status(500).json({ error: 'Không thể lưu góp ý lúc này, vui lòng thử lại!' });
  }
});

app.post('/api/admin/feedback', async (req, res) => {
  const { password } = req.body || {};
  const adminPassword = process.env.ADMIN_PASSWORD || 'admin123';
  if (password !== adminPassword) {
    return res.status(401).json({ error: 'Sai mật khẩu admin!' });
  }
  try {
    let list = memoryFeedbacks;
    if (mongoDb) {
      list = await mongoDb.collection('user_feedback')
        .find({})
        .sort({ createdAt: -1 })
        .limit(50)
        .toArray();
    }
    res.json({ success: true, feedbacks: list });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Config (per room)
app.get('/api/config', async (req, res) => {
  const roomId = req.query.room;
  
  // Load main config (chứa playlist dùng chung toàn hệ thống)
  const mainCfg = await loadConfig(null);

  if (roomId) {
    // Load config riêng của room từ MongoDB
    const roomCfg = await loadConfig(roomId);
    const room = getOrCreateRoom(roomId);
    
    // Merge: room config từ MongoDB đè lên main config, sau đó room config trong memory đè lên tiếp
    const merged = { ...mainCfg, ...roomCfg, ...room.config };
    
    // Đảm bảo playlist luôn lấy từ main config (dùng chung)
    merged.playlist = mainCfg.playlist || [];
    
    return res.json(merged);
  }

  res.json(mainCfg);
});

app.post('/api/config', async (req, res) => {
  const roomId = req.query.room;
  const newCfg = req.body || {};

  // Load config riêng của room này (hoặc main nếu ko có room)
  const savedCfg = await loadConfig(roomId || null);
  const merged = { ...savedCfg, ...newCfg };
  if (newCfg.giftMappings !== undefined) {
    merged.giftMappings = newCfg.giftMappings;
  }
  if (newCfg.giftIdMappings !== undefined) {
    merged.giftIdMappings = newCfg.giftIdMappings;
  }
  
  // Đảm bảo không lưu playlist trong config của room (vì room dùng chung playlist của main)
  if (roomId) {
    delete merged.playlist;
  }

  // Lưu riêng theo room (hoặc main)
  await saveConfig(merged, roomId || null);

  if (roomId) {
    const room = getOrCreateRoom(roomId);
    room.config = { ...room.config, ...newCfg };
    if (newCfg.giftMappings !== undefined) room.config.giftMappings = newCfg.giftMappings;
    if (newCfg.giftIdMappings !== undefined) room.config.giftIdMappings = newCfg.giftIdMappings;
    // Room memory cũng không nên giữ playlist cũ/stale, mà nên lấy từ main
    delete room.config.playlist;
  }

  // Khi trả về client, ta merge playlist của main vào để client không bị mất playlist
  const mainCfg = await loadConfig(null);
  merged.playlist = mainCfg.playlist || [];

  res.json({ success: true, config: merged });
});

// Songs (shared across rooms)
app.get('/api/songs', (req, res) => {
  try {
    const files = fs.readdirSync(MUSIC_DIR);
    const songs = files
      .filter(f => /\.(mp3|wav|ogg|m4a)$/i.test(f))
      .map(f => {
        const stats = fs.statSync(path.join(MUSIC_DIR, f));
        return {
          filename: f,
          name: f.replace(/^\d+_/, '').replace(/\.[^/.]+$/, ''),
          size: stats.size,
          url: `/music/${encodeURIComponent(f)}`
        };
      })
      .sort((a, b) => {
        // Natural sort: "nhạc 1" < "nhạc 2" < "nhạc 10"
        return a.name.localeCompare(b.name, 'vi', { numeric: true, sensitivity: 'base' });
      });
    res.json(songs);
  } catch (e) {
    res.status(500).json({ error: 'Không thể đọc thư mục nhạc' });
  }
});

app.post('/api/songs/upload', upload.array('songs'), async (req, res) => {
  try {
    const uploadedFiles = req.files.map(f => ({
      filename: f.filename,
      name: f.filename.replace(/^\d+_/, '').replace(/\.[^/.]+$/, ''),
      url: `/music/${encodeURIComponent(f.filename)}`
    }));
    const config = await loadConfig();
    uploadedFiles.forEach(song => {
      if (!config.playlist.includes(song.filename)) config.playlist.push(song.filename);
    });
    await saveConfig(config);
    res.json({ success: true, files: uploadedFiles });
  } catch (e) {
    res.status(400).json({ error: e.message || 'Lỗi khi tải file lên' });
  }
});

app.delete('/api/songs/:filename', requireAdmin, async (req, res) => {
  const filePath = path.join(MUSIC_DIR, req.params.filename);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Không tìm thấy file nhạc' });
  try {
    fs.unlinkSync(filePath);
    const config = await loadConfig();
    config.playlist = config.playlist.filter(n => n !== req.params.filename);
    await saveConfig(config);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: 'Lỗi khi xóa file nhạc' });
  }
});

// TikTok Status (per room)
app.get('/api/tiktok/status', (req, res) => {
  const roomId = req.query.room;
  if (!roomId) return res.json({ status: 'disconnected', username: '' });
  const room = rooms.get(roomId);
  if (!room) return res.json({ status: 'disconnected', username: '' });
  res.json({ status: room.connectionStatus, username: room.tiktokUsername });
});

// Mock events (per room)
app.post('/api/tiktok/mock-gift', (req, res) => {
  const { giftName, count, diamondCount, nickname, uniqueId, room: roomId } = req.body;
  const evt = {
    giftName: giftName || 'Hoa hồng',
    repeatCount: count || 1,
    diamondCount: diamondCount || 1,
    nickname: nickname || 'Người xem bí ẩn',
    uniqueId: uniqueId || 'test_user_' + Math.floor(Math.random() * 1000),
    giftId: Math.floor(Math.random() * 10000),
    isMock: true
  };
  if (roomId) {
    io.to(roomId).emit('gift', evt);
  } else {
    io.emit('gift', evt);
  }
  res.json({ success: true, event: evt });
});

app.post('/api/tiktok/mock-chat', (req, res) => {
  const { nickname, uniqueId, comment, room: roomId } = req.body;
  const evt = {
    nickname: nickname || 'Người xem bí ẩn',
    uniqueId: uniqueId || 'test_user_' + Math.floor(Math.random() * 1000),
    comment: comment || 'Chào cả nhà yêu âm nhạc nhé!',
    isMock: true
  };
  if (roomId) {
    io.to(roomId).emit('chat', evt);
  } else {
    io.emit('chat', evt);
  }
  res.json({ success: true, event: evt });
});

// Translation API Proxy to avoid CORS/Adblocker issues on client
app.get('/api/translate', (req, res) => {
  const text = req.query.text;
  const sl = req.query.sl || 'auto';
  const tl = req.query.tl || 'vi';
  if (!text) return res.json({ translatedText: '' });
  
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${sl}&tl=${tl}&dt=t&q=${encodeURIComponent(text)}`;
  
  const https = require('https');
  https.get(url, (response) => {
    let data = '';
    response.on('data', chunk => data += chunk);
    response.on('end', () => {
      try {
        const parsed = JSON.parse(data);
        if (parsed && parsed[0]) {
          const translatedText = parsed[0].map(x => x[0] || '').join('');
          return res.json({ translatedText });
        }
        res.json({ translatedText: '' });
      } catch (e) {
        res.json({ translatedText: '' });
      }
    });
  }).on('error', () => {
    res.json({ translatedText: '' });
  });
});

// ========================================
// TIKTOK PROXY HELPER (hỗ trợ Proxy VN cho Render Free — 0 dependency ngoài)
// Hỗ trợ các định dạng: http://user:pass@ip:port | ip:port:user:pass | ip:port
// ========================================
function parseProxyUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (/^socks/i.test(s)) {
    console.warn('[Proxy] Chỉ hỗ trợ HTTP/HTTPS Proxy (không dùng socks5).');
    return null;
  }
  try {
    if (/^https?:\/\//i.test(s)) {
      const u = new URL(s);
      return {
        host: u.hostname,
        port: Number(u.port) || 80,
        username: decodeURIComponent(u.username || ''),
        password: decodeURIComponent(u.password || '')
      };
    }
    const parts = s.split(':');
    if (parts.length === 2 && /^\d+$/.test(parts[1])) {
      return { host: parts[0], port: Number(parts[1]), username: '', password: '' };
    }
    if (parts.length >= 4 && /^\d+$/.test(parts[1])) {
      return { host: parts[0], port: Number(parts[1]), username: parts[2], password: parts.slice(3).join(':') };
    }
  } catch (e) {
    console.warn('[Proxy] Định dạng TIKTOK_PROXY không hợp lệ:', e.message);
  }
  return null;
}

function httpsGetViaProxy(targetUrl, proxyInfo, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const targetPort = parsed.port || 443;
    const connectHeaders = { Host: `${parsed.hostname}:${targetPort}` };
    if (proxyInfo.username || proxyInfo.password) {
      const auth = Buffer.from(`${proxyInfo.username}:${proxyInfo.password}`).toString('base64');
      connectHeaders['Proxy-Authorization'] = `Basic ${auth}`;
    }

    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };

    const proxyReq = http.request({
      host: proxyInfo.host,
      port: proxyInfo.port,
      method: 'CONNECT',
      path: `${parsed.hostname}:${targetPort}`,
      headers: connectHeaders
    });

    const timer = setTimeout(() => {
      try { proxyReq.destroy(); } catch (e) {}
      finish(new Error('Proxy kết nối quá thời gian (timeout)'));
    }, timeoutMs);

    proxyReq.on('connect', (proxyRes, socket) => {
      if (proxyRes.statusCode !== 200) {
        socket.destroy();
        return finish(new Error(`Proxy từ chối kết nối (HTTP ${proxyRes.statusCode}) — kiểm tra lại IP/Port/User/Pass của Proxy`));
      }
      const req = https.request({
        host: parsed.hostname,
        servername: parsed.hostname,
        path: parsed.pathname + parsed.search,
        method: 'GET',
        socket,
        agent: false,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          'Accept': 'application/json, text/html, */*',
          'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7',
          'Accept-Encoding': 'gzip, deflate',
          'Referer': 'https://www.tiktok.com/'
        }
      }, (res) => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const enc = (res.headers['content-encoding'] || '').toLowerCase();
          const decode = (cb) => {
            if (enc === 'gzip') zlib.gunzip(buf, cb);
            else if (enc === 'deflate') zlib.inflate(buf, cb);
            else cb(null, buf);
          };
          decode((zErr, out) => {
            if (zErr) return finish(zErr);
            finish(null, { statusCode: res.statusCode, body: out.toString('utf8') });
          });
        });
      });
      req.on('error', (err) => {
        socket.destroy();
        finish(err);
      });
      req.end();
    });

    proxyReq.on('error', (err) => finish(new Error(`Không kết nối được tới Proxy: ${err.message}`)));
    proxyReq.end();
  });
}

function cleanTikTokInput(raw) {
  let s = String(raw || '').trim();
  // Nếu dán trực tiếp mã Room ID (17-20 chữ số)
  if (/^\d{16,22}$/.test(s)) {
    return { username: s, directRoomId: s };
  }
  // Nếu dán full link tiktok.com/@username/live?...
  const atMatch = s.match(/tiktok\.com\/@([a-zA-Z0-9._-]+)/i);
  if (atMatch) {
    return { username: atMatch[1], directRoomId: null };
  }
  s = s.replace(/^@+/, '').split('/')[0].split('?')[0].trim();
  return { username: s, directRoomId: null };
}

async function resolveTikTokRoomIdViaProxy(username, proxyInfo) {
  // Phương án A: Gọi API api-live/user/room qua Proxy VN (nhẹ ~2KB)
  const apiUrl = `https://www.tiktok.com/api-live/user/room/?aid=1988&uniqueId=${encodeURIComponent(username)}&sourceType=54`;
  let apiErr = null;
  try {
    const res = await httpsGetViaProxy(apiUrl, proxyInfo, 12000);
    if (res.statusCode === 200 && res.body) {
      const json = JSON.parse(res.body);
      const user = json?.data?.user;
      const liveRoom = json?.data?.liveRoom;
      if (user?.secret === true) {
        const e = new Error('PRIVATE_ACCOUNT');
        e.code = 'PRIVATE_ACCOUNT';
        throw e;
      }
      if (user?.roomId) {
        if (liveRoom?.status === 4 || user?.status === 4) {
          const e = new Error('USER_OFFLINE');
          e.code = 'USER_OFFLINE';
          throw e;
        }
        return String(user.roomId);
      }
      if (user && (user.status === 4 || liveRoom?.status === 4 || user.roomId === '')) {
        const e = new Error('USER_OFFLINE');
        e.code = 'USER_OFFLINE';
        throw e;
      }
      if (json.statusCode === 10221 || json.statusCode === 10202) {
        const e = new Error('USER_NOT_FOUND');
        e.code = 'USER_NOT_FOUND';
        throw e;
      }
    }
  } catch (e) {
    if (e.code === 'PRIVATE_ACCOUNT' || e.code === 'USER_OFFLINE' || e.code === 'USER_NOT_FOUND') throw e;
    apiErr = e;
  }

  // Phương án B: Fallback đọc HTML SIGI_STATE qua Proxy VN
  try {
    const htmlUrl = `https://www.tiktok.com/@${encodeURIComponent(username)}/live`;
    const res = await httpsGetViaProxy(htmlUrl, proxyInfo, 12000);
    const match = (res.body || '').match(/<script id="SIGI_STATE" type="application\/json">(.*?)<\/script>/);
    if (match && match[1]) {
      const sigi = JSON.parse(match[1]);
      const info = sigi?.LiveRoom?.liveRoomUserInfo;
      if (info?.user?.secret === true) {
        const e = new Error('PRIVATE_ACCOUNT');
        e.code = 'PRIVATE_ACCOUNT';
        throw e;
      }
      const rid = info?.user?.roomId || info?.liveRoom?.roomId;
      if (rid) return String(rid);
      if (info?.liveRoom?.status === 4 || info?.user?.status === 4) {
        const e = new Error('USER_OFFLINE');
        e.code = 'USER_OFFLINE';
        throw e;
      }
    }
  } catch (e) {
    if (e.code === 'PRIVATE_ACCOUNT' || e.code === 'USER_OFFLINE' || e.code === 'USER_NOT_FOUND') throw e;
    if (!apiErr) apiErr = e;
  }

  throw apiErr || new Error('Không lấy được Room ID qua Proxy');
}

// Kiểm tra trạng thái Proxy (không lộ mật khẩu)
app.get('/api/proxy-status', (req, res) => {
  const raw = process.env.TIKTOK_PROXY || process.env.PROXY_URL || '';
  const parsed = parseProxyUrl(raw);
  res.json({
    proxyConfigured: !!parsed,
    proxyHost: parsed ? `${parsed.host}:${parsed.port}` : null,
    signApiKeyConfigured: !!(process.env.SIGN_API_KEY || process.env.EULER_API_KEY)
  });
});

// TikTok Connect (per room)
app.post('/api/tiktok/connect', (req, res) => {
  const rawUsername = req.body.username;
  if (!rawUsername) return res.status(400).json({ error: 'Vui lòng cung cấp TikTok Username' });

  const { username, directRoomId } = cleanTikTokInput(rawUsername);
  if (!username) return res.status(400).json({ error: 'TikTok Username không hợp lệ!' });

  const roomId = req.body.room || username;
  const room = getOrCreateRoom(roomId);
  room.tiktokUsername = username;

  if (room.tiktokConnection && (room.connectionStatus === 'connected' || room.connectionStatus === 'connecting')) {
    return res.json({ success: true, message: 'Đã kết nối sẵn', status: room.connectionStatus });
  }
  if (room.tiktokConnection) {
    try { room.tiktokConnection.disconnect(); } catch(e) {}
    room.tiktokConnection = null;
  }

  room.connectionStatus = 'connecting';
  io.to(roomId).emit('tiktok-status', { status: room.connectionStatus, username });

  // Trả HTTP ngay để UI hiện "Đang kết nối...", xử lý bất đồng bộ bên dưới
  res.json({ success: true, message: 'Đang kết nối...', status: room.connectionStatus });

  (async () => {
    try {
      const signApiKey = process.env.SIGN_API_KEY || process.env.EULER_API_KEY || undefined;
      const proxyInfo = parseProxyUrl(process.env.TIKTOK_PROXY || process.env.PROXY_URL || '');
      let resolvedRoomId = directRoomId || null;

      // Nếu đã cấu hình Proxy VN (TIKTOK_PROXY) → lấy Room ID qua Proxy VN sạch (chỉ ~2KB)
      if (!resolvedRoomId && proxyInfo) {
        try {
          resolvedRoomId = await resolveTikTokRoomIdViaProxy(username, proxyInfo);
          console.log(`[Proxy] Đã lấy Room ID của @${username} qua Proxy (${proxyInfo.host}): ${resolvedRoomId}`);
        } catch (proxyErr) {
          if (proxyErr.code === 'PRIVATE_ACCOUNT') {
            throw new Error('"secret":true');
          }
          if (proxyErr.code === 'USER_OFFLINE') {
            throw new Error("The requested user isn't online");
          }
          if (proxyErr.code === 'USER_NOT_FOUND') {
            throw new Error('user_not_found');
          }
          console.warn(`[Proxy] Lỗi lấy Room ID qua Proxy (${proxyErr.message}), thử kết nối trực tiếp...`);
        }
      }

      const connOptions = resolvedRoomId
        ? {
            fetchRoomInfoOnConnect: false,
            enableExtendedGiftInfo: false,
            ...(signApiKey ? { signApiKey } : {})
          }
        : {
            enableExtendedGiftInfo: true,
            ...(signApiKey ? { signApiKey } : {})
          };

      room.tiktokConnection = new TikTokLiveConnection(username, connOptions);

      // GIFT event (tương thích cả tiktok-live-connector v2.5+ proto v3 lẫn bản cũ + chống trùng lặp)
      if (!room.processedGifts) room.processedGifts = new Set();
      room.tiktokConnection.on(WebcastEvent.GIFT, data => {
        const userObj = data.user || {};
        const giftObj = data.gift || {};
        const detailsObj = data.giftDetails || {};
        const giftId = data.giftId || giftObj.id || null;
        const uniqueId = userObj.displayId || userObj.uniqueId || data.uniqueId || 'user';
        const nickname = userObj.nickname || data.nickname || uniqueId || 'Người xem';
        const profilePictureUrl =
          userObj.avatarThumb?.urlList?.[0] ||
          userObj.avatarThumb?.mUrls?.[0] ||
          userObj.avatarLarge?.urlList?.[0] ||
          data.profilePictureUrl ||
          null;
        const giftName =
          giftObj.name ||
          detailsObj.giftName ||
          data.giftName ||
          (giftId ? 'Gift_' + giftId : 'Gift');
        const rawDiamonds =
          giftObj.diamondCount ??
          detailsObj.diamondCount ??
          data.diamondCount;
        const diamondCount = (rawDiamonds !== undefined && rawDiamonds !== null && Number(rawDiamonds) > 0)
          ? Number(rawDiamonds)
          : 1;
        const repeatCount = Number(data.repeatCount || data.comboCount || 1);
        const giftType = giftObj.type ?? detailsObj.giftType ?? data.giftType ?? 1;
        const isStreak = (giftObj.combo === true) || (giftType === 1);
        const isStreakEnd = data.repeatEnd === 1 || data.repeatEnd === true || data.repeatEnd === 'true';
        const giftPictureUrl =
          giftObj.image?.urlList?.[0] ||
          giftObj.icon?.urlList?.[0] ||
          detailsObj.giftPictureUrl ||
          detailsObj.giftImage?.url?.[0] ||
          data.giftPictureUrl ||
          null;

        if (!isStreak || isStreakEnd) {
          const groupId = data.groupId || data.logId || data.msgId || `${uniqueId}_${giftId}_${repeatCount}_${Math.floor(Date.now() / 3000)}`;
          const dedupKey = `${uniqueId}_${giftId}_${groupId}_${repeatCount}`;
          if (room.processedGifts.has(dedupKey)) return;
          room.processedGifts.add(dedupKey);
          setTimeout(() => room.processedGifts.delete(dedupKey), 10000);

          io.to(roomId).emit('gift', {
            giftName,
            repeatCount,
            diamondCount,
            nickname,
            uniqueId,
            giftId,
            profilePictureUrl,
            giftPictureUrl
          });
        }
      });

      // CHAT event (tương thích v2.5+ dùng data.content và bản cũ dùng data.comment)
      room.tiktokConnection.on(WebcastEvent.CHAT, data => {
        const userObj = data.user || {};
        const uniqueId = userObj.displayId || userObj.uniqueId || data.uniqueId || 'user';
        const nickname = userObj.nickname || data.nickname || uniqueId || 'Người xem';
        const profilePictureUrl =
          userObj.avatarThumb?.urlList?.[0] ||
          userObj.avatarThumb?.mUrls?.[0] ||
          null;
        const comment = data.content || data.comment || '';
        if (!comment) return;
        io.to(roomId).emit('chat', { nickname, uniqueId, comment, profilePictureUrl });
      });

      // Viewer count (tương thích v2.5+ dùng data.total và bản cũ dùng data.viewerCount)
      room.tiktokConnection.on(WebcastEvent.ROOM_USER, data => {
        const viewerCount = Number(data.viewerCount ?? data.total ?? 0);
        io.to(roomId).emit('viewer-count', { viewerCount });
      });

      // Disconnect
      room.tiktokConnection.on(WebcastEvent.DISCONNECT, () => {
        room.connectionStatus = 'disconnected';
        io.to(roomId).emit('tiktok-status', { status: room.connectionStatus, username });
        io.to(roomId).emit('sys-log', { type: 'warning', text: `Đã mất kết nối tới Live của @${username}` });
        room.tiktokConnection = null;
      });

      const state = resolvedRoomId
        ? await room.tiktokConnection.connect(resolvedRoomId)
        : await room.tiktokConnection.connect();

      room.connectionStatus = 'connected';
      io.to(roomId).emit('tiktok-status', { status: room.connectionStatus, username, roomId: state.roomId || resolvedRoomId });
      io.to(roomId).emit('sys-log', { type: 'success', text: `Kết nối thành công tới Live của @${username} (Room: ${state.roomId || resolvedRoomId})` });

      // Fetch available gifts (optional, skipped safely if blocked)
      if (!resolvedRoomId) {
        try {
          room.tiktokConnection.getAvailableGifts().then(gifts => {
            if (gifts && gifts.length > 0) {
              const giftCatalog = gifts.map(g => ({
                id: g.id,
                name: g.name,
                diamonds: g.diamond_count || g.diamondCount || 0,
                imageUrl: g.image ? g.image.url_list?.[0] : (g.giftPictureUrl || g.icon?.url_list?.[0] || null)
              })).filter(g => g.imageUrl);
              io.to(roomId).emit('gift-catalog', giftCatalog);
              saveGiftCache(giftCatalog);
              console.log(`  🎁 Đã tải ${giftCatalog.length} quà với ảnh thật từ TikTok (đã cache)`);
            }
          }).catch(() => {});
        } catch(e) {}
      }
    } catch (err) {
      room.connectionStatus = 'disconnected';
      const rawErr = [
        err && err.message ? err.message : '',
        ...(Array.isArray(err && err.errors) ? err.errors.map(e => (e && e.message) ? e.message : String(e)) : [])
      ].join(' | ');
      console.error(`[TikTok Connect Error] @${username}:`, rawErr);
      let friendlyErr = '';
      if (rawErr.includes('"secret":true') || rawErr.includes('private')) {
        friendlyErr = `Tài khoản @${username} đang để chế độ Riêng tư! Hãy mở TikTok → Cài đặt → Quyền riêng tư → Tắt "Tài khoản riêng tư" rồi kết nối lại.`;
      } else if (/isn't online|not online|offline|live has ended|status":4/i.test(rawErr)) {
        friendlyErr = `Tài khoản @${username} hiện chưa bật Live! Hãy mở phát Live trên TikTok trước rồi bấm Kết Nối.`;
      } else if (/user_not_found|not found|404/i.test(rawErr)) {
        friendlyErr = `Không tìm thấy tài khoản @${username}. Vui lòng kiểm tra lại đúng TikTok ID (không có dấu cách).`;
      } else if (/Proxy/i.test(rawErr)) {
        friendlyErr = rawErr;
      } else if (/blocked|SIGI_STATE|429|rate|euler/i.test(rawErr)) {
        friendlyErr = `TikTok đang tạm chặn IP server hoặc @${username} chưa bật Live công khai. Vui lòng kiểm tra Proxy VN (TIKTOK_PROXY) và thử lại.`;
      } else {
        friendlyErr = err && err.message
          ? `Không thể kết nối tới @${username}: ${err.message}`
          : `Không thể kết nối tới @${username}. Hãy kiểm tra tài khoản đã bật Live công khai chưa.`;
      }
      io.to(roomId).emit('tiktok-status', { status: room.connectionStatus, username, error: friendlyErr });
      io.to(roomId).emit('sys-log', { type: 'error', text: friendlyErr });
      room.tiktokConnection = null;
    }
  })();
});

// TikTok Disconnect (per room)
app.post('/api/tiktok/disconnect', (req, res) => {
  const roomId = req.body.room || req.query.room;
  if (!roomId) return res.status(400).json({ error: 'Missing room' });
  const room = rooms.get(roomId);
  if (room && room.tiktokConnection) {
    try { room.tiktokConnection.disconnect(); } catch(e) {}
    room.tiktokConnection = null;
    room.connectionStatus = 'disconnected';
    io.to(roomId).emit('tiktok-status', { status: room.connectionStatus, username: roomId });
    io.to(roomId).emit('sys-log', { type: 'info', text: 'Đã chủ động ngắt kết nối Live' });
  }
  res.json({ success: true });
});

// Active rooms list
app.get('/api/rooms', (req, res) => {
  const roomList = [];
  rooms.forEach((room, id) => {
    roomList.push({
      id,
      status: room.connectionStatus,
      clients: room.clients.size
    });
  });
  res.json(roomList);
});

// Network info for OBS URL display
app.get('/api/network-info', (req, res) => {
  const lanIp = getLanIp();
  const host = req.get('host');
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const overlayUrl = host ? `${proto}://${host}/overlay.html` : `http://${lanIp}:${PORT}/overlay.html`;
  res.json({ lanIp, port: PORT, overlayUrl });
});

// Socket.IO (room-based)
io.on('connection', (socket) => {
  socket.on('join-room', (roomId) => {
    if (!roomId) return;
    // Leave previous room if any
    if (socket.currentRoom) {
      socket.leave(socket.currentRoom);
      const prevRoom = rooms.get(socket.currentRoom);
      if (prevRoom) {
        prevRoom.clients.delete(socket.id);
        if (prevRoom.clients.size === 0) {
          const roomToCleanup = prevRoom.id;
          prevRoom.cleanupTimer = setTimeout(() => cleanupRoom(roomToCleanup), ROOM_TIMEOUT);
        }
      }
    }
    socket.currentRoom = roomId;
    socket.join(roomId);
    const room = getOrCreateRoom(roomId);
    room.clients.add(socket.id);
    socket.emit('tiktok-status', { status: room.connectionStatus, username: room.tiktokUsername });
    console.log(`[Room] ${socket.id} joined room: ${roomId} (${room.clients.size} clients)`);
  });

  socket.on('play-state', (data) => {
    if (socket.currentRoom) {
      socket.to(socket.currentRoom).emit('play-state', data);
    }
  });

  socket.on('disconnect', () => {
    if (socket.currentRoom) {
      const room = rooms.get(socket.currentRoom);
      if (room) {
        room.clients.delete(socket.id);
        console.log(`[Room] ${socket.id} left room: ${socket.currentRoom} (${room.clients.size} clients)`);
        if (room.clients.size === 0) {
          const roomToCleanup = socket.currentRoom;
          room.cleanupTimer = setTimeout(() => cleanupRoom(roomToCleanup), ROOM_TIMEOUT);
        }
      }
    }
  });
});

// Auto-fetch gift catalog khi server khởi động (không cần live)
async function autoFetchGiftCatalog() {
  // Nếu đã có cache rồi thì không cần fetch lại
  const existing = loadGiftCache();
  if (existing && existing.length > 50) {
    console.log(`  🎁 Gift cache sẵn sàng: ${existing.length} quà có ảnh TikTok.\n`);
    return;
  }

  console.log('  🎁 Đang lấy danh sách quà TikTok (lần đầu)...');
  try {
    const tempConn = new TikTokLiveConnection('_placeholder_', { enableExtendedGiftInfo: true });
    const response = await tempConn.webClient.getJsonObjectFromWebcastApi('gift/list/', {
      aid: '1988',
      app_name: 'musical_ly',
      device_platform: 'web',
      browser_language: 'vi-VN',
    });

    const gifts = response?.data?.gifts;
    if (!gifts || gifts.length === 0) throw new Error('Empty gift list');

    const catalog = gifts
      .map(g => ({
        id: g.id,
        name: g.name,
        diamonds: g.diamond_count || g.diamondCount || 0,
        imageUrl: g.image?.url_list?.[0] || g.icon?.url_list?.[0] || null,
      }))
      .filter(g => g.name && g.imageUrl);

    saveGiftCache(catalog);
    console.log(`  ✅ Đã lấy ${catalog.length} quà TikTok với ảnh thật!\n`);
  } catch (err) {
    console.log(`  ⚠️ Không lấy được gift catalog: ${err.message}\n`);
  }
}

// Start server
const LAN_IP = getLanIp();
connectMongo(); // Kết nối MongoDB Atlas
server.listen(PORT, '0.0.0.0', () => {
  console.log('\n╔════════════════════════════════════════════════╗');
  console.log('║   🎵 TikTok Live Auto Music — Android Edition  ║');
  console.log('╠════════════════════════════════════════════════╣');
  console.log(`║  📱 Mở trên điện thoại: http://localhost:${PORT}   ║`);
  console.log(`║  💻 Mở từ máy khác:    http://${LAN_IP}:${PORT}  ║`);
  console.log(`║  📺 OBS Overlay URL:   http://${LAN_IP}:${PORT}/overlay.html  ║`);
  console.log(`║  📁 Thư mục nhạc: ${MUSIC_DIR}  ║`);
  console.log('╚════════════════════════════════════════════════╝\n');
  console.log('  ✅ Server sẵn sàng. Mở Chrome Android và truy cập URL trên!\n');
  
  // Debug: list music files
  try {
    const musicFiles = fs.readdirSync(MUSIC_DIR);
    console.log(`  📁 MUSIC_DIR = ${MUSIC_DIR}`);
    console.log(`  🎵 Tìm thấy ${musicFiles.length} file: ${musicFiles.join(', ') || '(trống)'}`);
  } catch(e) {
    console.log(`  ⚠️ Không thể đọc thư mục nhạc: ${e.message}`);
  }

  // Tự động fetch gift catalog sau 2 giây (không chặn server)
  setTimeout(() => autoFetchGiftCatalog(), 2000);
});
