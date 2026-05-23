const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: '*' }
});

const rooms = {};
const PROFILE_STORE_PATH = path.join(__dirname, 'profile-store.json');
const PROFILE_BACKUP_DIR = path.join(__dirname, 'profile-store-backups');
const PROFILE_BACKUP_LIMIT = 10;
let profileWriteTimer = null;

function loadProfileStore() {
    try {
        if (!fs.existsSync(PROFILE_STORE_PATH)) {
            return { version: 1, users: {} };
        }
        const raw = fs.readFileSync(PROFILE_STORE_PATH, 'utf8');
        const parsed = JSON.parse(raw || '{}');
        if (parsed && typeof parsed === 'object' && parsed.users && typeof parsed.users === 'object') {
            return { version: 1, users: parsed.users };
        }
    } catch (error) {
        console.warn('讀取雲端存檔失敗，改用空資料:', error.message);
    }
    return { version: 1, users: {} };
}

const profileStore = loadProfileStore();

function scheduleProfileStoreWrite() {
    if (profileWriteTimer) clearTimeout(profileWriteTimer);
    profileWriteTimer = setTimeout(() => {
        profileWriteTimer = null;
        try {
            rotateProfileBackups();
            fs.writeFileSync(PROFILE_STORE_PATH, JSON.stringify(profileStore, null, 2), 'utf8');
        } catch (error) {
            console.error('寫入雲端存檔失敗:', error.message);
        }
    }, 250);
}

function rotateProfileBackups() {
    if (!fs.existsSync(PROFILE_STORE_PATH)) return;

    fs.mkdirSync(PROFILE_BACKUP_DIR, { recursive: true });

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = path.join(PROFILE_BACKUP_DIR, `profile-store-${stamp}.json`);
    fs.copyFileSync(PROFILE_STORE_PATH, backupPath);

    const files = fs.readdirSync(PROFILE_BACKUP_DIR)
        .filter(name => name.startsWith('profile-store-') && name.endsWith('.json'))
        .map(name => ({
            name,
            fullPath: path.join(PROFILE_BACKUP_DIR, name),
            mtime: fs.statSync(path.join(PROFILE_BACKUP_DIR, name)).mtimeMs
        }))
        .sort((a, b) => b.mtime - a.mtime);

    const expired = files.slice(PROFILE_BACKUP_LIMIT);
    expired.forEach(file => {
        try {
            fs.unlinkSync(file.fullPath);
        } catch (error) {
            console.warn('刪除舊備份失敗:', file.name, error.message);
        }
    });
}

function sanitizeText(value, maxLen = 64) {
    return String(value || '')
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, maxLen);
}

function sanitizeKeySegment(value, fallback = 'guest') {
    const clean = sanitizeText(value, 64)
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '');
    return clean || fallback;
}

function getIdentityKey(identity = {}) {
    const accountId = sanitizeKeySegment(identity.accountId, '');
    const nickname = sanitizeKeySegment(identity.nickname, 'guest');
    if (accountId) return `acc:${accountId}`;
    if (nickname) return `nick:${nickname}`;
    return 'nick:guest';
}

function cloneJson(value) {
    try {
        return JSON.parse(JSON.stringify(value ?? null));
    } catch {
        return null;
    }
}

function normalizeProfilePayload(payload = {}) {
    const progression = cloneJson(payload.progression);
    const homeActivity = cloneJson(payload.homeActivity);
    const lastUpdatedAt = Number(payload.lastUpdatedAt || Date.now());
    return {
        progression: progression && typeof progression === 'object' ? progression : null,
        homeActivity: homeActivity && typeof homeActivity === 'object' ? homeActivity : null,
        lastUpdatedAt: Number.isFinite(lastUpdatedAt) ? lastUpdatedAt : Date.now()
    };
}

function getStoredProfile(identity = {}) {
    const key = getIdentityKey(identity);
    const row = profileStore.users[key] || null;
    return { key, row };
}

function saveStoredProfile(identity = {}, payload = {}) {
    const { key, row } = getStoredProfile(identity);
    const normalized = normalizeProfilePayload(payload);
    const existingUpdated = Number(row?.lastUpdatedAt || 0);

    if (existingUpdated > normalized.lastUpdatedAt) {
        return { key, row, skipped: true };
    }

    const record = {
        accountId: sanitizeText(identity.accountId, 128),
        nickname: sanitizeText(identity.nickname, 64) || '修仙者',
        progression: normalized.progression,
        homeActivity: normalized.homeActivity,
        lastUpdatedAt: normalized.lastUpdatedAt
    };

    profileStore.users[key] = record;
    scheduleProfileStoreWrite();
    return { key, row: record, skipped: false };
}

