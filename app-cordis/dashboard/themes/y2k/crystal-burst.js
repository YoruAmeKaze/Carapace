import * as THREE from 'three'

const CAMERA_Z = 9
const FOV = 36
const UP = new THREE.Vector3(0, 1, 0)
const PAPER = 0xf8fafc
const RING = [[1, 0], [.52, .83], [-.66, 1], [-1, .08], [-.55, -.92], [.66, -.71]]

function randomFrom(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
}

// metal=true bakes a brighter cold-white to steel gradient with soft horizon bands,
// so polished metal reads as brushed steel instead of black plastic between highlights.
function studioLight(renderer, metal = false) {
  const width = 256, height = 128
  const pixels = new Float32Array(width * height * 4)
  const cards = [
    [ .20, .39, .50, .054, .370, [8.2, 9.0, 10.5]],
    [-.67, .24, .51, .235, .130, [4.9, 5.3, 6.1]],
    [ .70,-.27, .21, .047, .250, [1.0, 3.4, 5.5]],
    [-.12,-.83, .39, .235, .077, [2.4, 2.3, 3.5]],
    [-.29, .77,-.63, .135, .160, [7.0, 7.5, 8.5]],
    [ .56, .33,-.78, .175, .295, [4.2, 5.1, 7.0]],
    [-.80,-.20,-.70, .300, .045, [3.8, 4.2, 5.5]],
  ].map(([x, y, z, a, b, rgb]) => {
    const n = new THREE.Vector3(x, y, z).normalize()
    const right = new THREE.Vector3().crossVectors(UP, n).normalize()
    return { n, right, vertical: new THREE.Vector3().crossVectors(n, right), a, b, rgb }
  })
  const ray = new THREE.Vector3()
  for (let y = 0; y < height; y++) {
    const lat = Math.PI * ((y + .5) / height - .5)
    for (let x = 0; x < width; x++) {
      const lon = 2 * Math.PI * ((x + .5) / width - .5)
      ray.set(Math.cos(lon) * Math.cos(lat), Math.sin(lat), Math.sin(lon) * Math.cos(lat))
      const i = (y * width + x) * 4
      const sky = ray.y * .5 + .5
      const fill = metal
        ? (.16 + .62 * sky * sky) * (1 + .22 * Math.sin(lat * 23 + lon * 1.5))
        : .043 + .15 * Math.max(0, ray.y)
      pixels[i] = fill * (metal ? .80 : .74)
      pixels[i + 1] = fill * (metal ? .93 : .88)
      pixels[i + 2] = fill * (metal ? 1.12 : 1.18)
      pixels[i + 3] = 1
      for (const { n, right, vertical, a, b, rgb } of cards) {
        const facing = ray.dot(n)
        if (facing <= 0) continue
        const u = Math.abs(ray.dot(right) / (facing * a))
        const v = Math.abs(ray.dot(vertical) / (facing * b))
        const strength = 1 - THREE.MathUtils.smoothstep(Math.max(u, v), .76, 1.22)
        for (let c = 0; c < 3; c++) pixels[i + c] += strength * rgb[c]
      }
    }
  }
  const source = new THREE.DataTexture(pixels, width, height, THREE.RGBAFormat, THREE.FloatType)
  source.mapping = THREE.EquirectangularReflectionMapping
  source.colorSpace = THREE.LinearSRGBColorSpace
  source.magFilter = THREE.LinearFilter
  source.minFilter = THREE.LinearFilter
  source.needsUpdate = true
  const pmrem = new THREE.PMREMGenerator(renderer)
  const lighting = pmrem.fromEquirectangular(source)
  source.dispose()
  pmrem.dispose()
  return lighting
}

