const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");
const sqlite3 = require("sqlite3").verbose();
const bcrypt = require("bcryptjs");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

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
    const defaultAdminUsername = "God";
    const defaultAdminPassword = await bcrypt.hash("Pass@123", 10);
    db.run(
      "INSERT OR IGNORE INTO users (username, password) VALUES (?, ?)",
      [defaultAdminUsername, defaultAdminPassword]
    );
  };
  createAdmin();
});

let users = {};
let voiceRooms = {}; // Maps roomName -> array of { socketId, username }

io.on("connection", (socket) => {

  // ===============================
  // USER AUTHENTICATION
  // ===============================
  socket.on("register", async ({ username, password }) => {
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

    // Search users by matching username, exclude self
    const sql = `SELECT username FROM users WHERE username LIKE ? AND username != ? LIMIT 10`;
    db.all(sql, [`%${query}%`, users[socket.id]], (err, rows) => {
      if (err) return socket.emit("search-results", []);
      socket.emit("search-results", rows.map(r => r.username));
    });
  });

  // ===============================
  // ADMIN SECTION
  // ===============================
  socket.on("admin-login", ({ username, password }) => {
    db.get("SELECT * FROM users WHERE username = ?", [username], async (err, row) => {
      if (err || !row || row.username !== "God") return socket.emit("admin-login-error", "Invalid admin credentials");

      const isMatch = await bcrypt.compare(password, row.password);
      if (!isMatch) return socket.emit("admin-login-error", "Invalid admin credentials");

      users[socket.id] = username;
      socket.emit("admin-login-success");
      sendChannelsToUser(socket.id, username, socket);
    });
  });

  socket.on("admin-get-users", () => {
    db.all("SELECT id, username FROM users", (err, rows) => {
      if (!err) socket.emit("admin-users-data", rows);
    });
  });

  socket.on("admin-delete-user", (userId) => {
    db.run("DELETE FROM users WHERE id = ? AND username != 'God'", [userId], () => {
      // Re-fetch users after deletion
      db.all("SELECT id, username FROM users", (err, rows) => {
        if (!err) socket.emit("admin-users-data", rows);
      });
    });
  });

  socket.on("admin-get-messages", () => {
    db.all("SELECT * FROM messages ORDER BY id DESC", (err, rows) => {
      if (!err) socket.emit("admin-messages-data", rows);
    });
  });

  socket.on("admin-delete-message", (msgId) => {
    db.run("DELETE FROM messages WHERE id = ?", [msgId], () => {
      io.emit("delete-message", { id: msgId }); // Notify clients
      // Re-fetch messages after deletion
      db.all("SELECT * FROM messages ORDER BY id DESC", (err, rows) => {
        if (!err) socket.emit("admin-messages-data", rows);
      });
    });
  });

  socket.on("admin-add-channel", ({ name, isPrivate, isVoice, selectedUsers }) => {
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

    if (username === "God") {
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

    if (user === "God" || data.room.startsWith('dm_')) {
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
    db.run(
      "UPDATE messages SET seen = 1 WHERE id = ?",
      [id],
      () => {
        io.emit("message-seen", { id });
      }
    );
  });

  // ===============================
  // DELETE MESSAGE
  // ===============================
  socket.on("delete-message", ({ id }) => {
    db.run("DELETE FROM messages WHERE id = ?", [id], () => {
      io.emit("delete-message", { id });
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
