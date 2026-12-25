import {
  DEFAULT_RULES,
  type Card,
  type CardFace,
  type CardKind,
  type Color,
  type GameRules,
  type GameState,
  type Player,
  type PlayOptions,
  type Variant,
} from "./types";

const CLASSIC_COLORS: Color[] = ["red", "yellow", "green", "blue"];
const DARK_COLORS: Color[] = ["pink", "teal", "orange", "purple"];
const DRAW_VALUES: Partial<Record<CardKind, number>> = {
  draw2: 2,
  draw4: 4,
  draw5: 5,
  draw6: 6,
  draw10: 10,
  wildDraw4: 4,
  wildDrawColor: 0,
};

function card(id: string, light: CardFace, dark?: CardFace): Card {
  return { id, light, dark };
}

function face(color: Color | null, kind: CardKind, value?: number): CardFace {
  return value === undefined ? { color, kind } : { color, kind, value };
}

function createClassicDeck(): Card[] {
  const cards: Card[] = [];
  for (const color of CLASSIC_COLORS) {
    cards.push(card(`c-${color}-0`, face(color, "number", 0)));
    for (let value = 1; value <= 9; value += 1) {
      for (let copy = 0; copy < 2; copy += 1) {
        cards.push(card(`c-${color}-${value}-${copy}`, face(color, "number", value)));
      }
    }
    for (const kind of ["skip", "reverse", "draw2"] as const) {
      for (let copy = 0; copy < 2; copy += 1) {
        cards.push(card(`c-${color}-${kind}-${copy}`, face(color, kind)));
      }
    }
  }
  for (let copy = 0; copy < 4; copy += 1) {
    cards.push(card(`c-wild-${copy}`, face(null, "wild")));
    cards.push(card(`c-wild4-${copy}`, face(null, "wildDraw4")));
  }
  return cards;
}

function createFlipDeck(): Card[] {
  const cards: Card[] = [];
  for (let colorIndex = 0; colorIndex < CLASSIC_COLORS.length; colorIndex += 1) {
    const lightColor = CLASSIC_COLORS[colorIndex];
    const darkColor = DARK_COLORS[colorIndex];
    const addPair = (suffix: string, light: CardFace, dark: CardFace) => {
      cards.push(card(`f-${colorIndex}-${suffix}`, light, dark));
    };
    addPair("0", face(lightColor, "number", 0), face(darkColor, "number", 0));
    for (let value = 1; value <= 9; value += 1) {
      for (let copy = 0; copy < 2; copy += 1) {
        addPair(`${value}-${copy}`, face(lightColor, "number", value), face(darkColor, "number", value));
      }
    }
    for (let copy = 0; copy < 2; copy += 1) {
      addPair(`skip-${copy}`, face(lightColor, "skip"), face(darkColor, "skipAll"));
      addPair(`reverse-${copy}`, face(lightColor, "reverse"), face(darkColor, "reverse"));
      addPair(`draw-${copy}`, face(lightColor, "draw2"), face(darkColor, "draw5"));
      addPair(`flip-${copy}`, face(lightColor, "flip"), face(darkColor, "flip"));
    }
  }
  for (let copy = 0; copy < 4; copy += 1) {
    cards.push(card(`f-wild-${copy}`, face(null, "wild"), face(null, "wild")));
    cards.push(card(`f-wild4-${copy}`, face(null, "wildDraw4"), face(null, "wildDrawColor")));
  }
  return cards;
}

function createMercyDeck(): Card[] {
  const cards: Card[] = [];
  for (const color of CLASSIC_COLORS) {
    cards.push(card(`m-${color}-0`, face(color, "number", 0)));
    for (let value = 1; value <= 9; value += 1) {
      const copies = value >= 6 ? 3 : 2;
      for (let copy = 0; copy < copies; copy += 1) {
        cards.push(card(`m-${color}-${value}-${copy}`, face(color, "number", value)));
      }
    }
    const actions: CardKind[] = ["skip", "reverse", "draw2", "draw4", "draw6", "draw10", "discardAll"];
    for (const kind of actions) {
      const copies = kind === "draw10" || kind === "discardAll" ? 1 : 2;
      for (let copy = 0; copy < copies; copy += 1) {
        cards.push(card(`m-${color}-${kind}-${copy}`, face(color, kind)));
      }
    }
  }
  for (let copy = 0; copy < 4; copy += 1) {
    cards.push(card(`m-wild-${copy}`, face(null, "wild")));
    cards.push(card(`m-wild4-${copy}`, face(null, "wildDraw4")));
    cards.push(card(`m-wildcolor-${copy}`, face(null, "wildDrawColor")));
  }
  return cards;
}