function prism(length, width, depth, cant, lean, shoulder) {
  const ring = (y, scale, x, z) => RING.map(([u, v]) => [
    width * .5 * u * scale + x, length * y, depth * .5 * v * scale + z,
  ])
  const rings = [ring(0, .40, 0, 0), ring(shoulder, 1, 0, 0),
    ring(.72, .51, cant * .48, lean * .45)]
  const point = [cant, length, lean]
  const positions = [], uvs = [], colors = []
  const shades = [1, .91, .73, .97, .78, .92]
  const addFace = (vertices, coords, shade) => {
    for (let i = 0; i < vertices.length; i++) {
      positions.push(...vertices[i])
      uvs.push(coords[i][0], vertices[i][1] / length)
      colors.push(shade * .94, shade * .98, shade)
    }
  }
  for (let side = 0; side < RING.length; side++) {
    const next = (side + 1) % RING.length
    const shade = shades[side]
    for (let i = 0; i < rings.length - 1; i++) {
      const [base, top] = [rings[i], rings[i + 1]]
      const [a, b, c, d] = [base[side], top[side], top[next], base[next]]
      addFace([a, b, c, a, c, d], [[0], [0], [1], [0], [1], [1]], shade)
    }
    addFace([rings[2][side], point, rings[2][next]], [[0], [.5], [1]], Math.min(1, shade * 1.06))
  }
  const base = rings[0]
  for (let i = 1; i < base.length - 1; i++) {
    addFace([base[0], base[i], base[i + 1]], [[0], [.5], [1]], .72)
  }
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3))
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
  geo.computeVertexNormals()
  return geo
}

function surface(params) {
  const material = new THREE.MeshPhysicalMaterial({ vertexColors: true, ...params })
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = `varying vec2 vCrystalUv;\n${shader.vertexShader}`
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvCrystalUv = uv;')
    shader.fragmentShader = `varying vec2 vCrystalUv;\n${shader.fragmentShader}`
      .replace('#include <roughnessmap_fragment>', `
        #include <roughnessmap_fragment>
        float x = vCrystalUv.x;
        float y = vCrystalUv.y;
        float cut = x + .012 * sin(y * 19.0 + x * 8.0) + .006 * sin(y * 43.0 - x * 12.0);
        float band = .5 + .5 * cos(cut * 38.0 + 2.7 * sin(x * 15.0));
        float fine = .5 + .5 * cos(cut * 211.0 + 3.8 * sin(x * 61.0));
        float surfaceSlip = pow(fine, 16.0) * (1.0 - smoothstep(.0015, .018, fwidth(x)));
        float broken = smoothstep(.32, .81, sin(y * 17.0 - x * 22.0) * .5 + .5);
        float grain = surfaceSlip * broken * (1.0 - smoothstep(.72, .98, y));
        diffuseColor.rgb *= .972 + .028 * band - .09 * grain;
        roughnessFactor += band * .012 + grain * (metalness > .5 ? .035 : .082);
      `)
      .replace('#include <opaque_fragment>', `
        float edgeDistance = min(x, 1.0 - x);
        float edgeWidth = clamp(fwidth(x), .001, .034);
        float bevel = 1.0 - smoothstep(.002, .003 + edgeWidth * .9, edgeDistance);
        float incidence = 1.0 - saturate(dot(normal, geometryViewDir));
        outgoingLight += vec3(.40, .58, .79) * bevel * (.055 + .40 * incidence * incidence);
        #include <opaque_fragment>
      `)
      .replace('#include <transmission_fragment>', THREE.ShaderChunk.transmission_fragment.replace(
        'material.thickness = thickness;', `
          // The optical path narrows towards the ridge and the pointed end.
          float ridge = clamp(1.0 - abs(2.0 * x - 1.0), 0.0, 1.0);
          float prismPath = mix(.09, 1.12, ridge) * mix(1.0, .16, smoothstep(.30, 1.0, y));
          material.thickness = thickness * prismPath;
        `))
  }
  return material
}

function materials() {
  return {
    ice: surface({ color: 0xfafbff, transmission: .98, thickness: .36, ior: 1.56,
      dispersion: .17, roughness: .028, attenuationColor: 0x9ad6f3, attenuationDistance: 1.85,
      specularIntensity: 1.17, envMapIntensity: 1.34 }),
    cobalt: surface({ color: 0xd8ecff, transmission: .94, thickness: .61, ior: 1.62,
      dispersion: .19, roughness: .035, attenuationColor: 0x3d73bf, attenuationDistance: .88,
      specularIntensity: 1.24, envMapIntensity: 1.40 }),
    teal: surface({ color: 0xeffcff, transmission: .95, thickness: .47, ior: 1.53,
      dispersion: .13, roughness: .031, attenuationColor: 0x64bfcc, attenuationDistance: .76,
      specularIntensity: 1.21, envMapIntensity: 1.16 }),
    chrome: surface({ color: 0xd6e1ec, metalness: 1, roughness: .024,
      anisotropy: .62, anisotropyRotation: Math.PI * .5,
      specularIntensity: 1.7, clearcoat: .35, clearcoatRoughness: .02, envMapIntensity: 2.1 }),
    ink: surface({ color: 0x1d3d72, metalness: 1, roughness: .085,
      anisotropy: .5, anisotropyRotation: Math.PI * .5,
      specularIntensity: 1.5, clearcoat: .3, clearcoatRoughness: .03, envMapIntensity: 1.75 }),
  }
}

