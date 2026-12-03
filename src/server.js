import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SeatHoldError, SeatHoldService } from "./seatHoldService.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const indexHtmlPath = path.join(__dirname, "..", "public", "index.html");

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new SeatHoldError("Invalid JSON body.", "INVALID_JSON", 400));
      }
    });
    req.on("error", reject);
  });
}

export function createServer(service = new SeatHoldService()) {
  return http.createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/") {
        const html = fs.readFileSync(indexHtmlPath, "utf-8");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": Buffer.byteLength(html),
        });
        return res.end(html);
      }

      if (req.method === "GET" && req.url === "/health") {
        return sendJson(res, 200, { status: "ok" });
      }

      if (req.method === "GET" && req.url === "/seats") {
        return sendJson(res, 200, service.getSummary());
      }

      if (req.method === "POST" && req.url === "/holds") {
        const body = await readJson(req);
        const hold = service.holdSeat(body.userId);
        return sendJson(res, 201, hold);
      }

      if (req.method === "POST" && req.url === "/confirm") {
        const body = await readJson(req);
        const result = service.payAndConfirm(body.userId, body.sessionId, {
          paymentSuccess: body.paymentSuccess !== false,
        });
        return sendJson(res, 200, result);
      }

      return sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      if (err instanceof SeatHoldError) {
        return sendJson(res, err.status, {
          error: err.message,
          code: err.code,
          ...(err.expiresAt ? { expiresAt: err.expiresAt } : {}),
        });
      }
      return sendJson(res, 500, { error: "Internal server error" });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 8000);
  const host = process.env.HOST || "0.0.0.0";
  const server = createServer();
  server.listen(port, host, () => {
    console.log(`Seat hold server listening on http://${host}:${port}`);
  });
}
