/**
 * R363 + R364 (10-05): the widget's layout, as numbers, so it can be tested without Android. Laid out for the SQUARE first (R364's
 * default, 2x2): the total big and alone at the top with a tiny "your garden" under it, the garden in the middle, ONE state line at the
 * bottom. A wide widget (4x2) keeps the total at the left and the garden at its right, the state line along the bottom. Every box is in
 * widget dp from the widget's top-left corner.
 */
export const W_PAD = 12;
/** A widget narrower than this (the 110 dp minimum, a 2x2 on a dense 5-column grid) keeps a thinner margin. */
const NARROW_W = 140, NARROW_PAD = 8;
export const padFor = (width: number) => (width < NARROW_W ? NARROW_PAD : W_PAD);
export const BIG_SIZE = 24;
/** The total shrinks to fit a narrow widget (a five-figure garden on a 2x2 dense grid), never under this. */
export const BIG_MIN = 16;
/** Garden2's headline (10-11, his note "too big"; Kimi's analysis): one small bold line, the garden the hero; down to G2_BIG_MIN on a narrow widget. */
export const G2_BIG = 16, G2_BIG_MIN = 13;
export const LABEL_SIZE = 11;
export const STATE_SIZE = 12;
/** The state line shrinks to fit the dense 2x2 ("A bud is ready. Water it." at 150 dp), never under this. */
export const STATE_MIN = 10;
/** Each line's box: Roboto's line height is about 1.17 em, and Android's font padding adds more: at 1.25 the "g" of "Waiting" was
 *  clipped on the Seeker's 2x1 (his note 10-27), so 1.35. */
export const lineBox = (size: number) => Math.ceil(size * 1.35);
const GAP = 4;
/** Wide (text left, garden right) from this width to height ratio: 4x2 is about 2.1, 3x2 about 1.5 (stacked), the square 1. */
export const WIDE_RATIO = 2;   // 10-27: at 1.8 the Saga's 3x2 (opening 336 x 177, 1.9) took the side column and its garden only the right half
/**
 * The slim pill (both styles): one row tall and at least twice as wide. 10-27 (his note "not when resizing into the pill shaped
 * versions"): a ratio of 3 alone missed the Seeker's 4x1 (372 x 131 dp, 2.84), which drew the stacked layout with a sliver of garden.
 * The height keeps a 4x2 on a wide grid (430 x 205, 320 x 150: about 2.1) out of it; the 2x1 (about 1.5) keeps its garden.
 */
export const SLIM_RATIO = 2, SLIM_MAX_H = 145;
export const isSlim = (width: number, height: number) => height < SLIM_MAX_H && width / Math.max(1, height) >= SLIM_RATIO;
const COL_GAP = 10;

/**
 * Roboto's advance widths in em (Android's default sans-serif), rounded up, so an estimate never says a line fits when it does not.
 * Bold adds about 4 percent.
 */
const NARROW = new Set([..."ijlI.,:;'!|"]);
const WIDE = new Set([..."mwMW"]);
export function textWidth(text: string, size: number, bold = false): number {
  let em = 0;
  for (const c of text) {
    if (c === " ") em += 0.25;
    else if (NARROW.has(c)) em += 0.27;
    else if (WIDE.has(c)) em += 0.88;
    else if (/[0-9$+]/.test(c)) em += 0.57;
    else if (/[A-Z]/.test(c)) em += 0.66;
    else em += 0.55;
  }
  return em * size * (bold ? 1.04 : 1);
}

export type Box = { x: number; y: number; w: number; h: number };
export type WidgetLayout = { mode: "stacked" | "wide"; pad: number; bigSize: number; stateSize: number; stateLines: 1 | 2; header: Box; garden: Box; state: Box };

