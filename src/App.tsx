import { useEffect, useMemo, useRef, useState } from "react";
import { io } from "socket.io-client";
import {
  catchUno,
  createGame,
  describeFace,
  drawOne,
  getFace,
  isPlayable,
  passTurn,
  playCard,
  recordTimeout,
} from "./game/engine";
import { type Card, type Color, type GameRules, type GameState, type Variant } from "./game/types";
import type { GameAction, GameClient, GameSocket, PublicGameState, RoomCredentials, RoomMode, RoomSnapshot } from "./net/protocol";
import { createOnlineClient } from "./net/peer-room-client";
import { LOCAL_SOCKET_PATH, resolveRoomMode } from "./net/socket-config";

type Profile = {
  id: string;
  name: string;
  publicId: string;
  mascot: string;
  createdAt: string;
};
type Result = { id: string; variant: Variant; winner: string; date: string; playerCount: number };
type Page = "home" | "profile" | "rules";
type InstallPrompt = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

const PROFILE_KEY = "uno-table-profile-v1";
const RESULTS_KEY = "uno-table-results-v1";
const ROOM_SESSION_KEY = "uno-table-room-session-v1";
const MASCOTS = ["🦊", "🐼", "🐸", "🦁", "🐙", "🐯"];
const TABLE_SEATS = ["top", "left", "right", "top-left", "top-right", "bottom-left", "bottom-right", "far-left", "far-right"] as const;
function createLocalId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const VARIANTS: Array<{ id: Variant; name: string; detail: string }> = [
  { id: "classic", name: "Classic UNO", detail: "The familiar race to empty your hand." },
  { id: "flip", name: "UNO Flip", detail: "Play the light side, then flip the whole table." },
  { id: "mercy", name: "UNO No Mercy", detail: "Stack penalties and try not to hit 25 cards." },
];
const COLORS: Color[] = ["red", "yellow", "green", "blue", "pink", "teal", "orange", "purple"];

function makeProfile(): Profile {
  const taken = new Set<number>();
  while (taken.size < 10000) {
    const candidate = Math.floor(Math.random() * 10000);
    if (!taken.has(candidate)) {
      return {
        id: createLocalId(),
        name: "Player",
        publicId: String(candidate).padStart(4, "0"),
        mascot: MASCOTS[Math.floor(Math.random() * MASCOTS.length)],
        createdAt: new Date().toISOString(),
      };
    }
    taken.add(candidate);
  }
  throw new Error("No public player IDs remain on this device.");
}

function readProfile(): Profile {
  const saved = localStorage.getItem(PROFILE_KEY);
  if (!saved) return makeProfile();
  try {
    return JSON.parse(saved) as Profile;
  } catch {
    return makeProfile();
  }
}

function labelForCard(card: Card, state: GameState): string {
  const current = getFace(card, state.activeSide);
  const labels: Record<string, string> = {
    skip: "SKIP",
    reverse: "REV",
    draw2: "+2",
    draw4: "+4",
    draw5: "+5",
    draw6: "+6",
    draw10: "+10",
    wild: "WILD",
    wildDraw4: "+4",
    wildDrawColor: "COLOR",
    flip: "FLIP",
    skipAll: "SKIP ALL",
    discardAll: "DISCARD",
  };
  return current.kind === "number" ? String(current.value) : labels[current.kind] ?? current.kind.toUpperCase();
}

function colorName(color: Color | null): string {
  return color ?? "wild";
}

