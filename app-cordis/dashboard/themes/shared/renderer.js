window.createDashboardThemeRenderer = function(allowShader) {
  var $ = function(id) { return document.getElementById(id) }
  /* Three.js + GLSL underwater layer. It is isolated from chat layout and
     falls back to the CSS background when WebGL or the CDN is unavailable. */
  var underwaterCanvas = $('underwaterCanvas')
  var underwaterRenderer = null
  var underwaterMaterial = null
  var underwaterFrame = 0
  var underwaterPulseStart = -Infinity
  var lastUnderwaterPulseAt = -Infinity
  var underwaterPulsePending = false
  var underwaterReducedMotion = false
  var underwaterThinking = false
  var underwaterTheme = false
  var cognitionCoreReady = false
  var thinkingStartedAt = 0
  var thinkingElapsedAtEnd = 0
  var thinkingLevelFrom = 0
  var thinkingLevelTo = 0
  var thinkingLevelStartedAt = -Infinity
  var thinkingLevelDuration = 0
  function setUnderwaterTheme(active) {
    underwaterTheme = active
    if (underwaterMaterial && underwaterMaterial.uniforms.uTheme) underwaterMaterial.uniforms.uTheme.value = active ? 1 : 0
  }
  function triggerUnderwaterPulse() {
    if (!underwaterCanvas || underwaterReducedMotion) return
    var now = performance.now()
    if (underwaterTheme && now - lastUnderwaterPulseAt < 5000) return
    lastUnderwaterPulseAt = now
    underwaterPulsePending = true
    if (underwaterMaterial) {
      underwaterPulseStart = now
      underwaterPulsePending = false
    }
  }
  function getUnderwaterThinkingLevel(now) {
    if (thinkingLevelStartedAt === -Infinity) return thinkingLevelTo
    var progress = Math.min(Math.max((now - thinkingLevelStartedAt) / Math.max(thinkingLevelDuration, 1), 0), 1)
    if (progress >= 1) {
      thinkingLevelFrom = thinkingLevelTo
      thinkingLevelStartedAt = -Infinity
      return thinkingLevelTo
    }
    var eased = progress * progress * (3 - 2 * progress)
    return thinkingLevelFrom + (thinkingLevelTo - thinkingLevelFrom) * eased
  }
  function setUnderwaterThinking(active) {
    if (active === underwaterThinking) return
    var now = performance.now()
    var currentLevel = getUnderwaterThinkingLevel(now)
    if (active) {
      thinkingStartedAt = now
      thinkingElapsedAtEnd = 0
    } else {
      thinkingElapsedAtEnd = Math.max(0, (now - thinkingStartedAt) / 1000)
    }
    underwaterThinking = active
    thinkingLevelFrom = currentLevel
    thinkingLevelTo = active ? 1 : 0
    thinkingLevelStartedAt = now
    thinkingLevelDuration = active ? 550 : 1500
    document.body.setAttribute('data-thinking', active ? 'true' : 'false')
    if (underwaterMaterial && underwaterMaterial.uniforms.uThinking) underwaterMaterial.uniforms.uThinking.value = currentLevel
  }
  function setCognitionCoreReady(ready) {
    cognitionCoreReady = ready
    document.body.setAttribute('data-core-ready', ready ? 'true' : 'false')
    if (underwaterMaterial && underwaterMaterial.uniforms.uCoreReady) underwaterMaterial.uniforms.uCoreReady.value = ready ? 1 : 0
  }
  function initUnderwaterShader(THREE) {
    if (!underwaterCanvas || !THREE || underwaterRenderer) return
    try {
      underwaterRenderer = new THREE.WebGLRenderer({ canvas: underwaterCanvas, alpha: true, antialias: false, powerPreference: 'high-performance' })
      underwaterRenderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5))
      underwaterRenderer.setSize(window.innerWidth, window.innerHeight, false)
      var scene = new THREE.Scene()
      var camera = new THREE.Camera()
      var vertex = 'varying vec2 vUv; void main(){vUv=uv;gl_Position=vec4(position,1.0);}'
      var fragment = [
        // ── Preamble & uniforms ──
        'precision highp float; varying vec2 vUv;',
        'uniform vec2 uResolution; uniform float uTime; uniform float uPulse; uniform float uThinking; uniform float uTheme; uniform float uCoreReady; uniform float uThinkingElapsed;',
        // ── Utility functions ──
        'float ring(vec2 p,float r,float w){return smoothstep(w,0.,abs(length(p)-r));}',
        'float lseg(vec2 p,float a,float w){float c=cos(a),s=sin(a);return smoothstep(w,0.,abs(p.x*c+p.y*s));}',
        'float arc(vec2 p,float radius,float startAngle,float endAngle,float rotation,float width){float a=atan(p.y,p.x)-rotation;float r=abs(length(p)-radius);float angle=mod(a-startAngle+6.283185,6.283185);float span=mod(endAngle-startAngle+6.283185,6.283185);float mask=step(angle,span);return smoothstep(width,0.,r)*mask;}',
        'float hash(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}',
        'float vnoise(vec2 p){vec2 i=floor(p);vec2 f=fract(p);f=f*f*(3.-2.*f);return mix(mix(hash(i),hash(i+vec2(1.,0.)),f.x),mix(hash(i+vec2(0.,1.)),hash(i+vec2(1.,1.)),f.x),f.y);}',
        // ── Common state ──
        'void main(){float aspect=uResolution.x/uResolution.y;vec2 p=(vUv-.5)*vec2(aspect,1.);float thinkRamp=smoothstep(0.,12.,uThinkingElapsed);float idleSpeed=.165;float thinkingSpeed=mix(idleSpeed,1.02,thinkRamp);float speed=mix(idleSpeed,thinkingSpeed,uThinking);float rotation=uCoreReady*uTime*speed;float breathe=.5+.5*sin(uTime*(mix(1.2,2.3,thinkRamp*uThinking)));float thinkExtra=uThinking*thinkRamp;',
        ...window.carapacePrimeShader,
        ...window.carapaceUnderwaterShader,
        'gl_FragColor=vec4(mix(monoColor,waterColor,uTheme),1.);}',
      ].join(' ')
      underwaterMaterial = new THREE.ShaderMaterial({ uniforms: { uResolution: { value: new THREE.Vector2(window.innerWidth, window.innerHeight) }, uTime: { value: 0 }, uPulse: { value: 1 }, uThinking: { value: getUnderwaterThinkingLevel(performance.now()) }, uTheme: { value: underwaterTheme ? 1 : 0 }, uCoreReady: { value: cognitionCoreReady ? 1 : 0 }, uThinkingElapsed: { value: underwaterThinking ? Math.max(0, (performance.now() - thinkingStartedAt) / 1000) : thinkingElapsedAtEnd } }, vertexShader: vertex, fragmentShader: fragment, depthWrite: false, depthTest: false })
      document.body.classList.add('shader-ready')
      scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), underwaterMaterial))
      var resize = function() { underwaterRenderer.setSize(window.innerWidth, window.innerHeight, false); underwaterMaterial.uniforms.uResolution.value.set(window.innerWidth, window.innerHeight) }
      window.addEventListener('resize', resize)
      var render = function(now) {
        if (!underwaterRenderer || !underwaterMaterial) return
        underwaterMaterial.uniforms.uTime.value = now / 1000
        underwaterMaterial.uniforms.uPulse.value = underwaterPulseStart === -Infinity ? 1 : Math.min(Math.max((now - underwaterPulseStart) / 1900, 0), 1)
        underwaterMaterial.uniforms.uThinking.value = getUnderwaterThinkingLevel(now)
        underwaterMaterial.uniforms.uThinkingElapsed.value = underwaterThinking ? Math.max(0, (now - thinkingStartedAt) / 1000) : thinkingElapsedAtEnd
        underwaterMaterial.uniforms.uCoreReady.value = cognitionCoreReady ? 1 : 0
        underwaterRenderer.render(scene, camera)
        underwaterFrame = window.requestAnimationFrame(render)
      }
      underwaterFrame = window.requestAnimationFrame(render)
      if (underwaterPulsePending) { underwaterPulseStart = performance.now(); underwaterPulsePending = false }
      window.addEventListener('beforeunload', function() { window.cancelAnimationFrame(underwaterFrame); underwaterRenderer.dispose(); underwaterMaterial.dispose() }, { once: true })
    } catch (_) { underwaterRenderer = null; underwaterMaterial = null }
  }
  underwaterReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (allowShader && underwaterCanvas && !underwaterReducedMotion) void import('/dashboard/assets/three.module.js').then(initUnderwaterShader).catch(function() {})


  return { setUnderwaterTheme, triggerUnderwaterPulse, setUnderwaterThinking, setCognitionCoreReady }
}
