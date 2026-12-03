# Seat Hold Service

Zero-dependency Node.js implementation of a 500-seat event hold system:
- **One seat per person** (enforced via `userSeat` HashMap)
- **5-minute hold session** (payment retries allowed within 5 minutes; released automatically on expiry)
- **Zero external dependencies** (Node.js built-in `http`, `crypto`, `test`, `assert`)

## One Command to Run Tests

```bash
npm test
```

Runs:
1. Single-user hold, failed payment retry within 5 minutes, and confirmation
2. One-seat-per-person enforcement
3. 5-minute hold expiry and seat release
4. 700-request concurrent HTTP rush (600 unique users + 100 duplicate requests for 500 seats)

## Run the Server

```bash
npm start
```

Example `curl` flow:

```bash
# 1. Check availability
curl http://127.0.0.1:8000/seats

# 2. Hold a seat (creates a 5-minute session)
curl -X POST http://127.0.0.1:8000/holds \
  -H "Content-Type: application/json" \
  -d '{"userId": "alice"}'

# 3. Simulate failed payment (hold remains active for 5 min)
curl -X POST http://127.0.0.1:8000/confirm \
  -H "Content-Type: application/json" \
  -d '{"userId": "alice", "sessionId": "<sessionId>", "paymentSuccess": false}'

# 4. Confirm with successful payment
curl -X POST http://127.0.0.1:8000/confirm \
  -H "Content-Type: application/json" \
  -d '{"userId": "alice", "sessionId": "<sessionId>", "paymentSuccess": true}'
```

See [DESIGN.md](./DESIGN.md) for the architecture, data model, trade-offs, and 10x scaling notes.
