# Krikbuzz Live — Real-Time AI Cricket Match Centre

A mobile-first, real-time cricket match web application built with Node.js, Express, WebSockets, PostgreSQL, and the Gemini API.

## Live Demo & Repository
- **Live App:** https://krikbuzz-live-rg8n.onrender.com
- **Repository:** https://github.com/nivasvishnu-07/krikbuzz-live

## Features
- **Live Scoreboard & Ball-by-Ball Feed:** Always-live `demo` match simulator emitting a new delivery every 3 seconds with automatic WebSocket broadcast.
- **Sequence-Based Replay:** Reconnecting clients pass `since=<seq>` on `/ws` so missed deliveries are replayed from PostgreSQL in ascending order.
- **Auth & Roles:** JWT authentication with fan signup/login and a seeded admin account for manual simulation.
- **Over Predictions & Leaderboard:** Users lock a runs bucket (`0-5`, `6-10`, `11+`) before an over starts; predictions are auto-scored when the over finishes (10 pts exact, 3 pts adjacent).
- **Rate-Limited Fan Chat with AI Moderation:** Max 5 messages per 10 seconds per user; Gemini API moderation blocks abusive content with HTTP `422`.
- **Grounded AI Q&A ("Ask the Match"):** Answers strictly from computed match facts in PostgreSQL so numbers are never hallucinated.
- **Non-Blocking AI Commentary:** Ball events broadcast immediately over WebSockets; Gemini commentary updates asynchronously.

## Setup (Local)
1. Clone the repository:
   ```bash
   git clone https://github.com/nivasvishnu-07/krikbuzz-live.git

