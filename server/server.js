require("dotenv").config();

if (!process.env.ADMINS) {
  console.error("Missing ADMINS environment variable (format: user:password,user2:password2). Copy server/.env.example to server/.env and set it.");
  process.exit(1);
}
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");
const sqlite3 = require("sqlite3").verbose();
const bcrypt = require("bcryptjs");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");

const app = express();

// Security Headers (Fix #10, modified to allow Spline)
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "https://unpkg.com", "'unsafe-eval'", "'unsafe-inline'"], // unsafe-inline might be needed for spline
      scriptSrcElem: ["'self'", "https://unpkg.com", "'unsafe-inline'"],
      scriptSrcAttr: ["'unsafe-inline'"],
      connectSrc: ["'self'", "https://*", "wss://*", "ws://localhost:3000", "http://localhost:3000", "ws://ronitsarkar.in.net", "http://ronitsarkar.in.net"],
      imgSrc: ["'self'", "data:", "blob:", "https://*"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      workerSrc: ["'self'", "blob:"],
      childSrc: ["'self'", "blob:"],
    },
  },
}));

// Rate Limiting (Fix #6)
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 200, // Limit each IP to 200 requests per `window`
  message: "Too many requests from this IP, please try again later."
});
app.use(limiter);

const server = http.createServer(app);

// Explicit CORS (Fix #13)
const io = new Server(server, {
  cors: {
    origin: ["http://localhost:3000", "http://127.0.0.1:3000", "http://ronitsarkar.in.net", "https://ronitsarkar.in.net"],
    methods: ["GET", "POST"]
  }
});

// Serve public folder
app.use(express.static(path.join(__dirname, "../public")));

// ===============================
// 🗄️ DATABASE SETUP
// ===============================

const db = new sqlite3.Database("./chat.db");

// Performance: Enable WAL mode for concurrent reads during writes
db.run("PRAGMA journal_mode=WAL");
db.run("PRAGMA busy_timeout=5000");

