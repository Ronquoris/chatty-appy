const socket = io();

// ===============================
// ADMIN AUTHENTICATION
// ===============================
function adminLogin() {
    const username = document.getElementById("auth-username").value.trim();
    const password = document.getElementById("auth-password").value;

    if (!username || !password) {
        showError("Username and password required.");
        return;
    }

    socket.emit("admin-login", { username, password });
}

function showError(msg) {
    const errEl = document.getElementById("auth-error");
    errEl.textContent = msg;
}

socket.on("admin-login-error", (msg) => {
    showError(msg);
});

socket.on("admin-login-success", () => {
    document.getElementById("auth").style.display = "none";
    document.getElementById("admin-app").style.display = "flex";

    // Fetch initial data
    socket.emit("admin-get-users");
    socket.emit("admin-get-messages");
    // We don't have an admin-get-channels, but sending a dummy login or waiting for the broadcast isn't enough.
    // Let's rely on the fact that any login triggers a channel fetch for that socket. So we can just listen to channels-update
});

// ===============================
// ADMIN DASHBOARD LOGIC
// ===============================

// CHANNELS
socket.on("channels-update", (channels) => {
    const list = document.getElementById("channels-list");
    if (!list) return;
    list.innerHTML = "";

    channels.forEach(ch => {
        const item = document.createElement("div");
        item.className = "admin-item";
        item.style.flex = "0 1 auto";
        const lockIcon = ch.is_private ? '&#128274; ' : '';
        const voiceIcon = ch.is_voice ? '&#128266; ' : '';
        item.innerHTML = `
      <span style="margin-right: 15px;">${lockIcon}${voiceIcon}# ${ch.name}</span>
      <button class="btn-danger" style="padding: 2px 5px;" onclick="deleteChannel(${ch.id})">Delete</button>
    `;
        list.appendChild(item);
    });
});

function togglePrivateUI() {
    const isChecked = document.getElementById("is-private-checkbox").checked;
    document.getElementById("private-users-selection").style.display = isChecked ? "flex" : "none";
}

function addChannel() {
    const input = document.getElementById("new-channel-name");
    const name = input.value.trim();
    const isPrivate = document.getElementById("is-private-checkbox").checked;
    const isVoice = document.getElementById("is-voice-checkbox").checked;
    const checkboxes = document.querySelectorAll('.private-user-cb:checked');
    const selectedUsers = Array.from(checkboxes).map(cb => cb.value);

    if (name) {
        socket.emit("admin-add-channel", { name, isPrivate, isVoice, selectedUsers });
        input.value = "";
        document.getElementById("is-private-checkbox").checked = false;
        document.getElementById("is-voice-checkbox").checked = false;
        togglePrivateUI();
        document.querySelectorAll('.private-user-cb').forEach(cb => cb.checked = false);
    }
}

function deleteChannel(id) {
    if (confirm("Delete this channel?")) {
        socket.emit("admin-delete-channel", id);
    }
}

// USERS
socket.on("admin-users-data", (users) => {
    const list = document.getElementById("users-list");
    list.innerHTML = "";

    const privateUsersDiv = document.getElementById("private-users-selection");
    if (privateUsersDiv) privateUsersDiv.innerHTML = "";

    users.forEach(u => {
        // Populate Dashboard List
        const item = document.createElement("div");
        item.className = "admin-item";
        item.dataset.username = u.username.toLowerCase(); // Store lowercase username for easy filtering

        // Prevent deleting the main admin
        const deleteBtn = u.username === "God"
            ? `<span style="color:#888; font-size: 0.8em;">Root Admin</span>`
            : `<button class="btn-danger" onclick="deleteUser(${u.id})">Delete User</button>`;

        item.innerHTML = `
      <span><b>ID:</b> ${u.id} | <b>User:</b> ${u.username}</span>
      ${deleteBtn}
    `;
        list.appendChild(item);

        // Populate Private Channel User Checkboxes
        if (u.username !== "God" && privateUsersDiv) {
            const lbl = document.createElement("label");
            lbl.style.cursor = "pointer";
            lbl.style.background = "#444";
            lbl.style.padding = "2px 6px";
            lbl.style.borderRadius = "4px";
            lbl.style.fontSize = "0.9em";
            lbl.innerHTML = `<input type="checkbox" class="private-user-cb" value="${u.username}"> ${u.username}`;
            privateUsersDiv.appendChild(lbl);
        }
    });
});

function deleteUser(id) {
    if (confirm("Are you sure you want to delete this user?")) {
        socket.emit("admin-delete-user", id);
    }
}

// Client-side user search filter
document.getElementById("search-admin-users").addEventListener("input", (e) => {
    const query = e.target.value.toLowerCase().trim();
    const items = document.querySelectorAll("#users-list .admin-item");

    items.forEach(item => {
        const username = item.dataset.username || "";
        if (username.includes(query)) {
            item.style.display = "flex";
        } else {
            item.style.display = "none";
        }
    });
});

// MESSAGES
socket.on("admin-messages-data", (msgs) => {
    const list = document.getElementById("messages-list");
    list.innerHTML = "";

    msgs.forEach(m => {
        const item = document.createElement("div");
        item.className = "admin-item";
        item.innerHTML = `
      <span>
        <b>ID:</b> ${m.id} | <b>Room:</b> ${m.room} | <b>Form:</b> ${m.user} <br>
        <span style="color:#aaa;">"${m.message}"</span>
      </span>
      <button class="btn-danger" onclick="deleteMessage(${m.id})">Delete Msg</button>
    `;
        list.appendChild(item);
    });
});

function deleteMessage(id) {
    if (confirm("Are you sure you want to delete this message?")) {
        socket.emit("admin-delete-message", id);
    }
}
