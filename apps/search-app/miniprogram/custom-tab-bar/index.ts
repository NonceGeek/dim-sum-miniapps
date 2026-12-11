import { openAssistant } from '../utils/assistant'
import { drawOrbWaves, ORB_LOOP_SECONDS, type OrbPalette } from '../utils/orb-waves'

// The orb ring is baked once into a sprite sheet and played back as a plain image with CSS steps.
// A live <canvas> is a native layer: it floats above popups and lags behind page transitions.
const SPRITE_COLUMNS = 16, SPRITE_ROWS = 8
// Bump when drawOrbWaves changes so stale sheets on disk are not reused.
const SPRITE_VERSION = 1
// One sheet per palette: idle for every capable device, active (selected tab) only on high-end phones.
const sprites: Record<OrbPalette, { promise: Promise<string> | null, path: string }> = {
  idle: { promise: null, path: '' },
  active: { promise: null, path: '' },
}
function spriteSize() {
  const info = wx.getSystemInfoSync()
  // iPad-wide windows make the sheet huge; keep each canvas side within the 4096px iOS limit or the bake fails silently.
  const frame = Math.round(160 * info.windowWidth / 750), ratio = Math.min(info.pixelRatio || 1, 2, 4096 / (frame * SPRITE_COLUMNS))
  return { frame, ratio }
}
// The baked sheet is kept in user data so later cold starts show the ring at once instead of re-baking.
function spriteCachePath(palette: OrbPalette) {
  const { frame, ratio } = spriteSize()
  const prefix = palette === 'idle' ? 'orb-ring' : `orb-ring-${palette}`
  return `${wx.env.USER_DATA_PATH}/${prefix}-v${SPRITE_VERSION}-${frame}-${Math.round(ratio * 100)}.png`
}
function cachedSprite(palette: OrbPalette): string {
  const path = spriteCachePath(palette)
  try { wx.getFileSystemManager().accessSync(path); return path } catch { return '' }
}
function buildSprite(component: WechatMiniprogram.Component.TrivialInstance, palette: OrbPalette): Promise<string> {
  const { frame, ratio } = spriteSize(), cachePath = spriteCachePath(palette)
  const frames = SPRITE_COLUMNS * SPRITE_ROWS
  return new Promise((resolve, reject) => {
    component.setData({ orbBuilder: `width:${frame * SPRITE_COLUMNS}px;height:${frame * SPRITE_ROWS}px;` }, () => {
      component.createSelectorQuery().select('.assistant-orb__builder').fields({ node: true }).exec(nodes => {
        const canvas = nodes?.[0]?.node as WechatMiniprogram.Canvas | undefined
        if (!canvas) { reject(new Error('Orb builder canvas missing')); return }
        canvas.width = frame * SPRITE_COLUMNS * ratio; canvas.height = frame * SPRITE_ROWS * ratio
        const ctx = canvas.getContext('2d')
        for (let index = 0; index < frames; index++) {
          ctx.setTransform(ratio, 0, 0, ratio, (index % SPRITE_COLUMNS) * frame * ratio, Math.floor(index / SPRITE_COLUMNS) * frame * ratio)
          drawOrbWaves(ctx, frame, index / frames * ORB_LOOP_SECONDS, palette)
        }
        wx.canvasToTempFilePath({ canvas, fileType: 'png', destWidth: canvas.width, destHeight: canvas.height, success: result => {
          // Persisting is best effort: the temp file still works for this launch.
          wx.getFileSystemManager().copyFile({ srcPath: result.tempFilePath, destPath: cachePath, success: () => resolve(cachePath), fail: () => resolve(result.tempFilePath) })
        }, fail: reject } as WechatMiniprogram.CanvasToTempFilePathOption)
      })
    })
  })
}
// Bakes share one builder canvas, so they run one after another.
let bakeQueue: Promise<unknown> = Promise.resolve()
function loadSprite(component: WechatMiniprogram.Component.TrivialInstance, palette: OrbPalette): Promise<string> {
  const state = sprites[palette]
  if (!state.path) state.path = cachedSprite(palette)
  if (state.path) return Promise.resolve(state.path)
  if (!state.promise) {
    const promise = bakeQueue.then(() => buildSprite(component, palette))
    state.promise = promise
    bakeQueue = promise.catch(() => undefined)
    promise.then(path => { state.path = path }, () => { state.promise = null })
  }
  return state.promise
}

