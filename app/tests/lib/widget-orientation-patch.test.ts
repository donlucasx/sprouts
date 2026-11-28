import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

// 11-27 (his device test): a background wake drew the landscape pair (wide + short), so the widget was a one-row pill in its full cell.
// 11-28 (his device test, build 5): still on a wifi-reconnect redraw while opening the app drew it right, so portrait now comes from the
// REAL display size, the Configuration only without a display (Kimi scope 11-28), and each size read logs its numbers ("SproutsWidget").
const DIR = 'node_modules/react-native-android-widget/android/src/main/java/com/reactnativeandroidwidget/'
const UTIL = DIR + 'RNWidgetUtil.java'
const LANDSCAPE = 2
// the same rule as the patch's portraitFrom, so its cases are pinned here
const portraitFrom = (cfg: number, w: number, h: number) => (w > 0 && h > 0 ? w <= h : cfg !== LANDSCAPE)
describe('widget size: the orientation patch stays applied', () => {
  it('is registered in pnpm-workspace.yaml', () => {
    expect(readFileSync('pnpm-workspace.yaml', 'utf8')).toContain('react-native-android-widget@0.22.1: patches/react-native-android-widget@0.22.1.patch')
  })
  it('width and height both decide portrait through the display-first rule', () => {
    const s = readFileSync(UTIL, 'utf8')
    expect(s.match(/boolean isPortrait = isPortrait\(context\);/g)).toHaveLength(2)
    expect(s).toContain('if (displayW > 0 && displayH > 0) return displayW <= displayH;')
    expect(s).toContain('return configOrientation != android.content.res.Configuration.ORIENTATION_LANDSCAPE;')
    expect(s).toContain('d.getRealMetrics(m);')
    expect(s).not.toContain('orientation == ORIENTATION_PORTRAIT')
  })
  it('the rule: a stale LANDSCAPE config on a portrait screen is portrait; no display falls back to the config', () => {
    expect(portraitFrom(LANDSCAPE, 1200, 2670)).toBe(true)
    expect(portraitFrom(0, 1200, 2670)).toBe(true)
    expect(portraitFrom(1, 2670, 1200)).toBe(false)
    expect(portraitFrom(0, 0, 0)).toBe(true)
    expect(portraitFrom(LANDSCAPE, 0, 0)).toBe(false)
  })
  it('logs the size where the background worker freezes it and where the app draws it', () => {
    expect(readFileSync(DIR + 'RNWidgetJsCommunication.java', 'utf8')).toContain('RNWidgetUtil.logSize(context, widgetId, "background " + widgetAction);')
    expect(readFileSync(UTIL, 'utf8')).toContain('logSize(context, id, "foreground");')
  })
})