db.serialize(() => {
  db.run(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user TEXT,
      message TEXT,
      room TEXT,
      seen INTEGER DEFAULT 0
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE,
      password TEXT
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS channels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE,
      is_private INTEGER DEFAULT 0,
      is_voice INTEGER DEFAULT 0
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS channel_members (
      channel_id INTEGER,
      username TEXT,
      PRIMARY KEY (channel_id, username)
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS dm_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sender TEXT,
      receiver TEXT,
      status TEXT CHECK(status IN ('pending', 'accepted', 'rejected')) DEFAULT 'pending',
      UNIQUE(sender, receiver)
    )
  `);

  // Handle migration gracefully if columns don't exist yet from a previous version
  db.run("ALTER TABLE channels ADD COLUMN is_private INTEGER DEFAULT 0", (err) => { /* ignore if exists */ });
  db.run("ALTER TABLE channels ADD COLUMN is_voice INTEGER DEFAULT 0", (err) => { /* ignore if exists */ });

  // Performance: Add indexes for frequent query patterns
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room)");
  db.run("CREATE INDEX IF NOT EXISTS idx_dm_requests_sender ON dm_requests(sender)");
  db.run("CREATE INDEX IF NOT EXISTS idx_dm_requests_receiver ON dm_requests(receiver)");
  db.run("CREATE INDEX IF NOT EXISTS idx_dm_requests_pair ON dm_requests(sender, receiver)");
  db.run("CREATE INDEX IF NOT EXISTS idx_channel_members_username ON channel_members(username)");
  db.run("CREATE INDEX IF NOT EXISTS idx_channel_members_channel ON channel_members(channel_id)");

  // Create default channels
  const defaultChannels = ["general", "gaming", "coding"];
  defaultChannels.forEach(ch => {
    db.run("INSERT OR IGNORE INTO channels (name) VALUES (?)", [ch]);
  });


  // Create admins from .env
  const createAdmins = async () => {
    const adminsList = process.env.ADMINS;

    const adminPairs = adminsList.split(',').map(s => s.trim()).filter(Boolean);
    for (const pair of adminPairs) {
      const parts = pair.split(':');
      if (parts.length >= 2) {
        const adminUsername = parts[0].trim();
        const rawPassword = parts.slice(1).join(':').trim(); // join back any extra colons in pass
        const adminPassword = await bcrypt.hash(rawPassword, 10);

        db.get("SELECT * FROM users WHERE username = ?", [adminUsername], (err, row) => {
          if (!row) {
            db.run(
              "INSERT INTO users (username, password) VALUES (?, ?)",
              [adminUsername, adminPassword]
            );
          } else {
            // Optional: update password to match .env if it already exists
            db.run("UPDATE users SET password = ? WHERE username = ?", [adminPassword, adminUsername]);
          }
        });
      }
    }
  };
  createAdmins();
});

let users = {}; // socketId -> username
let usernameToSockets = {}; // username -> Set of socketIds (reverse map for O(1) lookup)
let voiceRooms = {}; // Maps roomName -> array of { socketId, username }

// Helpers to keep both maps in sync
function trackUser(socketId, username) {
  users[socketId] = username;
  if (!usernameToSockets[username]) usernameToSockets[username] = new Set();
  usernameToSockets[username].add(socketId);
}

function untrackUser(socketId) {
  const username = users[socketId];
  if (username && usernameToSockets[username]) {
    usernameToSockets[username].delete(socketId);
    if (usernameToSockets[username].size === 0) delete usernameToSockets[username];
  }
  delete users[socketId];
}

function getSocketsForUser(username) {
  const ids = usernameToSockets[username];
  if (!ids) return [];
  const sockets = [];
  for (const id of ids) {
    const s = io.sockets.sockets.get(id);
    if (s) sockets.push(s);
  }
  return sockets;
}

// Debounced refreshAllChannels to prevent DB flood
let refreshTimer = null;
function debouncedRefreshAllChannels() {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    for (const [socketId, username] of Object.entries(users)) {
      const targetSocket = io.sockets.sockets.get(socketId);
      if (targetSocket) {
        sendChannelsToUser(socketId, username, targetSocket);
      }
    }
  }, 500);
}

// Session Timeout Checker (Fix #11)
setInterval(() => {
  const now = Date.now();
  for (let [id, socket] of io.sockets.sockets) {
    if (socket.lastActivity && now - socket.lastActivity > 30 * 60 * 1000) { // 30 mins
      socket.emit("session-timeout");
      socket.disconnect(true);
    }
  }
}, 60 * 1000); // check every minute

io.on("connection", (socket) => {
  socket.lastActivity = Date.now();

  // Track activity on any event
  socket.use((packet, next) => {
    socket.lastActivity = Date.now();
    next();
  });

  // ===============================
  // USER AUTHENTICATION
  // ===============================
  socket.on("register", async ({ username, password }) => {
    // Input validation (Fix #5)
    if (!username || username.length < 3 || username.length > 20) {
      return socket.emit("register-error", "Username must be between 3 and 20 characters.");
    }

    // Prevent registering usernames with 'admin'
    if (username.toLowerCase().includes('admin')) {
      return socket.emit("register-error", "Username cannot contain 'admin'.");
    }

    if (!password || password.length < 6) {
      return socket.emit("register-error", "Password must be at least 6 characters.");
    }

    db.get("SELECT * FROM users WHERE username = ?", [username], async (err, row) => {
      if (err) return socket.emit("register-error", "Database error");
      if (row) return socket.emit("register-error", "Username already exists");

      const hashedPassword = await bcrypt.hash(password, 10);
      db.run("INSERT INTO users (username, password) VALUES (?, ?)", [username, hashedPassword], function (err) {
        if (err) return socket.emit("register-error", "Failed to register user");
        socket.emit("register-success");
      });
    });
  });

  socket.on("login", ({ username, password }) => {
    db.get("SELECT * FROM users WHERE username = ?", [username], async (err, row) => {
      if (err || !row) return socket.emit("login-error", "Invalid username or password");

      const isMatch = await bcrypt.compare(password, row.password);
      if (!isMatch) return socket.emit("login-error", "Invalid username or password");

      trackUser(socket.id, username);

      // Send the admin list so frontend knows who to style orange
      socket.emit("login-success", { username, adminList: getAdminList() });

      // Send personalized channels and DM details
      sendChannelsToUser(socket.id, username, socket);
      sendDMRequestsToUser(username, socket);
      sendAcceptedDMsToUser(username, socket);
    });
  });

  function sendDMRequestsToUser(username, targetSocket) {
    db.all("SELECT * FROM dm_requests WHERE receiver = ? AND status = 'pending'", [username], (err, rows) => {
      if (!err && targetSocket) targetSocket.emit("pending-dm-requests", rows);
    });
  }

  function sendAcceptedDMsToUser(username, targetSocket) {
    db.all(`
      SELECT sender AS user FROM dm_requests WHERE receiver = ? AND status = 'accepted'
      UNION
      SELECT receiver AS user FROM dm_requests WHERE sender = ? AND status = 'accepted'
    `, [username, username], (err, rows) => {
      if (!err && targetSocket) {
        const users = rows.map(r => r.user);
        targetSocket.emit("accepted-dms-list", users);
      }
    });
  }

  function isAdmin(username) {
    if (!username) return false;
    const adminsList = process.env.ADMINS;
    const adminUsernames = adminsList.split(',').map(s => s.split(':')[0].trim());
    return adminUsernames.includes(username);
  }

  function getAdminList() {
    const adminsList = process.env.ADMINS;
    return adminsList.split(',').map(s => s.split(':')[0].trim());
  }

  // Helper to send correct channels to a specific socket
  function sendChannelsToUser(socketId, username, targetSocket) {
    if (isAdmin(username)) {
      db.all("SELECT * FROM channels", (err, rows) => {
        if (!err && targetSocket) targetSocket.emit("channels-update", rows);
      });
    } else {
      db.all(`
        SELECT c.* FROM channels c 
        LEFT JOIN channel_members cm ON c.id = cm.channel_id
        WHERE c.is_private = 0 OR cm.username = ?
      `, [username], (err, rows) => {
        if (!err && targetSocket) targetSocket.emit("channels-update", rows);
      });
    }
  }

  // Helper to refresh channels for all connected authenticated users
  function refreshAllChannels() {
    debouncedRefreshAllChannels();
  }

  socket.on("search-users", (query) => {
    if (!query) return socket.emit("search-results", []);

    // Strip SQL wildcards to prevent abuse (Fix #12)
    const safeQuery = query.replace(/[%_]/g, '');

    // Search users by matching username, exclude self
    const sql = `SELECT username FROM users WHERE username LIKE ? AND username != ? LIMIT 10`;
    db.all(sql, [`%${safeQuery}%`, users[socket.id]], (err, rows) => {
      if (err) return socket.emit("search-results", []);
      socket.emit("search-results", rows.map(r => r.username));
    });
  });

  // ===============================
  // ADMIN SECTION
  // ===============================

  // Helper to verify admin privileges
  function requireAdmin(socket, action) {
    const username = users[socket.id];
    if (!isAdmin(username)) {
      socket.emit("admin-error", "Unauthorized access. Admin privileges required.");
      return false;
    }
    return true;
  }

  socket.on("admin-login", ({ username, password }) => {
    db.get("SELECT * FROM users WHERE username = ?", [username], async (err, row) => {
      if (err || !row || !isAdmin(row.username)) return socket.emit("admin-login-error", "Invalid admin credentials");

      const isMatch = await bcrypt.compare(password, row.password);
      if (!isMatch) return socket.emit("admin-login-error", "Invalid admin credentials");

      trackUser(socket.id, username);
      socket.emit("admin-login-success");
      socket.emit("login-success", { username, adminList: getAdminList() }); // Ensure styling applies to admins directly logging into the panel if needed in the future
      sendChannelsToUser(socket.id, username, socket);
    });
  });

  socket.on("admin-get-users", () => {
    if (!requireAdmin(socket, "admin-get-users")) return;
    db.all("SELECT id, username FROM users", (err, rows) => {
      if (!err) socket.emit("admin-users-data", rows);
    });
  });

  socket.on("admin-delete-user", (userId) => {
    if (!requireAdmin(socket, "admin-delete-user")) return;

    // Prevent deleting admins from the panel
    db.get("SELECT username FROM users WHERE id = ?", [userId], (err, row) => {
      if (row && isAdmin(row.username)) {
        return; // Don't delete admins
      }
      db.run("DELETE FROM users WHERE id = ?", [userId], () => {
        // Re-fetch users after deletion
        db.all("SELECT id, username FROM users", (err, rows) => {
          if (!err) socket.emit("admin-users-data", rows);
        });
      });
    });
  });

  socket.on("admin-get-messages", () => {
    if (!requireAdmin(socket, "admin-get-messages")) return;
    db.all("SELECT * FROM messages ORDER BY id DESC", (err, rows) => {
      if (!err) socket.emit("admin-messages-data", rows);
    });
  });

  socket.on("admin-delete-message", (msgId) => {
    if (!requireAdmin(socket, "admin-delete-message")) return;
    db.run("DELETE FROM messages WHERE id = ?", [msgId], () => {
      io.emit("delete-message", { id: msgId }); // Notify clients
      // Re-fetch messages after deletion
      db.all("SELECT * FROM messages ORDER BY id DESC", (err, rows) => {
        if (!err) socket.emit("admin-messages-data", rows);
      });
    });
  });

  socket.on("admin-add-channel", ({ name, isPrivate, isVoice, selectedUsers }) => {
    if (!requireAdmin(socket, "admin-add-channel")) return;
    // Basic validation to prevent spaces/special chars in channel rooms if desired
    const normalized = name.replace(/\s+/g, '-').toLowerCase();
    const isPrivInt = isPrivate ? 1 : 0;
    const isVoiceInt = isVoice ? 1 : 0;

    db.run("INSERT INTO channels (name, is_private, is_voice) VALUES (?, ?, ?)", [normalized, isPrivInt, isVoiceInt], function (err) {
      if (!err && isPrivate && selectedUsers && selectedUsers.length > 0) {
        const channelId = this.lastID;
        const stmt = db.prepare("INSERT INTO channel_members (channel_id, username) VALUES (?, ?)");
        selectedUsers.forEach(u => stmt.run([channelId, u]));
        stmt.finalize(() => refreshAllChannels());
      } else {
        refreshAllChannels();
      }
    });
  });

  socket.on("admin-delete-channel", (channelId) => {
    if (!requireAdmin(socket, "admin-delete-channel")) return;
    db.run("DELETE FROM channels WHERE id = ?", [channelId], () => {
      db.run("DELETE FROM channel_members WHERE channel_id = ?", [channelId], () => {
        refreshAllChannels();
      });
    });
  });

  // ===============================
  // JOIN ROOM + LOAD OLD MESSAGES
  // ===============================
  socket.on("join-room", (roomName) => {
    const rawName = roomName.startsWith('#') ? roomName.substring(1) : roomName;
    const username = users[socket.id];

    if (isAdmin(username)) {
      joinChannelAndLoadMessages(socket, rawName);
      return;
    }

    // Verify access
    db.get(`
      SELECT c.* FROM channels c 
      LEFT JOIN channel_members cm ON c.id = cm.channel_id 
      WHERE c.name = ? AND (c.is_private = 0 OR cm.username = ?)
    `, [rawName, username], (err, row) => {
      if (row || roomName === "general") {
        // Allow general anyway as fallback, though it should be in DB as public
        joinChannelAndLoadMessages(socket, rawName);
      } else {
        socket.emit("room-access-denied", "You do not have permission to join this room.");
      }
    });
  });

  function joinChannelAndLoadMessages(socket, room) {
    socket.join(room);
    // Performance: Paginated message loading (latest 50)
    const offset = 0;
    db.all(
      "SELECT * FROM messages WHERE room = ? ORDER BY id DESC LIMIT 50 OFFSET ?",
      [room, offset],
      (err, rows) => {
        if (!err) {
          // Reverse to show oldest-first in the UI
          socket.emit("load-messages", rows.reverse());
        }
      }
    );
  }

  socket.on("join-dm", ({ from, to }) => {
    if (isAdmin(from) || isAdmin(to)) {
      proceedJoinDM(from, to, socket);
      return;
    }
    // Verify an accepted DM request exists
    db.get(`
      SELECT * FROM dm_requests 
      WHERE ((sender = ? AND receiver = ?) OR (sender = ? AND receiver = ?)) AND status = 'accepted'
    `, [from, to, to, from], (err, row) => {
      if (row) {
        proceedJoinDM(from, to, socket);
      } else {
        socket.emit("room-access-denied", "You must have an accepted DM request to message this user.");
      }
    });
  });

  function proceedJoinDM(from, to, socket) {
    const room = "dm_" + [from, to].sort().join("_");
    socket.join(room);

    db.all(
      "SELECT * FROM messages WHERE room = ? ORDER BY id ASC",
      [room],
      (err, rows) => {
        if (!err) {
          socket.emit("load-messages", rows);
        }
      }
    );
  }

  // ===============================
  // DM REQUESTS
  // ===============================
  socket.on("send-dm-request", (receiver) => {
    const sender = users[socket.id];
    if (!sender || sender === receiver) return;

    db.get("SELECT * FROM users WHERE username = ?", [receiver], (err, row) => {
      if (err || !row) return socket.emit("dm-request-error", "User not found.");

      db.get("SELECT * FROM dm_requests WHERE (sender = ? AND receiver = ?) OR (sender = ? AND receiver = ?)", [sender, receiver, receiver, sender], (err, existing) => {
        if (existing) {
          if (existing.status === 'accepted') return socket.emit("dm-request-error", "You are already connected with this user.");
          if (existing.status === 'pending') return socket.emit("dm-request-error", "A request already exists between you and this user.");
          // If rejected, allow re-sending? For now, yes, we can update it to pending.
          db.run("UPDATE dm_requests SET status = 'pending', sender = ?, receiver = ? WHERE id = ?", [sender, receiver, existing.id], function () {
            notifyReceiverOfNewRequest(receiver, { id: existing.id, sender, receiver, status: 'pending' });
            socket.emit("dm-request-success", `Request sent to ${receiver}.`);
          });
        } else {
          db.run("INSERT INTO dm_requests (sender, receiver, status) VALUES (?, ?, 'pending')", [sender, receiver], function (err) {
            if (err) return socket.emit("dm-request-error", "Failed to send request.");
            socket.emit("dm-request-success", `Request sent to ${receiver}.`);
            notifyReceiverOfNewRequest(receiver, { id: this.lastID, sender, receiver, status: 'pending' });
          });
        }
      });
    });
  });

  function notifyReceiverOfNewRequest(receiver, requestObj) {
    // Performance: O(1) lookup instead of iterating all users
    for (const targetSocket of getSocketsForUser(receiver)) {
      targetSocket.emit("new-dm-request", requestObj);
    }
  }

  socket.on("accept-dm-request", (requestId) => {
    const receiver = users[socket.id];
    if (!receiver) return;

    db.get("SELECT * FROM dm_requests WHERE id = ? AND receiver = ?", [requestId, receiver], (err, req) => {
      if (req && req.status === 'pending') {
        db.run("UPDATE dm_requests SET status = 'accepted' WHERE id = ?", [requestId], () => {
          sendAcceptedDMsToUser(receiver, socket);
          // Performance: O(1) lookup to notify sender
          for (const targetSocket of getSocketsForUser(req.sender)) {
            sendAcceptedDMsToUser(req.sender, targetSocket);
          }
        });
      }
    });
  });

  socket.on("reject-dm-request", (requestId) => {
    const receiver = users[socket.id];
    if (!receiver) return;

    db.run("UPDATE dm_requests SET status = 'rejected' WHERE id = ? AND receiver = ?", [requestId, receiver], () => {
      sendDMRequestsToUser(receiver, socket); // refresh list
    });
  });

  // ===============================
  // SEND MESSAGE (STORE IN DB)
  // ===============================
  socket.on("chat-message", (data) => {
    const user = users[socket.id];
    if (!user) return; // Must be logged in

    // Message Validation (Fix #9)
    if (!data.message || typeof data.message !== "string" || data.message.trim().length === 0) return;
    if (data.message.length > 2000) return; // Cap length

    const rawName = data.room.startsWith('#') ? data.room.substring(1) : data.room;

    const insertMsg = () => {
      db.run(
        "INSERT INTO messages (user, message, room) VALUES (?, ?, ?)",
        [user, data.message, rawName], // store without # for consistency if you prefer, or keep data.room. Using rawName here.
        function (err) {
          if (!err) {
            const message = {
              id: this.lastID,
              user,
              message: data.message,
              room: data.room,
              seen: 0
            };
            io.to(rawName).emit("chat-message", message);
          }
        }
      );
    };

    if (isAdmin(user)) {
      insertMsg();
      return;
    }

    if (data.room.startsWith('dm_')) {
      const parts = data.room.replace('dm_', '').split('_');
      if (parts.length === 2) {
        const otherUser = parts[0] === user ? parts[1] : parts[0];
        db.get(`
          SELECT * FROM dm_requests 
          WHERE ((sender = ? AND receiver = ?) OR (sender = ? AND receiver = ?)) AND status = 'accepted'
        `, [user, otherUser, otherUser, user], (err, row) => {
          if (row) insertMsg();
        });
      }
      return;
    }

    db.get(`
      SELECT c.* FROM channels c 
      LEFT JOIN channel_members cm ON c.id = cm.channel_id 
      WHERE c.name = ? AND(c.is_private = 0 OR cm.username = ?)
              `, [rawName, user], (err, row) => {
      if (row) insertMsg();
    });
  });

  // ===============================
  // MESSAGE SEEN
  // ===============================
  socket.on("message-seen", ({ id }) => {
    const user = users[socket.id];
    if (!user) return;

    // Ownership/Participation Validation (Fix #8)
    db.get("SELECT * FROM messages WHERE id = ? AND user != ?", [id, user], (err, msg) => {
      if (!msg) return;
      db.run("UPDATE messages SET seen = 1 WHERE id = ?", [id], () => {
        // Performance: Scope broadcast to room instead of all sockets
        io.to(msg.room).emit("message-seen", { id });
      });
    });
  });

  // Performance: Batched seen updates — mark many messages seen in one go
  socket.on("batch-message-seen", ({ ids }) => {
    const user = users[socket.id];
    if (!user || !Array.isArray(ids) || ids.length === 0) return;
    // Cap batch size to prevent abuse
    const batch = ids.slice(0, 100);
    const placeholders = batch.map(() => '?').join(',');
    db.run(
      `UPDATE messages SET seen = 1 WHERE id IN (${placeholders}) AND user != ?`,
      [...batch, user],
      function (err) {
        if (!err && this.changes > 0) {
          // Get the room from the first message to scope the broadcast
          db.get("SELECT room FROM messages WHERE id = ?", [batch[0]], (err, row) => {
            if (row) {
              batch.forEach(id => io.to(row.room).emit("message-seen", { id }));
            }
          });
        }
      }
    );
  });

  // ===============================
  // DELETE MESSAGE
  // ===============================
  socket.on("delete-message", ({ id }) => {
    const user = users[socket.id];
    if (!user) return;

    // Ownership check (Fix #7)
    db.get("SELECT user, room FROM messages WHERE id = ?", [id], (err, row) => {
      if (err || !row) return;
      if (row.user === user || isAdmin(user)) {
        db.run("DELETE FROM messages WHERE id = ?", [id], () => {
          // Performance: Scope broadcast to room instead of all sockets
          io.to(row.room).emit("delete-message", { id });
        });
      }
    });
  });

  // ===============================
  // 🎤 MULTI-PEER VOICE SIGNALING
  // ===============================
  socket.on("join-voice", (roomName) => {
    // Clean up if already in a room
    leaveVoiceRoom(socket.id);

    // Initialize room array if not exists
    if (!voiceRooms[roomName]) {
      voiceRooms[roomName] = [];
    }

    // Add user to room
    voiceRooms[roomName].push({ socketId: socket.id, username: users[socket.id] });

    // Tell the new user about all existing users in the room so they can intitiate offers
    const existingPeers = voiceRooms[roomName].filter(peer => peer.socketId !== socket.id);
    socket.emit("voice-peers", existingPeers);
  });

  socket.on("leave-voice", () => {
    leaveVoiceRoom(socket.id);
  });

  socket.on("voice-offer", ({ targetId, offer }) => {
    socket.to(targetId).emit("voice-offer", { callerId: socket.id, username: users[socket.id], offer });
  });

  socket.on("voice-answer", ({ targetId, answer }) => {
    socket.to(targetId).emit("voice-answer", { answererId: socket.id, answer });
  });

  socket.on("voice-ice-candidate", ({ targetId, candidate }) => {
    socket.to(targetId).emit("voice-ice-candidate", { senderId: socket.id, candidate });
  });

  function leaveVoiceRoom(socketId) {
    for (const roomName in voiceRooms) {
      const room = voiceRooms[roomName];
      const index = room.findIndex(peer => peer.socketId === socketId);
      if (index !== -1) {
        room.splice(index, 1);
        // notify remaining peers that someone left
        room.forEach(peer => {
          io.to(peer.socketId).emit("voice-peer-disconnected", socketId);
        });
        if (room.length === 0) {
          delete voiceRooms[roomName];
        }
        break; // A socket is only in one voice room at a time
      }
    }
  }

  // Performance: Load older messages on scroll-up
  socket.on("load-more-messages", ({ room, beforeId }) => {
    const rawName = room.startsWith('#') ? room.substring(1) : room;
    db.all(
      "SELECT * FROM messages WHERE room = ? AND id < ? ORDER BY id DESC LIMIT 50",
      [rawName, beforeId],
      (err, rows) => {
        if (!err) {
          socket.emit("more-messages", rows.reverse());
        }
      }
    );
  });

  socket.on("disconnect", () => {
    leaveVoiceRoom(socket.id);
    untrackUser(socket.id);
  });

});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