function shuffle<T>(items: T[], random: () => number): T[] {
  for (let index = items.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(random() * (index + 1));
    [items[index], items[swapIndex]] = [items[swapIndex], items[index]];
  }
  return items;
}

export function getFace(cardValue: Card, side: GameState["activeSide"]): CardFace {
  return side === "dark" && cardValue.dark ? cardValue.dark : cardValue.light;
}

export function createGame(
  players: Array<{ id: string; name: string }>,
  variant: Variant,
  rules: Partial<GameRules> = {},
  random: () => number = Math.random,
  now = Date.now(),
): GameState {
  if (players.length < 2 || players.length > 10) {
    throw new Error("A game needs between two and ten players.");
  }
  const source = variant === "classic" ? createClassicDeck() : variant === "flip" ? createFlipDeck() : createMercyDeck();
  const drawPile = shuffle(source, random);
  const gamePlayers: Player[] = players.map((player) => ({
    ...player,
    hand: [],
    active: true,
    timeouts: 0,
  }));
  for (let round = 0; round < 7; round += 1) {
    for (const player of gamePlayers) player.hand.push(drawPile.pop()!);
  }
  let first = drawPile.pop()!;
  while (getFace(first, "light").color === null || getFace(first, "light").kind !== "number") {
    drawPile.unshift(first);
    first = drawPile.pop()!;
  }
  return {
    variant,
    players: gamePlayers,
    drawPile,
    discardPile: [first],
    currentPlayer: 0,
    direction: 1,
    activeColor: getFace(first, "light").color!,
    activeSide: "light",
    pendingDraw: 0,
    pendingDrawStackValue: 0,
    pendingDrawColor: null,
    drawnCardId: null,
    catchWindow: null,
    rules: { ...DEFAULT_RULES, drawStacking: variant !== "flip", ...rules },
    status: "playing",
    winnerId: null,
    message: `${gamePlayers[0].name} starts the game.`,
    turnStartedAt: now,
    cardsDrawn: gamePlayers.length * 7,
  };
}

function topCard(state: GameState): Card {
  const top = state.discardPile[state.discardPile.length - 1];
  if (!top) throw new Error("The discard pile is empty.");
  return top;
}

function activePlayers(state: GameState): Player[] {
  return state.players.filter((player) => player.active);
}

function getPlayer(state: GameState, playerId: string): Player {
  const player = state.players.find((candidate) => candidate.id === playerId);
  if (!player || !player.active) throw new Error("That player is not active in this match.");
  return player;
}

function currentPlayer(state: GameState): Player {
  const player = state.players[state.currentPlayer];
  if (!player || !player.active) throw new Error("The current turn is invalid.");
  return player;
}

function advanceTurn(state: GameState, steps = 1, now = Date.now()): void {
  const count = state.players.length;
  if (!state.players[state.currentPlayer]?.active) steps = Math.max(steps, 1);
  for (let step = 0; step < steps; step += 1) {
    let attempts = 0;
    do {
      state.currentPlayer = (state.currentPlayer + state.direction + count) % count;
      attempts += 1;
    } while (!state.players[state.currentPlayer].active && attempts <= count);
  }
  state.drawnCardId = null;
  state.turnStartedAt = now;
  if (activePlayers(state).length === 1) {
    state.status = "finished";
    state.winnerId = activePlayers(state)[0].id;
  }
}

function recycleDeck(state: GameState, random: () => number): void {
  if (state.drawPile.length > 0 || state.discardPile.length <= 1) return;
  const top = state.discardPile.pop()!;
  state.drawPile = shuffle(state.discardPile, random);
  state.discardPile = [top];
}

function drawCards(
  state: GameState,
  player: Player,
  count: number,
  random: () => number,
): number {
  let drawn = 0;
  for (let index = 0; index < count; index += 1) {
    recycleDeck(state, random);
    const next = state.drawPile.pop();
    if (!next) break;
    player.hand.push(next);
    drawn += 1;
  }
  state.cardsDrawn += drawn;
  return drawn;
}

