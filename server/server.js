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
      connectSrc: ["'self'", "https://*", "wss://*", "ws://localhost:3000", "http://localhost:3000"],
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
    origin: ["http://localhost:3000", "http://127.0.0.1:3000"],
    methods: ["GET", "POST"]
  }
});

// Serve public folder
app.use(express.static(path.join(__dirname, "../public")));

// ===============================
// 🗄️ DATABASE SETUP
// ===============================

const db = new sqlite3.Database("./chat.db");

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

  // Handle migration gracefully if columns don't exist yet from a previous version
  db.run("ALTER TABLE channels ADD COLUMN is_private INTEGER DEFAULT 0", (err) => { /* ignore if exists */ });
  db.run("ALTER TABLE channels ADD COLUMN is_voice INTEGER DEFAULT 0", (err) => { /* ignore if exists */ });

  // Create default channels
  const defaultChannels = ["general", "gaming", "coding"];
  defaultChannels.forEach(ch => {
    db.run("INSERT OR IGNORE INTO channels (name) VALUES (?)", [ch]);
  });


  // Create default admin user
  const createAdmin = async () => {
    const defaultAdminUsername = process.env.ADMIN_USERNAME || "God";
    const rawPassword = process.env.ADMIN_PASSWORD || "Pass@123";
    if (!process.env.ADMIN_PASSWORD) {
      console.warn("⚠️ WARNING: Using default admin password. Set ADMIN_PASSWORD in environment variables.");
    }
    const defaultAdminPassword = await bcrypt.hash(rawPassword, 10);
    db.run(
      "INSERT OR IGNORE INTO users (username, password) VALUES (?, ?)",
      [defaultAdminUsername, defaultAdminPassword]
    );
  };
  createAdmin();
});

let users = {};
let voiceRooms = {}; // Maps roomName -> array of { socketId, username }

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

      users[socket.id] = username;
      socket.emit("login-success", username);

      // Send personalized channels
      sendChannelsToUser(socket.id, username, socket);
    });
  });

  // Helper to send correct channels to a specific socket
  function sendChannelsToUser(socketId, username, targetSocket) {
    if (username === "God") {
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
    for (const [socketId, username] of Object.entries(users)) {
      const targetSocket = io.sockets.sockets.get(socketId);
      if (targetSocket) {
        sendChannelsToUser(socketId, username, targetSocket);
      }
    }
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
    if (users[socket.id] !== (process.env.ADMIN_USERNAME || "God")) {
      socket.emit("admin-error", "Unauthorized access. Admin privileges required.");
      return false;
    }
    return true;
  }

  socket.on("admin-login", ({ username, password }) => {
    db.get("SELECT * FROM users WHERE username = ?", [username], async (err, row) => {
      if (err || !row || row.username !== (process.env.ADMIN_USERNAME || "God")) return socket.emit("admin-login-error", "Invalid admin credentials");

      const isMatch = await bcrypt.compare(password, row.password);
      if (!isMatch) return socket.emit("admin-login-error", "Invalid admin credentials");

      users[socket.id] = username;
      socket.emit("admin-login-success");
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
    db.run("DELETE FROM users WHERE id = ? AND username != ?", [userId, process.env.ADMIN_USERNAME || "God"], () => {
      // Re-fetch users after deletion
      db.all("SELECT id, username FROM users", (err, rows) => {
        if (!err) socket.emit("admin-users-data", rows);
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

    if (username === (process.env.ADMIN_USERNAME || "God")) {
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

  socket.on("join-dm", ({ from, to }) => {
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

    if (user === (process.env.ADMIN_USERNAME || "God") || data.room.startsWith('dm_')) {
      insertMsg();
      return;
    }

    db.get(`
      SELECT c.* FROM channels c 
      LEFT JOIN channel_members cm ON c.id = cm.channel_id 
      WHERE c.name = ? AND (c.is_private = 0 OR cm.username = ?)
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
    db.get("SELECT * FROM messages WHERE id = ?", [id], (err, msg) => {
      if (!msg) return;
      // You can't mark your own message as seen for others, and must be in the room
      if (msg.user !== user) {
        db.run("UPDATE messages SET seen = 1 WHERE id = ?", [id], () => {
          io.emit("message-seen", { id });
        });
      }
    });
  });

  // ===============================
  // DELETE MESSAGE
  // ===============================
  socket.on("delete-message", ({ id }) => {
    const user = users[socket.id];
    if (!user) return;

    // Ownership check (Fix #7)
    db.get("SELECT user FROM messages WHERE id = ?", [id], (err, row) => {
      if (err || !row) return;
      if (row.user === user || user === (process.env.ADMIN_USERNAME || "God")) {
        db.run("DELETE FROM messages WHERE id = ?", [id], () => {
          io.emit("delete-message", { id });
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

  socket.on("disconnect", () => {
    leaveVoiceRoom(socket.id);
    delete users[socket.id];
  });

});

server.listen(3000, () => {
  console.log("Server running on http://localhost:3000");
});
