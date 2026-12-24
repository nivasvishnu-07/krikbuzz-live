# Krikbuzz Live — Architecture

## System Overview

[Browser / Mobile Client]
|   HTTP (REST API)          WS (/ws?matchId=demo&since=)
v                            v
+--------------------------------------------------+
|         Node.js + Express + ws Server            |
|  - REST API (Auth, Scorecard, Predictions,       |
|    Chat, Ask-the-Match, Admin Simulate)          |
|  - Demo Match Simulator (1 ball / 3s)            |
|  - WebSocket Hub (in-memory per matchId)         |
|  - In-memory Chat Rate Limiter (5 msgs / 10s)    |
+------------------+-------------------+-----------+
|                   |
v                   v
[PostgreSQL on Render]    [Gemini API]
- users                   - Async commentary
- matches                 - Chat moderation
- balls (seq indexed)     - Grounded Q&A
- predictions
- chat_messages


## Data Model (PostgreSQL)
- **users:** `id`, `name`, `email` (unique), `password_hash`, `role` (`fan` | `admin`), `created_at`
- **matches:** `id` (PK), `title`, `team_a`, `team_b`, `status`, `created_at`
- **balls:** `id`, `match_id` (FK), `seq` (unique per match), `innings`, `over_num`, `ball_in_over`, `legal_ball`, `batsman`, `bowler`, `runs`, `extras`, `extra_type`, `is_wicket`, `wicket_text`, `commentary`, `created_at`
- **predictions:** `id`, `match_id` (FK), `user_id` (FK), `innings`, `over_num`, `bucket` (`0-5` | `6-10` | `11+`), `points`, `created_at` (unique per match/user/innings/over)
- **chat_messages:** `id`, `match_id` (FK), `user_id` (FK), `user_name`, `text`, `created_at`

## Key Design Decisions & Trade-Offs
1. **Sequence-Based WebSocket Replay (`since=<seq>`)**
   - Every ball has a monotonically increasing `seq` per match. On reconnect, the client sends its last seen `seq` and the server replays `SELECT * FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC` before streaming live updates.
   - *Trade-off:* Simple and reliable for a single server instance; ensures zero dropped deliveries on flaky mobile networks.

2. **Non-Blocking AI Commentary**
   - Ball events are written to PostgreSQL and broadcast immediately over WebSockets with fallback commentary. Gemini commentary runs asynchronously and broadcasts a follow-up `commentary` patch event.
   - *Trade-off:* Keeps real-time latency well under 1 second regardless of external AI API speed or rate limits.

3. **Strict AI Grounding**
   - `/api/matches/:id/ask` computes authoritative stats (`runs`, `wickets`, `overs`, `runRate`, `topScorer`, `topBowler`) from PostgreSQL and passes only that JSON to Gemini with instructions never to invent numbers.

4. **Scaling to 100,000+ Concurrent Fans**
   - Currently, the WebSocket hub and chat rate limiter live in memory on a single Node.js instance, and `scorecard`/`ask` aggregate from PostgreSQL directly.
   - At 100k concurrent fans, the first bottlenecks are single-process WebSocket fan-out and PostgreSQL read load. Next steps would be:
     - Multiple stateless app instances behind a load balancer
     - **Redis Pub/Sub** for cross-instance WebSocket broadcasting and shared rate limiting
     - Read caching in Redis for scorecards and leaderboards
     - Connection pooling (e.g., PgBouncer) and read replicas for PostgreSQL