function eliminateOverLimit(state: GameState, player: Player): void {
  if (state.variant !== "mercy" || !state.rules.noMercyElimination || player.hand.length < 25) return;
  player.active = false;
  state.message = `${player.name} reached 25 cards and was eliminated.`;
  const remaining = activePlayers(state);
  if (remaining.length === 1) {
    state.status = "finished";
    state.winnerId = remaining[0].id;
  }
}

export function isPlayable(state: GameState, cardValue: Card): boolean {
  const currentFace = getFace(cardValue, state.activeSide);
  if (state.pendingDrawColor) return false;
  if (state.pendingDraw > 0) {
    if (!state.rules.drawStacking) return false;
    const amount = DRAW_VALUES[currentFace.kind];
    return amount !== undefined && amount >= (state.pendingDrawStackValue || state.pendingDraw);
  }
  const topFace = getFace(topCard(state), state.activeSide);
  if (currentFace.kind === "wildDraw4" && state.variant !== "mercy") {
    const player = state.players[state.currentPlayer];
    if (player.hand.some((heldCard) =>
      heldCard.id !== cardValue.id && getFace(heldCard, state.activeSide).color === state.activeColor
    )) return false;
  }
  return (
    currentFace.color === null ||
    currentFace.color === state.activeColor ||
    (currentFace.kind === topFace.kind && currentFace.kind !== "number") ||
    (currentFace.kind === "number" && topFace.kind === "number" && currentFace.value === topFace.value)
  );
}

export function drawOne(
  original: GameState,
  playerId: string,
  random: () => number = Math.random,
  now = Date.now(),
): GameState {
  const state = structuredClone(original);
  if (state.status !== "playing" || currentPlayer(state).id !== playerId) throw new Error("It is not your turn.");
  const player = getPlayer(state, playerId);
  if (state.pendingDrawColor) {
    let drawn = 0;
    let reachedColor = false;
    while (!reachedColor) {
      const count = drawCards(state, player, 1, random);
      if (!count) break;
      drawn += count;
      const lastCard = player.hand[player.hand.length - 1];
      reachedColor = getFace(lastCard, state.activeSide).color === state.pendingDrawColor;
    }
    state.pendingDrawColor = null;
    eliminateOverLimit(state, player);
    state.message = `${player.name} drew ${drawn} cards for Wild Draw Color.`;
    advanceTurn(state, 1, now);
    return state;
  }
  if (state.pendingDraw > 0) {
    const drawn = drawCards(state, player, state.pendingDraw, random);
    state.message = `${player.name} drew ${drawn} penalty cards.`;
    state.pendingDraw = 0;
    state.pendingDrawStackValue = 0;
    eliminateOverLimit(state, player);
    advanceTurn(state, 1, now);
    return state;
  }
  if (state.drawnCardId) throw new Error("You have already drawn this turn.");
  if (state.variant === "mercy") {
    let drawn = 0;
    let playableCard: Card | undefined;
    while (true) {
      const count = drawCards(state, player, 1, random);
      if (!count) break;
      drawn += count;
      eliminateOverLimit(state, player);
      if (!player.active) {
        advanceTurn(state, 1, now);
        return state;
      }
      const candidate = player.hand[player.hand.length - 1];
      if (isPlayable(state, candidate)) {
        playableCard = candidate;
        break;
      }
      if (state.drawPile.length === 0 && state.discardPile.length <= 1) break;
    }
    if (playableCard) {
      state.drawnCardId = playableCard.id;
      state.message = `${player.name} drew ${drawn} cards and found one to play.`;
      return state;
    }
    if (drawn > 0) {
      state.message = `${player.name} drew ${drawn} cards but none were playable.`;
      advanceTurn(state, 1, now);
      return state;
    }
    state.message = "There are no cards available to draw.";
    advanceTurn(state, 1, now);
    return state;
  }
  const drawn = drawCards(state, player, 1, random);
  if (!drawn) {
    state.message = "There are no cards available to draw.";
    advanceTurn(state, 1, now);
    return state;
  }
  state.drawnCardId = player.hand[player.hand.length - 1].id;
  state.message = `${player.name} drew a card. Play any legal card or pass.`;
  return state;
}

export function passTurn(original: GameState, playerId: string, now = Date.now()): GameState {
  const state = structuredClone(original);
  if (state.status !== "playing" || currentPlayer(state).id !== playerId) throw new Error("It is not your turn.");
  if (!state.drawnCardId || state.pendingDraw > 0) throw new Error("Draw before passing.");
  state.message = `${getPlayer(state, playerId).name} passed.`;
  advanceTurn(state, 1, now);
  return state;
}

