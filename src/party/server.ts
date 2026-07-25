import type * as Party from "partykit/server";

// ===== 단어 쌍 (일반단어 / 라이어단어) =====
const WORD_PAIRS: [string, string][] = [
  ["사과", "배"],
  ["강아지", "고양이"],
  ["바다", "호수"],
  ["기타", "바이올린"],
  ["축구", "농구"],
  ["햄버거", "샌드위치"],
  ["비행기", "헬리콥터"],
  ["커피", "홍차"],
  ["연필", "볼펜"],
  ["산", "언덕"],
  ["눈사람", "허수아비"],
  ["피자", "파이"],
  ["기차", "버스"],
  ["수박", "멜론"],
  ["우산", "양산"],
  ["코끼리", "코뿔소"],
  ["별", "달"],
  ["의사", "간호사"],
  ["로봇", "인형"],
  ["케이크", "빵"],
];

// 펜 색 (플레이어별)
const PEN_COLORS = [
  "#e63946", // 빨강
  "#457b9d", // 파랑
  "#2a9d8f", // 초록
  "#e9c46a", // 노랑
  "#9b5de5", // 보라
  "#f4a261", // 주황
];

type Player = {
  id: string;
  name: string;
  color: string;
  connected: boolean;
};

type Stroke = {
  playerId: string;
  color: string;
  points: { x: number; y: number }[];
};

type Phase = "lobby" | "drawing" | "voting" | "result";

type GameState = {
  phase: Phase;
  players: Player[];
  hostId: string | null;
  totalRounds: number;
  currentRound: number;
  turnIndex: number; // players 배열 인덱스
  turnOrder: string[]; // 플레이어 id 순서
  liarId: string | null;
  normalWord: string | null;
  liarWord: string | null;
  strokes: Stroke[];
  votes: Record<string, string>; // voterId -> targetId
  result: {
    accused: string | null;
    liarId: string;
    caught: boolean;
  } | null;
};

export default class Server implements Party.Server {
  state: GameState;

  constructor(readonly room: Party.Room) {
    this.state = this.freshState();
  }

  freshState(): GameState {
    return {
      phase: "lobby",
      players: [],
      hostId: null,
      totalRounds: 2,
      currentRound: 0,
      turnIndex: 0,
      turnOrder: [],
      liarId: null,
      normalWord: null,
      liarWord: null,
      strokes: [],
      votes: {},
      result: null,
    };
  }

  // 각 플레이어한테 보내는 상태 (자기 단어만 보이게 필터링)
  broadcastState() {
    for (const conn of this.room.getConnections()) {
      conn.send(JSON.stringify(this.stateFor(conn.id)));
    }
  }

  stateFor(playerId: string) {
    const { normalWord, liarWord, liarId } = this.state;
    let myWord: string | null = null;
    if (this.state.phase !== "lobby" && normalWord && liarWord) {
      myWord = playerId === liarId ? liarWord : normalWord;
    }
    // 결과 단계가 아니면 라이어 정체/단어는 숨김
    const reveal = this.state.phase === "result";
    return {
      type: "state",
      state: {
        phase: this.state.phase,
        players: this.state.players,
        hostId: this.state.hostId,
        totalRounds: this.state.totalRounds,
        currentRound: this.state.currentRound,
        turnOrder: this.state.turnOrder,
        currentDrawerId: this.state.turnOrder[this.state.turnIndex] ?? null,
        strokes: this.state.strokes,
        votes: this.state.votes,
        myWord,
        myId: playerId,
        // 결과일 때만 공개
        liarId: reveal ? this.state.liarId : null,
        normalWord: reveal ? this.state.normalWord : null,
        liarWord: reveal ? this.state.liarWord : null,
        result: this.state.result,
      },
    };
  }

  onConnect(conn: Party.Connection) {
    // 재접속 처리: 이미 있는 플레이어면 connected 복구
    const existing = this.state.players.find((p) => p.id === conn.id);
    if (existing) {
      existing.connected = true;
    }
    conn.send(JSON.stringify(this.stateFor(conn.id)));
    this.broadcastState();
  }

  onClose(conn: Party.Connection) {
    const p = this.state.players.find((pl) => pl.id === conn.id);
    if (p) p.connected = false;
    this.broadcastState();
  }

  onMessage(message: string, sender: Party.Connection) {
    let msg: any;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }

