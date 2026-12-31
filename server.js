const express = require('express');
const multer = require('multer');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const zlib = require('zlib');

const app = express();
const PORT = process.env.PORT || 3000;
const DB_PATH = path.join(__dirname, 'videos.json');
const USERS_PATH = path.join(__dirname, 'users.json');
const STREAMS_DIR = path.join(__dirname, 'public', 'streams');
fs.mkdirSync(STREAMS_DIR, { recursive: true });
fs.mkdirSync(path.join(__dirname, 'uploads'), { recursive: true });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/hls.js', express.static(path.join(__dirname, 'node_modules', 'hls.js', 'dist', 'hls.min.js')));
const upload = multer({ dest: 'uploads/' });


function makePng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  let pos = 0;
  for (let y = 0; y < size; y++) {
    raw[pos++] = 0;
    for (let x = 0; x < size; x++) {
      const nx = x / size;
      const ny = y / size;
      const inPlay = nx >= 0.35 && nx <= 0.75 && Math.abs(ny - 0.5) <= (0.75 - nx) * 0.65;
      raw[pos++] = inPlay ? 255 : 22;
      raw[pos++] = inPlay ? 59 : 22;
      raw[pos++] = inPlay ? 92 : 26;
      raw[pos++] = 255;
    }
  }
  const crcTable = new Uint32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    return c >>> 0;
  });
  const chunk = (tag, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(tag), data]);
    let crc = 0xffffffff;
    for (let i = 0; i < body.length; i++) crc = crcTable[(crc ^ body[i]) & 0xff] ^ (crc >>> 8);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
    return Buffer.concat([len, body, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

app.get('/icon-192.png', (req, res) => res.type('image/png').send(makePng(192)));
app.get('/icon-512.png', (req, res) => res.type('image/png').send(makePng(512)));

function readJson(filePath) {
  return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : [];
}

function writeJson(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

let videos = readJson(DB_PATH);
let users = readJson(USERS_PATH);
const sessions = new Map();

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function getUserFromRequest(req) {
  const auth = req.headers.authorization || '';
  const token = auth.replace('Bearer ', '').trim();
  return sessions.get(token) || null;
}

app.post('/api/signup', (req, res) => {
  const username = (req.body.username || '').trim();
  const password = (req.body.password || '').trim();

  if (username.length < 2 || password.length < 4) {
    return res.status(400).json({ error: 'Username (2+ chars) and password (4+ chars) required.' });
  }
  if (users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
    return res.status(400).json({ error: 'Username is already taken.' });
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const newUser = {
    id: Date.now().toString(),
    username,
    salt,
    passwordHash: hashPassword(password, salt)
  };

  users.push(newUser);
  writeJson(USERS_PATH, users);

  const token = crypto.randomBytes(24).toString('hex');
  const sessionUser = { id: newUser.id, username: newUser.username };
  sessions.set(token, sessionUser);

  res.json({ token, user: sessionUser });
});

app.post('/api/login', (req, res) => {
  const username = (req.body.username || '').trim();
  const password = (req.body.password || '').trim();

  const user = users.find((u) => u.username.toLowerCase() === username.toLowerCase());
  if (!user || hashPassword(password, user.salt) !== user.passwordHash) {
    return res.status(401).json({ error: 'Invalid username or password.' });
  }

  const token = crypto.randomBytes(24).toString('hex');
  const sessionUser = { id: user.id, username: user.username };
  sessions.set(token, sessionUser);

  res.json({ token, user: sessionUser });
});

app.get('/api/me', (req, res) => {
  const user = getUserFromRequest(req);
  res.json({ user });
});

app.get('/api/videos', (req, res) => {
  const user = getUserFromRequest(req);
  const filtered = videos.map((v) => ({
    ...v,
    comments: (v.comments || []).filter((c) => {
      if (!c.privateTo) return true;
      if (!user) return false;
      return v.ownerId === user.id || user.username.toLowerCase() === c.privateTo.toLowerCase();
    })
  }));
  res.json(filtered);
});

app.post('/api/videos/:id/view', (req, res) => {
  const video = videos.find((v) => v.id === req.params.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });

  video.views = (video.views || 0) + 1;
  writeJson(DB_PATH, videos);
  res.json({ views: video.views });
});

app.post('/api/videos/:id/like', (req, res) => {
  const video = videos.find((v) => v.id === req.params.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });

  video.likes = (video.likes || 0) + 1;
  writeJson(DB_PATH, videos);
  res.json({ likes: video.likes });
});

app.post('/api/videos/:id/comments', (req, res) => {
  const video = videos.find((v) => v.id === req.params.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });

  const loggedInUser = getUserFromRequest(req);
  const author = loggedInUser ? loggedInUser.username : (req.body.author || 'Guest').trim();
  const text = (req.body.text || '').trim();
  const privateTo = (req.body.privateTo || '').trim();
  if (!text) return res.status(400).json({ error: 'Comment cannot be empty' });

  video.comments = video.comments || [];
  video.comments.unshift({
    id: Date.now().toString(),
    author,
    text,
    privateTo: privateTo || null,
    date: new Date().toLocaleDateString()
  });

  writeJson(DB_PATH, videos);

  const visible = video.comments.filter((c) => {
    if (!c.privateTo) return true;
    if (!loggedInUser) return false;
    return video.ownerId === loggedInUser.id || loggedInUser.username.toLowerCase() === c.privateTo.toLowerCase();
  });
  res.json(visible);
});

app.patch('/api/videos/:id', (req, res) => {
  const user = getUserFromRequest(req);
  const video = videos.find((v) => v.id === req.params.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });

  if (!user || video.ownerId !== user.id) {
    return res.status(403).json({ error: 'You can only rename your own videos.' });
  }

  if (req.body.title && req.body.title.trim()) {
    video.title = req.body.title.trim();
    writeJson(DB_PATH, videos);
  }
  res.json(video);
});

