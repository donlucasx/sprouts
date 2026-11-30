import { describe, it, expect, afterEach } from "vitest";
import { fullFits, textWidth, LABEL_SIZE } from "@/garden/widget-layout";
import { t, writeLangChoice } from "@/i18n";

// 11-30 (his device note, Spanish 3x2 on the Seeker, 276x274 dp): "too wordy and the words overlap the planting ring".
const geom = (w: number, h: number) => {
  const W = w - 8, H = h - 8, R = Math.min(W, H) / 2 - 8, sw = Math.max(5, R / 17);
  const T = Math.round(Math.min(30, Math.max(18, R * 0.19))), S = Math.max(LABEL_SIZE, Math.round(T * 0.5)), A = Math.max(12, Math.round(T * 0.55));
  return { R, sw, T, S, A, fits: fullFits(R, sw, T, S, A) };
};
const vars = (lang: "en" | "es") => ({ amount: "$3,36", goal: "$5,00", when: t("next.when.tomorrowMorning"), clock: lang === "es" ? "7:00" : "7 AM" });
const pick = (forms: string[], ok: (s: string) => boolean) => forms.find(ok) ?? forms[forms.length - 1];

describe("the full widget's lower lines fit inside the ring (fullFits)", () => {
  afterEach(() => writeLangChoice("auto"));

  it("his Seeker: the Spanish 'se planta mañana por la mañana' no longer fits; a shorter Spanish form is picked; English keeps tomorrow morning", () => {
    const { fits } = geom(276, 274);
    writeLangChoice("es");
    const es = t("widget.reached.label", vars("es")).split("|");
    expect(fits.label(es[0])).toBe(false);
    expect(pick(es, fits.label)).toBe("se planta a las 7:00");
    expect(pick(t("widget.reached.big", vars("es")).split("|"), fits.big)).toBe("$3,36 ahorrados");
    writeLangChoice("en");
    expect(pick(t("widget.reached.label", vars("en")).split("|"), fits.label)).toBe("plants tomorrow morning");
  });

  it("every label form picked, in both languages and at the smallest to largest full sizes, is narrower than the ring at the foot", () => {
    for (const [w, h] of [[200, 200], [276, 274], [380, 380]]) {
      const g = geom(w, h);
      const inner = g.R - g.sw / 2 - 2;
      const footChord = 2 * Math.sqrt(inner * inner - (g.R * 0.73) ** 2);
      for (const lang of ["en", "es"] as const) {
        writeLangChoice(lang);
        for (const k of ["widget.reached.label", "widget.saving.label", "widget.noUsdc.label", "widget.paused.label", "widget.walletAsk"] as const) {
          const chosen = pick(t(k, vars(lang)).split("|"), g.fits.label);
          if (g.fits.label(chosen)) expect(textWidth(chosen, g.S, false)).toBeLessThanOrEqual(footChord);
        }
      }
    }
  });

  it("the accent line keeps the old title check too (a paused garden's headline is the title, at T, in the ring's widest band)", () => {
    const { fits, R, T } = geom(276, 274);
    const wide = "W".repeat(40);
    expect(fits.big(wide)).toBe(false);
    expect(textWidth("$3,36 saved", T - 2, true)).toBeLessThanOrEqual(R * 1.5);
  });
});