    switch (msg.type) {
      case "join":
        this.handleJoin(sender.id, msg.name);
        break;
      case "setRounds":
        if (sender.id === this.state.hostId && this.state.phase === "lobby") {
          this.state.totalRounds = Math.max(1, Math.min(5, msg.rounds));
          this.broadcastState();
        }
        break;
      case "start":
        if (sender.id === this.state.hostId && this.state.phase === "lobby") {
          this.startGame();
        }
        break;
      case "stroke":
        this.handleStroke(sender.id, msg.stroke);
        break;
      case "endTurn":
        this.handleEndTurn(sender.id);
        break;
      case "vote":
        this.handleVote(sender.id, msg.targetId);
        break;
      case "playAgain":
        if (sender.id === this.state.hostId) {
          this.resetToLobby();
        }
        break;
    }
  }

  handleJoin(id: string, name: string) {
    if (this.state.phase !== "lobby") return;
    if (this.state.players.find((p) => p.id === id)) return;
    if (this.state.players.length >= 6) return;

    const usedColors = this.state.players.map((p) => p.color);
    const color = PEN_COLORS.find((c) => !usedColors.includes(c)) ?? PEN_COLORS[0];

    this.state.players.push({
      id,
      name: (name || "익명").slice(0, 12),
      color,
      connected: true,
    });
    if (!this.state.hostId) this.state.hostId = id;
    this.broadcastState();
  }

  startGame() {
    const players = this.state.players;
    if (players.length < 3) return;

    // 라이어 뽑기
    const liarIdx = Math.floor(Math.random() * players.length);
    this.state.liarId = players[liarIdx].id;

    // 단어 쌍 뽑기
    const [normal, liar] =
      WORD_PAIRS[Math.floor(Math.random() * WORD_PAIRS.length)];
    this.state.normalWord = normal;
    this.state.liarWord = liar;

    // 턴 순서 셔플
    this.state.turnOrder = [...players.map((p) => p.id)].sort(
      () => Math.random() - 0.5
    );

    this.state.phase = "drawing";
    this.state.currentRound = 1;
    this.state.turnIndex = 0;
    this.state.strokes = [];
    this.state.votes = {};
    this.state.result = null;
    this.broadcastState();
  }

  handleStroke(senderId: string, stroke: Stroke) {
    const drawerId = this.state.turnOrder[this.state.turnIndex];
    if (senderId !== drawerId) return; // 자기 턴 아니면 무시
    if (this.state.phase !== "drawing") return;
    const player = this.state.players.find((p) => p.id === senderId);
    if (!player) return;
    this.state.strokes.push({
      playerId: senderId,
      color: player.color,
      points: stroke.points,
    });
    // 획은 자주 오니까 전체 상태 대신 획만 브로드캐스트
    this.room.broadcast(
      JSON.stringify({
        type: "stroke",
        stroke: {
          playerId: senderId,
          color: player.color,
          points: stroke.points,
        },
      })
    );
  }

  handleEndTurn(senderId: string) {
    const drawerId = this.state.turnOrder[this.state.turnIndex];
    if (senderId !== drawerId) return;
    if (this.state.phase !== "drawing") return;

    this.state.turnIndex++;
    // 한 바퀴 다 돌면
    if (this.state.turnIndex >= this.state.turnOrder.length) {
      this.state.turnIndex = 0;
      this.state.currentRound++;
      // 정해진 바퀴 수 끝나면 투표로
      if (this.state.currentRound > this.state.totalRounds) {
        this.state.phase = "voting";
      }
    }
    this.broadcastState();
  }

  handleVote(voterId: string, targetId: string) {
    if (this.state.phase !== "voting") return;
    if (!this.state.players.find((p) => p.id === voterId)) return;
    if (!this.state.players.find((p) => p.id === targetId)) return;

    // 토글: 같은 사람 다시 누르면 취소
    if (this.state.votes[voterId] === targetId) {
      delete this.state.votes[voterId];
    } else {
      this.state.votes[voterId] = targetId;
    }

    // 전원 투표했는지 확인 (접속중인 플레이어 기준)
    const activePlayers = this.state.players.filter((p) => p.connected);
    const allVoted = activePlayers.every((p) => this.state.votes[p.id]);

    if (allVoted && activePlayers.length > 0) {
      // 최다 득표 계산
      const tally: Record<string, number> = {};
      for (const target of Object.values(this.state.votes)) {
        tally[target] = (tally[target] || 0) + 1;
      }
      const max = Math.max(...Object.values(tally));
      const topTargets = Object.keys(tally).filter((t) => tally[t] === max);

      // 동률이면 결과 안 내고 대기 (누군가 투표 바꿀 때까지)
      if (topTargets.length === 1) {
        const accused = topTargets[0];
        this.state.phase = "result";
        this.state.result = {
          accused,
          liarId: this.state.liarId!,
          caught: accused === this.state.liarId,
        };
      }
    }
    this.broadcastState();
  }

  resetToLobby() {
    const players = this.state.players.map((p) => ({ ...p, connected: p.connected }));
    this.state = this.freshState();
    this.state.players = players;
    this.state.hostId = players[0]?.id ?? null;
    // 색 재배정
    this.state.players.forEach((p, i) => {
      p.color = PEN_COLORS[i % PEN_COLORS.length];
    });
    this.broadcastState();
  }
}

Server satisfies Party.Worker;