// Low-end phones skip the sprite: baking blocks the logic thread for seconds and the sheet costs ~10MB.
// modelLevel: 0 unknown, 1 high, 2 mid, 3 low. Older base libraries without the API count as unknown.
type DeviceTier = 'high' | 'mid' | 'low' | 'unknown'
let tier: Promise<DeviceTier> | null = null
function deviceTier(): Promise<DeviceTier> {
  if (!tier) tier = new Promise(resolve => {
    const api = (wx as any).getDeviceBenchmarkInfo
    if (typeof api !== 'function') { resolve('unknown'); return }
    api({ success: (info: { modelLevel?: number }) => resolve(({ 1: 'high', 2: 'mid', 3: 'low' } as Record<number, DeviceTier>)[info.modelLevel ?? 0] || 'unknown'), fail: () => resolve('unknown') })
  })
  return tier
}

// iOS 13 and older bake unreliably: iOS 12 yields a blank sheet, others a grey-tinted one that greys out the orb.
function isOldIOS(): boolean {
  const match = /iOS\s+(\d+)/i.exec(wx.getSystemInfoSync().system || '')
  return !!match && Number(match[1]) < 14
}

const tabs = [
  { icon: "search", label: "查粤语", value: "/pages/index/index" },
  { icon: "chat", label: "AI", value: "/pages/assistant/assistant" },
  { icon: "bookmark", label: "我的", value: "/pages/profile/profile" },
];

Component({
  properties: {
    appearanceStyle: { type: String, value: '' },
    fixed: { type: Boolean, value: true },
    navigateOnActive: { type: Boolean, value: false },
    // Stacked pages that embed the bar declare their tab here; tab pages still set `value` from onShow.
    current: { type: String, value: '', observer(value: string) { if (value) this.setData({ value }) } },
  },
  data: {
    value: "/pages/index/index",
    hidden: false,
    orbSprite: '',
    orbSpriteActive: '',
    orbBuilder: '',
    orbFallback: false,
    tabs,
  },
  lifetimes: {
    attached() { if (this.properties.current) this.setData({ value: this.properties.current }) },
    ready() {
      deviceTier().then(level => {
        if (level === 'low' || isOldIOS()) { this.setData({ orbFallback: true }); return }
        const idle = sprites.idle.path || cachedSprite('idle')
        // Show the CSS ring while the sheet bakes so the first launch is never ringless.
        this.setData(idle ? { orbSprite: idle } : { orbFallback: true })
        const idleJob = loadSprite(this, 'idle').then(
          path => this.setData({ orbSprite: path, orbFallback: false }),
          error => { console.warn('[orb] sprite bake failed, using CSS ring', error); this.setData({ orbFallback: true }) },
        )
        // Only high-end phones get the recoloured selected ring; others keep the idle ring when selected.
        const activeJob = level === 'high'
          ? loadSprite(this, 'active').then(path => this.setData({ orbSpriteActive: path }), error => console.warn('[orb] active sprite bake failed', error))
          : Promise.resolve()
        // Drop the builder canvas only after every bake is done; they share it.
        Promise.all([idleJob, activeJob]).then(() => { if (this.data.orbBuilder) this.setData({ orbBuilder: '' }) })
      })
    },
  },
  methods: {
    onChange(event: WechatMiniprogram.CustomEvent<{ value: string }>) {
      const url = event.detail.value;

      if (!url || (url === this.data.value && !this.properties.navigateOnActive)) {
        return;
      }

      if (url === '/pages/assistant/assistant') {
        const pages = getCurrentPages(); const host = pages[pages.length - 1]
        if (host) openAssistant(host, { source: 'tab' })
        return
      }

      wx.switchTab({
        url,
        fail: () => {
          wx.showToast({ title: "页面切换失败", icon: "none" });
        },
      });
    },
  },
});

export {};
