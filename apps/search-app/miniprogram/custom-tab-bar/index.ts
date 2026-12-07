import { openAssistant } from '../utils/assistant'
import { drawOrbWaves, ORB_LOOP_SECONDS } from '../utils/orb-waves'

// The orb ring is baked once into a sprite sheet and played back as a plain image with CSS steps.
// A live <canvas> is a native layer: it floats above popups and lags behind page transitions.
const SPRITE_COLUMNS = 16, SPRITE_ROWS = 8
let sprite: Promise<string> | null = null
function buildSprite(component: WechatMiniprogram.Component.TrivialInstance): Promise<string> {
  const info = wx.getSystemInfoSync()
  // iPad-wide windows make the sheet huge; keep each canvas side within the 4096px iOS limit or the bake fails silently.
  const frame = Math.round(160 * info.windowWidth / 750), ratio = Math.min(info.pixelRatio || 1, 2, 4096 / (frame * SPRITE_COLUMNS))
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
          drawOrbWaves(ctx, frame, index / frames * ORB_LOOP_SECONDS)
        }
        wx.canvasToTempFilePath({ canvas, fileType: 'png', destWidth: canvas.width, destHeight: canvas.height, success: result => resolve(result.tempFilePath), fail: reject } as WechatMiniprogram.CanvasToTempFilePathOption)
      })
    })
  })
}

const tabs = [
  { icon: "search", label: "查粤语", value: "/pages/index/index" },
  { icon: "chat", label: "粤AI", value: "/pages/assistant/assistant" },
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
    orbBuilder: '',
    orbFallback: false,
    tabs,
  },
  lifetimes: {
    attached() { if (this.properties.current) this.setData({ value: this.properties.current }) },
    ready() {
      if (!sprite) sprite = buildSprite(this)
      sprite.then(path => this.setData({ orbSprite: path, orbBuilder: '' }), error => { console.warn('[orb] sprite bake failed, using CSS ring', error); sprite = null; this.setData({ orbBuilder: '', orbFallback: true }) })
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
