const express = require('express');
const http = require('http');
const cors = require('cors');
const crypto = require('crypto');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json({ limit: '6mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: process.env.CLIENT_ORIGIN || '*',
    methods: ['GET', 'POST']
  }
});

// Sunucu tarafında tutulan odalar.
// Gizli karakterler (room.privateSecrets) HİÇBİR ZAMAN rakip istemciye gönderilmez!
const rooms = new Map();

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 100; attempt++) {
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += chars[crypto.randomInt(0, chars.length)];
    }
    if (!rooms.has(code)) return code;
  }
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

function generateToken() {
  return crypto.randomBytes(16).toString('hex');
}

function validateCustomCharacters(list) {
  if (!Array.isArray(list) || list.length !== 40) {
    return 'Tam olarak 40 karakter girilmelidir.';
  }
  const seen = new Set();
  for (let i = 0; i < list.length; i++) {
    const name = String(list[i]?.name || '').trim();
    if (!name) return `${i + 1}. karakter alanı boş olamaz.`;
    const normalized = name.toLocaleLowerCase('tr-TR');
    if (seen.has(normalized)) return `"${name}" karakteri birden fazla kez eklenmiş.`;
    seen.add(normalized);
  }
  return null;
}

// Her oyuncuya SADECE kendi görmesi gereken güvenli oda durumunu döner
function serializeRoomForPlayer(room, playerIdx) {
  const isGameOver = room.phase === 'gameover';
  return {
    code: room.code,
    mode: room.mode,
    roundId: room.roundId,
    phase: room.phase, // lobby | select-secret | playing | gameover
    subPhase: room.subPhase, // ask | answer | eliminate
    characters: room.characters,
    firstPlayerIdx: room.firstPlayerIdx,
    turnIdx: room.turnIdx,
    currentQuestion: room.currentQuestion,
    history: room.history,
    startedAt: room.startedAt,
    finishedAt: room.finishedAt,
    winnerIdx: room.winnerIdx,
    guessInfo: room.guessInfo,
    players: room.players.map((p, idx) => ({
      slot: idx,
      name: p.name,
      ready: p.ready,
      customListDone: p.customListDone,
      secretChosen: Boolean(room.privateSecrets[idx]),
      connected: p.connected,
      isHost: idx === 0
    })),
    // YALNIZCA kendi gizli karakteri! Rakibin gizli karakteri sadece oyun bitince açılır.
    mySecretId: playerIdx !== null ? (room.privateSecrets[playerIdx] ?? null) : null,
    revealedSecrets: isGameOver ? {
      0: room.privateSecrets[0] ?? null,
      1: room.privateSecrets[1] ?? null
    } : null
  };
}

function broadcastRoomState(room) {
  room.players.forEach((p, idx) => {
    if (p.socketId) {
      io.to(p.socketId).emit('room:state', serializeRoomForPlayer(room, idx));
    }
  });
}

function findPlayerIndexByToken(room, token) {
  return room.players.findIndex(p => p.token === token);
}

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', activeRooms: rooms.size });
});

