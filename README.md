# CampusFinds — Campus Lost & Found Hub

A full-stack campus lost-and-found application built with Node.js, Express, PostgreSQL, Google Sign-In, and vanilla HTML/CSS/JavaScript.

## Railway environment variables

- `DATABASE_URL` — Railway PostgreSQL connection URL
- `GOOGLE_CLIENT_ID` — Google OAuth 2.0 web client ID
- `JWT_SECRET` — long random secret used to sign sessions
- `NODE_ENV=production`
- `PORT` — usually supplied automatically by Railway

## Local development

```sh
npm install
npm start
```

The app is available at `http://localhost:3000`.