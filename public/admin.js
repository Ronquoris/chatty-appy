const socket = io();

// ===============================
// ADMIN AUTHENTICATION
// ===============================

document.addEventListener("DOMContentLoaded", () => {
    document.getElementById("admin-login-btn")?.addEventListener("click", adminLogin);
    document.getElementById("add-channel-btn")?.addEventListener("click", addChannel);
    document.getElementById("is-private-checkbox")?.addEventListener("change", togglePrivateUI);

    const authPasswordField = document.getElementById("auth-password");
    if (authPasswordField) {
        authPasswordField.addEventListener("keydown", (e) => {
            if (e.key === "Enter") adminLogin();
        });
    }
});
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

socket.on("session-timeout", () => {
    alert("Admin session timed out due to inactivity.");
    window.location.reload();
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

        const textSpan = document.createElement("span");
        textSpan.style.marginRight = "15px";
        textSpan.innerHTML = `${lockIcon}${voiceIcon}# ${ch.name}`;

        const delBtn = document.createElement("button");
        delBtn.className = "btn-danger";
        delBtn.style.padding = "2px 5px";
        delBtn.textContent = "Delete";
        delBtn.addEventListener("click", () => deleteChannel(ch.id));

        item.appendChild(textSpan);
        item.appendChild(delBtn);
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

        item.innerHTML = `
      <span><b>ID:</b> ${u.id} | <b>User:</b> <span class="safe-username"></span></span>
    `;
        item.querySelector('.safe-username').textContent = u.username;

        if (u.username === "God") {
            const rootSpan = document.createElement("span");
            rootSpan.style.color = "#888";
            rootSpan.style.fontSize = "0.8em";
            rootSpan.textContent = "Root Admin";
            item.appendChild(rootSpan);
        } else {
            const delBtn = document.createElement("button");
            delBtn.className = "btn-danger";
            delBtn.textContent = "Delete User";
            delBtn.addEventListener("click", () => deleteUser(u.id));
            item.appendChild(delBtn);
        }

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
        <b>ID:</b> ${m.id} | <b>Room:</b> ${m.room} | <b>Form:</b> <span class="safe-user"></span> <br>
        <span style="color:#aaa;" class="safe-msg"></span>
      </span>
    `;
        item.querySelector('.safe-user').textContent = m.user;
        item.querySelector('.safe-msg').textContent = `"${m.message}"`;

        const delBtn = document.createElement("button");
        delBtn.className = "btn-danger";
        delBtn.textContent = "Delete Msg";
        delBtn.addEventListener("click", () => deleteMessage(m.id));
        item.appendChild(delBtn);

        list.appendChild(item);
    });
});

function deleteMessage(id) {
    if (confirm("Are you sure you want to delete this message?")) {
        socket.emit("admin-delete-message", id);
    }
}