/** The widget's three boxes for a `width` by `height` widget showing `big` (the total), its `label` and the state `line`, `pad` in from its edges. */
/** Garden2's progress bar under the headline (10-11): its height and the gap above it, in dp. */
export const BAR_H = 4, BAR_GAP = 5;
export function widgetLayout(width: number, height: number, big: string, label: string, line = "", pad = padFor(width), bar = false, bigMax = BIG_SIZE, bigMin = BIG_MIN): WidgetLayout {
  const barH = bar ? BAR_GAP + BAR_H : 0;
  const P = pad, innerW = width - 2 * P, innerH = height - 2 * P;
  // wide only when the total's column (at its smallest size) leaves the garden most of the width
  const wide = width / Math.max(1, height) >= WIDE_RATIO && textWidth(big, bigMin, true) <= innerW * 0.4;
  const fitSize = (room: number) => {
    let s = bigMax;
    while (s > bigMin && textWidth(big, s, true) > room) s--;
    return s;
  };
  let stateSize = STATE_SIZE;
  while (stateSize > STATE_MIN && textWidth(line, stateSize, true) > innerW) stateSize--;
  // a line that does not fit at STATE_MIN (the bud's call on a 110 dp widget) wraps to two lines rather than cut "Water it."
  const stateLines: 1 | 2 = textWidth(line, stateSize, true) > innerW ? 2 : 1;
  const stateH = lineBox(STATE_SIZE) * stateLines;
  const state: Box = { x: P, y: height - P - stateH, w: innerW, h: stateH };
  if (wide) {
    // the total's column as wide as its own text (the larger of the two lines), at most 40 percent of the widget
    const bigSize = fitSize(innerW * 0.4);
    const colW = Math.ceil(Math.max(textWidth(big, bigSize, true), textWidth(label, LABEL_SIZE)) + 2);
    const header: Box = { x: P, y: P, w: colW, h: lineBox(bigSize) + lineBox(LABEL_SIZE) + barH };
    const garden: Box = { x: P + colW + COL_GAP, y: P, w: innerW - colW - COL_GAP, h: Math.max(1, innerH - stateH - GAP) };
    return { mode: "wide", pad: P, bigSize, stateSize, stateLines, header, garden, state };
  }
  const bigSize = fitSize(innerW);
  const header: Box = { x: P, y: P, w: innerW, h: lineBox(bigSize) + lineBox(LABEL_SIZE) + barH };
  const gy = header.y + header.h + GAP;
  const garden: Box = { x: P, y: gy, w: innerW, h: Math.max(1, state.y - GAP - gy) };
  return { mode: "stacked", pad: P, bigSize, stateSize, stateLines, header, garden, state };
}

/** The smallest widget, both styles: words and the gauge, no art (10-27: the Seeker's smallest widget, which he calls the 1x1, is
 *  180 x 131 dp; a launcher with narrower cells gives less, and a one-cell widget can come with no size at all). */
export const isSmallest = (width: number, height: number) => width < 200 && height < 145;
/** One cell on the Seeker's grid (its 2-column widget is 180 x 131 dp), for a widget the launcher gave no size. */
export const ONE_CELL = { w: 84, h: 120 } as const;
/** 10-27: a one-cell widget arrives with no size (0 x 0: Android leaves its size options unset); it is drawn as one cell. */
export const sizeOrOneCell = (info: { width: number; height: number }) => ({
  width: info.width > 0 ? info.width : ONE_CELL.w,
  height: info.height > 0 ? info.height : ONE_CELL.h,
});

/** The fit checks a widget headline form is picked with (lib/widget-state pickForm). */
export type Fits = { big: (t: string) => boolean; label: (t: string) => boolean; line: (t: string) => boolean };

/**
 * 11-30 (his device note, Spanish 3x2: "too wordy and the words overlap the planting ring"): in the full widget the two lower lines sit
 * where the ring narrows, but every form was checked at 11 dp against 1.5 R, the ring's widest. Each line is now checked at the size it is
 * drawn (the accent at A, the foot at S) against the chord of the ring's inner edge at that line's lowest point, less a margin. Calibrated
 * on his Seeker (276x274 dp, R 125): the foot's bottom sits ~0.73 R below the centre; "se planta mañana por la mañana" (~176 dp) crossed
 * the ring there, "$3,36 ahorrados" (~96 dp) on the accent line did not. A label can be the foot (S) or, in an ask, the accent (A, one line
 * higher): checked as both, the foot (S, regular) on its chord and the accent (A, bold) on its own. A big is the accent at A, or in a paused garden the title at T, whose
 * band is the ring's widest (kept at the old check, T - 2 against 1.5 R).
 */
export function fullFits(R: number, sw: number, T: number, S: number, A: number): Fits {
  const inner = R - sw / 2 - 2;                        // the stroke's inner edge, less 2 dp
  const chord = (y: number) => (y >= inner ? 0 : 2 * Math.sqrt(inner * inner - y * y));
  const footBottom = R * 0.73;
  const footRoom = chord(footBottom) - 4;
  const accentRoom = chord(footBottom - lineBox(S)) - 4;
  return {
    big: (t) => textWidth(t, A, true) <= accentRoom && textWidth(t, T - 2, true) <= R * 1.5,
    label: (t) => textWidth(t, S, false) <= footRoom && textWidth(t, A, true) <= accentRoom,
    line: (t) => textWidth(t, S, true) <= footRoom,
  };
}
