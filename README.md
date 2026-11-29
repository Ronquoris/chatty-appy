# Chatty Appy

A real-time chat and voice app built with Node.js, Express, Socket.IO and WebRTC, with a SQLite database.

## Features

- **Real-time messaging** in public and private channels over Socket.IO
- **Direct messages** that start with a request the other person accepts or rejects
- **Read receipts** for messages
- **Voice rooms**: several people can talk at once over WebRTC peer-to-peer connections, with the server handling signalling (offers, answers and ICE candidates)
- **Admin dashboard** to manage users, messages and channels, including private and voice channels
- **Security basics**: bcrypt password hashing, Helmet security headers and rate limiting

## Tech stack

| Part | Technology |
| --- | --- |
| Server | Node.js, Express, Socket.IO |
| Database | SQLite |
| Voice | WebRTC (mesh), Socket.IO signalling |
| Front end | HTML, CSS, vanilla JavaScript |

## Run it locally

```bash
cd server
npm install
cp .env.example .env   # then set your own admin username and password
npm start
```

Open http://localhost:3000 for the chat and http://localhost:3000/admin.html for the admin panel.

The server will not start without the `ADMINS` variable, so there is never a default admin password. The SQLite database is created automatically on first run.

## Project structure

```
server/   Express + Socket.IO server and database setup
public/   Chat and admin front end (served by the server)
```
