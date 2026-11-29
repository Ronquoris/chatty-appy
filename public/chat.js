const socket = io();

let currentRoom = "general";
let tabs = {};
let adminList = [];
let roomSwitchTimer = null;
let isLoadingMore = false;

window.onload = () => {
  // Attach Event Listeners to avoid inline scripts (CSP)
  document.getElementById("login-btn")?.addEventListener("click", login);
  document.getElementById("register-btn")?.addEventListener("click", register);
  document.getElementById("send-btn")?.addEventListener("click", sendMessage);
  document.getElementById("disconnect-voice-btn")?.addEventListener("click", disconnectVoice);

  const msgInput = document.getElementById("msg");
  if (msgInput) {
    msgInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") sendMessage();
    });
  }
};

function login() {
  const username = document.getElementById("auth-username").value.trim();
  const password = document.getElementById("auth-password").value;
  if (!username || !password) {
    document.getElementById("auth-error").textContent = "Username and password required.";
    return;
  }
  socket.emit("login", { username, password });
}

function register() {
  const username = document.getElementById("auth-username").value.trim();
  const password = document.getElementById("auth-password").value;
  if (!username || !password) {
    document.getElementById("auth-error").textContent = "Username and password required.";
    return;
  }
  socket.emit("register", { username, password });
}

socket.on("login-error", (msg) => {
  document.getElementById("auth-error").style.color = "#ff4d4d";
  document.getElementById("auth-error").textContent = msg;
});

socket.on("register-error", (msg) => {
  document.getElementById("auth-error").style.color = "#ff4d4d";
  document.getElementById("auth-error").textContent = msg;
});

socket.on("register-success", () => {
  document.getElementById("auth-error").style.color = "#4dff4d";
  document.getElementById("auth-error").textContent = "Registration successful! You can now log in.";
  setTimeout(() => {
    document.getElementById("auth-error").style.color = "#ff4d4d";
    document.getElementById("auth-error").textContent = "";
  }, 3000);
});

socket.on("login-success", (data) => {
  // Backwards compatibility if server just sends string or the new object
  if (typeof data === "string") {
    myName = data;
  } else {
    myName = data.username;
    adminList = data.adminList || [];
  }
  document.getElementById("auth").style.display = "none";
  document.getElementById("app").style.display = "flex";
  socket.emit("join-room", "general");
});

socket.on("session-timeout", () => {
  alert("Session timed out due to inactivity. Please log in again.");
  window.location.reload();
});

function openRoom(label, room) {
  // Performance: Debounce rapid room switching
  if (roomSwitchTimer) clearTimeout(roomSwitchTimer);
  roomSwitchTimer = setTimeout(() => {
    currentRoom = room;
    isLoadingMore = false; // Reset pagination for new room
    document.getElementById("room-title").textContent = label;
    messages.innerHTML = "";
    socket.emit("join-room", room);
    addTab(label, room);
    highlightActiveChannel(room);
  }, 150);
}

function openDM(user) {
  if (roomSwitchTimer) clearTimeout(roomSwitchTimer);
  roomSwitchTimer = setTimeout(() => {
    const room = "dm_" + [myName, user].sort().join("_");
    currentRoom = room;
    document.getElementById("room-title").textContent = user;
    messages.innerHTML = "";
    socket.emit("join-dm", { from: myName, to: user });
    addTab(user, room);
    highlightActiveChannel(room);
  }, 150);
}

// Highlight active channel/DM in sidebar
function highlightActiveChannel(room) {
  document.querySelectorAll('#channels-list div, #active-dms-list div').forEach(el => {
    el.style.background = '';
    el.style.color = '';
  });
}

function addTab(label, room) {
  if (tabs[room]) return;
  tabs[room] = true;

  const t = document.createElement("div");
  t.className = "tab";
  t.textContent = label;
  t.onclick = () => openRoom(label, room);
  tabs.appendChild(t);
}

function sendMessage() {
  if (!msg.value) return;

  socket.emit("chat-message", {
    room: currentRoom,
    message: msg.value
  });

  msg.value = "";
}

