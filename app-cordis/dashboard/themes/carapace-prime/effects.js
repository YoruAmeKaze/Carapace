window.createCarapacePrimeEffects = function() {
  var underwaterCanvas = document.getElementById('underwaterCanvas')
  var monochromeWaveCanvas = null
  var monochromeWaveFrame = 0
  var monochromeWaveResizeHandler = null
  function triggerMonochromeComponentWave() {
    if (document.body.getAttribute('data-theme') !== 'carapace-prime' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    if (monochromeWaveFrame) window.cancelAnimationFrame(monochromeWaveFrame)
    if (monochromeWaveResizeHandler) window.removeEventListener('resize', monochromeWaveResizeHandler)
    monochromeWaveResizeHandler = null
    if (monochromeWaveCanvas && monochromeWaveCanvas.parentNode) monochromeWaveCanvas.parentNode.removeChild(monochromeWaveCanvas)
    monochromeWaveCanvas = null

    var originX = 28
    var originY = 28
    var duration = 2700
    var ratio = Math.min(window.devicePixelRatio || 1, 1.5)
    var canvas = document.createElement('canvas')
    var context = canvas.getContext('2d')
    if (!context) return
    monochromeWaveCanvas = canvas
    canvas.setAttribute('aria-hidden', 'true')
    canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;z-index:99;pointer-events:none;'
    document.body.appendChild(canvas)

    var points = []
    var glyphs = []
    var maxDistance = Math.hypot(Math.max(originX, window.innerWidth - originX), Math.max(originY, window.innerHeight - originY))
    function whiteTone(value) {
      var parts = String(value || '').match(/[\d.]+/g)
      if (!parts || parts.length < 3) return false
      var r = Number(parts[0]), g = Number(parts[1]), b = Number(parts[2])
      var alpha = parts.length > 3 ? Number(parts[3]) : 1
      return alpha > .035 && Math.min(r, g, b) > 112 && Math.max(r, g, b) - Math.min(r, g, b) < 100
    }
    function addLine(x1, y1, x2, y2) {
      var length = Math.hypot(x2 - x1, y2 - y1)
      var steps = Math.max(1, Math.ceil(length / 2.5))
      for (var i = 0; i <= steps; i++) {
        var t = i / steps
        var x = x1 + (x2 - x1) * t
        var y = y1 + (y2 - y1) * t
        points.push({ x: x, y: y, distance: Math.hypot(x - originX, y - originY) })
      }
    }
    function collectGeometry() {
      points = []
      glyphs = []
      var elements = document.querySelectorAll('body *')
      Array.prototype.forEach.call(elements, function(el) {
        if (el === canvas || el === underwaterCanvas || el.matches('.ambient, .scanlines, .mono-orbit-fallback')) return
        var style = window.getComputedStyle(el)
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) < .04) return
        var rect = el.getBoundingClientRect()
        if (rect.width < 1 || rect.height < 1) return

        ;['Top', 'Right', 'Bottom', 'Left'].forEach(function(side) {
          var width = parseFloat(style['border' + side + 'Width']) || 0
          var color = style['border' + side + 'Color']
          if (width <= 0 || style['border' + side + 'Style'] === 'none' || !whiteTone(color)) return
          if (side === 'Top') addLine(rect.left, rect.top + width / 2, rect.right, rect.top + width / 2)
          else if (side === 'Right') addLine(rect.right - width / 2, rect.top, rect.right - width / 2, rect.bottom)
          else if (side === 'Bottom') addLine(rect.left, rect.bottom - width / 2, rect.right, rect.bottom - width / 2)
          else addLine(rect.left + width / 2, rect.top, rect.left + width / 2, rect.bottom)
        })

        if (el.matches('.conversation-shell')) {
          var corner = 28
          addLine(rect.left, rect.top, rect.left + corner, rect.top)
          addLine(rect.left, rect.top, rect.left, rect.top + corner)
          addLine(rect.right - corner, rect.top, rect.right, rect.top)
          addLine(rect.right, rect.top, rect.right, rect.top + corner)
          addLine(rect.left, rect.bottom - corner, rect.left + corner, rect.bottom)
          addLine(rect.left, rect.bottom - corner, rect.left, rect.bottom)
          addLine(rect.right - corner, rect.bottom, rect.right, rect.bottom)
          addLine(rect.right, rect.bottom - corner, rect.right, rect.bottom)
        } else if (el.matches('.conversation-shell .cmd-field')) {
          addLine(rect.left, rect.top, rect.left + 18, rect.top)
          addLine(rect.left, rect.top, rect.left, rect.top + 12)
          addLine(rect.right - 18, rect.top, rect.right, rect.top)
          addLine(rect.right, rect.top, rect.right, rect.top + 12)
          addLine(rect.left, rect.bottom, rect.right, rect.bottom)
        }

        Array.prototype.forEach.call(el.childNodes, function(node) {
          if (node.nodeType !== 3 || !node.nodeValue || !node.nodeValue.trim() || !whiteTone(style.color)) return
          var range = document.createRange()
          var offset = 0
          Array.from(node.nodeValue).forEach(function(char) {
            range.setStart(node, offset)
            range.setEnd(node, offset + char.length)
            offset += char.length
            var glyphRect = range.getBoundingClientRect()
            if (!glyphRect.width || !glyphRect.height) return
            glyphs.push({
              char: char,
              x: glyphRect.left + glyphRect.width / 2,
              y: glyphRect.top + glyphRect.height / 2,
              distance: Math.hypot(glyphRect.left + glyphRect.width / 2 - originX, glyphRect.top + glyphRect.height / 2 - originY),
              font: style.font || style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily,
              size: parseFloat(style.fontSize) || 12,
            })
          })
        })
      })

      var svgLines = document.querySelectorAll('svg path, svg line, svg polyline, svg polygon, svg circle, svg ellipse, svg rect')
      Array.prototype.forEach.call(svgLines, function(shape) {
        if (shape.closest('.mono-orbit-fallback')) return
        var style = window.getComputedStyle(shape)
        if (!whiteTone(style.stroke) || (parseFloat(style.strokeWidth) || 0) <= 0 || typeof shape.getTotalLength !== 'function' || typeof shape.getPointAtLength !== 'function') return
        try {
          var length = shape.getTotalLength()
          var matrix = shape.getScreenCTM()
          if (!matrix || !length) return
          var steps = Math.max(1, Math.ceil(length / 2.5))
          for (var i = 0; i <= steps; i++) {
            var local = shape.getPointAtLength(length * i / steps)
            var screen = local.matrixTransform(matrix)
            points.push({ x: screen.x, y: screen.y, distance: Math.hypot(screen.x - originX, screen.y - originY) })
          }
        } catch (_) {}
      })
    }
    function resizeCanvas() {
      ratio = Math.min(window.devicePixelRatio || 1, 1.5)
      canvas.width = Math.round(window.innerWidth * ratio)
      canvas.height = Math.round(window.innerHeight * ratio)
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
    }
    resizeCanvas()
    collectGeometry()
    monochromeWaveResizeHandler = function() {
      if (monochromeWaveCanvas !== canvas) return
      resizeCanvas()
      maxDistance = Math.hypot(Math.max(originX, window.innerWidth - originX), Math.max(originY, window.innerHeight - originY))
      collectGeometry()
    }
    window.addEventListener('resize', monochromeWaveResizeHandler)
    var startedAt = performance.now()
    function frame(now) {
      if (monochromeWaveCanvas !== canvas) return
      var elapsed = now - startedAt
      var progress = Math.min(elapsed / duration, 1)
      var eased = progress * progress * (3 - 2 * progress)
      var waveRadius = eased * maxDistance
      var envelope = Math.min(1, elapsed / 120) * Math.min(1, (duration - elapsed) / 400)
      context.clearRect(0, 0, window.innerWidth, window.innerHeight)

      // ── Layer 1: radial background glow from origin ──
      var burstAlpha = Math.max(0, (1 - progress * 1.6)) * envelope * .38
      if (burstAlpha > .004) {
        var burstGrad = context.createRadialGradient(originX, originY, 0, originX, originY, waveRadius * .9 + 60)
        burstGrad.addColorStop(0, 'rgba(255,255,255,' + Math.min(burstAlpha * 1.4, .32) + ')')
        burstGrad.addColorStop(.3, 'rgba(255,255,255,' + Math.min(burstAlpha * .6, .14) + ')')
        burstGrad.addColorStop(1, 'rgba(255,255,255,0)')
        context.globalAlpha = 1
        context.shadowBlur = 0
        context.fillStyle = burstGrad
        context.beginPath()
        context.arc(originX, originY, waveRadius * .9 + 60, 0, Math.PI * 2)
        context.fill()
      }

      // ── Layer 2: expanding arc rings at wave front ──
      var ringAlpha = envelope * (1 - progress * .55)
      if (ringAlpha > .01 && waveRadius > 2) {
        // primary ring — bright tight
        context.globalAlpha = Math.min(ringAlpha * .9, .82)
        context.shadowColor = '#fff'
        context.shadowBlur = 18
        context.strokeStyle = 'rgba(255,255,255,' + Math.min(ringAlpha * .95, .88) + ')'
        context.lineWidth = 1.2
        context.beginPath()
        context.arc(originX, originY, waveRadius, 0, Math.PI * 2)
        context.stroke()
        // outer halo ring — wide glow
        context.globalAlpha = Math.min(ringAlpha * .45, .4)
        context.shadowBlur = 42
        context.lineWidth = 4
        context.beginPath()
        context.arc(originX, originY, waveRadius, 0, Math.PI * 2)
        context.stroke()
        // secondary trailing ring
        var trailR = waveRadius * .82
        if (trailR > 2) {
          context.globalAlpha = Math.min(ringAlpha * .22, .2)
          context.shadowBlur = 24
          context.lineWidth = 1
          context.beginPath()
          context.arc(originX, originY, trailR, 0, Math.PI * 2)
          context.stroke()
        }
      }

      // ── Layer 3: existing geometry points (borders, SVG strokes) ──
      context.shadowColor = '#fff'
      points.forEach(function(point) {
        var width = 14 + Math.min(point.distance * .009, 28)
        var delta = point.distance - waveRadius
        var strength = Math.exp(-(delta * delta) / (2 * width * width)) * envelope * (.92 - .18 * progress)
        if (strength < .02) return
        context.globalAlpha = Math.min(strength * .55, .52)
        context.shadowBlur = 24 + strength * 32
        context.fillStyle = '#fff'
        context.fillRect(point.x - 1.5, point.y - 1.5, 3, 3)
        context.globalAlpha = Math.min(strength * 1.1, .95)
        context.shadowBlur = 5 + strength * 8
        context.fillRect(point.x - .8, point.y - .8, 1.6, 1.6)
      })

      // ── Layer 4: glyph illumination ──
      var lastFont = ''
      glyphs.forEach(function(glyph) {
        var width = 20 + Math.min(glyph.distance * .007, 22)
        var delta = glyph.distance - waveRadius
        var strength = Math.exp(-(delta * delta) / (2 * width * width)) * envelope * (.92 - .18 * progress)
        if (strength < .03) return
        if (lastFont !== glyph.font) { context.font = glyph.font; lastFont = glyph.font }
        context.globalAlpha = Math.min(strength * .48, .44)
        context.shadowColor = '#fff'
        context.shadowBlur = glyph.size * (1.2 + strength * 1.4)
        context.fillStyle = '#fff'
        context.textAlign = 'center'
        context.textBaseline = 'middle'
        context.fillText(glyph.char, glyph.x, glyph.y)
        context.globalAlpha = Math.min(strength * .82, .78)
        context.shadowBlur = glyph.size * .4
        context.fillText(glyph.char, glyph.x, glyph.y)
      })
      context.globalAlpha = 1
      context.shadowBlur = 0
      if (progress < 1) monochromeWaveFrame = window.requestAnimationFrame(frame)
      else {
        canvas.parentNode && canvas.parentNode.removeChild(canvas)
        monochromeWaveCanvas = null
        monochromeWaveFrame = 0
        if (monochromeWaveResizeHandler) window.removeEventListener('resize', monochromeWaveResizeHandler)
        monochromeWaveResizeHandler = null
      }
    }
    monochromeWaveFrame = window.requestAnimationFrame(frame)
  }

  return { triggerMonochromeComponentWave }
}