const CHAR_FACTIONS = {
    li: 'finance',
    lamp: 'finance',
    hua: 'food',
    chef: 'food',
    door: 'delivery',
    cat: 'delivery',
    gossip: 'social',
    auntie: 'social'
};

const DYNAMIC_EVENTS = [
    { type: 'wind', text: '輿論風向改變了！', color: '#00FFFF', duration: 40000 },
    { type: '404', text: '伺服器不穩定！404 區域出現！', color: '#AAAAAA', duration: 25000 },
    { type: 'market', text: '股市崩盤！資金鏈斷裂！', color: '#FF4757', duration: 30000 },
    { type: 'traffic', text: '演算法推薦！流量紅利降臨！', color: '#FFD700', duration: 45000 }
];

function normalizeRoomId(roomId) {
    const normalized = String(roomId || '')
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9_-]/g, '')
        .slice(0, 24);
    return normalized || 'DEFAULT_ROOM';
}

function normalizeRoomMeta(meta = {}) {
    return {
        cap: Math.max(2, Math.min(8, Number(meta.cap || 4))),
        difficulty: sanitizeText(meta.difficulty || '普通', 20),
        map: sanitizeText(meta.map || '隨機', 20),
        tags: sanitizeText(meta.tags || '即時房間', 20),
        type: sanitizeText(meta.type || '公開', 20),
        minRealm: sanitizeText(meta.minRealm || '練氣期', 20),
        password: sanitizeText(meta.password || '', 32)
    };
}

function buildRoomListPayload() {
    return Object.entries(rooms).map(([code, room]) => {
        const host = room.players[room.hostId]?.name || '房主';
        const meta = room.meta || normalizeRoomMeta({});
        return {
            code,
            host,
            players: Object.keys(room.players).length,
            cap: meta.cap,
            difficulty: meta.difficulty,
            map: meta.map,
            tags: meta.tags,
            type: meta.type,
            minRealm: meta.minRealm
        };
    }).sort((a, b) => b.players - a.players);
}

function ensureRoom(roomId) {
    if (!rooms[roomId]) {
        rooms[roomId] = {
            players: {},
            bossHp: 2000,
            bossSpawned: false,
            hostId: null,
            activeEvent: null,
            meta: normalizeRoomMeta({}),
            eventTimers: []
        };
    }
    return rooms[roomId];
}

app.get('/rooms', (_req, res) => {
    res.json({ rooms: buildRoomListPayload() });
});

function clearRoomEventTimers(room) {
    if(!room?.eventTimers) return;
    room.eventTimers.forEach(timer => clearTimeout(timer));
    room.eventTimers = [];
}

function roomHasFinancePlayer(room) {
    return Object.values(room.players).some(player => CHAR_FACTIONS[player.charType] === 'finance');
}

function scheduleRoomEvent(roomId) {
    const room = rooms[roomId];
    if(!room || room.eventTimers.length > 0) return;

    const delay = 120000 + Math.floor(Math.random() * 120000);
    const prepareTimer = setTimeout(() => {
        const roomNow = rooms[roomId];
        if(!roomNow) return;

        const pool = DYNAMIC_EVENTS.slice();
        if(roomHasFinancePlayer(roomNow)) {
            pool.push(DYNAMIC_EVENTS[2]);
        }

        const event = pool[Math.floor(Math.random() * pool.length)];
        roomNow.activeEvent = event;
        io.to(roomId).emit('dynamicEventWarning', event);

        const startTimer = setTimeout(() => {
            if(!rooms[roomId]) return;
            io.to(roomId).emit('dynamicEventStart', event);

            const endTimer = setTimeout(() => {
                const currentRoom = rooms[roomId];
                if(!currentRoom) return;
                currentRoom.activeEvent = null;
                io.to(roomId).emit('dynamicEventEnd', { type: event.type });
                clearRoomEventTimers(currentRoom);
                scheduleRoomEvent(roomId);
            }, event.duration);

            const currentRoom = rooms[roomId];
            if(currentRoom) currentRoom.eventTimers.push(endTimer);
        }, 10000);

        const currentRoom = rooms[roomId];
        if(currentRoom) {
            currentRoom.eventTimers = [startTimer];
        }
    }, delay);

    room.eventTimers = [prepareTimer];
}