function chooseColor(state: GameState, faceValue: CardFace, chosenColor?: Color): void {
  if (faceValue.color) {
    state.activeColor = faceValue.color;
    return;
  }
  if (!chosenColor) throw new Error("Choose a color for the wild card.");
  const availableColors = state.activeSide === "dark" ? DARK_COLORS : CLASSIC_COLORS;
  if (!availableColors.includes(chosenColor)) throw new Error("That color is not available on this side.");
  state.activeColor = chosenColor;
}

function rotateHands(state: GameState): void {
  const players = activePlayers(state);
  if (players.length < 2) return;
  const hands = players.map((player) => player.hand);
  for (let index = 0; index < players.length; index += 1) {
    const next = (index + state.direction + players.length) % players.length;
    players[next].hand = hands[index];
  }
}

export function playCard(
  original: GameState,
  playerId: string,
  cardId: string,
  options: PlayOptions = {},
  random: () => number = Math.random,
): GameState {
  const state = structuredClone(original);
  const now = options.now ?? Date.now();
  if (state.status !== "playing" || currentPlayer(state).id !== playerId) throw new Error("It is not your turn.");
  const player = getPlayer(state, playerId);
  const cardIndex = player.hand.findIndex((candidate) => candidate.id === cardId);
  if (cardIndex < 0) throw new Error("That card is not in your hand.");
  const playedCard = player.hand[cardIndex];
  const additionalCardIds = options.additionalCardIds ?? [];
  if (!Array.isArray(additionalCardIds) || additionalCardIds.length > player.hand.length - 1) {
    throw new Error("Choose valid matching cards to play together.");
  }
  const cardIds = [cardId, ...additionalCardIds];
  if (new Set(cardIds).size !== cardIds.length) throw new Error("A card cannot be played twice.");
  const playedCards = [playedCard];
  for (const additionalCardId of additionalCardIds) {
    const additionalCard = player.hand.find((candidate) => candidate.id === additionalCardId);
    if (!additionalCard) throw new Error("That card is not in your hand.");
    playedCards.push(additionalCard);
  }
  const playedFace = getFace(playedCard, state.activeSide);
  const playedFaces = playedCards.map((candidate) => getFace(candidate, state.activeSide));
  if (playedCards.length > 1 && (
    playedFace.kind !== "number" ||
    playedFaces.some((faceValue) =>
      faceValue.kind !== "number" || faceValue.color !== playedFace.color || faceValue.value !== playedFace.value
    )
  )) {
    throw new Error("Only cards with the same color and number can be played together.");
  }
  if (playedCards.some((candidate) => !isPlayable(state, candidate))) throw new Error("That card cannot be played now.");
  if (playedFace.color === null && !options.chosenColor) throw new Error("Choose a color for the wild card.");
  if (playedFace.kind === "number" && playedFace.value === 7 && state.rules.sevenRule) {
    if (!options.targetPlayerId || options.targetPlayerId === playerId) {
      throw new Error("Choose another active player to swap hands with.");
    }
    getPlayer(state, options.targetPlayerId);
  }

  for (const cardToDiscard of playedCards) {
    player.hand.splice(player.hand.findIndex((candidate) => candidate.id === cardToDiscard.id), 1);
    state.discardPile.push(cardToDiscard);
  }
  chooseColor(state, playedFace, options.chosenColor);
  state.catchWindow = null;
  state.drawnCardId = null;
  state.message = `${player.name} played ${describeFace(playedFace)}${playedCards.length > 1 ? ` x${playedCards.length}` : ""}.`;

  const drawAmount = DRAW_VALUES[playedFace.kind] ?? 0;
  if (drawAmount > 0) {
    state.pendingDraw += drawAmount;
    state.pendingDrawStackValue = drawAmount;
    state.message = `${player.name} played ${describeFace(playedFace)}. Draw ${state.pendingDraw} or stack.`;
  }
  if (playedFace.kind === "wildDrawColor") {
    state.pendingDrawColor = state.activeColor;
    state.message = `${player.name} played Wild Draw Color. Draw until ${state.activeColor}.`;
  }
  if (playedFace.kind === "reverse") {
    state.direction = state.direction === 1 ? -1 : 1;
  }
  const twoPlayersRemain = activePlayers(state).length === 2;
  if (playedFace.kind === "skip" || playedFace.kind === "skipAll" || (playedFace.kind === "reverse" && twoPlayersRemain)) {
    advanceTurn(state, playedFace.kind === "skipAll" ? activePlayers(state).length : 2, now);
  } else {
    advanceTurn(state, 1, now);
  }
  if (playedFace.kind === "flip" && state.variant === "flip") {
    state.activeSide = state.activeSide === "light" ? "dark" : "light";
    const newFace = getFace(playedCard, state.activeSide);
    if (newFace.color) state.activeColor = newFace.color;
  }
  if (playedFace.kind === "number" && playedFace.value === 0 && state.rules.zeroRule) rotateHands(state);
  if (playedFace.kind === "number" && playedFace.value === 7 && state.rules.sevenRule) {
    const target = getPlayer(state, options.targetPlayerId!);
    [player.hand, target.hand] = [target.hand, player.hand];
  }
  if (player.hand.length === 1 && state.rules.catchPenalty) {
    if (options.callUno) {
      state.message = `${player.name} called UNO!`;
    } else {
      state.catchWindow = { playerId, expiresAt: now + 4000 };
      state.message = `${player.name} forgot UNO! Catch them now.`;
    }
  }
  if (player.hand.length === 0) {
    if (state.rules.numberOnlyWin && playedFace.kind !== "number") {
      drawCards(state, player, 1, random);
      state.message = `${player.name} must finish with a number card and drew one card.`;
    } else {
      state.status = "finished";
      state.winnerId = player.id;
      state.message = `${player.name} wins!`;
      return state;
    }
  }
  eliminateOverLimit(state, player);
  return state;
}