socket.on("chat-message", (m) => {
  if (m.room !== currentRoom) return;

  const d = document.createElement("div");
  d.className = "message";
  d.id = "m" + m.id;
  const userSpan = document.createElement("b");
  userSpan.textContent = m.user;
  if (adminList.includes(m.user)) {
    userSpan.style.color = "orange";
  }

  const textSpan = document.createElement("span");
  textSpan.textContent = ": " + m.message + " ";

  const seenSpan = document.createElement("span");
  seenSpan.className = "seen";
  seenSpan.textContent = m.seen ? "✓✓" : "✓";

  d.appendChild(userSpan);
  d.appendChild(textSpan);
  d.appendChild(seenSpan);

  if (m.user === myName) {
    const delBtn = document.createElement("button");
    delBtn.onclick = () => delMsg(m.id);
    delBtn.textContent = "🗑️";
    d.appendChild(delBtn);
  }

  messages.appendChild(d);
  messages.scrollTop = messages.scrollHeight;

  if (m.user !== myName) {
    socket.emit("message-seen", { id: m.id });
  }
});

socket.on("message-seen", ({ id }) => {
  const el = document.querySelector(`#m${id} .seen`);
  if (el) el.textContent = "✓✓";
});

socket.on("delete-message", ({ id }) => {
  const el = document.getElementById("m" + id);
  if (el) el.remove();
});

document.getElementById("search-user").addEventListener("input", (e) => {
  const query = e.target.value.trim();
  if (query) {
    socket.emit("search-users", query);
  } else {
    document.getElementById("search-results").innerHTML = "";
  }
});

socket.on("search-results", (users) => {
  const resultsDiv = document.getElementById("search-results");
  resultsDiv.innerHTML = "";
  users.forEach(u => {
    const d = document.createElement("div");
    d.textContent = u;
    d.style.cursor = "pointer";
    d.onclick = () => {
      socket.emit("send-dm-request", u);
      document.getElementById("search-user").value = "";
      resultsDiv.innerHTML = "";
    };
    resultsDiv.appendChild(d);
  });
});

socket.on("dm-request-success", (msg) => {
  alert(msg);
});

socket.on("dm-request-error", (msg) => {
  alert(msg);
});

socket.on("pending-dm-requests", (requests) => {
  const reqList = document.getElementById("dm-requests-list");
  if (!reqList) return;
  reqList.innerHTML = "";

  requests.forEach(req => {
    addDMRequestToUI(req);
  });
});

socket.on("new-dm-request", (req) => {
  addDMRequestToUI(req);
});

function addDMRequestToUI(req) {
  const reqList = document.getElementById("dm-requests-list");
  if (!reqList) return;

  // Check if exists
  const existing = document.getElementById("dm-req-" + req.id);
  if (existing) return;

  const d = document.createElement("div");
  d.id = "dm-req-" + req.id;
  d.style.display = "flex";
  d.style.justifyContent = "space-between";
  d.style.alignItems = "center";
  d.style.marginBottom = "5px";
  d.style.fontSize = "0.9em";

  const span = document.createElement("span");
  span.textContent = req.sender;

  const btnDiv = document.createElement("div");

  const acceptBtn = document.createElement("button");
  acceptBtn.textContent = "✓";
  acceptBtn.style.padding = "2px 5px";
  acceptBtn.style.marginRight = "5px";
  acceptBtn.style.background = "#28a745";
  acceptBtn.style.color = "white";
  acceptBtn.style.border = "none";
  acceptBtn.style.borderRadius = "3px";
  acceptBtn.style.cursor = "pointer";
  acceptBtn.onclick = () => {
    socket.emit("accept-dm-request", req.id);
    d.remove();
  };

  const rejectBtn = document.createElement("button");
  rejectBtn.textContent = "✗";
  rejectBtn.style.padding = "2px 5px";
  rejectBtn.style.background = "#dc3545";
  rejectBtn.style.color = "white";
  rejectBtn.style.border = "none";
  rejectBtn.style.borderRadius = "3px";
  rejectBtn.style.cursor = "pointer";
  rejectBtn.onclick = () => {
    socket.emit("reject-dm-request", req.id);
    d.remove();
  };

  btnDiv.appendChild(acceptBtn);
  btnDiv.appendChild(rejectBtn);

  d.appendChild(span);
  d.appendChild(btnDiv);
  reqList.appendChild(d);
}