app.delete('/api/videos/:id', (req, res) => {
  const user = getUserFromRequest(req);
  const index = videos.findIndex((v) => v.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Video not found' });

  const video = videos[index];
  if (!user || video.ownerId !== user.id) {
    return res.status(403).json({ error: 'You can only delete your own videos.' });
  }

  videos.splice(index, 1);
  writeJson(DB_PATH, videos);

  if (video.streamUrl.startsWith('/streams/')) {
    const folderPath = path.join(STREAMS_DIR, video.id);
    if (fs.existsSync(folderPath)) {
      fs.rmSync(folderPath, { recursive: true, force: true });
    }
  }

  res.json({ success: true });
});

app.post('/api/upload', upload.single('video'), (req, res) => {
  const user = getUserFromRequest(req);
  if (!user) {
    if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    return res.status(401).json({ error: 'Please log in or sign up to upload videos.' });
  }

  if (!req.file) {
    return res.status(400).json({ error: 'No video file uploaded.' });
  }

  const videoId = Date.now().toString();
  const title = (req.body.title || req.file.originalname).trim();
  const outputDir = path.join(STREAMS_DIR, videoId);
  fs.mkdirSync(outputDir, { recursive: true });

  const outputPath = path.join(outputDir, 'index.m3u8');
  const thumbPath = path.join(outputDir, 'thumb.jpg');

  const thumbProcess = spawn('ffmpeg', [
    '-i', req.file.path,
    '-ss', '00:00:01',
    '-vframes', '1',
    '-q:v', '2',
    thumbPath
  ]);

  thumbProcess.on('close', () => {
    const ffmpeg = spawn('ffmpeg', [
      '-i', req.file.path,
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-c:a', 'aac',
      '-hls_time', '4',
      '-hls_list_size', '0',
      '-f', 'hls',
      outputPath
    ]);

    ffmpeg.on('error', () => {
      if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(500).json({ error: 'FFmpeg failed to start.' });
    });

    ffmpeg.on('close', (code) => {
      if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);

      if (code !== 0) {
        return res.status(500).json({ error: 'FFmpeg failed to process video.' });
      }

      const newVideo = {
        id: videoId,
        ownerId: user.id,
        title,
        channel: user.username,
        views: 1,
        likes: 0,
        comments: [],
        thumbnail: fs.existsSync(thumbPath) ? `/streams/${videoId}/thumb.jpg` : '',
        streamUrl: `/streams/${videoId}/index.m3u8`
      };

      videos.unshift(newVideo);
      writeJson(DB_PATH, videos);
      res.json(newVideo);
    });
  });
});

app.listen(PORT, () => {
  console.log(`PMCast v4.0 App is live at http://localhost:${PORT}`);
});