export function catchUno(
  original: GameState,
  catcherId: string,
  random: () => number = Math.random,
  now = Date.now(),
): GameState {
  const state = structuredClone(original);
  const window = state.catchWindow;
  if (!state.rules.catchPenalty || !window || now > window.expiresAt) throw new Error("There is no active UNO catch.");
  if (window.playerId === catcherId) throw new Error("You cannot catch yourself.");
  const catcher = getPlayer(state, catcherId);
  const target = getPlayer(state, window.playerId);
  const drawn = drawCards(state, target, 7, random);
  state.catchWindow = null;
  eliminateOverLimit(state, target);
  state.message = `${catcher.name} caught ${target.name}; they drew ${drawn} cards.`;
  return state;
}

export function recordTimeout(original: GameState, now = Date.now()): GameState {
  const state = structuredClone(original);
  if (state.status !== "playing") return state;
  const player = currentPlayer(state);
  player.timeouts += 1;
  if (state.rules.timeoutChances && player.timeouts >= 5) {
    player.active = false;
    state.message = `${player.name} ran out of timeout chances and was eliminated.`;
    advanceTurn(state, 0, now);
    return state;
  }
  if (state.rules.timeoutEnabled) {
    if (state.pendingDrawColor) {
      let foundColor = false;
      while (!foundColor) {
        const drawn = drawCards(state, player, 1, Math.random);
        if (!drawn) break;
        const lastCard = player.hand[player.hand.length - 1];
        foundColor = getFace(lastCard, state.activeSide).color === state.pendingDrawColor;
      }
      state.pendingDrawColor = null;
    } else if (state.pendingDraw > 0) {
      drawCards(state, player, state.pendingDraw, Math.random);
      state.pendingDraw = 0;
      state.pendingDrawStackValue = 0;
    } else {
      drawCards(state, player, 1, Math.random);
    }
    eliminateOverLimit(state, player);
  } else {
    state.pendingDraw = 0;
    state.pendingDrawStackValue = 0;
    state.pendingDrawColor = null;
  }
  state.message = `${player.name} timed out (${player.timeouts}/5).`;
  advanceTurn(state, 1, now);
  return state;
}

export function describeFace(faceValue: CardFace): string {
  if (faceValue.kind === "number") return `${faceValue.color} ${faceValue.value}`;
  if (faceValue.color === null) return faceValue.kind.replace(/([A-Z])/g, " $1").replace(/^./, (letter) => letter.toUpperCase());
  return `${faceValue.color} ${faceValue.kind}`;
}

export function copyRules(rules: Partial<GameRules>): GameRules {
  return { ...DEFAULT_RULES, ...rules };
}