io.on('connection', (socket) => {
    console.log(`玩家連線: ${socket.id}`);

    socket.data.roomId = null;

    socket.on('joinRoom', (roomId, playerData = {}) => {
        const safeRoomId = normalizeRoomId(roomId);
        const room = ensureRoom(safeRoomId);
        socket.join(safeRoomId);
        socket.data.roomId = safeRoomId;

        if (!room.hostId) {
            room.hostId = socket.id;
        }

        if (room.hostId === socket.id && playerData.roomMeta && typeof playerData.roomMeta === 'object') {
            room.meta = normalizeRoomMeta(playerData.roomMeta);
        }

        room.players[socket.id] = {
            id: socket.id,
            name: String(playerData.name || `修仙者_${Math.floor(Math.random() * 9999)}`).slice(0, 20),
            charType: playerData.charType || 'li',
            x: Number(playerData.x || 2000),
            y: Number(playerData.y || 2000),
            hp: Number(playerData.hp || 100),
            maxHp: Number(playerData.maxHp || 100),
            money: Number(playerData.money || 0),
            realm: playerData.realm || '凡人境',
            kills: Number(playerData.kills || 0)
        };

        socket.to(safeRoomId).emit('playerJoined', room.players[socket.id]);
        socket.emit('roomState', {
            players: room.players,
            bossHp: room.bossHp,
            bossSpawned: room.bossSpawned,
            hostId: room.hostId,
            activeEvent: room.activeEvent
        });

        if(room.eventTimers.length === 0) {
            scheduleRoomEvent(safeRoomId);
        }

        io.to(safeRoomId).emit('playerCount', Object.keys(room.players).length);
        io.to(safeRoomId).emit('hostChanged', room.hostId);
    });

    socket.on('playerUpdate', (roomId, data = {}) => {
        const safeRoomId = normalizeRoomId(roomId);
        const room = rooms[safeRoomId];
        if (room && room.players[socket.id]) {
            Object.assign(room.players[socket.id], data);
            socket.to(safeRoomId).emit('remoteUpdate', { id: socket.id, ...data });
        }
    });

    socket.on('spawnMonster', (roomId, monsterData) => {
        const safeRoomId = normalizeRoomId(roomId);
        const room = rooms[safeRoomId];
        if (!room || !room.players[socket.id]) return;
        socket.to(safeRoomId).emit('remoteSpawnMonster', monsterData);
    });

    socket.on('bossUpdate', (roomId, bossData = {}) => {
        const safeRoomId = normalizeRoomId(roomId);
        const room = rooms[safeRoomId];
        if (room) {
            room.bossHp = Number(bossData.hp ?? room.bossHp);
            room.bossSpawned = Boolean(bossData.spawned);
            socket.to(safeRoomId).emit('bossSync', bossData);
        }
    });

    socket.on('chatMessage', (roomId, message) => {
        const safeRoomId = normalizeRoomId(roomId);
        const room = rooms[safeRoomId];
        if (!room || !room.players[socket.id]) return;
        io.to(safeRoomId).emit('chatMessage', {
            id: socket.id,
            name: room.players[socket.id].name,
            message: String(message || '').slice(0, 120)
        });
    });

    socket.on('profilePull', (identity = {}, ack) => {
        const { key, row } = getStoredProfile(identity);
        socket.data.identityKey = key;
        if (typeof ack === 'function') {
            ack({
                ok: true,
                found: Boolean(row),
                payload: row
                    ? {
                        progression: row.progression || null,
                        homeActivity: row.homeActivity || null,
                        lastUpdatedAt: Number(row.lastUpdatedAt || Date.now())
                    }
                    : null
            });
        }
    });

    socket.on('profilePush', (identity = {}, payload = {}, ack) => {
        const result = saveStoredProfile(identity, payload);
        socket.data.identityKey = result.key;
        if (typeof ack === 'function') {
            ack({
                ok: true,
                skipped: Boolean(result.skipped),
                lastUpdatedAt: Number(result.row?.lastUpdatedAt || Date.now())
            });
        }
    });

    socket.on('disconnect', () => {
        for (const roomId of Object.keys(rooms)) {
            const room = rooms[roomId];
            if (!room.players[socket.id]) continue;

            delete room.players[socket.id];
            io.to(roomId).emit('playerLeft', socket.id);
            io.to(roomId).emit('playerCount', Object.keys(room.players).length);

            if (room.hostId === socket.id) {
                const nextHost = Object.keys(room.players)[0] || null;
                room.hostId = nextHost;
                if (nextHost) {
                    io.to(roomId).emit('hostChanged', nextHost);
                }
            }

            if (Object.keys(room.players).length === 0) {
                clearRoomEventTimers(room);
                delete rooms[roomId];
            }
        }
    });
});

server.listen(3000, () => {
    console.log('《踹共》伺服器啟動於 port 3000');
});