io.on('connection', (socket) => {
  let boundRoomCode = null;
  let boundToken = null;

  // 1) ODA OLUŞTURMA
  socket.on('room:create', (payload, cb) => {
    try {
      const mode = payload?.mode === 'custom' ? 'custom' : 'normal';
      const playerName = String(payload?.name || 'Oyuncu 1').trim().slice(0, 24) || 'Oyuncu 1';
      let characters = payload?.characters || [];

      if (mode === 'custom') {
        const err = validateCustomCharacters(characters);
        if (err) return cb?.({ ok: false, error: err });
        characters = characters.map((c, i) => ({
          id: i + 1,
          name: String(c.name).trim(),
          image: String(c.image || '')
        }));
      }

      const code = generateRoomCode();
      const token = generateToken();
      const room = {
        code,
        mode,
        roundId: 1,
        characters,
        players: [{
          token,
          socketId: socket.id,
          name: playerName,
          ready: true,
          customListDone: true,
          connected: true
        }],
        privateSecrets: { 0: null, 1: null }, // Sunucu dışı sızdırılmaz
        eliminatedByPlayer: { 0: [], 1: [] },
        phase: 'lobby',
        firstPlayerIdx: 0,
        turnIdx: 0,
        subPhase: 'ask',
        currentQuestion: null,
        history: [],
        startedAt: null,
        finishedAt: null,
        winnerIdx: null,
        guessInfo: null
      };

      rooms.set(code, room);
      boundRoomCode = code;
      boundToken = token;
      socket.join(code);
      cb?.({ ok: true, code, token, slot: 0, state: serializeRoomForPlayer(room, 0) });
    } catch (e) {
      cb?.({ ok: false, error: 'Oda oluşturulamadı.' });
    }
  });

  // 2) ODAYA KATILMA / YENİDEN BAĞLANMA (3. oyuncu engellenir)
  socket.on('room:join', (payload, cb) => {
    const code = String(payload?.code || '').trim().toUpperCase();
    const token = payload?.token || null;
    const playerName = String(payload?.name || 'Oyuncu 2').trim().slice(0, 24) || 'Oyuncu 2';
    const room = rooms.get(code);

    if (!room) return cb?.({ ok: false, error: 'Oda bulunamadı.' });

    // Reconnect kontrolü
    if (token) {
      const existingIdx = findPlayerIndexByToken(room, token);
      if (existingIdx !== -1) {
        room.players[existingIdx].socketId = socket.id;
        room.players[existingIdx].connected = true;
        boundRoomCode = code;
        boundToken = token;
        socket.join(code);
        broadcastRoomState(room);
        return cb?.({
          ok: true,
          reconnected: true,
          code,
          token,
          slot: existingIdx,
          eliminatedIds: room.eliminatedByPlayer[existingIdx] || [],
          state: serializeRoomForPlayer(room, existingIdx)
        });
      }
    }

    // Maksimum 2 oyuncu sınırı!
    if (room.players.length >= 2) {
      return cb?.({ ok: false, error: 'Bu oda dolu! En fazla 2 oyuncu katılabilir.' });
    }

    const newToken = generateToken();
    room.players.push({
      token: newToken,
      socketId: socket.id,
      name: playerName,
      ready: false,
      customListDone: room.mode === 'normal',
      connected: true
    });

    boundRoomCode = code;
    boundToken = newToken;
    socket.join(code);
    broadcastRoomState(room);
    cb?.({ ok: true, code, token: newToken, slot: 1, state: serializeRoomForPlayer(room, 1) });
  });

  // 3) ÖZEL MOD HAVUZ ONAYI & HAZIR DURUMU
  socket.on('player:confirmCustomList', () => {
    const room = rooms.get(boundRoomCode);
    if (!room) return;
    const idx = findPlayerIndexByToken(room, boundToken);
    if (idx === -1) return;
    room.players[idx].customListDone = true;
    room.players[idx].ready = true;
    broadcastRoomState(room);
  });

  socket.on('player:toggleReady', () => {
    const room = rooms.get(boundRoomCode);
    if (!room || room.phase !== 'lobby') return;
    const idx = findPlayerIndexByToken(room, boundToken);
    if (idx === -1) return;
    if (room.mode === 'custom' && !room.players[idx].customListDone) return;
    room.players[idx].ready = !room.players[idx].ready;
    broadcastRoomState(room);
  });

  // 4) OYUNU BAŞLAT (yalnızca oda sahibi ve 2 oyuncu da hazır olduğunda)
  socket.on('game:start', () => {
    const room = rooms.get(boundRoomCode);
    if (!room || room.phase !== 'lobby') return;
    const idx = findPlayerIndexByToken(room, boundToken);
    if (idx !== 0) return; // Sadece oda sahibi başlatabilir
    if (room.players.length !== 2) return;
    if (!room.players[0].ready || !room.players[1].ready) return;
    if (room.mode === 'custom' && (!room.players[0].customListDone || !room.players[1].customListDone)) return;

    room.firstPlayerIdx = crypto.randomInt(0, 2);
    room.turnIdx = room.firstPlayerIdx;
    room.phase = 'select-secret';
    room.subPhase = 'ask';
    room.privateSecrets = { 0: null, 1: null };
    room.eliminatedByPlayer = { 0: [], 1: [] };
    room.currentQuestion = null;
    room.history = [];
    room.startedAt = null;
    room.finishedAt = null;
    room.winnerIdx = null;
    room.guessInfo = null;
    broadcastRoomState(room);
  });

  // 5) GİZLİ KARAKTER SEÇİMİ (sunucu tarafında doğrulanır ve saklanır)
  socket.on('game:selectSecret', ({ charId }) => {
    const room = rooms.get(boundRoomCode);
    if (!room || room.phase !== 'select-secret') return;
    const idx = findPlayerIndexByToken(room, boundToken);
    if (idx === -1 || room.turnIdx !== idx) return;
    if (room.privateSecrets[idx]) return;

    const valid = room.characters.some(c => Number(c.id) === Number(charId));
    if (!valid) return;

    room.privateSecrets[idx] = Number(charId);
    const oppIdx = idx === 0 ? 1 : 0;

    if (room.privateSecrets[oppIdx] !== null) {
      room.phase = 'playing';
      room.turnIdx = room.firstPlayerIdx;
      room.subPhase = 'ask';
      room.startedAt = Date.now();
    } else {
      room.turnIdx = oppIdx;
    }
    broadcastRoomState(room);
  });

  // 6) BAĞIMSIZ ELEME DURUMU KAYDETME (reconnect için sunucuda saklanır)
  socket.on('game:syncEliminations', ({ eliminatedIds }) => {
    const room = rooms.get(boundRoomCode);
    if (!room || room.phase !== 'playing') return;
    const idx = findPlayerIndexByToken(room, boundToken);
    if (idx === -1 || !Array.isArray(eliminatedIds)) return;
    room.eliminatedByPlayer[idx] = eliminatedIds.map(Number).filter(n => !Number.isNaN(n));
  });

  // 7) SORU SORMA (sıra doğrulamalı)
  socket.on('game:ask', ({ text }) => {
    const room = rooms.get(boundRoomCode);
    if (!room || room.phase !== 'playing' || room.subPhase !== 'ask') return;
    const idx = findPlayerIndexByToken(room, boundToken);
    if (idx === -1 || room.turnIdx !== idx) return;

    const q = String(text || '').trim().slice(0, 160);
    if (!q) return;

    room.currentQuestion = { fromIdx: idx, text: q, answer: null, timestamp: Date.now() };
    room.subPhase = 'answer';
    broadcastRoomState(room);
  });

  // 8) EVET / HAYIR CEVAPLAMA
  socket.on('game:answer', ({ answer }) => {
    const room = rooms.get(boundRoomCode);
    if (!room || room.phase !== 'playing' || room.subPhase !== 'answer' || !room.currentQuestion) return;
    const idx = findPlayerIndexByToken(room, boundToken);
    if (idx === -1 || room.currentQuestion.fromIdx === idx) return;

    const clean = answer === 'EVET' ? 'EVET' : (answer === 'HAYIR' ? 'HAYIR' : null);
    if (!clean) return;

    room.currentQuestion.answer = clean;
    room.history.push({
      fromIdx: room.currentQuestion.fromIdx,
      toIdx: idx,
      text: room.currentQuestion.text,
      answer: clean
    });
    room.subPhase = 'eliminate';
    broadcastRoomState(room);
  });

  // 9) ELEMEYİ TAMAMLA – SIRAYI DEVRET
  socket.on('game:completeElimination', () => {
    const room = rooms.get(boundRoomCode);
    if (!room || room.phase !== 'playing' || room.subPhase !== 'eliminate') return;
    const idx = findPlayerIndexByToken(room, boundToken);
    if (idx === -1 || room.turnIdx !== idx) return;

    room.turnIdx = idx === 0 ? 1 : 0;
    room.subPhase = 'ask';
    room.currentQuestion = null;
    broadcastRoomState(room);
  });

  // 10) TAHMİN ET (sunucu tarafında rakibin gizli karakteriyle doğrulanır)
  socket.on('game:guess', ({ charId }) => {
    const room = rooms.get(boundRoomCode);
    if (!room || room.phase !== 'playing') return;
    const idx = findPlayerIndexByToken(room, boundToken);
    if (idx === -1) return;

    const oppIdx = idx === 0 ? 1 : 0;
    const guessedId = Number(charId);
    const correct = guessedId === Number(room.privateSecrets[oppIdx]);

    room.phase = 'gameover';
    room.finishedAt = Date.now();
    room.winnerIdx = correct ? idx : oppIdx;
    room.guessInfo = { guesserIdx: idx, guessedCharId: guessedId, correct };
    broadcastRoomState(room);
  });

  // 11) TEKRAR OYNA (aynı oda ve Özel Mod listesi korunur)
  socket.on('game:rematch', () => {
    const room = rooms.get(boundRoomCode);
    if (!room) return;
    const idx = findPlayerIndexByToken(room, boundToken);
    if (idx === -1) return;

    room.roundId += 1;
    room.phase = 'lobby';
    room.subPhase = 'ask';
    room.privateSecrets = { 0: null, 1: null };
    room.eliminatedByPlayer = { 0: [], 1: [] };
    room.currentQuestion = null;
    room.history = [];
    room.startedAt = null;
    room.finishedAt = null;
    room.winnerIdx = null;
    room.guessInfo = null;
    room.players.forEach((p, i) => { p.ready = (i === 0); });
    broadcastRoomState(room);
  });

  // 12) BAĞLANTI KOPMASI
  socket.on('disconnect', () => {
    if (!boundRoomCode || !boundToken) return;
    const room = rooms.get(boundRoomCode);
    if (!room) return;
    const idx = findPlayerIndexByToken(room, boundToken);
    if (idx !== -1) {
      room.players[idx].connected = false;
      room.players[idx].socketId = null;
      broadcastRoomState(room);
    }
  });
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`Online Ben Kimim? sunucusu çalışıyor: http://localhost:${PORT}`);
});