function composition(palette) {
  const cluster = new THREE.Group()
  const figure = []
  const rng = randomFrom(956441)
  const range = (a, b) => a + rng() * (b - a)
  function shard(angle, length, width, z, roll, type, root, depthRatio) {
    const a = THREE.MathUtils.degToRad(angle)
    const direction = new THREE.Vector3(Math.cos(a), Math.sin(a), z).normalize()
    const geometry = prism(length, width, width * depthRatio,
      width * range(-.38, .38), width * range(-.22, .22), range(.14, .31))
    const mesh = new THREE.Mesh(geometry, palette[type])
    mesh.quaternion.setFromUnitVectors(UP, direction)
    mesh.rotateY(THREE.MathUtils.degToRad(roll))
    const front = root[2] > .8
    if (front) {
      mesh.material = mesh.material.clone()
      mesh.material.onBeforeCompile = palette[type].onBeforeCompile
      mesh.material.userData.baseLight = mesh.material.envMapIntensity
    }
    // Roots are pulled towards one core and buried in it, so every shard
    // reads as grown from the same mass when the cluster turns sideways.
    mesh.position.set(root[0] * .7, root[1] * .7, root[2] * (front ? .62 : .3))
    if (!front) mesh.position.addScaledVector(direction, -length * .1)
    const cross = new THREE.Vector3(0, 0, 1).applyQuaternion(mesh.quaternion)
    figure.push({ mesh, cross, direction, front, root: mesh.position.clone(), phase: range(0, 6.28), speed: range(.13, .22) })
    cluster.add(mesh)
  }

  // Angle, length, width, forward slope, axial roll, material, root, depth/width.
  const main = [
    [146, 4.95, .98, -.13,  18, 'ice',    [.08, .04, -.27], .41],
    [127, 4.08, .89,  .22, -18, 'cobalt', [.06, .12, .22],  .52],
    [101, 3.34, .48, -.31,  66, 'chrome', [.20, .16, -.68], .53],
    [ 64, 4.10, .78, -.26,  32, 'ice',    [.26, .18, -.13], .52],
    [ 42, 3.26, .70,  .28, -46, 'teal',   [.19,-.04, .26],  .49],
    [ 16, 3.45, .63,  .04,  71, 'ink',    [.23, .01, -.52], .37],
    [-18, 3.60, .74, -.27,  20, 'ice',    [.24,-.15, -.14], .45],
    [-42, 3.47, .81,  .30, -16, 'cobalt', [.16,-.10, .49],  .52],
    [-64, 2.74, .68,  .40,  59, 'chrome', [.06,-.14, .37],  .42],
    [-94, 2.62, .53, -.21,  31, 'ice',    [-.16,-.21,-.21], .48],
    [-126,2.14, .61, -.34, -42, 'ink',    [-.18,-.11,-.22], .52],
    [-161,2.52, .64,  .13,  55, 'teal',   [-.10,-.06, .20], .57],
    [174, 3.22, .45, -.19, -23, 'chrome', [-.16, .03,-.42], .44],
  ]
  // Three broad foreground facets approach the lens; the finer fan stays behind them.
  main[1] = [132, 4.2, 1.18, .65, -18, 'cobalt', [.04,.14,.95], .55]
  main[4] = [36, 3.9, 1.26, .78, -46, 'teal', [.32,0,1.05], .52]
  main[7] = [-40, 3.8, 1.13, .58, -16, 'ice', [.20,-.18,.84], .57]
  for (const spec of main) shard(...spec)

  const fans = [[143, 16, 6], [63, 25, 5], [-34, 28, 6], [-107, 15, 4], [177, 15, 4]]
  const colors = ['ice', 'cobalt', 'ice', 'teal', 'chrome', 'ice']
  let index = 0
  for (const [angle, spread, count] of fans) {
    for (let i = 0; i < count; i++, index++) {
      const a = angle + range(-spread, spread)
      const narrow = i % 3 === 0
      shard(a, range(1.24, 3.69), narrow ? range(.055, .14) : range(.19, .40),
        range(-.63, .24), range(-100, 100), colors[index % colors.length],
        [range(-.32, .43), range(-.35, .30), range(-.91, .44)], range(.29, .66))
    }
  }
  for (let i = 0; i < 14; i++) {
    const angle = range(-180, 180)
    const a = THREE.MathUtils.degToRad(angle)
    const r = range(.12, .98)
    shard(angle, range(.32, 1.30), range(.14, .39), range(-.36, .70), range(-180, 180),
      ['ice', 'chrome', 'cobalt', 'ink'][i % 4],
      [Math.cos(a) * r, Math.sin(a) * r * .70, range(-.54, .78)], range(.60, .91))
  }
  // Fat, short facets at the centre: the mass the long shards grow out of.
  // Added last so the random sequence of the existing shards is unchanged.
  const core = [[118, 20, 'cobalt'], [38, -25, 'ice'], [-52, 40, 'ink'], [-138, -10, 'chrome'],
    [168, 55, 'ice'], [78, -60, 'teal'], [-20, 70, 'cobalt'], [-95, -55, 'ice']]
  for (const [angle, z, type] of core) {
    shard(angle, range(1.5, 2.3), range(.85, 1.2), z / 60, range(-90, 90), type,
      [range(-.1, .1), range(-.1, .1), range(-.1, .1)], range(.7, .95))
  }
  return { cluster, figure }
}

