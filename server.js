/**
 * HOH Unified WebSocket Server (Zero-Trust Hardened)
 * Supports: body, team, foyer, future rooms
 */

import WebSocket, { WebSocketServer } from "ws";
import http from "http";
import crypto from "crypto";

const PORT = process.env.PORT || 10000;
const JWT_SECRET = process.env.HOH_JWT_SECRET || "";
const BROADCAST_SECRET = process.env.HOH_BROADCAST_SECRET || "";
const ALLOWED_ORIGINS = new Set([
    "https://dev.heartofhope777.site",
    "https://heartofhope777.org",
    "https://www.heartofhope777.org",
]);

// -----------------------------
// HMAC-SHA256 JWT VERIFIER (Zero external deps, matches standard PHP HS256 JWT)
// -----------------------------
function verifyJwt(token, secret) {
    if (!token || !secret) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const [headerB64, payloadB64, sigB64] = parts;
    const expectedSig = crypto
        .createHmac("sha256", secret)
        .update(`${headerB64}.${payloadB64}`)
        .digest("base64url");

    const sigBuf = Buffer.from(sigB64);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        return null;
    }

    try {
        const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
        const now = Math.floor(Date.now() / 1000);
        if (payload.exp && now >= payload.exp) return null;
        return payload;
    } catch {
        return null;
    }
}

// -----------------------------
// ROOM → CLIENTS MAP
// -----------------------------
const rooms = new Map();

function ensureRoom(room) {
    if (!rooms.has(room)) {
        rooms.set(room, new Set());
    }
    return rooms.get(room);
}

function broadcast(room, payload) {
    const message = JSON.stringify(payload);
    const roomSet = rooms.get(room);
    if (!roomSet) return;

    roomSet.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(message);
        }
    });
}

// -----------------------------
// HTTP SERVER (Healthcheck + Authenticated /broadcast)
// -----------------------------
const server = http.createServer((req, res) => {
    // 1. Render health check
    if (req.method === "GET" && (req.url === "/" || req.url === "/health")) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("OK");
        return;
    }

    // 2. Authenticated PHP -> Render broadcast webhook
    if (req.method === "POST" && req.url === "/broadcast") {
        const incomingSecret = req.headers["x-broadcast-secret"] || "";
        const validSecret =
            BROADCAST_SECRET.length > 0 &&
            incomingSecret.length === BROADCAST_SECRET.length &&
            crypto.timingSafeEqual(Buffer.from(incomingSecret), Buffer.from(BROADCAST_SECRET));

        if (!validSecret) {
            res.writeHead(401, { "Content-Type": "text/plain" });
            res.end("Unauthorized");
            return;
        }

        let body = "";
        req.on("data", (chunk) => {
            body += chunk;
            if (body.length > 65536) req.destroy(); // Prevent payload flood
        });

        req.on("end", () => {
            try {
                const payload = JSON.parse(body);
                const room = payload.room;

                if (room) {
                    broadcast(room, payload);
                    console.log(`📢 Broadcast to room "${room}"`);
                }

                res.writeHead(200, { "Content-Type": "text/plain" });
                res.end("OK");
            } catch (err) {
                console.error("❌ Broadcast error:", err);
                res.writeHead(400, { "Content-Type": "text/plain" });
                res.end("Invalid JSON");
            }
        });
        return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
});

const wss = new WebSocketServer({ server });

// -----------------------------
// ON NEW CONNECTION
// -----------------------------
wss.on("connection", (ws, req) => {
    // 1. Verify Origin
    const origin = req.headers.origin || "";
    if (origin && !ALLOWED_ORIGINS.has(origin)) {
        console.warn("❌ Rejected origin:", origin);
        ws.close(1008, "Invalid origin");
        return;
    }

    const parsed = new URL(req.url, "ws://localhost");
    const token = parsed.searchParams.get("token");
    const requestedRoom = parsed.searchParams.get("rooms") || parsed.searchParams.get("room");

    // 2. Verify JWT & Room Scope
    const claims = verifyJwt(token, JWT_SECRET);
    if (!claims) {
        console.warn("❌ Invalid or expired JWT");
        ws.close(1008, "Unauthorized");
        return;
    }

    // Enforce that the JWT actually authorizes the requested room
    const allowedRoom = claims.room || requestedRoom;
    if (!requestedRoom || allowedRoom !== requestedRoom) {
        console.warn(`❌ Room mismatch: requested=${requestedRoom}, allowed=${allowedRoom}`);
        ws.close(1008, "Forbidden room");
        return;
    }

    ws.isAlive = true;
    ws.user = claims;
    ws.on("pong", () => {
        ws.isAlive = true;
    });

    const roomSet = ensureRoom(requestedRoom);
    roomSet.add(ws);
    console.log(`🔌 Connected user=${claims.sub || "unknown"} → Room: ${requestedRoom}`);

    // 3. Client WS messages: keep persisted CRUD strictly via PHP API; allow only ephemeral events
    ws.on("message", (data) => {
        let msg;
        try {
            msg = JSON.parse(data);
        } catch {
            return;
        }
        if (!msg || typeof msg !== "object") return;

        switch (msg.type) {
            case "typing":
            case "presence":
                broadcast(requestedRoom, {
                    type: msg.type,
                    user: claims.name || claims.sub || "Member",
                    isTyping: Boolean(msg.isTyping),
                });
                break;

            default:
                // Reject client-side message:new/update/delete so bots can't spoof unpersisted chat
                console.warn(`⚠️ Blocked direct WS write type="${msg.type}" from user=${claims.sub}`);
        }
    });

    ws.on("close", () => {
        roomSet.delete(ws);
        console.log(`🔌 Disconnected from room: ${requestedRoom}`);
    });
});

// -----------------------------
// HEARTBEAT TO PREVENT RENDER IDLE DROPS
// -----------------------------
const heartbeat = setInterval(() => {
    wss.clients.forEach((ws) => {
        if (ws.isAlive === false) return ws.terminate();
        ws.isAlive = false;
        ws.ping();
    });
}, 30000);

wss.on("close", () => clearInterval(heartbeat));

server.listen(PORT, () => {
    console.log(`🚀 HOH WebSocket server running on port ${PORT}`);
});
