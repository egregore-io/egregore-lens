/** Seconds after which the opening shows what there is, whatever is still missing. */
export const longestWait = 8;
/** Once every part says it is there, this long nothing more may come in. */
export const settleTime = .35;
/** A chat in which somebody is writing never comes to rest. */
export const settleLimit = 2;

// Elapsed seconds in the opening, excluding any wait for the first page.
export const openingTiming = {
  // One piece of the mark lands with each note.
  pieces: [0.28, 0.64, 1],
  flight: 0.15,
  // Until the page is ready the pieces wait here, apart and out of focus.
  wait: 1.2,
  close: 1.27,
  sharp: 1.33,
  shutter: 1.36,
  compression: 0.1,
  growthDuration: 2.82,
  flashHold: 0.05,
  flashDuration: 0.14,
  glowDecay: 0.74,
  ringStart: 0.07,
  ringVisible: 0.92,
  ringRest: 2.3,
  lightPeriod: 2.6,
  transition: 3,
  veilDelay: 0.07,
  end: 4.6,
} as const;

export const shortTiming = {
  shutter: .4,
  transition: .65,
  end: 1.3,
} as const;