function traceField() {
  const geometry = new THREE.PlaneGeometry(2, 2)
  const material = new THREE.ShaderMaterial({
    uniforms: { uPaper: { value: new THREE.Color(PAPER) }, uViewport: { value: new THREE.Vector2() } },
    vertexShader: `
      varying vec2 vScreen;
      void main() { vScreen = uv; gl_Position = vec4(position.xy, .9999, 1.0); }
    `,
    fragmentShader: `
      varying vec2 vScreen;
      uniform vec3 uPaper;
      uniform vec2 uViewport;
      float stroke(vec2 p, vec2 a, vec2 b) {
        vec2 d = b - a;
        float h = clamp(dot(p - a, d) / dot(d, d), 0.0, 1.0);
        float edge = length(p - a - d * h);
        return 1.0 - smoothstep(.26, 1.26, edge * uViewport.y);
      }
      void main() {
        vec2 p = vec2((vScreen.x - .742) * uViewport.x / uViewport.y, vScreen.y - .445);
        float fan = 0.0;
        fan += .55 * stroke(p, vec2(.038, .026), vec2(-.45, .37));
        fan += .30 * stroke(p, vec2(.08, -.011), vec2(-.444, .104));
        fan += .39 * stroke(p, vec2(.091, .052), vec2(.61, .47));
        fan += .48 * stroke(p, vec2(.020, -.008), vec2(.48, -.27));
        fan += .30 * stroke(p, vec2(-.018, -.031), vec2(-.20, -.44));
        float radar = stroke(p, vec2(-.28, -.014), vec2(.25, -.014));
        radar += .44 * stroke(p, vec2(.14, -.35), vec2(.14, .235));
        vec2 grid = abs(fract(p / .072 + .5) - .5) * .072 * uViewport.y;
        float dots = (1.0 - smoothstep(.38, 1.25, length(grid))) *
          (1.0 - smoothstep(.13, .52, length(p)));
        vec3 color = mix(uPaper, vec3(.43, .56, .71), clamp(fan * .18 + radar * .067 + dots * .15, 0.0, .32));
        gl_FragColor = vec4(color, 1.0);
        #include <colorspace_fragment>
      }
    `,
    depthWrite: false,
    toneMapped: false,
  })
  const field = new THREE.Mesh(geometry, material)
  field.frustumCulled = false
  field.renderOrder = -10
  return field
}

