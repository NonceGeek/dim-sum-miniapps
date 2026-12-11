// The animation repeats every ORB_LOOP_SECONDS so it can be baked into a looping sprite.
// Every speed is a whole multiple of 2π / ORB_LOOP_SECONDS (close to the original free-running speeds).
export const ORB_LOOP_SECONDS = 16
const step = Math.PI * 2 / ORB_LOOP_SECONDS
const layerSpeeds = [2 * step, 2 * step, 3 * step, 3 * step]

// Idle is the soft pastel ring; active matches the selected orb's blue → purple → pink → orange gradient.
export const ORB_PALETTES = {
  idle: ['#8b8aff', '#bc79ee', '#ed87ba', '#efbd76'],
  active: ['#587cff', '#b645ee', '#ec429c', '#ff732a'],
}
export type OrbPalette = keyof typeof ORB_PALETTES

// Independent phases deform each contour; the artwork itself never rotates.
export function drawOrbWaves(ctx: any, size: number, time: number, palette: OrbPalette = 'idle') {
  ctx.clearRect(0, 0, size, size)
  const colors = ORB_PALETTES[palette]
  for (let layer = 0; layer < colors.length; layer++) {
    const phase = layer * 1.7
    ctx.beginPath()
    for (let index = 0; index <= 160; index++) {
      const angle = index / 160 * Math.PI * 2
      const wave = Math.sin(angle * 3 + time * layerSpeeds[layer] + phase) * 0.013
        + Math.sin(angle * 2 - time * 3 * step + phase) * 0.01
        + Math.sin(angle * 5 + time * 2 * step - phase) * 0.005
      const radius = size * (0.351 + layer * 0.002 + wave)
      const x = size / 2 + Math.cos(angle) * radius
      const y = size / 2 + Math.sin(angle) * radius
      if (index === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.closePath()
    const gradient = ctx.createLinearGradient(0, size * 0.2, size, size * 0.8)
    gradient.addColorStop(0, colors[layer])
    gradient.addColorStop(0.55, colors[(layer + 1) % colors.length])
    gradient.addColorStop(1, colors[(layer + 2) % colors.length])
    ctx.strokeStyle = gradient
    ctx.globalAlpha = 0.5 + Math.sin(time * 2 * step + phase) * 0.12
    ctx.shadowColor = colors[layer]
    ctx.shadowBlur = size * 0.035
    ctx.lineWidth = size * 0.009
    ctx.stroke()
  }
  ctx.globalAlpha = 1
  ctx.shadowBlur = 0
}