socket.on("accepted-dms-list", (users) => {
  const activeDms = document.getElementById("active-dms-list");
  if (!activeDms) return;
  activeDms.innerHTML = "";

  users.forEach(u => {
    const d = document.createElement("div");
    d.textContent = "💬 " + u;
    d.style.cursor = "pointer";
    d.style.marginBottom = "5px";
    d.onclick = () => {
      openDM(u);
    };
    activeDms.appendChild(d);
  });
});

socket.on("channels-update", (channels) => {
  const list = document.getElementById("channels-list");
  if (!list) return;
  list.innerHTML = "";

  channels.forEach(ch => {
    const d = document.createElement("div");
    const lockIcon = ch.is_private ? '&#128274; ' : '';
    const voiceIcon = ch.is_voice ? '&#128266; ' : '';

    d.innerHTML = lockIcon + voiceIcon + "# " + ch.name;
    d.style.cursor = "pointer";
    d.style.marginBottom = "5px";

    if (ch.is_voice) {
      d.onclick = () => joinVoiceChannel(ch.name);
    } else {
      d.onclick = () => openRoom("#" + ch.name, ch.name);
    }

    list.appendChild(d);
  });
});

socket.on("room-access-denied", (msg) => {
  alert(msg);
});

function delMsg(id) {
  socket.emit("delete-message", { id });
}

socket.on("load-messages", (rows) => {
  messages.innerHTML = "";

  // Performance: Collect unseen message IDs for batched seen update
  const unseenIds = [];

  rows.forEach(m => {
    const d = document.createElement("div");
    d.className = "message";
    d.id = "m" + m.id;

    const userSpan = document.createElement("b");
    userSpan.textContent = m.user;
    if (adminList.includes(m.user)) {
      userSpan.style.color = "orange";
    }

    const textSpan = document.createElement("span");
    textSpan.textContent = ": " + m.message + " ";

    const seenSpan = document.createElement("span");
    seenSpan.className = "seen";
    seenSpan.textContent = m.seen ? "✓✓" : "✓";

    d.appendChild(userSpan);
    d.appendChild(textSpan);
    d.appendChild(seenSpan);

    if (m.user === myName) {
      const delBtn = document.createElement("button");
      delBtn.onclick = () => delMsg(m.id);
      delBtn.textContent = "🗑️";
      d.appendChild(delBtn);
    }

    messages.appendChild(d);

    // Collect unseen messages from others
    if (m.user !== myName && !m.seen) {
      unseenIds.push(m.id);
    }
  });

  // Performance: Send one batched seen update instead of N individual emits
  if (unseenIds.length > 0) {
    socket.emit("batch-message-seen", { ids: unseenIds });
  }

  messages.scrollTop = messages.scrollHeight;
});

// Performance: Load older messages on scroll to top
const messagesEl = document.getElementById("messages");
if (messagesEl) {
  messagesEl.addEventListener("scroll", () => {
    if (messagesEl.scrollTop === 0 && !isLoadingMore) {
      const firstMsg = messagesEl.querySelector(".message");
      if (firstMsg) {
        const firstId = parseInt(firstMsg.id.replace("m", ""));
        isLoadingMore = true;
        socket.emit("load-more-messages", { room: currentRoom, beforeId: firstId });
      }
    }
  });
}

socket.on("more-messages", (rows) => {
  if (rows.length === 0) {
    isLoadingMore = true; // No more messages, stop requesting
    return;
  }
  isLoadingMore = false;

  const prevScrollHeight = messages.scrollHeight;

  rows.forEach(m => {
    const d = document.createElement("div");
    d.className = "message";
    d.id = "m" + m.id;

    const userSpan = document.createElement("b");
    userSpan.textContent = m.user;
    if (adminList.includes(m.user)) {
      userSpan.style.color = "orange";
    }

    const textSpan = document.createElement("span");
    textSpan.textContent = ": " + m.message + " ";

    const seenSpan = document.createElement("span");
    seenSpan.className = "seen";
    seenSpan.textContent = m.seen ? "✓✓" : "✓";

    d.appendChild(userSpan);
    d.appendChild(textSpan);
    d.appendChild(seenSpan);

    if (m.user === myName) {
      const delBtn = document.createElement("button");
      delBtn.onclick = () => delMsg(m.id);
      delBtn.textContent = "🗑️";
      d.appendChild(delBtn);
    }

    messages.insertBefore(d, messages.firstChild);
  });

  // Maintain scroll position after prepending
  messages.scrollTop = messages.scrollHeight - prevScrollHeight;
});