// A cropped, pitched annular sector. The shell stays fixed while the drive marks rotate.
function createOrbitRail() {
  const group = new THREE.Group()
  const bands = new THREE.Group()
  const drive = new THREE.Group()
  group.add(bands, drive)
  const tilt = THREE.MathUtils.degToRad(14)
  const axis = new THREE.Vector3(0, Math.cos(tilt), Math.sin(tilt))
  const point = (radius, angle, lift = 0) => [radius * Math.sin(angle),
    -radius * Math.cos(angle) * axis.z + lift * axis.y,
    radius * Math.cos(angle) * axis.y + lift * axis.z]
  let radius = 0, half = 0
  function clear(layer) {
    for (const mesh of [...layer.children]) {
      layer.remove(mesh)
      mesh.geometry.dispose()
      mesh.material.dispose()
    }
  }
  function band(layer, from, to, outer, inner, top, bottom, color, endsFade = false) {
    const vertices = [], opacity = []
    const segments = Math.max(1, Math.ceil((to - from) * 75))
    for (let i = 0; i < segments; i++) {
      const a = THREE.MathUtils.lerp(from, to, i / segments)
      const b = THREE.MathUtils.lerp(from, to, (i + 1) / segments)
      const corners = [point(outer, a, top), point(outer, b, top), point(inner, a, bottom), point(inner, b, bottom)]
      for (const j of [0, 1, 2, 1, 3, 2]) {
        vertices.push(...corners[j])
        const angle = j % 2 ? b : a
        opacity.push(endsFade ? THREE.MathUtils.smoothstep(half - Math.abs(angle), 0, .14) : 1)
      }
    }
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3))
    geometry.setAttribute('aFade', new THREE.Float32BufferAttribute(opacity, 1))
    const material = new THREE.ShaderMaterial({ side: THREE.DoubleSide, transparent: true, depthWrite: true,
      uniforms: { ink: { value: new THREE.Color(color) } },
      vertexShader: 'attribute float aFade; varying float vFade; void main(){vFade=aFade; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
      fragmentShader: 'uniform vec3 ink; varying float vFade; void main(){if(vFade<.015)discard; gl_FragColor=vec4(ink,vFade);\n#include <colorspace_fragment>\n}',
    })
    layer.add(new THREE.Mesh(geometry, material))
  }
  function resize(r, extent) {
    radius = r; half = extent
    clear(bands)
    band(bands, -half, half, r + .095, r + .09, 0, -.13, 0x527795, true)
    band(bands, -half, half, r + .095, r - .13, 0, 0, 0xc2d4e3, true)
    band(bands, -half, half, r - .11, r - .13, .009, .009, 0x406784, true)
    band(bands, -half, half, r + .092, r + .072, .009, .009, 0xe7f3fc, true)
    band(bands, -half, half, r + .122, r + .11, -.157, -.157, 0x839bb2, true)
    clear(drive)
    // A single mesh holds the moving marks; shader clips them to the visible sector.
    const positions = []
    const spacing = Math.PI / 72
    for (let i = 0; i < 144; i++) {
      const a = i * spacing, b = a + (i % 4 ? .008 : .014)
      const inner = radius - (i % 4 ? .013 : .092)
      const p = [point(radius + .055, a, .019), point(radius + .055, b, .019), point(inner, a, .019), point(inner, b, .019)]
      for (const j of [0, 1, 2, 1, 3, 2]) positions.push(...p[j])
    }
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
    const material = new THREE.ShaderMaterial({ side: THREE.DoubleSide, transparent: true, depthWrite: false,
      uniforms: { extent: { value: half }, normalZ: { value: axis.z }, normalY: { value: axis.y } },
      vertexShader: 'varying vec3 local; void main(){local=(modelMatrix*vec4(position,1.)).xyz-(modelMatrix*vec4(0.,0.,0.,1.)).xyz;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
      fragmentShader: 'uniform float extent;uniform float normalY;uniform float normalZ;varying vec3 local;void main(){float a=atan(local.x,local.z*normalY-local.y*normalZ);float fade=smoothstep(0.,.14,extent-abs(a));if(fade<.015)discard;gl_FragColor=vec4(.16,.32,.46,fade*.86);}',
    })
    const mesh = new THREE.Mesh(geometry, material)
    mesh.renderOrder = 1
    drive.add(mesh)
  }
  return { group, drive, axis, point, resize, get radius() { return radius } }
}

