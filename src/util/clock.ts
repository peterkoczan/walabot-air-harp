export type Clock = () => number;

export const systemClock: Clock = () => Date.now();

export type Sleep = (ms: number) => Promise<void>;

/** setTimeout-based sleep; cooperates with vitest fake timers. */
export const sleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