// ===============================
// 🎤 MESH WEBRTC VOICE LOGIC
// ===============================

const configuration = {
  iceServers: [{ urls: "stun:stun.l.google.com:19302" }]
};

let peers = {}; // Dictionary of RTCPeerConnections: socketId -> RTCPeerConnection
let localAudioStream = null;
let currentVoiceChannel = null;

async function joinVoiceChannel(roomName) {
  if (currentVoiceChannel === roomName) return; // Already in this room

  // Cleanup existing call if any
  disconnectVoice();

  try {
    localAudioStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    currentVoiceChannel = roomName;
    document.getElementById("disconnect-voice-btn").style.display = "inline-block";
    socket.emit("join-voice", roomName);
  } catch (err) {
    console.error("Microphone access denied:", err);
    alert("Microphone access is required for voice channels.");
  }
}

function disconnectVoice() {
  if (localAudioStream) {
    localAudioStream.getTracks().forEach(track => track.stop());
    localAudioStream = null;
  }

  // Close all peer connections
  for (let peerId in peers) {
    peers[peerId].close();
    delete peers[peerId];
  }

  // Remove all remote audio elements
  document.getElementById("audio-peers").innerHTML = "";

  currentVoiceChannel = null;
  document.getElementById("disconnect-voice-btn").style.display = "none";
  socket.emit("leave-voice");
}

function createPeerConnection(peerId) {
  const peerConnection = new RTCPeerConnection(configuration);

  // Add local audio track
  if (localAudioStream) {
    localAudioStream.getTracks().forEach(track => peerConnection.addTrack(track, localAudioStream));
  }

  // Handle incoming remote audio
  peerConnection.ontrack = (event) => {
    let audioEl = document.getElementById("audio-" + peerId);
    if (!audioEl) {
      audioEl = document.createElement("audio");
      audioEl.id = "audio-" + peerId;
      audioEl.autoplay = true;
      document.getElementById("audio-peers").appendChild(audioEl);
    }
    audioEl.srcObject = event.streams[0];
  };

  peerConnection.onicecandidate = (event) => {
    if (event.candidate) {
      socket.emit("voice-ice-candidate", { targetId: peerId, candidate: event.candidate });
    }
  };

  peers[peerId] = peerConnection;
  return peerConnection;
}

// Emitted by server when we join a voice room containing existing participants
socket.on("voice-peers", async (existingPeers) => {
  for (const peer of existingPeers) {
    const pc = createPeerConnection(peer.socketId);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    socket.emit("voice-offer", { targetId: peer.socketId, offer });
  }
});

// We receive an offer when someone new joins our voice room
socket.on("voice-offer", async ({ callerId, username, offer }) => {
  const pc = createPeerConnection(callerId);
  await pc.setRemoteDescription(new RTCSessionDescription(offer));
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  socket.emit("voice-answer", { targetId: callerId, answer });
});

socket.on("voice-answer", async ({ answererId, answer }) => {
  const pc = peers[answererId];
  if (pc) {
    await pc.setRemoteDescription(new RTCSessionDescription(answer));
  }
});

socket.on("voice-ice-candidate", async ({ senderId, candidate }) => {
  const pc = peers[senderId];
  if (pc) {
    await pc.addIceCandidate(new RTCIceCandidate(candidate));
  }
});

// When an existing peer leaves the voice room
socket.on("voice-peer-disconnected", (socketId) => {
  if (peers[socketId]) {
    peers[socketId].close();
    delete peers[socketId];
  }
  const audioEl = document.getElementById("audio-" + socketId);
  if (audioEl) audioEl.remove();
});