export function mountCrystal(canvas, input) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5))
  renderer.transmissionResolutionScale = .70
  renderer.toneMapping = THREE.NoToneMapping
  const camera = new THREE.PerspectiveCamera(FOV, 1, .1, 80)
  camera.position.z = CAMERA_Z
  const scene = new THREE.Scene()
  scene.background = new THREE.Color(PAPER)
  let studio = studioLight(renderer)
  let metalStudio = studioLight(renderer, true)
  scene.environment = studio.texture
  const field = traceField()
  const { cluster, figure } = composition(materials())
  // Metal parts get their own brighter environment. The dark studio stays for the glass.
  const metalMaterials = new Set()
  cluster.traverse((object) => { if (object.isMesh && object.material.metalness > .5) metalMaterials.add(object.material) })
  const lightMetal = () => { for (const material of metalMaterials) material.envMap = metalStudio.texture }
  lightMetal()
  // 上下文恢复后 PMREM 渲染目标内容为空,金属面会反射成黑色,需要重建环境光。
  const restoreStudio = () => {
    studio.dispose()
    metalStudio.dispose()
    studio = studioLight(renderer)
    metalStudio = studioLight(renderer, true)
    scene.environment = studio.texture
    lightMetal()
    if (motion.matches) draw(0)
  }
  canvas.addEventListener('webglcontextrestored', restoreStudio)
  const orbit = input.orbit && createOrbitRail()
  const orbitSpin = new THREE.Quaternion()
  const projected = new THREE.Vector3()
  const railHome = new THREE.Vector3()
  let orbitExtent = 0, compact = false, crystalScale = 1
  let turnAngle = 0, chatMix = 0, followThrough = 0
  scene.add(field, cluster)
  if (orbit) scene.add(orbit.group)

  const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
  const pointer = new THREE.Vector2()
  const eased = new THREE.Vector2()
  const halfHeight = CAMERA_Z * Math.tan(THREE.MathUtils.degToRad(FOV / 2))
  let width, height, originX, raf = 0, last = 0, elapsed = 0

  let lock = 0, spread = 0
  function draw(t) {
    cluster.position.set(originX + Math.sin(t * .10) * .034, .04 + Math.sin(t * .083) * .024, 0)
    // Moving the lens instead of translating the whole drawing gives each depth a different parallax.
    camera.position.set(eased.x * .18, eased.y * .12, CAMERA_Z)
    camera.rotation.set(-camera.position.y / CAMERA_Z, camera.position.x / CAMERA_Z, 0)
    const turn = motion.matches ? 0 : (input.orbitAngle ?? 0)
    if (orbit) {
      cluster.position.x += (compact ? .65 : 1.0) * chatMix
      if (compact) cluster.position.y += halfHeight * .43
      cluster.position.y += (compact ? .8 : .35) * chatMix
      cluster.scale.setScalar(crystalScale * (1 - .33 * chatMix))
      camera.position.x += followThrough * .09
      camera.position.z += Math.abs(followThrough) * .11
      camera.rotation.y = camera.position.x / CAMERA_Z
      cluster.rotation.set(Math.sin(t * .09) * .013, 0, 0)
      cluster.quaternion.premultiply(orbitSpin.setFromAxisAngle(orbit.axis, motion.matches ? 0 : turnAngle))
      orbit.drive.quaternion.copy(orbitSpin.setFromAxisAngle(orbit.axis, turn))
      orbit.group.position.copy(railHome)
      orbit.group.position.y -= chatMix * 3.5
      orbit.group.visible = chatMix < .58
      camera.updateMatrixWorld()
      input.orbit.project((angle, lift = .038) => {
        projected.set(...orbit.point(orbit.radius, angle, lift)).add(orbit.group.position).project(camera)
        return [(projected.x + 1) * width / 2, (1 - projected.y) * height / 2]
      }, orbitExtent)
    } else {
      cluster.rotation.set(Math.sin(t * .090) * .024, Math.sin(t * .075) * .031 + Math.sin(turn) * .24, turn)
    }
    const age = (performance.now() - input.lastInput) / 1000
    const pulse = motion.matches || age > 1.5 ? 0 : Math.sin(age * 10) * Math.exp(-age * 3)
    for (const { mesh, cross, direction, front, root, phase, speed } of figure) {
      const drift = motion.matches ? 0 : Math.sin(t * speed + phase) * .009
      mesh.position.copy(root).addScaledVector(cross, drift + (front ? pulse * .033 : 0))
        .addScaledVector(direction, spread * .12 - (front ? lock * .18 : 0))
      if (front) mesh.material.envMapIntensity = mesh.material.userData.baseLight + lock * .34
    }
    renderer.render(scene, camera)
  }

  function frame(now) {
    const dt = last ? Math.min((now - last) / 1000, .05) : 0
    last = now
    elapsed += dt
    const blend = 1 - Math.exp(-dt * 1.9)
    eased.lerp(pointer, blend)
    lock += (Number(input.focus) - lock) * blend
    spread += (Number(input.hover && !input.focus) - spread) * blend
    if (orbit) {
      const target = input.orbitAngle ?? 0
      const delta = Math.atan2(Math.sin(target - turnAngle), Math.cos(target - turnAngle))
      turnAngle += delta * (1 - Math.exp(-dt * 19))
      chatMix += (Number(input.orbit.chat) - chatMix) * (1 - Math.exp(-dt * 9))
      followThrough += (Math.max(-1, Math.min(1, delta * 3)) - followThrough) * (1 - Math.exp(-dt * 8))
    }
    draw(elapsed)
    raf = requestAnimationFrame(frame)
  }

  function follow(event) {
    if (event.pointerType === 'mouse') pointer.set(event.clientX / width * 2 - 1, 1 - event.clientY / height * 2)
  }
  function resetPointer() { pointer.set(0, 0) }
  function resize() {
    width = canvas.clientWidth
    height = canvas.clientHeight
    if (!width || !height) return
    camera.aspect = width / height
    camera.updateProjectionMatrix()
    originX = halfHeight * camera.aspect * (width < 740 ? .70 : .43)
    crystalScale = THREE.MathUtils.clamp(camera.aspect / 1.19, .68, 1.32)
    cluster.scale.setScalar(crystalScale)
    if (orbit) {
      compact = width < 740
      orbitExtent = Math.PI / (compact ? 6 : 4)
      const radius = compact ? 2.1 : 3.7
      const frontZ = radius * orbit.axis.y
      const frontDepth = (CAMERA_Z - frontZ) / CAMERA_Z
      const focusX = compact ? .50 : .70
      const focusY = input.orbit.focusY?.() ?? (compact ? .78 : .77)
      railHome.set((focusX * 2 - 1) * halfHeight * camera.aspect * frontDepth,
        (1 - focusY * 2) * halfHeight * frontDepth + radius * orbit.axis.z, 0)
      if (compact) originX = halfHeight * camera.aspect * .20
      orbit.resize(radius, orbitExtent)
    }
    renderer.setSize(width, height, false)
    field.material.uniforms.uViewport.value.set(width, height)
    if (motion.matches) draw(0)
  }
  function setMotion() {
    cancelAnimationFrame(raf)
    last = 0
    if (motion.matches || document.hidden || document.body.dataset.theme !== 'y2k') {
      resetPointer()
      lock = spread = 0
      eased.set(0, 0)
      if (orbit) {
        chatMix = Number(input.orbit.chat)
        turnAngle = input.orbitAngle ?? 0
        followThrough = 0
      }
      if (document.body.dataset.theme === 'y2k') draw(0)
    } else {
      raf = requestAnimationFrame(frame)
    }
  }
  const invalidate = () => { if (motion.matches && !document.hidden) setMotion() }
  if (orbit) input.orbit.invalidate = invalidate
  document.addEventListener('visibilitychange', setMotion)
  window.addEventListener('resize', resize)
  window.addEventListener('pointermove', follow, { passive: true })
  document.documentElement.addEventListener('pointerleave', resetPointer)
  window.addEventListener('blur', resetPointer)
  motion.addEventListener('change', setMotion)
  const themeObserver = new MutationObserver(setMotion)
  themeObserver.observe(document.body, { attributes: true, attributeFilter: ['data-theme'] })
  resize()
  setMotion()
  return () => {
    themeObserver.disconnect()
    canvas.removeEventListener('webglcontextrestored', restoreStudio)
    cancelAnimationFrame(raf)
    document.removeEventListener('visibilitychange', setMotion)
    window.removeEventListener('resize', resize)
    window.removeEventListener('pointermove', follow)
    document.documentElement.removeEventListener('pointerleave', resetPointer)
    window.removeEventListener('blur', resetPointer)
    motion.removeEventListener('change', setMotion)
    const materials = new Set()
    scene.traverse((object) => {
      object.geometry?.dispose()
      if (object.material) materials.add(object.material)
    })
    for (const material of materials) material.dispose()
    studio.dispose()
    metalStudio.dispose()
    renderer.dispose()
    renderer.forceContextLoss()
  }
}