export default function App() {
  const [profile, setProfile] = useState<Profile>(() => readProfile());
  const [page, setPage] = useState<Page>("home");
  const [variant, setVariant] = useState<Variant>("classic");
  const [seatCount, setSeatCount] = useState(4);
  const [playerNames, setPlayerNames] = useState<string[]>([]);
  const [playMode, setPlayMode] = useState<"offline" | RoomMode>("offline");
  const [joinCode, setJoinCode] = useState("");
  const [room, setRoom] = useState<RoomSnapshot | null>(null);
  const [roomCredentials, setRoomCredentials] = useState<RoomCredentials | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<"offline" | "connecting" | "connected" | "reconnecting">("offline");
  const [rules, setRules] = useState<GameRules>({
    numberOnlyWin: true,
    zeroRule: false,
    sevenRule: false,
    catchPenalty: true,
    timeoutEnabled: true,
    timeoutChances: true,
    timerEnabled: true,
    noMercyElimination: true,
    drawStacking: true,
  });
  const [game, setGame] = useState<GameState | null>(null);
  const [privateTurnReady, setPrivateTurnReady] = useState(false);
  const [cardToPlay, setCardToPlay] = useState<Card | null>(null);
  const [unoArmed, setUnoArmed] = useState(false);
  const [clock, setClock] = useState(30);
  const [moveFeedback, setMoveFeedback] = useState<"draw" | "play" | null>(null);
  const [error, setError] = useState("");
  const [results, setResults] = useState<Result[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(RESULTS_KEY) ?? "[]") as Result[];
    } catch {
      return [];
    }
  });
  const [shareNotice, setShareNotice] = useState("");
  const [installPrompt, setInstallPrompt] = useState<InstallPrompt | null>(null);
  const recordedMatch = useRef<string | null>(null);
  const socketRef = useRef<GameClient | null>(null);
  const socketModeRef = useRef<"online" | "lan" | null>(null);
  const roomCredentialsRef = useRef<RoomCredentials | null>(null);
  const lastFeedbackKey = useRef<string | null>(null);
  const feedbackTimer = useRef<number | null>(null);
  const groupPlayTimer = useRef<number | null>(null);
  const groupPlayTriggered = useRef(false);
  const roomRequestPending = useRef(false);
  const actionPending = useRef(false);
  const rejoinOnConnect = useRef(false);

  useEffect(() => localStorage.setItem(PROFILE_KEY, JSON.stringify(profile)), [profile]);
  useEffect(() => localStorage.setItem(RESULTS_KEY, JSON.stringify(results)), [results]);
  useEffect(() => {
    if (roomCredentials) localStorage.setItem(ROOM_SESSION_KEY, JSON.stringify(roomCredentials));
    else localStorage.removeItem(ROOM_SESSION_KEY);
    roomCredentialsRef.current = roomCredentials;
  }, [roomCredentials]);
  useEffect(() => {
    const handleInstallPrompt = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as InstallPrompt);
    };
    const handleInstalled = () => setInstallPrompt(null);
    window.addEventListener("beforeinstallprompt", handleInstallPrompt);
    window.addEventListener("appinstalled", handleInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", handleInstallPrompt);
      window.removeEventListener("appinstalled", handleInstalled);
    };
  }, []);
  useEffect(() => {
    if (!game) {
      lastFeedbackKey.current = null;
      return;
    }
    const feedbackKey = `${game.matchId ?? "local"}:${game.turnStartedAt}:${game.message}`;
    if (feedbackKey === lastFeedbackKey.current) return;
    lastFeedbackKey.current = feedbackKey;
    const feedback = /\bdrew\b/i.test(game.message) ? "draw" : /\bplayed\b/i.test(game.message) ? "play" : null;
    if (!feedback) return;
    setMoveFeedback(feedback);
    if (feedbackTimer.current !== null) window.clearTimeout(feedbackTimer.current);
    feedbackTimer.current = window.setTimeout(() => {
      setMoveFeedback(null);
      feedbackTimer.current = null;
    }, 650);
  }, [game?.matchId, game?.turnStartedAt, game?.message]);
  useEffect(() => () => {
    if (feedbackTimer.current !== null) window.clearTimeout(feedbackTimer.current);
    if (groupPlayTimer.current !== null) window.clearTimeout(groupPlayTimer.current);
  }, []);
  useEffect(() => {
    if (!room) return;
    const socket = socketRef.current;
    if (!socket) return;
    const heartbeat = () => {
      if (socket.connected) socket.emit("room:heartbeat");
    };
    heartbeat();
    const interval = window.setInterval(heartbeat, 10_000);
    return () => window.clearInterval(interval);
  }, [room?.code]);
  const current = game?.players[game.currentPlayer];
  const top = game?.discardPile[game.discardPile.length - 1];
  const topFace = top && game ? getFace(top, game.activeSide) : null;
  const localPlayer = game?.players.find((player) => player.id === profile.id);
  const handPlayer = room ? (localPlayer ?? current) : current;
  const isMyTurn = !room || current?.id === profile.id;
  const wins = results.filter((result) => result.winner === profile.id).length;
  const winRate = results.length ? Math.round((wins / results.length) * 100) : 0;
  const onlineRoomCodes = import.meta.env.PROD || playMode === "online";
  const variantName = useMemo(() => VARIANTS.find((item) => item.id === game?.variant)?.name ?? "", [game?.variant]);

  function getCatchPlayerId(): string | null {
    const caughtPlayerId = game?.catchWindow?.playerId;
    if (!game || !caughtPlayerId) return null;
    if (room) return profile.id === caughtPlayerId ? null : profile.id;
    const turnPlayer = game.players[game.currentPlayer];
    if (turnPlayer?.active && turnPlayer.id !== caughtPlayerId) return turnPlayer.id;
    return game.players.find((player) => player.active && player.id !== caughtPlayerId)?.id ?? null;
  }

  function getSocket(): GameClient {
    const usePeerNetworking = import.meta.env.PROD || playMode === "online" || roomCredentialsRef.current?.mode === "online";
    const requestedSocketMode = usePeerNetworking ? "online" : "lan";
    if (socketRef.current && socketModeRef.current !== requestedSocketMode) {
      socketRef.current.disconnect();
      socketRef.current = null;
    }
    if (!socketRef.current) {
      const socket = usePeerNetworking
        ? createOnlineClient()
        : io(window.location.origin, { path: LOCAL_SOCKET_PATH, reconnection: true, timeout: 10_000 }) as GameSocket;
      socket.on("connect_error", () => {
        setConnectionStatus("offline");
        setError(onlineRoomCodes
          ? "Could not reach the multiplayer signaling service. Check Pusher configuration and your connection."
          : "Could not reach the game server. Check that it is running and your connection is available.");
      });
      socket.on("connect", () => {
        setConnectionStatus("connected");
        setError("");
        const credentials = roomCredentialsRef.current;
        if (credentials && (credentials.mode === "lan" || rejoinOnConnect.current)) {
          rejoinOnConnect.current = false;
          socket.emit("room:rejoin", credentials, (result) => {
            if (!result.ok) {
              setRoomCredentials(null);
              setError(result.error);
              return;
            }
            setRoomCredentials(credentials);
            setRoom(result.data.room);
          });
        }
      });
      socket.on("disconnect", () => setConnectionStatus("reconnecting"));
      socket.on("room:snapshot", (snapshot) => {
        setRoom(snapshot);
        if (snapshot.mode === "online" && snapshot.status === "waiting") {
          setGame(null);
          setPrivateTurnReady(false);
        }
      });
      socket.on("game:snapshot", (snapshot: PublicGameState) => {
        setGame(snapshot);
        setPrivateTurnReady(true);
      });
      socket.on("room:closed", (reason) => {
        setRoom(null);
        setRoomCredentials(null);
        setGame(null);
        setPrivateTurnReady(false);
        setError(reason);
      });
      socket.on("room:error", (reason) => setError(reason));
      socketRef.current = socket;
      socketModeRef.current = requestedSocketMode;
    } else if (!socketRef.current.connected) {
      socketRef.current.connect();
    }
    return socketRef.current;
  }

  useEffect(() => {
    let saved: RoomCredentials | null = null;
    try {
      const value = localStorage.getItem(ROOM_SESSION_KEY);
      if (value) saved = JSON.parse(value) as RoomCredentials;
    } catch {
      localStorage.removeItem(ROOM_SESSION_KEY);
    }
    if (!saved) return;
    roomCredentialsRef.current = saved;
    setRoomCredentials(saved);
    setPlayMode(saved.mode);
    rejoinOnConnect.current = true;
    setConnectionStatus("connecting");
    getSocket();
    return undefined;
  }, []);

  useEffect(() => {
    if (!game || game.status !== "finished" || !game.winnerId) return;
    const matchKey = game.matchId ?? game.winnerId;
    if (recordedMatch.current === matchKey || (game.matchId && results.some((result) => result.id === game.matchId))) {
      recordedMatch.current = matchKey;
      return;
    }
    recordedMatch.current = matchKey;
    setResults((previous) => [{
      id: game.matchId ?? createLocalId(),
      variant: game.variant,
      winner: game.winnerId!,
      date: new Date().toISOString(),
      playerCount: game.players.length,
    }, ...previous]);
  }, [game, results]);

  useEffect(() => {
    if (!game || game.status !== "playing" || !privateTurnReady || !game.rules.timerEnabled) {
      setClock(30);
      return;
    }
    const updateClock = () => {
      const remaining = Math.max(0, 30 - Math.floor((Date.now() - game.turnStartedAt) / 1000));
      setClock(remaining);
      if (remaining === 0) {
        if (room) {
          setClock(0);
          if (room.mode === "online" && room.hostId === profile.id) {
            sendRemoteAction({ type: "timeout" });
          }
        } else {
          setGame((state) => {
            if (!state || state.status !== "playing") return state;
            return recordTimeout(state);
          });
          setPrivateTurnReady(false);
        }
      }
    };
    updateClock();
    const timer = window.setInterval(updateClock, 500);
    return () => window.clearInterval(timer);
  }, [game?.currentPlayer, game?.turnStartedAt, game?.status, game?.rules.timerEnabled, privateTurnReady, room?.code]);

  useEffect(() => {
    if (!game?.catchWindow) return;
    const expiresAt = game.catchWindow.expiresAt;
    const delay = Math.max(0, expiresAt - Date.now());
    const timeout = window.setTimeout(() => {
      setGame((state) => {
        if (!state || state.catchWindow?.expiresAt !== expiresAt) return state;
        return { ...state, catchWindow: null };
      });
    }, delay);
    return () => window.clearTimeout(timeout);
  }, [game?.catchWindow?.expiresAt]);

  function startGame() {
    setError("");
    try {
      const names = Array.from({ length: seatCount }, (_, index) =>
        playerNames[index]?.trim().slice(0, 18) || (index === 0 ? profile.name : `Player ${index + 1}`),
      );
      const players = names.map((name, index) => ({
        id: index === 0 ? profile.id : createLocalId(),
        name,
      }));
      recordedMatch.current = null;
      setGame(createGame(players, variant, rules));
      setPrivateTurnReady(false);
      setPage("home");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not start the game.");
    }
  }

  function createRemoteRoom() {
    if (roomRequestPending.current) return;
    roomRequestPending.current = true;
    setError("");
    setConnectionStatus("connecting");
    const socket = getSocket();
    const requestTimeout = window.setTimeout(() => {
      roomRequestPending.current = false;
      setConnectionStatus("offline");
      setError("The multiplayer service did not respond. Check your connection and server configuration, then try again.");
    }, 10_000);
    socket.emit("room:create", {
      mode: resolveRoomMode(playMode === "offline" ? "lan" : playMode, import.meta.env.PROD),
      playerId: profile.id,
      name: profile.name,
      variant,
      rules,
    }, (result) => {
      window.clearTimeout(requestTimeout);
      roomRequestPending.current = false;
      if (!result.ok) {
        setConnectionStatus("offline");
        setError(result.error);
        return;
      }
      setError("");
      setRoomCredentials(result.data.credentials);
      setRoom(result.data.room);
      setPlayMode(result.data.room.mode);
      setGame(null);
      setJoinCode("");
      setPrivateTurnReady(false);
      setConnectionStatus("connected");
    });
  }

  function joinRemoteRoom() {
    const code = joinCode.trim();
    if (onlineRoomCodes ? !/^[A-HJ-NP-Z2-9]{8}$/i.test(code) : !/^\d{4}$/.test(code)) {
      setError(onlineRoomCodes ? "Enter the eight-character room code." : "Enter the four-digit room code.");
      return;
    }
    if (playMode === "offline") {
      setError("Choose LAN or online before joining a room.");
      return;
    }
    if (roomRequestPending.current) return;
    roomRequestPending.current = true;
    setError("");
    setConnectionStatus("connecting");
    const socket = getSocket();
    const requestTimeout = window.setTimeout(() => {
      roomRequestPending.current = false;
      setConnectionStatus("offline");
      setError("The multiplayer service did not respond. Check your connection and server configuration, then try again.");
    }, 10_000);
    socket.emit("room:join", {
      mode: resolveRoomMode(playMode, import.meta.env.PROD),
      code,
      playerId: profile.id,
      name: profile.name,
    }, (result) => {
      window.clearTimeout(requestTimeout);
      roomRequestPending.current = false;
      if (!result.ok) {
        setConnectionStatus("offline");
        setError(result.error);
        return;
      }
      setError("");
      setRoomCredentials(result.data.credentials);
      setRoom(result.data.room);
      setPlayMode(result.data.room.mode);
      setGame(null);
      setJoinCode("");
      setPrivateTurnReady(false);
      setConnectionStatus("connected");
    });
  }

  function updateRoomSettings(nextVariant: Variant, nextRules: GameRules) {
    if (!room || room.hostId !== profile.id) return;
    getSocket().emit("room:update", { variant: nextVariant, rules: nextRules }, (result) => {
      if (!result.ok) setError(result.error);
      else setRoom(result.data);
    });
  }

  function startRemoteGame() {
    getSocket().emit("room:start", (result) => {
      if (!result.ok) setError(result.error);
      else {
        recordedMatch.current = null;
        setGame(result.data);
        setPrivateTurnReady(true);
      }
    });
  }

  function sendRemoteAction(action: GameAction) {
    if (actionPending.current) return;
    actionPending.current = true;
    const timeout = window.setTimeout(() => {
      actionPending.current = false;
      setError("The game server did not confirm that move. Check your connection and try again.");
    }, 10_000);
    getSocket().emit("game:action", action, (result) => {
      window.clearTimeout(timeout);
      actionPending.current = false;
      if (!result.ok) setError(result.error);
    });
  }

  function restartRemoteGame() {
    getSocket().emit("room:restart", (result) => {
      if (!result.ok) setError(result.error);
      else {
        recordedMatch.current = null;
        setGame(result.data);
        setPrivateTurnReady(true);
      }
    });
  }

  function chooseVariant(nextVariant: Variant) {
    setVariant(nextVariant);
    const nextRules = { ...rules, drawStacking: nextVariant !== "flip" };
    setRules(nextRules);
  }

  function transition(action: (state: GameState) => GameState, networkAction?: GameAction) {
    setError("");
    if (room) {
      if (networkAction) sendRemoteAction(networkAction);
      return;
    }
    setGame((state) => {
      if (!state) return state;
      try {
        const next = action(state);
        return next;
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : "That move could not be completed.");
        return state;
      }
    });
  }

  function getAdditionalCardIds(card: Card): string[] {
    if (!game || !handPlayer) return [];
    const face = getFace(card, game.activeSide);
    if (face.kind !== "number" || (face.value === 7 && game.rules.sevenRule)) return [];
    return handPlayer.hand
      .filter((candidate) => {
        if (candidate.id === card.id) return false;
        const candidateFace = getFace(candidate, game.activeSide);
        return candidateFace.kind === "number" &&
          candidateFace.color === face.color &&
          candidateFace.value === face.value &&
          isPlayable(game, candidate);
      })
      .map((candidate) => candidate.id);
  }

  function stopGroupPlayPress() {
    if (groupPlayTimer.current !== null) {
      window.clearTimeout(groupPlayTimer.current);
      groupPlayTimer.current = null;
    }
  }

  function startGroupPlayPress(card: Card) {
    stopGroupPlayPress();
    groupPlayTriggered.current = false;
    const additionalCardIds = getAdditionalCardIds(card);
    if (!additionalCardIds.length) return;
    groupPlayTimer.current = window.setTimeout(() => {
      groupPlayTimer.current = null;
      groupPlayTriggered.current = true;
      doPlay(card, { additionalCardIds });
    }, 550);
  }

  function doPlay(card: Card, options: { chosenColor?: Color; targetPlayerId?: string; additionalCardIds?: string[] } = {}) {
    if (!game || !current || (room && current.id !== profile.id)) return;
    const playOptions = { ...options, callUno: unoArmed };
    transition(
      (state) => playCard(state, current.id, card.id, playOptions),
      { type: "play", cardId: card.id, options: playOptions },
    );
    setCardToPlay(null);
    setUnoArmed(false);
    setPrivateTurnReady(false);
  }

  function updateProfileName(name: string) {
    const clean = name.trim().slice(0, 18);
    if (!clean || clean === profile.name) return;
    const publicId = String(Math.floor(Math.random() * 10000)).padStart(4, "0");
    setProfile((value) => ({ ...value, name: clean, publicId }));
  }

  function shareProfile() {
    const text = `${profile.name} ${profile.mascot} · Player #${profile.publicId}`;
    if (navigator.share) void navigator.share({ title: "My UNO Table profile", text }).catch(() => undefined);
    else void navigator.clipboard.writeText(text).then(() => setShareNotice("Profile copied.")).catch(() => setShareNotice("Could not copy profile."));
  }

  async function shareRoomCode() {
    if (!room) return;
    const appAddress = room.mode === "lan" ? (room.serverAddress || window.location.origin) : window.location.origin;
    const text = `${appAddress}\nJoin my ${room.mode === "lan" ? "LAN" : "online"} UNO table with code ${room.code}.`;
    try {
      if (navigator.share) await navigator.share({ title: "Join my UNO Table", text });
      else {
        await navigator.clipboard.writeText(text);
        setShareNotice("Invitation copied.");
      }
    } catch (reason) {
      if (reason instanceof Error && reason.name !== "AbortError") setError("Could not share the invitation. Send the room code manually.");
    }
  }

  async function installApp() {
    if (!installPrompt) return;
    await installPrompt.prompt();
    await installPrompt.userChoice;
    setInstallPrompt(null);
  }

  function leaveGame() {
    if (room) {
      const socket = socketRef.current;
      if (socket?.connected) socket.emit("room:leave", () => socket.disconnect());
      else socket?.disconnect();
      socketRef.current = null;
      socketModeRef.current = null;
    }
    setRoom(null);
    setRoomCredentials(null);
    setGame(null);
    setCardToPlay(null);
    setPage("home");
    setPrivateTurnReady(false);
  }

  if (room && !game) {
    const connectedCount = room.players.filter((player) => player.connected).length;
    const hostView = room.hostId === profile.id;
    const playerLimit = room.variant === "classic" ? 10 : 6;
    return (
      <main className="game-shell lobby-shell">
        <header className="table-header lobby-header">
          <button className="text-button" onClick={leaveGame}>← Leave room</button>
          <div><span className="eyebrow">{room.mode === "lan" ? "LOCAL NETWORK" : "INTERNET ROOM"}</span><strong>WAITING LOBBY</strong></div>
          <span className={`connection-pill ${connectionStatus}`}><i />{connectionStatus === "connected" ? "Connected" : "Reconnecting"}</span>
        </header>
        <div className="lobby-content">
          <section className="lobby-invite">
            <span className="eyebrow">{hostView ? "YOUR ROOM IS READY" : "YOU’RE IN THE ROOM"}</span>
            <h1>Invite your<br /><span>game-night crew.</span></h1>
            <p>Share this room code with friends. Everyone must open the same app address.</p>
            <div className={`room-code ${room.code.length === 8 ? "online-room-code" : ""}`} aria-label={`Room code ${room.code}`}>{room.code.split("").map((digit, index) => <span key={index}>{digit}</span>)}</div>
            <button className="button button-primary button-large" onClick={() => void shareRoomCode()}>Share invitation <span>↗</span></button>
            <div className="room-address"><small>{room.mode === "lan" ? "HOST LAN ADDRESS" : "APP ADDRESS"}</small><b>{room.mode === "lan" ? room.serverAddress || "Open the host’s LAN IP on port 5173" : window.location.origin}</b></div>
            <p className="fine-print">{room.mode === "lan"
              ? "LAN: players on the same Wi-Fi/LAN open the host’s LAN address and enter this code."
              : "Online: players on any network open the public website URL and enter this code."}</p>
          </section>
          <section className="lobby-side">
            <article className="panel lobby-players">
              <div className="section-heading"><div><span className="eyebrow">ROOM MEMBERS</span><h2>{connectedCount} connected</h2></div><span className="seat-count">{room.players.length}/{playerLimit}</span></div>
              {room.players.map((player, index) => (
                <div className="lobby-player" key={player.id}>
                  <span className="lobby-avatar">{player.id === profile.id ? profile.mascot : MASCOTS[(index + 1) % MASCOTS.length]}</span>
                  <div><b>{player.name}{player.id === profile.id ? " (you)" : ""}</b><small>{player.connected ? "Ready to play" : "Reconnecting…"}</small></div>
                  {room.hostId === player.id ? <span className="host-badge">HOST</span> : null}
                  {hostView && player.id !== profile.id && room.status === "waiting" && <button className="remove-player" onClick={() => getSocket().emit("room:remove", { playerId: player.id }, (result) => {
                    if (!result.ok) setError(result.error);
                  })} aria-label={`Remove ${player.name}`}>×</button>}
                </div>
              ))}
              {room.players.length === 1 && <div className="lobby-empty"><span>♧</span><b>Waiting for another player</b><small>They can join with the code above.</small></div>}
            </article>
            <article className="panel lobby-settings">
              <div className="section-heading"><div><span className="eyebrow">MATCH SETTINGS</span><h2>{hostView ? "Set up your table" : "Host’s table rules"}</h2></div></div>
              <label className="lobby-setting-row"><span><b>Game variant</b><small>{hostView ? "Choose a game before starting" : "Only the host can edit settings"}</small></span>
                <select value={room.variant} disabled={!hostView} onChange={(event) => {
                  const nextVariant = event.target.value as Variant;
                  updateRoomSettings(nextVariant, { ...room.rules, drawStacking: nextVariant !== "flip" });
                }}>
                  {VARIANTS.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
                </select>
              </label>
              <div className="lobby-rule-list">{(Object.keys(room.rules) as Array<keyof GameRules>).map((rule) => <label className="lobby-rule" key={rule}>
                <span>{({
                  numberOnlyWin: "Number cards to win", zeroRule: "Zero rotates hands", sevenRule: "Seven swaps hands", catchPenalty: "UNO catch (+7)", timeoutEnabled: "Timeout penalty", timeoutChances: "Five timeout chances", timerEnabled: "30-second timer", noMercyElimination: "25-card elimination", drawStacking: "Stack draw penalties",
                } as Record<keyof GameRules, string>)[rule]}</span>
                <input type="checkbox" checked={room.rules[rule]} disabled={!hostView} onChange={(event) => updateRoomSettings(room.variant, { ...room.rules, [rule]: event.target.checked })} />
              </label>)}</div>
              {hostView && room.status === "waiting"
                ? <button className="button button-primary button-large start-room" disabled={connectedCount < 2} onClick={startRemoteGame}>{connectedCount < 2 ? "Waiting for players…" : "Start match →"}</button>
                : <p className="lobby-waiting">{room.status === "waiting" ? "The host will start the match when everyone is ready." : "Connecting to the live match…"}</p>}
              <p className="fine-print">Only your own cards are sent to your device. The host validates moves and distributes private hands.</p>
            </article>
          </section>
        </div>
        {error && <div role="alert" className="toast error-toast">{error}</div>}
        {shareNotice && <div className="toast">{shareNotice}</div>}
      </main>
    );
  }

  if (game && current) {
    const handCount = handPlayer?.hand.length ?? 0;
    const catchingPlayerId = getCatchPlayerId();
    const canCallUno = handCount === 2 || (isMyTurn && (handPlayer?.hand ?? []).some(
      (card) => getAdditionalCardIds(card).length === handCount - 2,
    ));
    if (game.status === "finished") {
      const winner = game.players.find((player) => player.id === game.winnerId);
      return (
        <main className="game-shell result-shell">
          <div className="result-card">
            <div className="winner-mascot">{winner?.id === profile.id ? profile.mascot : "🏆"}</div>
            <p className="eyebrow">MATCH COMPLETE · {variantName}</p>
            <h1>{winner?.name ?? "A player"} wins!</h1>
            <p className="muted">{game.cardsDrawn} cards drawn · {game.players.length} players</p>
            <div className="result-rankings">
              {game.players.map((player, index) => (
                <div className="rank-row" key={player.id}>
                  <span>{index + 1}</span><b>{player.name}</b><small>{player.active ? `${player.handCount ?? player.hand.length} cards` : "Eliminated"}</small>
                </div>
              ))}
            </div>
            <div className="button-row">
              {room?.hostId === profile.id
                ? <button className="button button-primary" onClick={restartRemoteGame}>Play again</button>
                : room
                  ? <span className="muted">Waiting for the host to start a rematch.</span>
                  : <button className="button button-primary" onClick={startGame}>Play again</button>}
              <button className="button button-quiet" onClick={leaveGame}>Return home</button>
            </div>
          </div>
        </main>
      );
    }
    if (!room && !privateTurnReady) {
      return (
        <main className="game-shell pass-shell">
          <div className="pass-card">
            <span className="pass-icon">{current.id === profile.id ? profile.mascot : "🎮"}</span>
            <p className="eyebrow">PRIVATE TURN</p>
            <h1>Pass the device to<br /><span>{current.name}</span></h1>
            <p className="muted">Make sure no one else can see your cards.</p>
            {game.catchWindow && Date.now() <= game.catchWindow.expiresAt && catchingPlayerId &&
              <button className="button button-danger button-large" onClick={() => {
                transition((state) => catchUno(state, catchingPlayerId), { type: "catch" });
                setPrivateTurnReady(true);
              }}>Catch {game.players.find((player) => player.id === game.catchWindow?.playerId)?.name ?? "player"} · +7</button>}
            <button className="button button-primary button-large" onClick={() => {
              setGame((state) => state ? { ...state, turnStartedAt: Date.now() } : state);
              setPrivateTurnReady(true);
            }}>I’m {current.name} — reveal my hand</button>
            <button className="text-button" onClick={leaveGame}>Leave match</button>
          </div>
        </main>
      );
    }

    return (
      <main className="game-shell table-shell">
        <header className="table-header">
          <button className="text-button" onClick={leaveGame}>← Exit</button>
          <div><span className="eyebrow">{variantName}</span><strong>{room ? `${room.mode.toUpperCase()} ROOM · ${room.code}` : "OFFLINE PASS & PLAY"}</strong></div>
          <div className="turn-clock" aria-label={`${clock} seconds left`}><span>{clock}</span><small>SEC</small></div>
        </header>
        <section className="table-layout">
          <div className="table-felt">
            {game.players.filter((player) => player.id !== (room ? profile.id : current.id)).map((player, index) => {
              const cardCount = player.handCount ?? player.hand.length;
              const seat = TABLE_SEATS[index] ?? "top";
              return (
                <div className={`opponent table-seat seat-${seat} ${!player.active ? "is-eliminated" : ""} ${player.id === current.id ? "is-current" : ""}`} key={player.id}>
                  <span className="opponent-avatar">{player.id === profile.id ? profile.mascot : MASCOTS[(game.players.indexOf(player) + 1) % MASCOTS.length]}</span>
                  <div><b>{player.name}{player.id === current.id ? " · TURN" : ""}</b><small>{player.active ? `${cardCount} cards` : "Eliminated"}</small></div>
                  {player.active && (
                    <span className="opponent-hand-stack" role="img" aria-label={`${cardCount} cards face down`}>
                      {Array.from({ length: Math.min(cardCount, 3) }, (_, index) => <i key={index} aria-hidden="true" />)}
                    </span>
                  )}
                  <div className="timeout-dots">{Array.from({ length: 5 }, (_, index) => <i key={index} className={index < player.timeouts ? "spent" : ""} />)}</div>
                </div>
              );
            })}
            <div className={`arena ${moveFeedback ? `move-${moveFeedback}` : ""}`}>
              <div className={`game-message ${isMyTurn ? "is-your-turn" : ""}`} role="status" aria-live="polite">
                <strong>{isMyTurn ? (game.drawnCardId ? "Card drawn" : "Your turn") : `${current.name}’s turn`}</strong>
                <span>{isMyTurn ? (game.drawnCardId ? "Play any legal card or pass." : game.variant === "mercy" ? "Play a card or draw until you find one to play." : "Choose a card or draw.") : game.message}</span>
              </div>
              <div className="piles">
                <div className="draw-pile-wrap">
                  <button className="pile draw-pile" disabled={!isMyTurn} onClick={() => transition((state) => drawOne(state, current.id), { type: "draw" })} aria-label={`${game.variant === "mercy" ? "Draw until you get a playable card" : "Draw one face-down card"}; ${game.drawPileCount ?? game.drawPile.length} cards remain`}>
                    <span className="card-back-logo">UNO</span>
                  </button>
                  <small className="draw-pile-count"><b>DRAW</b> · {game.drawPileCount ?? game.drawPile.length} cards</small>
                </div>
                <div className="active-color-wrap">
                  <span className="active-color-label">ACTIVE COLOR</span>
                  <i className={`color-dot ${colorName(game.activeColor)}`} />
                  <span>{game.activeColor}</span>
                </div>
                <div className={`playing-card ${colorName(topFace?.color ?? null)} ${moveFeedback === "play" ? "card-just-played" : ""}`}>
                  <span className="card-corner card-corner-top" aria-hidden="true">{top && labelForCard(top, game)}</span>
                  <span className="card-face-label">{top && labelForCard(top, game)}</span>
                  <span className="card-corner card-corner-bottom" aria-hidden="true">{top && labelForCard(top, game)}</span>
                </div>
              </div>
              {(game.pendingDraw > 0 || game.pendingDrawColor) && <div className="penalty-banner">{game.pendingDrawColor ? `Draw until ${game.pendingDrawColor}` : `Draw ${game.pendingDraw} cards or stack a penalty card`}</div>}
              <div className="table-tools">
                <button className={`button ${unoArmed ? "button-primary" : "button-quiet"}`} disabled={!isMyTurn || !canCallUno} onClick={() => setUnoArmed((value) => !value)}>UNO {unoArmed ? "✓" : "!"}</button>
                {game.catchWindow && Date.now() <= game.catchWindow.expiresAt && catchingPlayerId &&
                  <button className="button button-danger" onClick={() => {
                    transition((state) => catchUno(state, catchingPlayerId), { type: "catch" });
                  }}>CATCH · +7</button>}
                {game.drawnCardId && isMyTurn && <button className="button button-quiet" onClick={() => {
                  transition((state) => passTurn(state, current.id), { type: "pass" });
                  setPrivateTurnReady(false);
                }}>Pass</button>}
                {(game.pendingDraw > 0 || game.pendingDrawColor) && isMyTurn && <button className="button button-danger" onClick={() => {
                  transition((state) => drawOne(state, current.id), { type: "draw" });
                  setPrivateTurnReady(false);
                }}>{game.pendingDrawColor ? "Draw to color" : `Take ${game.pendingDraw}`}</button>}
              </div>
            </div>
            <footer className={`hand-area ${isMyTurn ? "is-current" : ""}`}>
              <div className="hand-heading"><div><span className="eyebrow">{room && !isMyTurn ? "YOUR HAND · WAITING" : "YOUR HAND"}</span><b>{handPlayer?.name}</b></div><small>{handPlayer?.handCount ?? handPlayer?.hand.length ?? 0} cards</small></div>
              {isMyTurn && (handPlayer?.hand ?? []).some((card) => getAdditionalCardIds(card).length > 0) &&
                <small className="group-play-hint">Long-press matching number cards to play them together.</small>}
              <div className="hand-cards">
                {(handPlayer?.hand ?? []).map((card) => {
                  const playable = isMyTurn && isPlayable(game, card);
                  const face = getFace(card, game.activeSide);
                  const label = labelForCard(card, game);
                  const groupable = getAdditionalCardIds(card).length > 0;
                  return (
                    <button
                      type="button"
                      key={card.id}
                      className={`playing-card hand-card ${colorName(face.color)} ${playable ? "playable" : "unplayable"} ${groupable ? "groupable" : ""} ${card.id === game.drawnCardId && isMyTurn ? "just-drawn" : ""}`}
                      disabled={!playable}
                      onPointerDown={() => startGroupPlayPress(card)}
                      onPointerUp={stopGroupPlayPress}
                      onPointerLeave={stopGroupPlayPress}
                      onPointerCancel={stopGroupPlayPress}
                      onContextMenu={(event) => event.preventDefault()}
                      onClick={() => {
                        if (groupPlayTriggered.current) {
                          groupPlayTriggered.current = false;
                          return;
                        }
                        if (face.color === null || (face.kind === "number" && face.value === 7 && game.rules.sevenRule)) setCardToPlay(card);
                        else doPlay(card);
                      }}
                      title={groupable ? "Long-press to play all matching cards together" : undefined}
                      aria-label={`Play ${describeFace(face)}${groupable ? "; long-press to play matching cards together" : ""}`}
                    >
                      <span className="card-corner card-corner-top" aria-hidden="true">{label}</span>
                      <span className="card-face-label">{label}</span>
                      <span className="card-corner card-corner-bottom" aria-hidden="true">{label}</span>
                    </button>
                  );
                })}
              </div>
            </footer>
          </div>
        </section>
        <div className="table-footer">
          <span>Turn order {game.direction === 1 ? "↻" : "↺"}</span>
          <span>{game.activeSide === "light" ? "☀ Light side" : "☾ Dark side"}</span>
          {game.rules.timeoutEnabled && game.rules.timeoutChances && <span className="timeout-summary">{5 - (handPlayer?.timeouts ?? 0)} timeout chances left</span>}
          <span className={room ? `connection-pill ${connectionStatus}` : ""}>{room ? `${current.name}’s turn` : "One device"}</span>
          <button className="text-button" onClick={() => setPage("rules")}>How to play</button>
        </div>
        {error && <div role="alert" className="toast error-toast">{error}</div>}
        {cardToPlay && game && (
          <div className="modal-backdrop" role="presentation" onClick={() => setCardToPlay(null)}>
            <div className="modal-card" role="dialog" aria-modal="true" aria-label="Finish card play" onClick={(event) => event.stopPropagation()}>
              <button className="modal-close" onClick={() => setCardToPlay(null)} aria-label="Close">×</button>
              <p className="eyebrow">COMPLETE YOUR MOVE</p>
              {getFace(cardToPlay, game.activeSide).color === null ? (
                <>
                  <h2>Choose a color</h2>
                  <div className="color-options">{COLORS.slice(0, game.activeSide === "dark" ? 8 : 4).map((color) => (
                    <button key={color} className={`color-choice ${color}`} onClick={() => doPlay(cardToPlay, { chosenColor: color })} aria-label={color} />
                  ))}</div>
                </>
              ) : (
                <>
                  <h2>Swap hands with</h2>
                  <div className="target-options">{game.players.filter((player) => player.active && player.id !== (handPlayer?.id ?? current.id)).map((player) => (
                    <button className="button button-quiet" key={player.id} onClick={() => doPlay(cardToPlay, { targetPlayerId: player.id })}>{player.name} · {player.handCount ?? player.hand.length}</button>
                  ))}</div>
                </>
              )}
            </div>
          </div>
        )}
      </main>
    );
  }

  return (
    <main className="app-shell">
      <aside className="sidebar">
        <button className="brand" onClick={() => setPage("home")}><span className="brand-mark">U</span><span>UNO<span className="brand-light">TABLE</span></span></button>
        <nav aria-label="Main navigation">
          <button className={page === "home" ? "nav-item active" : "nav-item"} onClick={() => setPage("home")}><span>⌂</span> Home</button>
          <button className="nav-item" onClick={() => document.getElementById("play-panel")?.scrollIntoView({ behavior: "smooth" })}><span>▤</span> Play</button>
          <button className={page === "profile" ? "nav-item active" : "nav-item"} onClick={() => setPage("profile")}><span>♙</span> Profile</button>
          <button className={page === "rules" ? "nav-item active" : "nav-item"} onClick={() => setPage("rules")}><span>◉</span> Rules</button>
        </nav>
        {installPrompt && <button className="nav-item install-nav" onClick={() => void installApp()}><span>⬇</span> Install app</button>}
        <div className="sidebar-bottom">
          <div className="guest-note"><span className="status-dot" /> Guest profile<br /><small>Saved on this device</small></div>
          <small className="version">UNO Table · Play together</small>
        </div>
      </aside>
      <div className="main-content">
        <header className="topbar">
          <div><span className="eyebrow">YOUR GAME NIGHT, READY</span><h2>{page === "home" ? "Home" : page === "profile" ? "Player profile" : "How to play"}</h2></div>
          <button className="profile-chip" onClick={() => setPage("profile")}><span className="profile-avatar">{profile.mascot}</span><span><b>{profile.name}</b><small>#{profile.publicId}</small></span><i>⌄</i></button>
        </header>
        {page === "home" && (
          <div className="dashboard">
            <section className="welcome-panel">
              <div className="welcome-copy">
                <span className="eyebrow">HEY, {profile.name.toUpperCase()} 👋</span>
                <h1>Good cards.<br /><span>Better company.</span></h1>
                <p>Play on one device, with friends nearby, or across the internet.</p>
                <button className="button button-primary button-large" onClick={() => document.getElementById("play-panel")?.scrollIntoView({ behavior: "smooth" })}>Choose play mode <span>↗</span></button>
              </div>
              <div className="hero-art" aria-hidden="true"><div className="orbit orbit-one" /><div className="orbit orbit-two" /><div className="hero-card hero-card-red">7</div><div className="hero-card hero-card-yellow">↻</div><div className="hero-mascot">{profile.mascot}</div><span className="sparkle sparkle-a">✦</span><span className="sparkle sparkle-b">✧</span></div>
              <span className="hero-caption">YOUR TABLE IS WAITING</span>
            </section>
            <section className="stats-strip">
              <div><small>MATCHES</small><b>{results.length}</b><span>played on this device</span></div>
              <div><small>WINS</small><b>{wins}</b><span>local matches won</span></div>
              <div><small>WIN RATE</small><b>{winRate}%</b><span>from completed games</span></div>
              <div><small>PLAYER ID</small><b>#{profile.publicId}</b><span>guest account</span></div>
            </section>
            <section className="play-panel panel" id="play-panel">
              <div className="section-heading"><div><span className="eyebrow">PICK YOUR TABLE</span><h2>Choose how to play</h2></div><span className={`local-badge ${playMode !== "offline" ? "network-badge" : ""}`}><i /> {playMode === "offline" ? "ONE DEVICE" : playMode === "lan" ? (import.meta.env.PROD ? "VERCEL HOSTED" : "SAME WI-FI / LAN") : "ANY NETWORK"}</span></div>
              <div className="mode-grid">
                {([
                  { id: "offline" as const, icon: "📱", title: "Offline", note: "Pass one device around" },
                  {
                    id: "lan" as const,
                    icon: "📶",
                    title: import.meta.env.PROD ? "LAN / Vercel" : "LAN",
                    note: import.meta.env.PROD ? "Vercel-hosted, works across networks" : "Friends on the same network",
                  },
                  { id: "online" as const, icon: "🌐", title: "Online", note: "Friends anywhere" },
                ]).map((option) => <button key={option.id} className={`mode-card ${playMode === option.id ? "selected" : ""}`} onClick={() => setPlayMode(option.id)}>
                  <span className="mode-icon">{option.icon}</span><b>{option.title}</b><small>{option.note}</small><i>{playMode === option.id ? "✓" : "○"}</i>
                </button>)}
              </div>
              <div className="variant-grid">
                {VARIANTS.map((item, index) => (
                  <button className={`variant-card ${variant === item.id ? "selected" : ""}`} key={item.id} onClick={() => chooseVariant(item.id)}>
                    <span className={`variant-art variant-art-${item.id}`}><i>{index === 0 ? "7" : index === 1 ? "↕" : "×2"}</i></span>
                    <span className="variant-info"><b>{item.name}</b><small>{item.detail}</small></span>
                    <span className="select-check">{variant === item.id ? "✓" : "＋"}</span>
                  </button>
                ))}
              </div>
              {playMode === "offline" ? <div className="setup-row">
                <label>Players <select value={seatCount} onChange={(event) => setSeatCount(Number(event.target.value))}>{[2, 3, 4, 5, 6, 7, 8, 9, 10].map((count) => <option key={count}>{count}</option>)}</select></label>
                <div className="player-name-fields" aria-label="Player names">
                  {Array.from({ length: seatCount }, (_, index) => (
                    <label key={index}>{`Player ${index + 1}`}
                      <input
                        value={playerNames[index] ?? ""}
                        onChange={(event) => setPlayerNames((previous) => {
                          const next = [...previous];
                          next[index] = event.target.value;
                          return next;
                        })}
                        placeholder={index === 0 ? profile.name : `Player ${index + 1}`}
                        maxLength={18}
                      />
                    </label>
                  ))}
                </div>
                <button className="button button-primary" onClick={startGame}>Start offline game <span>→</span></button>
              </div> : <div className="room-actions">
                <div className="room-action-card">
                  <div><span className="eyebrow">HOST A GAME</span><b>{playMode === "lan" ? (import.meta.env.PROD ? "Create a Vercel-hosted room" : "Create a LAN room") : "Create an online room"}</b><small>{playMode === "lan"
                    ? (import.meta.env.PROD ? "Uses temporary signaling and peer-to-peer gameplay across networks." : "Share your local network address and four-digit code.")
                    : "Share the website link and code with friends anywhere."}</small></div>
                  <button className="button button-primary" onClick={createRemoteRoom} disabled={connectionStatus === "connecting"}>Create room <span>→</span></button>
                </div>
                <div className="room-action-card join-room-card">
                  <label><span className="eyebrow">JOIN A GAME</span><b>Have an invitation code?</b><input inputMode={onlineRoomCodes ? "text" : "numeric"} maxLength={onlineRoomCodes ? 8 : 4} value={joinCode} onChange={(event) => setJoinCode(onlineRoomCodes ? event.target.value.toUpperCase().replace(/[^A-HJ-NP-Z2-9]/g, "").slice(0, 8) : event.target.value.replace(/\D/g, "").slice(0, 4))} placeholder={onlineRoomCodes ? "8-character code" : "4-digit code"} aria-label={onlineRoomCodes ? "Eight-character room code" : "Four-digit room code"} /></label>
                  <button className="button button-quiet" onClick={joinRemoteRoom} disabled={joinCode.length !== (onlineRoomCodes ? 8 : 4) || connectionStatus === "connecting"}>Join room <span>↗</span></button>
                </div>
              </div>}
              <p className="fine-print">{playMode === "offline"
                ? "Offline games stay on this device. Each player gets a private handoff screen."
                : playMode === "lan"
                  ? (import.meta.env.PROD
                    ? "On Vercel, this selection creates an internet-accessible room using Vercel’s game server. For a true same-Wi-Fi LAN room, run the app on the host device."
                    : "LAN uses the host’s running server. Everyone must open the host’s LAN address on the same Wi-Fi/network.")
                  : "Online play uses temporary room discovery and peer-to-peer game connections. Network restrictions may require TURN relay service."}</p>
            </section>
            <section className="lower-grid">
              <article className="panel recent-panel"><div className="section-heading"><div><span className="eyebrow">YOUR TABLE HISTORY</span><h2>Recent matches</h2></div><button className="text-button" onClick={() => setPage("profile")}>View all →</button></div>
                {results.length === 0 ? <div className="empty-state"><span>♧</span><b>Your first match is one shuffle away.</b><small>Completed local games will show up here.</small></div> : results.slice(0, 4).map((result) => <div className="history-row" key={result.id}><span className={`history-icon ${result.variant}`}>{result.variant === "classic" ? "7" : result.variant === "flip" ? "↕" : "×2"}</span><div><b>{VARIANTS.find((item) => item.id === result.variant)?.name}</b><small>{new Date(result.date).toLocaleDateString()} · {result.playerCount} players</small></div><strong>{result.winner === profile.id ? "Victory" : "Played"}</strong></div>)}
              </article>
              <article className="rules-promo"><div><span className="eyebrow">NEW TO THE TABLE?</span><h2>Learn the moves.<br />Then make your own.</h2><p>A quick guide to colors, action cards, and house rules.</p><button className="button button-light" onClick={() => setPage("rules")}>Open rules guide <span>↗</span></button></div><div className="promo-cards"><i>+2</i><i>↻</i><i>W</i></div></article>
            </section>
            <div className="infra-note"><span>ⓘ</span><p><b>Online rooms use host-authoritative peer-to-peer gameplay.</b> Voice chat and APK downloads are not configured. {import.meta.env.PROD
              ? "Vercel serves the app and temporary signaling APIs; WebRTC carries the game between players."
              : "For LAN play, run the app on the host’s network and share its LAN address."}</p></div>
          </div>
        )}
        {page === "profile" && (
          <div className="dashboard profile-page">
            <section className="profile-hero panel"><span className="profile-big">{profile.mascot}</span><div><span className="eyebrow">GUEST PLAYER · THIS DEVICE</span><h1>{profile.name}</h1><p>Player #{profile.publicId} · Joined {new Date(profile.createdAt).toLocaleDateString()}</p></div><div className="profile-actions"><button className="button button-quiet" onClick={() => {
              const nextName = window.prompt("Choose a new display name:", profile.name);
              if (nextName !== null && window.confirm(`Change your display name to "${nextName.trim()}"? Your player number will change.`)) updateProfileName(nextName);
            }}>Edit name</button><button className="button button-quiet" onClick={shareProfile}>Share profile</button></div></section>
            <section className="panel mascot-picker"><div><span className="eyebrow">PLAYER IDENTITY</span><h2>Choose your mascot</h2></div><div className="mascot-options">{MASCOTS.map((mascot) => <button className={profile.mascot === mascot ? "mascot-option selected" : "mascot-option"} key={mascot} onClick={() => setProfile((value) => ({ ...value, mascot }))} aria-label={`Choose ${mascot} mascot`}>{mascot}</button>)}</div></section>
            <section className="stats-strip profile-stats"><div><small>MATCHES</small><b>{results.length}</b><span>completed locally</span></div><div><small>WINS</small><b>{wins}</b><span>victories</span></div><div><small>LOSSES</small><b>{Math.max(0, results.length - wins)}</b><span>other results</span></div><div><small>WIN RATE</small><b>{winRate}%</b><span>all recorded matches</span></div></section>
            <section className="panel recent-panel"><div className="section-heading"><div><span className="eyebrow">MATCH HISTORY</span><h2>Completed games</h2></div></div>{results.length === 0 ? <div className="empty-state"><span>♧</span><b>No matches recorded yet.</b></div> : results.map((result) => <div className="history-row" key={result.id}><span className={`history-icon ${result.variant}`}>{result.variant === "classic" ? "7" : result.variant === "flip" ? "↕" : "×2"}</span><div><b>{VARIANTS.find((item) => item.id === result.variant)?.name}</b><small>{new Date(result.date).toLocaleString()} · {result.playerCount} players</small></div><strong>{result.winner === profile.id ? "Victory" : "Defeat"}</strong></div>)}</section>
            <p className="fine-print profile-warning">Guest profile and match history live only in this browser. Clearing site data removes them; profile recovery and cross-device identity are not configured. On iPhone or iPad, open this page in Safari, tap Share, then Add to Home Screen.</p>
            {shareNotice && <div className="toast">{shareNotice}</div>}
          </div>
        )}
        {page === "rules" && (
          <div className="dashboard rules-page">
            <section className="rules-intro"><span className="eyebrow">THE QUICK GUIDE</span><h1>Three tables.<br /><span>One big color match.</span></h1><p>Match the top card by color, number, or symbol. First to empty their hand wins—with your house rules enabled.</p></section>
            <div className="rules-grid">{VARIANTS.map((item, index) => <article className="panel rules-card" key={item.id}><span className={`history-icon ${item.id}`}>{index === 0 ? "7" : index === 1 ? "↕" : "×2"}</span><h2>{item.name}</h2><p>{item.detail}</p><ul>{(item.id === "classic" ? ["Match the active color or number.", "With two players, Skip and Reverse give the turn back to you.", "Draw Four makes your opponent draw before your next turn.", "Wild cards let you choose the next color."] : item.id === "flip" ? ["Each card has a light and dark face.", "A Flip card changes the active side.", "Dark-side action cards are tougher."] : ["Draw until you find a playable card, even if you could already play; then play it or pass.", "Stack equal or stronger draw penalties.", "Reach 25 cards and you are eliminated.", "The last active player wins if everyone else is out."]).map((line) => <li key={line}>{line}</li>)}</ul></article>)}</div>
            <section className="panel custom-rules"><span className="eyebrow">HOUSE RULES IN THIS BUILD</span><h2>Pick what makes your table yours.</h2><p>Settings apply to the next local match. Penalty stacking is enabled by default for Classic and No Mercy.</p>
              <div className="rule-toggles">{(Object.keys(rules) as Array<keyof GameRules>).map((rule) => <label className="toggle-row" key={rule}><span><b>{({
                numberOnlyWin: "Number cards only to win", zeroRule: "Zero rotates hands", sevenRule: "Seven swaps hands", catchPenalty: "UNO catch draws seven", timeoutEnabled: "Apply a penalty on timeout", timeoutChances: "Five timeout chances", timerEnabled: "Enable 30-second countdown", noMercyElimination: "No Mercy 25-card elimination", drawStacking: "Stack draw penalties",
              } as Record<keyof GameRules, string>)[rule]}</b></span><input type="checkbox" checked={rules[rule]} onChange={(event) => setRules((previous) => ({ ...previous, [rule]: event.target.checked }))} /></label>)}</div>
            </section>
          </div>
        )}
      </div>
      {error && !game && <div className="toast error-toast">{error}</div>}
      {cardToPlay && !game && null}
    </main>
  );
}
